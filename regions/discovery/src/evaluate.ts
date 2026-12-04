import { and, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db } from '@world-harness/events';

import { getDiscoveryQuery, type DiscoveryQueryView } from './query.js';
import { createProposal, type ProposalView } from './proposal.js';
import type { ProjectSearcher, ProjectSearchHit, ProjectSearchOutcome } from './project-search.js';
import type { RepositoryReader, RepositorySnapshot } from './repository-reader.js';
import { scoreCandidate, type DimensionAssessment, type DimensionKey } from './scoring.js';

export interface DiscoveryCandidateView {
  readonly candidate_id: string;
  readonly query_id: string;
  readonly name: string;
  readonly repo_url: string;
  readonly canonical_repo_url: string;
  readonly source_evidence: readonly string[];
  readonly selected: boolean;
}

export async function listDiscoveryCandidates(
  db: Db,
  tenantId: string,
  queryId: string,
): Promise<readonly DiscoveryCandidateView[]> {
  await getDiscoveryQuery(db, tenantId, queryId);
  const rows = await db
    .select()
    .from(tables.discoveryCandidates)
    .where(
      and(
        eq(tables.discoveryCandidates.tenantId, tenantId),
        eq(tables.discoveryCandidates.queryId, queryId),
      ),
    );
  return rows.map((row) => ({
    candidate_id: row.id,
    query_id: row.queryId,
    name: row.name,
    repo_url: row.repoUrl,
    canonical_repo_url: row.canonicalRepoUrl,
    source_evidence: Array.isArray(row.sourceEvidence) ? (row.sourceEvidence as string[]) : [],
    selected: false,
  }));
}

/** Search first, persist leads, then evaluate only repositories allowed by the saved query. */
export async function searchDiscoveryQuery(
  db: Db,
  searcher: ProjectSearcher,
  input: { readonly tenantId: string; readonly queryId: string; readonly limit?: number },
): Promise<{
  readonly candidates: readonly DiscoveryCandidateView[];
  readonly searchFailures: readonly { source: string; code: string }[];
}> {
  const query = await getDiscoveryQuery(db, input.tenantId, input.queryId);
  const goalTerms = query.goal.match(/[a-zA-Z][a-zA-Z0-9._-]{1,}/g) ?? [];
  const terms = [...query.topics, ...query.tech_stack, ...goalTerms];
  const outcome = await searcher.search({
    terms: terms.length > 0 ? terms : [query.goal],
    sources: query.sources,
    limit: input.limit ?? 5,
  });
  const hits: readonly ProjectSearchHit[] = isSearchHits(outcome) ? outcome : outcome.hits;
  const searchFailures = isSearchHits(outcome) ? [] : outcome.failures;
  const exclusions = query.exclusions.map((item) => item.toLowerCase());
  const deduped = new Map<string, ProjectSearchHit>();
  for (const hit of hits) {
    if (
      exclusions.some((excluded) =>
        `${hit.name} ${hit.description}`.toLowerCase().includes(excluded),
      )
    )
      continue;
    const existing = deduped.get(hit.canonicalRepoUrl);
    if (existing === undefined) deduped.set(hit.canonicalRepoUrl, hit);
    else
      deduped.set(hit.canonicalRepoUrl, {
        ...existing,
        evidence: [...new Set([...existing.evidence.split('\n'), hit.evidence])].join('\n'),
      });
  }
  await db.transaction(async (tx) => {
    await tx.insert(tables.discoverySearchRuns).values({
      id: newId(),
      tenantId: input.tenantId,
      queryId: query.query_id,
      sources: [...query.sources],
      hitCount: hits.length,
      failures: [...searchFailures],
    });
    for (const hit of deduped.values()) {
      await tx
        .insert(tables.discoveryCandidates)
        .values({
          id: newId(),
          tenantId: input.tenantId,
          queryId: query.query_id,
          name: hit.name,
          repoUrl: hit.repoUrl,
          canonicalRepoUrl: hit.canonicalRepoUrl,
          sourceEvidence: hit.evidence.split('\n'),
        })
        .onConflictDoUpdate({
          target: [
            tables.discoveryCandidates.tenantId,
            tables.discoveryCandidates.queryId,
            tables.discoveryCandidates.canonicalRepoUrl,
          ],
          set: { sourceEvidence: hit.evidence.split('\n') },
        });
    }
  });
  return {
    candidates: await listDiscoveryCandidates(db, input.tenantId, input.queryId),
    searchFailures,
  };
}

export async function evaluateRepository(
  db: Db,
  reader: RepositoryReader,
  input: { readonly tenantId: string; readonly queryId: string; readonly repoUrl: string },
): Promise<{
  readonly proposal: ProposalView;
  readonly revision: string;
  readonly evidence: readonly string[];
}> {
  const query = await getDiscoveryQuery(db, input.tenantId, input.queryId);
  const snapshot = await reader.read(input.repoUrl);
  if (!query.sources.includes(snapshot.source)) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      `this query does not allow ${snapshot.source} sources`,
    );
  }
  const proposal = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ sourceEvidence: tables.discoveryCandidates.sourceEvidence })
      .from(tables.discoveryCandidates)
      .where(
        and(
          eq(tables.discoveryCandidates.tenantId, input.tenantId),
          eq(tables.discoveryCandidates.queryId, query.query_id),
          eq(tables.discoveryCandidates.canonicalRepoUrl, snapshot.canonicalRepoUrl),
        ),
      )
      .for('update')
      .limit(1);
    const sourceEvidence = [
      ...new Set([
        ...(Array.isArray(existing?.sourceEvidence) ? (existing.sourceEvidence as string[]) : []),
        ...snapshot.evidence,
      ]),
    ];
    await tx
      .insert(tables.discoveryCandidates)
      .values({
        id: newId(),
        tenantId: input.tenantId,
        queryId: query.query_id,
        name: snapshot.name,
        repoUrl: snapshot.repoUrl,
        canonicalRepoUrl: snapshot.canonicalRepoUrl,
        sourceEvidence,
      })
      .onConflictDoUpdate({
        target: [
          tables.discoveryCandidates.tenantId,
          tables.discoveryCandidates.queryId,
          tables.discoveryCandidates.canonicalRepoUrl,
        ],
        set: { sourceEvidence },
      });
    return createProposal(tx, { ...proposalInput(query, snapshot), tenantId: input.tenantId });
  });
  return { proposal, revision: snapshot.revision, evidence: snapshot.evidence };
}

export async function searchAndEvaluateDiscoveryQuery(
  db: Db,
  searcher: ProjectSearcher,
  reader: RepositoryReader,
  input: { readonly tenantId: string; readonly queryId: string; readonly limit?: number },
): Promise<{
  readonly candidates: readonly DiscoveryCandidateView[];
  readonly proposals: readonly ProposalView[];
  readonly failures: readonly { repo_url: string; code: string }[];
  readonly searchFailures: readonly { source: string; code: string }[];
}> {
  const search = await searchDiscoveryQuery(db, searcher, input);
  const query = await getDiscoveryQuery(db, input.tenantId, input.queryId);
  const wanted = leadTokens(
    `${query.goal} ${query.topics.join(' ')} ${query.tech_stack.join(' ')}`,
  );
  const candidates = [...search.candidates].sort((left, right) => {
    const leftTokens = leadTokens(`${left.name} ${left.canonical_repo_url}`);
    const rightTokens = leadTokens(`${right.name} ${right.canonical_repo_url}`);
    const leftScore = [...wanted].filter((token) => leftTokens.has(token)).length;
    const rightScore = [...wanted].filter((token) => rightTokens.has(token)).length;
    return (
      rightScore - leftScore || left.canonical_repo_url.localeCompare(right.canonical_repo_url)
    );
  });
  const proposals: ProposalView[] = [];
  const failures: { repo_url: string; code: string }[] = [];
  for (const candidate of candidates.slice(0, 3)) {
    try {
      const evaluated = await evaluateRepository(db, reader, {
        tenantId: input.tenantId,
        queryId: input.queryId,
        repoUrl: candidate.repo_url,
      });
      proposals.push(evaluated.proposal);
    } catch (error) {
      failures.push({
        repo_url: candidate.repo_url,
        code: error instanceof ProtocolError ? error.code : 'PROVIDER_UNHEALTHY',
      });
    }
  }
  return { candidates, proposals, failures, searchFailures: search.searchFailures };
}

function proposalInput(
  query: DiscoveryQueryView,
  snapshot: RepositorySnapshot,
): Parameters<typeof createProposal>[1] {
  const dimensions = assess(query, snapshot);
  const score = scoreCandidate(dimensions);
  const hasInterface = /(?:\bRPC\b|\bSDK\b|\bCLI\b|command.line)/i.test(snapshot.readme);
  const recommendation =
    !hasInterface || snapshot.license === null
      ? 'partial'
      : score.score < 40
        ? 'replica'
        : 'needs_adapter';
  return {
    tenantId: '',
    queryId: query.query_id,
    requirementVersion: query.requirement_version,
    weightVersion: 'discovery-v3:13-dimensions:unknown-coverage',
    name: snapshot.name,
    repoUrl: snapshot.canonicalRepoUrl,
    version: snapshot.revision,
    ...(snapshot.license === null ? {} : { license: snapshot.license }),
    summary: `${snapshot.description || 'Public repository'} Evaluated read-only at ${snapshot.revision}; no candidate code was installed or executed.`,
    dimensions,
    risks: [
      'Repository tools and model traffic require an isolated worker and an explicit network policy.',
      'Community popularity is not proof of maintenance quality or suitability.',
      ...(snapshot.archived ? ['The repository is archived.'] : []),
    ],
    capabilities: ['public.repo.read.v1', 'public.docs.read.v1', 'proposal.write.v1'],
    effortEstimate: hasInterface
      ? 'adapter required; estimate after a sandbox contract probe'
      : 'interface unclear; further evaluation required',
    unknowns: [
      ...score.breakdown
        .filter((item) => item.status === 'unknown')
        .map((item) => `${item.key}: ${item.detail}`),
      'No independent dependency vulnerability audit has been performed.',
      'Runtime memory, CPU and sandbox escape resistance have not been benchmarked.',
    ],
    matchDetails: matchDetails(query, snapshot),
    recommendation,
    ...(recommendation === 'replica'
      ? {
          replicaRecommendation:
            'Core requirements are not evidenced; create a bounded replica evaluation instead of installing.',
        }
      : {}),
  };
}

function assess(
  query: DiscoveryQueryView,
  snapshot: RepositorySnapshot,
): Partial<Record<DimensionKey, DimensionAssessment>> {
  const at = snapshot.collectedAt;
  const readmeEvidence = snapshot.evidence[1] ?? snapshot.repoUrl;
  const pushedMs = Date.parse(snapshot.pushedAt);
  const ageDays = Number.isFinite(pushedMs)
    ? Math.max(0, (Date.now() - pushedMs) / 86_400_000)
    : Infinity;
  const goalTokens = tokens(`${query.goal} ${query.topics.join(' ')}`);
  const readmeTokens = tokens(snapshot.readme.slice(0, 200_000));
  const matched = [...goalTokens].filter((token) => readmeTokens.has(token));
  const goalScore = matched.length === 0 ? 0 : Math.min(5, matched.length);
  const permissive =
    snapshot.license !== null && /^(MIT|Apache-2\.0|BSD-.*|ISC)$/i.test(snapshot.license);
  const hasLock = /package-lock\.json|pnpm-lock\.yaml|install-lock|SHA256SUMS/i.test(
    snapshot.readme,
  );
  const hasInterface = /(?:\bRPC\b|\bSDK\b|\bCLI\b|command.line)/i.test(snapshot.readme);
  const sandboxEvidence = /permission|container|sandbox|credential|network/i.test(snapshot.readme);
  const unknown = (key: DimensionKey, detail: string): DimensionAssessment => ({
    score: null,
    status: 'unknown',
    evidence: key === 'overlap' ? 'region:coding-primary' : readmeEvidence,
    collectedAt: at,
    detail,
  });
  return {
    goal_fit: {
      score: goalScore,
      evidence: `query:${query.query_id}`,
      collectedAt: at,
      detail: `${matched.length} goal tokens matched`,
    },
    maintenance: {
      score: snapshot.archived
        ? 0
        : ageDays <= 30
          ? 5
          : ageDays <= 180
            ? 4
            : ageDays <= 365
              ? 2
              : 1,
      evidence: snapshot.evidence[0] ?? snapshot.repoUrl,
      collectedAt: at,
    },
    release: {
      score: snapshot.release === null ? 2 : 5,
      evidence:
        snapshot.release === null ? `commit:${snapshot.revision}` : `tag:${snapshot.release}`,
      collectedAt: at,
    },
    community: {
      score:
        snapshot.stars >= 10000
          ? 5
          : snapshot.stars >= 1000
            ? 4
            : snapshot.stars >= 100
              ? 3
              : snapshot.stars > 0
                ? 2
                : 1,
      evidence: snapshot.evidence[0] ?? snapshot.repoUrl,
      collectedAt: at,
    },
    license: {
      score:
        permissive && snapshot.licenseText.length > 100 ? 5 : snapshot.license === null ? 0 : 2,
      evidence: snapshot.evidence[2] ?? snapshot.repoUrl,
      collectedAt: at,
    },
    security: {
      score: sandboxEvidence ? 2 : 1,
      evidence: readmeEvidence,
      collectedAt: at,
      detail: 'Documentation signals only; no security audit performed.',
    },
    dependency: {
      score: hasLock ? 4 : snapshot.packageManifest === null ? 1 : 2,
      evidence: readmeEvidence,
      collectedAt: at,
    },
    interface: { score: hasInterface ? 5 : 1, evidence: readmeEvidence, collectedAt: at },
    resource_fit: unknown('resource_fit', 'No resource benchmark was run.'),
    data_risk: unknown(
      'data_risk',
      'Actual egress depends on deployment and has not been observed.',
    ),
    overlap: {
      score: /agent|coding|runtime|repository/i.test(query.goal) ? 4 : 2,
      evidence: 'region:coding-primary',
      collectedAt: at,
    },
    adaptation_cost: { score: hasInterface ? 2 : 5, evidence: readmeEvidence, collectedAt: at },
    replica_cost: unknown(
      'replica_cost',
      'A bounded replica specification has not been estimated.',
    ),
  };
}

function matchDetails(query: DiscoveryQueryView, snapshot: RepositorySnapshot) {
  return [
    {
      requirement: query.goal,
      outcome: /RPC|SDK|CLI/.test(snapshot.readme)
        ? 'documented automation interface; adapter still required'
        : 'automation interface not established',
      evidence: snapshot.evidence[1] ?? snapshot.repoUrl,
    },
    {
      requirement: `license preference: ${query.license_preference.join(', ') || 'not specified'}`,
      outcome: snapshot.license ?? 'unknown',
      evidence: snapshot.evidence[2] ?? snapshot.repoUrl,
    },
    {
      requirement: `deployment: ${query.deployment}; resources: ${query.resource_limit}`,
      outcome: 'not benchmarked; sandbox verification required',
      evidence: snapshot.evidence[1] ?? snapshot.repoUrl,
    },
    {
      requirement: `exclusions: ${query.exclusions.join(', ') || 'none'}`,
      outcome: 'no automatic installation or execution was performed',
      evidence: `commit:${snapshot.revision}`,
    },
  ];
}

function isSearchHits(
  outcome: readonly ProjectSearchHit[] | ProjectSearchOutcome,
): outcome is readonly ProjectSearchHit[] {
  return Array.isArray(outcome);
}

function leadTokens(value: string): ReadonlySet<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 2),
  );
}

function tokens(value: string): ReadonlySet<string> {
  return new Set(value.toLowerCase().match(/[a-z][a-z0-9-]{3,}|[\p{Script=Han}]{2,}/gu) ?? []);
}
