import { describe, expect, it } from 'vitest';

import { PublicProjectSearcher, repositoryUrl } from './project-search.js';

describe('public project search failure accounting', () => {
  it('keeps successful GitHub leads while recording an npm source failure', async () => {
    const searcher = new PublicProjectSearcher({
      lookup: async () => [{ address: '140.82.112.3', family: 4 }],
      fetchImpl: (async (input: unknown) => {
        const url = String(input);
        if (url.includes('registry.npmjs.org'))
          return new Response('rate limited', { status: 429 });
        return new Response(
          JSON.stringify({
            items: [
              {
                full_name: 'acme/rpc-agent',
                html_url: 'https://github.com/acme/rpc-agent',
                description: 'RPC coding agent',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const outcome = await searcher.search({
      terms: ['coding', 'agent'],
      sources: ['github', 'npm'],
      limit: 3,
    });
    expect(outcome.hits).toHaveLength(1);
    expect(outcome.hits[0]?.canonicalRepoUrl).toBe('https://github.com/acme/rpc-agent');
    expect(outcome.failures).toEqual([{ source: 'npm', code: 'PROVIDER_UNHEALTHY' }]);
  });

  it('normalizes package repository URLs and rejects non-repository links', () => {
    expect(repositoryUrl('git+https://github.com/acme/tool.git#readme')).toBe(
      'https://github.com/acme/tool',
    );
    expect(repositoryUrl('git@github.com:acme/tool.git')).toBe('https://github.com/acme/tool');
    expect(repositoryUrl('https://example.com/acme/tool')).toBeNull();
  });
});
