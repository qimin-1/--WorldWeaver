#!/usr/bin/env node
/** Real active public search + read-only evaluation. No candidate code is installed or executed. */
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { cleanTenant, createDb, tables } from '../packages/events/dist/index.js';
import {
  PublicProjectSearcher,
  PublicRepositoryReader,
  saveDiscoveryQuery,
  searchAndEvaluateDiscoveryQuery,
} from '../regions/discovery/dist/index.js';

const connectionString = process.env.WH_TEST_DATABASE_URL;
if (!connectionString)
  throw new Error('WH_TEST_DATABASE_URL is required for the isolated discovery check');
const pool = new Pool({ connectionString, max: 2 });
const db = createDb(pool);
const tenantId = `discovery-search-real-${Date.now()}`;
try {
  await db
    .insert(tables.tenants)
    .values({ id: tenantId, slug: tenantId, displayName: 'Synthetic discovery verification' });
  const query = await db.transaction(async (tx) =>
    saveDiscoveryQuery(tx, {
      tenantId,
      name: 'Real active Pi discovery',
      goal: 'earendil works pi coding agent with RPC SDK and isolated task execution',
      topics: ['earendil-works', 'pi'],
      techStack: ['TypeScript'],
      deployment: 'linux server, isolated worker',
      resourceLimit: 'lightweight single task sample',
      licensePreference: ['MIT', 'Apache-2.0'],
      exclusions: ['production deployment', 'private repositories', 'credential access'],
      sources: ['github', 'npm'],
    }),
  );
  const result = await searchAndEvaluateDiscoveryQuery(
    db,
    new PublicProjectSearcher(),
    new PublicRepositoryReader(),
    { tenantId, queryId: query.query_id, limit: 5 },
  );
  const proposal = result.proposals.find(
    (item) => item.repo_url === 'https://github.com/earendil-works/pi',
  );
  assert.ok(
    proposal,
    `active search must discover and evaluate the official public Pi repository: ${JSON.stringify({ candidates: result.candidates, proposals: result.proposals.map((item) => item.repo_url), failures: result.failures, searchFailures: result.searchFailures })}`,
  );
  assert.equal(proposal.breakdown.length, 13);
  assert.ok(proposal.breakdown.every((item) => Number.isFinite(Date.parse(item.collectedAt))));
  assert.ok(
    proposal.breakdown
      .filter((item) => item.status === 'unknown')
      .every((item) => item.score === null && item.points === null),
  );
  assert.match(proposal.version ?? '', /^[0-9a-f]{40}$/);
  const runs = await db
    .select()
    .from(tables.discoverySearchRuns)
    .where(eq(tables.discoverySearchRuns.tenantId, tenantId));
  assert.equal(runs.length, 1);
  console.log(
    JSON.stringify(
      {
        ok: true,
        candidates: result.candidates.length,
        proposals: result.proposals.length,
        search_failures: result.searchFailures,
        evaluation_failures: result.failures,
        proposal: {
          name: proposal.name,
          repo_url: proposal.repo_url,
          version: proposal.version,
          score: proposal.score,
          coverage: proposal.coverage,
          unknown_dimensions: proposal.breakdown
            .filter((item) => item.status === 'unknown')
            .map((item) => item.key),
          collected_at: proposal.breakdown[0]?.collectedAt,
        },
        persisted_search_runs: runs.length,
        execution:
          'public search, metadata and documentation only; no candidate installation or code execution',
      },
      null,
      2,
    ),
  );
} finally {
  await cleanTenant(db, tenantId);
  await pool.end();
}
