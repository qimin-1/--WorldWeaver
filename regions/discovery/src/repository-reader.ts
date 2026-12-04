import { ProtocolError } from '@world-harness/protocol';
import { safeFetch, type SafeFetchOptions } from '@world-harness/net';

import { validateRepoUrl } from './proposal.js';

export interface RepositorySnapshot {
  readonly name: string;
  readonly repoUrl: string;
  readonly canonicalRepoUrl: string;
  readonly revision: string;
  readonly release: string | null;
  readonly license: string | null;
  readonly description: string;
  readonly stars: number;
  readonly openIssues: number;
  readonly pushedAt: string;
  readonly archived: boolean;
  readonly readme: string;
  readonly licenseText: string;
  readonly packageManifest: string | null;
  readonly evidence: readonly string[];
  readonly source: 'github' | 'gitee';
  readonly collectedAt: string;
}

export interface RepositoryReader {
  read(repoUrl: string): Promise<RepositorySnapshot>;
}

const MAX_DOCUMENT_BYTES = 1024 * 1024;

/** Public, unauthenticated repository reads. No candidate code is downloaded or executed. */
export class PublicRepositoryReader implements RepositoryReader {
  constructor(private readonly options: SafeFetchOptions = {}) {}

  async read(repoUrl: string): Promise<RepositorySnapshot> {
    validateRepoUrl(repoUrl);
    const url = new URL(repoUrl);
    const [owner, repository] = url.pathname.split('/').filter(Boolean);
    if (owner === undefined || repository === undefined) {
      throw new ProtocolError('VALIDATION_FAILED', 'repository owner and name are required');
    }
    const source = url.hostname === 'gitee.com' ? 'gitee' : 'github';
    const apiBase =
      source === 'github' ? 'https://api.github.com/repos' : 'https://gitee.com/api/v5/repos';
    const metadata = await this.json(`${apiBase}/${owner}/${repository}`);
    const canonicalRepoUrl =
      typeof metadata['html_url'] === 'string' ? metadata['html_url'] : repoUrl;
    const release = await this.latestRelease(apiBase, owner, repository);
    const revision = await this.lockRevision(source, apiBase, owner, repository, release, metadata);
    const raw = (path: string): string =>
      source === 'github'
        ? `https://raw.githubusercontent.com/${owner}/${repository}/${revision}/${path}`
        : `https://gitee.com/${owner}/${repository}/raw/${revision}/${path}`;
    const [readme, licenseText, packageManifest] = await Promise.all([
      this.optionalText(raw('README.md')),
      this.optionalText(raw('LICENSE')),
      this.optionalText(raw('package.json')),
    ]);
    if (readme === null) {
      throw new ProtocolError(
        'PROVIDER_UNHEALTHY',
        'repository README could not be read; no facts are inferred from search snippets',
      );
    }
    return {
      name: `${owner}/${repository}`,
      repoUrl,
      canonicalRepoUrl,
      revision,
      release: release?.tag ?? null,
      license: licenseName(metadata['license']),
      description: typeof metadata['description'] === 'string' ? metadata['description'] : '',
      stars: number(metadata['stargazers_count']),
      openIssues: number(metadata['open_issues_count']),
      pushedAt: typeof metadata['pushed_at'] === 'string' ? metadata['pushed_at'] : '',
      archived: metadata['archived'] === true,
      readme,
      licenseText: licenseText ?? '',
      packageManifest,
      evidence: [
        canonicalRepoUrl,
        `${canonicalRepoUrl}/blob/${revision}/README.md`,
        `${canonicalRepoUrl}/blob/${revision}/LICENSE`,
        ...(release === null ? [] : [`${canonicalRepoUrl}/releases/tag/${release.tag}`]),
      ],
      source,
      collectedAt: new Date().toISOString(),
    };
  }

  private async latestRelease(
    apiBase: string,
    owner: string,
    repository: string,
  ): Promise<{ tag: string; ref: string } | null> {
    const response = await this.fetch(`${apiBase}/${owner}/${repository}/releases/latest`);
    if (response.status === 404) return null;
    const body = await jsonResponse(response);
    const tag = typeof body['tag_name'] === 'string' ? body['tag_name'] : null;
    if (tag === null) return null;
    return { tag, ref: tag };
  }

  private async lockRevision(
    source: 'github' | 'gitee',
    apiBase: string,
    owner: string,
    repository: string,
    release: { readonly tag: string; readonly ref: string } | null,
    metadata: Record<string, unknown>,
  ): Promise<string> {
    if (release !== null && source === 'github') {
      const ref = await this.json(`${apiBase}/${owner}/${repository}/git/ref/tags/${release.ref}`);
      const object = ref['object'];
      const sha =
        object !== null && typeof object === 'object'
          ? (object as Record<string, unknown>)['sha']
          : null;
      if (typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
    const branch =
      typeof metadata['default_branch'] === 'string' ? metadata['default_branch'] : 'main';
    const commit = await this.json(`${apiBase}/${owner}/${repository}/commits/${branch}`);
    const sha = commit['sha'];
    if (typeof sha !== 'string' || !/^[0-9a-f]{7,40}$/.test(sha)) {
      throw new ProtocolError('PROVIDER_UNHEALTHY', 'could not lock the repository to a commit');
    }
    return sha;
  }

  private async json(url: string): Promise<Record<string, unknown>> {
    return jsonResponse(await this.fetch(url));
  }

  private fetch(url: string): Promise<Response> {
    return safeFetch(
      url,
      {
        headers: {
          accept: 'application/vnd.github+json, application/json',
          'user-agent': 'world-harness-discovery/1',
        },
      },
      this.options,
    );
  }

  private async optionalText(url: string): Promise<string | null> {
    const response = await safeFetch(
      url,
      { headers: { 'user-agent': 'world-harness-discovery/1' } },
      this.options,
    );
    if (response.status === 404) return null;
    if (!response.ok)
      throw new ProtocolError(
        'PROVIDER_UNHEALTHY',
        `document read failed with HTTP ${response.status}`,
      );
    return boundedText(response);
  }
}

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      `public repository API returned HTTP ${response.status}`,
      { details: { retry_after: response.headers.get('retry-after') ?? null } },
    );
  }
  const parsed: unknown = JSON.parse(await boundedText(response));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProtocolError('PROVIDER_UNHEALTHY', 'repository API returned a non-object');
  }
  return parsed as Record<string, unknown>;
}

async function boundedText(response: Response): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      throw new ProtocolError(
        'PROVIDER_UNHEALTHY',
        'public document exceeded the 1 MiB read bound',
      );
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function licenseName(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    const name = (value as Record<string, unknown>)['spdx_id'];
    if (typeof name === 'string' && name !== 'NOASSERTION') return name;
  }
  return null;
}
