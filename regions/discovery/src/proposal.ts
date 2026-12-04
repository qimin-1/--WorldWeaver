/**
 * Project proposals (§22.3, §49.14).
 *
 * Two boundaries are structural rather than advisory:
 *
 *  1. **No install permission.** The discovery region's capability list is closed and contains
 *     only reads and proposal writes. There is no function in this package that deploys anything,
 *     and `assertDiscoveryCapability` refuses anything outside the list.
 *  2. **A news article is not project evidence.** A candidate may be *raised* by a news item, but
 *     the proposal's evidence must cite the repository (commits, releases, license files). This
 *     stops promotional coverage from becoming a quality signal.
 *
 * Approval does not install either: it produces a handoff descriptor for the region-creator
 * (§22.2), which has its own approval and sandbox stages.
 */

import { and, desc, eq } from 'drizzle-orm';

import { ProtocolError, newId } from '@world-harness/protocol';
import { tables, type Db, type Tx } from '@world-harness/events';

import {
  DISCOVERY_DIMENSIONS,
  scoreCandidate,
  type CandidateScore,
  type DimensionAssessment,
  type DimensionKey,
} from './scoring.js';

/** The closed capability set of the discovery region (§49.14). */
export const DISCOVERY_CAPABILITIES = [
  'public.repo.read.v1',
  'public.docs.read.v1',
  'proposal.write.v1',
] as const;

export type DiscoveryCapability = (typeof DISCOVERY_CAPABILITIES)[number];

export function assertDiscoveryCapability(
  capability: string,
): asserts capability is DiscoveryCapability {
  if (!(DISCOVERY_CAPABILITIES as readonly string[]).includes(capability)) {
    throw new ProtocolError(
      'PERMISSION_DENIED',
      'the discovery region may not use this capability',
      {
        details: { capability, allowed: DISCOVERY_CAPABILITIES },
      },
    );
  }
}

export interface ProposalInput {
  readonly tenantId: string;
  readonly queryId?: string;
  readonly requirementVersion?: string;
  readonly weightVersion?: string;
  readonly name: string;
  readonly repoUrl: string;
  readonly version?: string;
  readonly license?: string;
  readonly summary: string;
  readonly dimensions: Partial<Record<DimensionKey, DimensionAssessment>>;
  readonly risks?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly effortEstimate?: string;
  readonly alternatives?: readonly { readonly name: string; readonly repoUrl: string }[];
  readonly unknowns?: readonly string[];
  readonly matchDetails?: readonly {
    readonly requirement: string;
    readonly outcome: string;
    readonly evidence: string;
  }[];
  readonly recommendation?: 'direct' | 'needs_adapter' | 'partial' | 'replica';
  readonly replicaRecommendation?: string;
  /** Where the candidate came from. A news item may raise it; it cannot be the evidence. */
  readonly raisedBy?: { readonly kind: 'news' | 'user' | 'agent'; readonly ref: string };
}

/** Repository addresses we can actually read. Anything else is a claim, not a link. */
const REPO_URL =
  /^https:\/\/(github\.com|gitlab\.com|codeberg\.org|gitee\.com)\/[\w.-]+\/[\w.-]+\/?$/;

export function validateRepoUrl(repoUrl: string): void {
  if (!REPO_URL.test(repoUrl.trim())) {
    throw new ProtocolError('VALIDATION_FAILED', 'repo_url must be a real repository address', {
      details: { repo_url: repoUrl },
    });
  }
}

const NEWS_HOST_HINT = /news|blog|medium\.com|weibo|twitter|x\.com\/i\/status/i;

function assertEvidenceIsNotNews(evidence: string): void {
  if (NEWS_HOST_HINT.test(evidence)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'news coverage cannot be evidence of project quality (§22.4)',
      { details: { evidence } },
    );
  }
}

export interface ProposalView {
  readonly proposal_id: string;
  readonly query_id: string | null;
  readonly requirement_version: string;
  readonly weight_version: string;
  readonly name: string;
  readonly repo_url: string;
  readonly version: string | null;
  readonly license: string | null;
  readonly summary: string;
  readonly score: number;
  readonly coverage: number;
  readonly breakdown: CandidateScore['breakdown'];
  readonly risks: readonly string[];
  readonly capabilities: readonly string[];
  readonly effort_estimate: string | null;
  readonly alternatives: readonly { name: string; repoUrl: string }[];
  readonly unknowns: readonly string[];
  readonly match_details: readonly { requirement: string; outcome: string; evidence: string }[];
  readonly recommendation: string;
  readonly replica_recommendation: string | null;
  readonly status: string;
  readonly created_at: string;
}

export async function createProposal(tx: Tx, input: ProposalInput): Promise<ProposalView> {
  validateRepoUrl(input.repoUrl);
  if (input.summary.trim().length < 20) {
    throw new ProtocolError('VALIDATION_FAILED', 'a summary must say what the project does');
  }

  const scored = scoreCandidate(input.dimensions);
  for (const item of scored.breakdown) assertEvidenceIsNotNews(item.evidence);

  const [row] = await tx
    .insert(tables.projectProposals)
    .values({
      id: newId(),
      tenantId: input.tenantId,
      queryId: input.queryId ?? null,
      requirementVersion: input.requirementVersion ?? 'manual-v1',
      weightVersion: input.weightVersion ?? 'discovery-v2',
      name: input.name,
      repoUrl: input.repoUrl.trim(),
      version: input.version ?? null,
      license: input.license ?? null,
      summary: input.summary,
      score: scored.score,
      dimensions: scored.breakdown,
      evidence: scored.breakdown.map((item) => ({
        dimension: item.key,
        evidence: item.evidence,
        collected_at: item.collectedAt,
        status: item.status,
      })),
      risks: [...(input.risks ?? [])],
      capabilities: [...(input.capabilities ?? [])],
      effortEstimate: input.effortEstimate ?? null,
      alternatives: [...(input.alternatives ?? [])],
      unknowns: [...(input.unknowns ?? [])],
      matchDetails: [...(input.matchDetails ?? [])],
      recommendation: input.recommendation ?? 'needs_adapter',
      replicaRecommendation: input.replicaRecommendation ?? null,
      status: 'proposed',
    })
    .returning();

  if (row === undefined) throw new Error('proposal insert returned no row');
  return toView(row);
}

export async function listProposals(db: Db, tenantId: string): Promise<readonly ProposalView[]> {
  const rows = await db
    .select()
    .from(tables.projectProposals)
    .where(eq(tables.projectProposals.tenantId, tenantId))
    .orderBy(desc(tables.projectProposals.score), desc(tables.projectProposals.createdAt));
  return rows.map(toView);
}

export interface ApprovalHandoff {
  readonly kind: 'region_creation_request';
  readonly proposal_id: string;
  readonly repo_url: string;
  readonly capabilities: readonly string[];
  readonly effort_estimate: string | null;
}

/**
 * Approve a proposal.
 *
 * The result is a handoff for the region-creator, not an installation. Nothing in this package
 * can deploy; the creator runs its own blueprint → sandbox → approval pipeline (§22.2).
 */
export async function approveProposal(
  tx: Tx,
  input: { tenantId: string; proposalId: string; approvedBy: string },
): Promise<ApprovalHandoff> {
  const [row] = await tx
    .select()
    .from(tables.projectProposals)
    .where(
      and(
        eq(tables.projectProposals.id, input.proposalId),
        eq(tables.projectProposals.tenantId, input.tenantId),
      ),
    )
    .for('update');

  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'no such project proposal');
  }
  if (row.status !== 'proposed') {
    throw new ProtocolError('VALIDATION_FAILED', `proposal is ${row.status}`);
  }

  await tx
    .update(tables.projectProposals)
    .set({ status: 'approved', updatedAt: new Date() })
    .where(eq(tables.projectProposals.id, row.id));

  return {
    kind: 'region_creation_request',
    proposal_id: row.id,
    repo_url: row.repoUrl,
    capabilities: Array.isArray(row.capabilities) ? (row.capabilities as string[]) : [],
    effort_estimate: row.effortEstimate,
  };
}

export async function rejectProposal(
  tx: Tx,
  input: { tenantId: string; proposalId: string },
): Promise<void> {
  await tx
    .update(tables.projectProposals)
    .set({ status: 'rejected', updatedAt: new Date() })
    .where(
      and(
        eq(tables.projectProposals.id, input.proposalId),
        eq(tables.projectProposals.tenantId, input.tenantId),
        eq(tables.projectProposals.status, 'proposed'),
      ),
    );
}

function toView(row: typeof tables.projectProposals.$inferSelect): ProposalView {
  const breakdown = row.dimensions as CandidateScore['breakdown'];
  const coverage = breakdown.reduce(
    (total, item) =>
      total + (item.status === 'unknown' ? 0 : DISCOVERY_DIMENSIONS[item.key].weight),
    0,
  );
  return {
    proposal_id: row.id,
    query_id: row.queryId,
    requirement_version: row.requirementVersion,
    weight_version: row.weightVersion,
    name: row.name,
    repo_url: row.repoUrl,
    version: row.version,
    license: row.license,
    summary: row.summary,
    score: row.score,
    coverage,
    breakdown,
    risks: Array.isArray(row.risks) ? (row.risks as string[]) : [],
    capabilities: Array.isArray(row.capabilities) ? (row.capabilities as string[]) : [],
    effort_estimate: row.effortEstimate,
    alternatives: Array.isArray(row.alternatives)
      ? (row.alternatives as { name: string; repoUrl: string }[])
      : [],
    unknowns: Array.isArray(row.unknowns) ? (row.unknowns as string[]) : [],
    match_details: Array.isArray(row.matchDetails)
      ? (row.matchDetails as ProposalView['match_details'])
      : [],
    recommendation: row.recommendation,
    replica_recommendation: row.replicaRecommendation,
    status: row.status,
    created_at: row.createdAt.toISOString(),
  };
}
