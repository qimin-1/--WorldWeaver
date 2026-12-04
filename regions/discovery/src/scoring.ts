/**
 * Project discovery scoring (§22.3, §49.14).
 * Unknown is first-class: its weight is excluded and disclosed through coverage, never a midpoint.
 */
export const DISCOVERY_DIMENSIONS = {
  goal_fit: { weight: 20, direction: 'higher', label: 'fit with existing goals' },
  maintenance: { weight: 10, direction: 'higher', label: 'maintenance activity' },
  release: { weight: 5, direction: 'higher', label: 'release and commit evidence' },
  community: { weight: 5, direction: 'higher', label: 'real community signals' },
  license: { weight: 10, direction: 'higher', label: 'license clarity' },
  security: { weight: 10, direction: 'higher', label: 'security evidence' },
  dependency: { weight: 5, direction: 'higher', label: 'dependency and install reproducibility' },
  interface: { weight: 10, direction: 'higher', label: 'API / CLI availability' },
  resource_fit: { weight: 5, direction: 'higher', label: 'resource footprint' },
  data_risk: { weight: 10, direction: 'lower', label: 'data egress risk' },
  overlap: { weight: 5, direction: 'lower', label: 'overlap with existing regions' },
  adaptation_cost: { weight: 3, direction: 'lower', label: 'adapter effort' },
  replica_cost: { weight: 2, direction: 'lower', label: 'replica effort' },
} as const;

export type DimensionKey = keyof typeof DISCOVERY_DIMENSIONS;
export interface DimensionAssessment {
  readonly score: number | null;
  readonly evidence: string;
  readonly collectedAt: string;
  readonly status?: 'assessed' | 'unknown';
  readonly detail?: string;
}
export interface DimensionContribution {
  readonly key: DimensionKey;
  readonly label: string;
  readonly score: number | null;
  readonly points: number | null;
  readonly evidence: string;
  readonly collectedAt: string;
  readonly status: 'assessed' | 'unknown';
  readonly detail: string | null;
}
export interface CandidateScore {
  /** Renormalised over assessed weights only. Coverage is the assessed weight out of 100. */
  readonly score: number;
  readonly coverage: number;
  readonly assessedWeight: number;
  readonly breakdown: readonly DimensionContribution[];
}
export class ScoringError extends Error {
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(message);
    this.name = 'ScoringError';
  }
}
const EVIDENCE_HINT = /^(https?:\/\/|commit:|tag:|license:|issue:|region:|query:)/i;

export function scoreCandidate(
  assessments: Partial<Record<DimensionKey, DimensionAssessment>>,
): CandidateScore {
  const breakdown: DimensionContribution[] = [];
  let points = 0;
  let assessedWeight = 0;
  for (const key of Object.keys(DISCOVERY_DIMENSIONS) as DimensionKey[]) {
    const definition = DISCOVERY_DIMENSIONS[key];
    const assessment = assessments[key];
    if (assessment === undefined)
      throw new ScoringError(key, `dimension "${key}" was not assessed`);
    if (!EVIDENCE_HINT.test(assessment.evidence.trim())) {
      throw new ScoringError(key, `dimension "${key}" needs a citation with a real source`);
    }
    if (!Number.isFinite(Date.parse(assessment.collectedAt))) {
      throw new ScoringError(key, `dimension "${key}" needs a collection timestamp`);
    }
    const status = assessment.status ?? 'assessed';
    if (status === 'unknown') {
      if (assessment.score !== null) {
        throw new ScoringError(key, `unknown dimension "${key}" must have a null score`);
      }
      breakdown.push({
        key,
        label: definition.label,
        score: null,
        points: null,
        evidence: assessment.evidence,
        collectedAt: assessment.collectedAt,
        status,
        detail: assessment.detail ?? 'not established by the collected evidence',
      });
      continue;
    }
    if (
      !Number.isInteger(assessment.score) ||
      assessment.score === null ||
      assessment.score < 0 ||
      assessment.score > 5
    ) {
      throw new ScoringError(key, `dimension "${key}" must be an integer 0..5 or unknown`);
    }
    const score = assessment.score;
    const effective = definition.direction === 'lower' ? 5 - score : score;
    const contribution = (effective / 5) * definition.weight;
    points += contribution;
    assessedWeight += definition.weight;
    breakdown.push({
      key,
      label: definition.label,
      score,
      points: Math.round(contribution * 10) / 10,
      evidence: assessment.evidence,
      collectedAt: assessment.collectedAt,
      status,
      detail: assessment.detail ?? null,
    });
  }
  if (assessedWeight === 0) throw new ScoringError('score', 'all dimensions are unknown');
  return {
    score: Math.round((points / assessedWeight) * 100),
    coverage: assessedWeight,
    assessedWeight,
    breakdown,
  };
}

export function weakestDimension(score: CandidateScore): DimensionContribution | null {
  const assessed = score.breakdown.filter(
    (item) => item.status === 'assessed' && item.points !== null,
  );
  if (assessed.length === 0) return null;
  return assessed.reduce((worst, item) =>
    item.points! / DISCOVERY_DIMENSIONS[item.key].weight <
    worst.points! / DISCOVERY_DIMENSIONS[worst.key].weight
      ? item
      : worst,
  );
}
