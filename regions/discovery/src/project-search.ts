import { ProtocolError } from '@world-harness/protocol';
import { safeFetch, type SafeFetchOptions } from '@world-harness/net';

export type DiscoverySource = 'github' | 'gitee' | 'npm';

export interface ProjectSearchHit {
  readonly name: string;
  readonly repoUrl: string;
  readonly canonicalRepoUrl: string;
  readonly description: string;
  readonly source: DiscoverySource;
  readonly evidence: string;
}

export interface ProjectSearchOutcome {
  readonly hits: readonly ProjectSearchHit[];
  readonly failures: readonly { source: DiscoverySource; code: string }[];
}

export interface ProjectSearcher {
  search(input: {
    readonly terms: readonly string[];
    readonly sources: readonly DiscoverySource[];
    readonly limit: number;
  }): Promise<readonly ProjectSearchHit[] | ProjectSearchOutcome>;
}

/**
 * Search metadata only. Search results are leads, never repository facts; evaluation separately
 * locks a commit and reads repository documents before scoring anything.
 */
export class PublicProjectSearcher implements ProjectSearcher {
  constructor(private readonly options: SafeFetchOptions = {}) {}

  async search(input: {
    readonly terms: readonly string[];
    readonly sources: readonly DiscoverySource[];
    readonly limit: number;
  }): Promise<ProjectSearchOutcome> {
    const terms = input.terms
      .flatMap((term) => term.split(/[\s,，]+/))
      .map((term) => term.trim())
      .filter((term) => term.length >= 2)
      .slice(0, 8);
    if (terms.length === 0) {
      throw new ProtocolError('VALIDATION_FAILED', 'discovery search needs a topic or goal');
    }
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit)));
    const groups = await Promise.all(
      [...new Set(input.sources)].map(async (source) => {
        try {
          if (source === 'github') return { hits: await this.github(terms, limit), failure: null };
          if (source === 'gitee') return { hits: await this.gitee(terms, limit), failure: null };
          return { hits: await this.npm(terms, limit), failure: null };
        } catch (error) {
          return {
            hits: [] as ProjectSearchHit[],
            failure: {
              source,
              code: error instanceof ProtocolError ? error.code : 'PROVIDER_UNHEALTHY',
            },
          };
        }
      }),
    );
    return {
      hits: groups.flatMap((group) => group.hits),
      failures: groups.flatMap((group) => (group.failure === null ? [] : [group.failure])),
    };
  }

  private async github(terms: readonly string[], limit: number): Promise<ProjectSearchHit[]> {
    const url = new URL('https://api.github.com/search/repositories');
    url.searchParams.set('q', terms.join(' ').slice(0, 256));
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('order', 'desc');
    url.searchParams.set('per_page', String(limit));
    const body = await this.json(url);
    return array(field(body, 'items')).flatMap((item) => {
      const repoUrl = string(item['html_url']);
      const name = string(item['full_name']);
      return repoUrl === null || name === null
        ? []
        : [
            {
              name,
              repoUrl,
              canonicalRepoUrl: canonical(repoUrl),
              description: string(item['description']) ?? '',
              source: 'github' as const,
              evidence: url.toString(),
            },
          ];
    });
  }

  private async gitee(terms: readonly string[], limit: number): Promise<ProjectSearchHit[]> {
    const url = new URL('https://gitee.com/api/v5/search/repositories');
    url.searchParams.set('q', terms.join(' '));
    url.searchParams.set('per_page', String(limit));
    url.searchParams.set('page', '1');
    const body = await this.json(url);
    const items = array(Array.isArray(body) ? body : field(body, 'items'));
    return items.flatMap((item) => {
      const repoUrl = string(item['html_url']);
      const name = string(item['full_name']) ?? string(item['path_with_namespace']);
      return repoUrl === null || name === null
        ? []
        : [
            {
              name,
              repoUrl,
              canonicalRepoUrl: canonical(repoUrl),
              description: string(item['description']) ?? '',
              source: 'gitee' as const,
              evidence: url.toString(),
            },
          ];
    });
  }

  private async npm(terms: readonly string[], limit: number): Promise<ProjectSearchHit[]> {
    const url = new URL('https://registry.npmjs.org/-/v1/search');
    url.searchParams.set('text', terms.join(' '));
    url.searchParams.set('size', String(limit));
    const body = await this.json(url);
    return array(field(body, 'objects')).flatMap((entry) => {
      const pkg = entry['package'];
      if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) return [];
      const record = pkg as Record<string, unknown>;
      const links = record['links'];
      const repository =
        links !== null && typeof links === 'object' && !Array.isArray(links)
          ? string((links as Record<string, unknown>)['repository'])
          : null;
      if (repository === null) return [];
      const repoUrl = repositoryUrl(repository);
      if (repoUrl === null) return [];
      return [
        {
          name: string(record['name']) ?? repoUrl,
          repoUrl,
          canonicalRepoUrl: canonical(repoUrl),
          description: string(record['description']) ?? '',
          source: 'npm' as const,
          evidence: url.toString(),
        },
      ];
    });
  }

  private async json(url: URL): Promise<Record<string, unknown> | unknown[]> {
    const response = await safeFetch(
      url.toString(),
      {
        headers: {
          accept: 'application/vnd.github+json, application/json',
          'user-agent': 'world-harness-discovery/1',
        },
      },
      this.options,
    );
    if (!response.ok) {
      throw new ProtocolError(
        'PROVIDER_UNHEALTHY',
        `public project search returned HTTP ${response.status}`,
        {
          details: { source: url.hostname, retry_after: response.headers.get('retry-after') },
        },
      );
    }
    const text = await response.text();
    if (Buffer.byteLength(text) > 1024 * 1024) {
      throw new ProtocolError('PROVIDER_UNHEALTHY', 'public project search exceeded 1 MiB');
    }
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object') {
      throw new ProtocolError('PROVIDER_UNHEALTHY', 'public project search returned invalid JSON');
    }
    return parsed as Record<string, unknown> | unknown[];
  }
}

export function repositoryUrl(value: string): string | null {
  const normalized = value
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\.git(?:#.*)?$/, '');
  const hashIndex = normalized.indexOf('#');
  const withoutFragment = hashIndex < 0 ? normalized : normalized.slice(0, hashIndex);
  try {
    const parsed = new URL(withoutFragment);
    if (parsed.protocol !== 'https:' || !['github.com', 'gitee.com'].includes(parsed.hostname))
      return null;
    const [owner, repo, ...rest] = parsed.pathname.split('/').filter(Boolean);
    if (owner === undefined || repo === undefined || rest.length > 0) return null;
    return `https://${parsed.hostname}/${owner}/${repo}`;
  } catch {
    return null;
  }
}

function canonical(value: string): string {
  return value.replace(/\/$/, '').toLowerCase();
}

function field(value: Record<string, unknown> | unknown[], key: string): unknown {
  return Array.isArray(value) ? undefined : value[key];
}

function array(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === 'object' && !Array.isArray(item),
      )
    : [];
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}
