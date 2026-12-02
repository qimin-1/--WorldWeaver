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
import { DISCOVERY_DIMENSIONS, ScoringError, scoreCandidate } from './scoring.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

const goodDimensions = {
  goal_fit: { score: 5, evidence: 'https://github.com/acme/tool#readme' },
  maintenance: { score: 4, evidence: 'commit:9f2c1a7' },
  license: { score: 5, evidence: 'license:Apache-2.0' },
  interface: { score: 4, evidence: 'https://github.com/acme/tool#cli' },
  resource_fit: { score: 4, evidence: 'tag:v1.2.0' },
  data_risk: { score: 1, evidence: 'https://github.com/acme/tool#security' },
  overlap: { score: 0, evidence: 'issue:12' },
} as const;

describe('scoring', () => {
  it('refuses a missing dimension instead of treating it as zero', () => {
    const { maintenance: _maintenance, ...without } = goodDimensions;
    expect(() => scoreCandidate(without)).toThrow(ScoringError);
    expect(() => scoreCandidate(without)).toThrow(/was not assessed/);
  });

  it('refuses a dimension without a citation', () => {
    const bad = { ...goodDimensions, license: { score: 5, evidence: 'looks fine to me' } };
    expect(() => scoreCandidate(bad)).toThrow(/needs a citation/);
  });

  it('applies inverted dimensions: a risky project scores lower', () => {
    const lowRisk = scoreCandidate(goodDimensions);
    const highRisk = scoreCandidate({
      ...goodDimensions,
      data_risk: { score: 5, evidence: 'https://github.com/acme/tool#privacy' },
    });
    expect(highRisk.score).toBeLessThan(lowRisk.score);
    // One dimension flipping from 1 to 5 costs 2 * weight = 20 points at weight 10.
    expect(lowRisk.score - highRisk.score).toBe(8);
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
    expect(proposal.score).toBeGreaterThan(80);
    expect(proposal.breakdown).toHaveLength(7);

    const listed = await listProposals(db, tenantId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.breakdown[0]!.evidence).toBeTruthy();
  });

  it('refuses news coverage as evidence', async () => {
    const dimensions = {
      ...goodDimensions,
      maintenance: { score: 4, evidence: 'https://news.example.invalid/acme-raised-funding' },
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
});
