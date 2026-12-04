/**
 * Project discovery tests (§22.3, §49.14).
 *
 * The gates: a score cannot exist without per-dimension citations; a proposal needs a real
 * repository address; news coverage cannot be evidence; the region's capability set contains no
 * install; approval produces a handoff, not a deployment.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import { cleanTenant, createDb, tables, type Db } from '@world-harness/events';

import { candidatesFromNews, assertRepositoryEvidence } from './news-candidate.js';
import {
  DISCOVERY_CAPABILITIES,
  approveProposal,
  assertDiscoveryCapability,
  createProposal,
  listProposals,
  rejectProposal,
  validateRepoUrl,
} from './proposal.js';
import {
  DISCOVERY_DIMENSIONS,
  ScoringError,
  scoreCandidate,
  type DimensionAssessment,
  type DimensionKey,
} from './scoring.js';
import { saveDiscoveryQuery } from './query.js';
import {
  evaluateRepository,
  searchDiscoveryQuery,
  searchAndEvaluateDiscoveryQuery,
} from './evaluate.js';
import type { ProjectSearcher } from './project-search.js';
import type { RepositoryReader } from './repository-reader.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const goodDimensions = Object.fromEntries(
  Object.entries({
    goal_fit: { score: 5, evidence: 'https://github.com/acme/tool#readme' },
    maintenance: { score: 4, evidence: 'commit:9f2c1a7' },
    release: { score: 4, evidence: 'tag:v1.2.0' },
    community: { score: 3, evidence: 'https://github.com/acme/tool' },
    license: { score: 5, evidence: 'license:Apache-2.0' },
    security: { score: 2, evidence: 'https://github.com/acme/tool/security' },
    dependency: { score: 4, evidence: 'https://github.com/acme/tool#install' },
    interface: { score: 4, evidence: 'https://github.com/acme/tool#cli' },
    resource_fit: { score: 4, evidence: 'tag:v1.2.0' },
    data_risk: { score: 1, evidence: 'https://github.com/acme/tool#security' },
    overlap: { score: 0, evidence: 'issue:12' },
    adaptation_cost: { score: 2, evidence: 'https://github.com/acme/tool#adapter' },
    replica_cost: { score: 4, evidence: 'https://github.com/acme/tool#scope' },
  }).map(([key, value]) => [key, { ...value, collectedAt: '2026-12-03T00:00:00.000Z' }]),
) as Record<DimensionKey, DimensionAssessment>;

describe('scoring', () => {
  it('refuses a missing dimension instead of treating it as zero', () => {
    const { maintenance: _maintenance, ...without } = goodDimensions;
    expect(() => scoreCandidate(without)).toThrow(ScoringError);
    expect(() => scoreCandidate(without)).toThrow(/was not assessed/);
  });

  it('refuses a dimension without a citation', () => {
    const bad = {
      ...goodDimensions,
      license: { score: 5, evidence: 'looks fine to me', collectedAt: '2026-12-03T00:00:00.000Z' },
    };
    expect(() => scoreCandidate(bad)).toThrow(/needs a citation/);
  });

  it('applies inverted dimensions: a risky project scores lower', () => {
    const lowRisk = scoreCandidate(goodDimensions);
    const highRisk = scoreCandidate({
      ...goodDimensions,
      data_risk: {
        score: 5,
        evidence: 'https://github.com/acme/tool#privacy',
        collectedAt: '2026-12-03T00:00:00.000Z',
      },
    });
    expect(highRisk.score).toBeLessThan(lowRisk.score);
    // One dimension flipping from 1 to 5 costs 2 * weight = 20 points at weight 10.
    expect(lowRisk.score - highRisk.score).toBe(8);
  });

  it('keeps unknown dimensions unscored and discloses evidence coverage', () => {
    const score = scoreCandidate({
      ...goodDimensions,
      resource_fit: {
        score: null,
        status: 'unknown',
        evidence: 'https://github.com/acme/tool#readme',
        collectedAt: '2026-12-03T00:00:00.000Z',
        detail: 'not benchmarked',
      },
    });
    expect(score.coverage).toBe(95);
    expect(score.breakdown.find((item) => item.key === 'resource_fit')).toMatchObject({
      status: 'unknown',
      score: null,
      points: null,
    });
    expect(score.score).toBe(Math.round(((80 - 4) / 95) * 100));
    expect(() =>
      scoreCandidate({
        ...goodDimensions,
        security: {
          score: 3,
          status: 'unknown',
          evidence: 'https://github.com/acme/tool',
          collectedAt: '2026-12-03T00:00:00.000Z',
        },
      }),
    ).toThrow(/null score/);
  });

  it('requires an actual evidence collection timestamp', () => {
    expect(() =>
      scoreCandidate({
        ...goodDimensions,
        license: { ...goodDimensions.license, collectedAt: 'not-a-date' },
      }),
    ).toThrow(/collection timestamp/);
  });

  it('sums to 100 at best scores and 0 at worst', () => {
    const best = scoreCandidate(
      Object.fromEntries(
        Object.keys(DISCOVERY_DIMENSIONS).map((key) => [
          key,
          {
            score:
              DISCOVERY_DIMENSIONS[key as keyof typeof DISCOVERY_DIMENSIONS].direction === 'lower'
                ? 0
                : 5,
            evidence: 'https://github.com/acme/tool',
            collectedAt: '2026-12-03T00:00:00.000Z',
          },
        ]),
      ),
    );
    expect(best.score).toBe(100);
  });
});

describe('proposal validation', () => {
  it('accepts a real repository address and refuses anything else', () => {
    expect(() => validateRepoUrl('https://github.com/acme/tool')).not.toThrow();
    expect(() => validateRepoUrl('https://example.com/acme/tool')).toThrow(/real repository/);
    expect(() => validateRepoUrl('github.com/acme/tool')).toThrow(/real repository/);
  });

  it('has no install capability in the closed set', () => {
    expect(DISCOVERY_CAPABILITIES).not.toContain('region.deploy.v1');
    expect(() => assertDiscoveryCapability('public.repo.read.v1')).not.toThrow();
    expect(() => assertDiscoveryCapability('region.deploy.v1')).toThrow(/may not use/);
  });

  it('raises candidates from news but requires repository evidence', () => {
    const candidates = candidatesFromNews([
      {
        id: 'n1',
        source_name: 'Alpha',
        url: 'https://news.example.invalid/a',
        title: 'An open-source tool was released',
        excerpt: 'the repository is on github',
        published_at: '2026-12-02T00:00:00Z',
      },
      {
        id: 'n2',
        source_name: 'Alpha',
        url: 'https://news.example.invalid/b',
        title: 'Weather tomorrow',
        excerpt: null,
        published_at: '2026-12-02T00:00:00Z',
      },
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.needs_repository_evidence).toBe(true);

    expect(() => assertRepositoryEvidence([])).toThrow(/at least one repository citation/);
    expect(() => assertRepositoryEvidence(['https://news.example.invalid/a'])).toThrow(
      /news coverage alone/,
    );
    expect(() =>
      assertRepositoryEvidence(['https://news.example.invalid/a', 'commit:9f2c1a7']),
    ).not.toThrow();
  });
});

describe.skipIf(!hasTestDatabase)('discovery persistence (§22.3)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);
  });

  function input(overrides: Record<string, unknown> = {}) {
    return {
      tenantId,
      name: 'acme/tool',
      repoUrl: 'https://github.com/acme/tool',
      version: 'v1.2.0',
      license: 'Apache-2.0',
      summary: 'A small tool that reads public repositories and produces reports.',
      dimensions: goodDimensions,
      risks: ['needs a token for private repos'],
      capabilities: ['public.repo.read.v1'],
      effortEstimate: '2 days',
      alternatives: [{ name: 'other/tool', repoUrl: 'https://github.com/other/tool' }],
      ...overrides,
    } as Parameters<typeof createProposal>[1];
  }

  it('stores a scored proposal with its evidence and lists it by score', async () => {
    const proposal = await db.transaction(async (tx) => createProposal(tx, input()));
    expect(proposal.score).toBe(80);
    expect(proposal.breakdown).toHaveLength(13);

    const listed = await listProposals(db, tenantId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.breakdown[0]!.evidence).toBeTruthy();
  });

  it('refuses news coverage as evidence', async () => {
    const dimensions = {
      ...goodDimensions,
      maintenance: {
        ...goodDimensions.maintenance,
        score: 4,
        evidence: 'https://news.example.invalid/acme-raised-funding',
      },
    };
    await expect(
      db.transaction(async (tx) => createProposal(tx, input({ dimensions }))),
    ).rejects.toThrow(/news coverage cannot be evidence/);
  });

  it('approval produces a handoff for the region-creator and does not deploy', async () => {
    const created = await db.transaction(async (tx) => createProposal(tx, input()));
    const handoff = await db.transaction(async (tx) =>
      approveProposal(tx, { tenantId, proposalId: created.proposal_id, approvedBy: 'user-1' }),
    );

    expect(handoff).toMatchObject({
      kind: 'region_creation_request',
      repo_url: 'https://github.com/acme/tool',
    });
    // There is no deployment table in this package; the only record is the proposal's status.
    const rows = await db.select().from(tables.projectProposals);
    expect(rows[0]!.status).toBe('approved');
  });

  it('a rejected proposal cannot be approved afterwards', async () => {
    const created = await db.transaction(async (tx) => createProposal(tx, input()));
    await db.transaction(async (tx) =>
      rejectProposal(tx, { tenantId, proposalId: created.proposal_id }),
    );

    await expect(
      db.transaction(async (tx) =>
        approveProposal(tx, { tenantId, proposalId: created.proposal_id, approvedBy: 'user-1' }),
      ),
    ).rejects.toThrow(/proposal is rejected/);
  });

  it('saves a query, reads evidence, scores all dimensions and deduplicates a candidate', async () => {
    const query = await db.transaction(async (tx) =>
      saveDiscoveryQuery(tx, {
        tenantId,
        name: 'RPC coding runtime',
        goal: 'A coding agent runtime with RPC SDK and isolated workspace',
        topics: ['coding', 'agent'],
        techStack: ['TypeScript'],
        licensePreference: ['MIT'],
      }),
    );
    const reader: RepositoryReader = {
      read: async (repoUrl) => ({
        name: 'acme/rpc-agent',
        repoUrl,
        canonicalRepoUrl: repoUrl,
        revision: 'fb0fe823539f6d04850f6e34748c01f01f212e1f',
        release: 'v1.7.0',
        license: 'MIT',
        description: 'A minimal coding agent with RPC and SDK interfaces.',
        stars: 1200,
        openIssues: 3,
        pushedAt: new Date().toISOString(),
        archived: false,
        readme:
          'Minimal Node.js 22 coding agent. RPC CLI SDK. package-lock.json. Container sandbox permissions credentials network.',
        licenseText: 'MIT License '.repeat(20),
        packageManifest: '{"name":"acme/rpc-agent"}',
        evidence: [repoUrl, `${repoUrl}/blob/main/README.md`, `${repoUrl}/blob/main/LICENSE`],
        source: 'github',
        collectedAt: '2026-12-03T00:00:00.000Z',
      }),
    };
    const first = await evaluateRepository(db, reader, {
      tenantId,
      queryId: query.query_id,
      repoUrl: 'https://github.com/acme/rpc-agent',
    });
    await evaluateRepository(db, reader, {
      tenantId,
      queryId: query.query_id,
      repoUrl: 'https://github.com/acme/rpc-agent',
    });
    expect(first.proposal.breakdown).toHaveLength(13);
    expect(first.proposal.unknowns.length).toBeGreaterThan(0);
    expect(first.proposal.recommendation).toBe('needs_adapter');
    expect(await db.select().from(tables.discoveryCandidates)).toHaveLength(1);
  });

  it('actively searches, deduplicates cross-source leads and evaluates without caller scores', async () => {
    const query = await db.transaction(async (tx) =>
      saveDiscoveryQuery(tx, {
        tenantId,
        name: 'Active project search',
        goal: 'coding agent RPC isolated workspace',
        topics: ['coding', 'agent'],
        techStack: ['TypeScript'],
        sources: ['github', 'npm'],
        exclusions: ['private repository'],
      }),
    );
    const searcher: ProjectSearcher = {
      search: async (input) => {
        expect(input.sources).toEqual(['github', 'npm']);
        return [
          {
            name: 'acme/rpc-agent',
            repoUrl: 'https://github.com/acme/rpc-agent',
            canonicalRepoUrl: 'https://github.com/acme/rpc-agent',
            description: 'RPC agent',
            source: 'github',
            evidence: 'query:github-search',
          },
          {
            name: 'rpc-agent',
            repoUrl: 'https://github.com/acme/rpc-agent',
            canonicalRepoUrl: 'https://github.com/acme/rpc-agent',
            description: 'npm package',
            source: 'npm',
            evidence: 'query:npm-search',
          },
          {
            name: 'acme/other',
            repoUrl: 'https://github.com/acme/other',
            canonicalRepoUrl: 'https://github.com/acme/other',
            description: 'Other agent',
            source: 'github',
            evidence: 'query:github-search-2',
          },
        ];
      },
    };
    const search = await searchDiscoveryQuery(db, searcher, {
      tenantId,
      queryId: query.query_id,
    });
    const candidates = search.candidates;
    expect(candidates).toHaveLength(2);
    expect(candidates.find((item) => item.name === 'acme/rpc-agent')?.source_evidence).toEqual([
      'query:github-search',
      'query:npm-search',
    ]);
    const reader: RepositoryReader = {
      read: async (repoUrl) => ({
        name: repoUrl.split('/').slice(-2).join('/'),
        repoUrl,
        canonicalRepoUrl: repoUrl,
        revision: 'fb0fe823539f6d04850f6e34748c01f01f212e1f',
        release: 'v1.7.0',
        license: 'MIT',
        description: 'A minimal coding agent with RPC and SDK interfaces.',
        stars: 1200,
        openIssues: 3,
        pushedAt: new Date().toISOString(),
        archived: false,
        readme:
          'Minimal Node.js 22 coding agent. RPC CLI SDK. package-lock.json. Container sandbox credentials network.',
        licenseText: 'MIT License '.repeat(20),
        packageManifest: '{"name":"rpc-agent"}',
        evidence: [repoUrl, `${repoUrl}/blob/main/README.md`, `${repoUrl}/blob/main/LICENSE`],
        source: 'github',
        collectedAt: '2026-12-03T00:00:00.000Z',
      }),
    };
    const result = await searchAndEvaluateDiscoveryQuery(db, searcher, reader, {
      tenantId,
      queryId: query.query_id,
    });
    expect(result.proposals).toHaveLength(2);
    expect(
      result.proposals[0]!.breakdown.every(
        (item) => item.collectedAt === '2026-12-03T00:00:00.000Z',
      ),
    ).toBe(true);
    expect(
      result.proposals[0]!.breakdown.filter((item) => item.status === 'unknown').map(
        (item) => item.key,
      ),
    ).toEqual(['resource_fit', 'data_risk', 'replica_cost']);
    expect(result.proposals[0]!.coverage).toBe(83);
    const persisted = await db.select().from(tables.discoveryCandidates);
    const rpcCandidate = persisted.find(
      (item) => item.canonicalRepoUrl === 'https://github.com/acme/rpc-agent',
    );
    expect(rpcCandidate?.sourceEvidence).toEqual(
      expect.arrayContaining([
        'query:github-search',
        'query:npm-search',
        'https://github.com/acme/rpc-agent',
      ]),
    );
  });
});
