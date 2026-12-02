/**
 * Project discovery scoring (§22.3, §49.14).
 *
 * A recommendation is only as good as its evidence, so a dimension without a citation is a
 * validation error, not a zero. The weights are published here rather than buried in a prompt:
 * the same candidate and the same evidence always produce the same score, and the UI can show
 * *why* a project ranked where it did.
 *
 * Seven dimensions, weights summing to 100. `data_risk` and `overlap` are inverted — more risk and
 * more duplication mean a lower score.
 */

export const DISCOVERY_DIMENSIONS = {
  goal_fit: { weight: 25, direction: 'higher', label: 'fit with existing goals' },
  maintenance: { weight: 20, direction: 'higher', label: 'maintenance activity' },
  license: { weight: 15, direction: 'higher', label: 'license clarity' },
  interface: { weight: 15, direction: 'higher', label: 'API / CLI availability' },
  resource_fit: { weight: 10, direction: 'higher', label: 'resource footprint' },
  data_risk: { weight: 10, direction: 'lower', label: 'data egress risk' },
  overlap: { weight: 5, direction: 'lower', label: 'overlap with existing regions' },
} as const;

export type DimensionKey = keyof typeof DISCOVERY_DIMENSIONS;

export interface DimensionAssessment {
  /** 0..5, where 5 is best *after* the direction is applied (see `scoreCandidate`). */
  readonly score: number;
  /** Why. Must be a URL or a commit reference — a claim without a citation is not evidence. */
  readonly evidence: string;
}

export interface DimensionContribution {
  readonly key: DimensionKey;
  readonly label: string;
  readonly score: number;
  /** Points contributed to the 0..100 total. */
  readonly points: number;
  readonly evidence: string;
}

export interface CandidateScore {
  readonly score: number;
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

const EVIDENCE_HINT = /^(https?:\/\/|commit:|tag:|license:|issue:)/i;

/**
 * Score a candidate.
 *
 * Every dimension must be present with an integer score in 0..5 and a citation. A missing
 * dimension throws instead of being treated as zero: "we did not check" and "we checked and it is
 * bad" are different findings, and only one of them belongs in a recommendation.
 */
export function scoreCandidate(
  assessments: Partial<Record<DimensionKey, DimensionAssessment>>,
): CandidateScore {
  const breakdown: DimensionContribution[] = [];
  let points = 0;

  for (const key of Object.keys(DISCOVERY_DIMENSIONS) as DimensionKey[]) {
    const definition = DISCOVERY_DIMENSIONS[key];
    const assessment = assessments[key];

    if (assessment === undefined) {
      throw new ScoringError(key, `dimension "${key}" was not assessed`);
    }
    if (!Number.isInteger(assessment.score) || assessment.score < 0 || assessment.score > 5) {
      throw new ScoringError(key, `dimension "${key}" must be an integer 0..5`);
    }
    if (!EVIDENCE_HINT.test(assessment.evidence.trim())) {
      throw new ScoringError(
        key,
        `dimension "${key}" needs a citation (url, commit:, tag:, license: or issue:)`,
      );
    }

    // Direction is applied here, once: an inverted dimension stores its raw score and this is the
    // only place that flips it, so a caller cannot define "risk 5" as good in one place and bad in
    // another.
    const effective = definition.direction === 'lower' ? 5 - assessment.score : assessment.score;
    const contribution = (effective / 5) * definition.weight;
    points += contribution;

    breakdown.push({
      key,
      label: definition.label,
      score: assessment.score,
      points: Math.round(contribution * 10) / 10,
      evidence: assessment.evidence,
    });
  }

  return { score: Math.round(points), breakdown };
}

/** Average of the dimension points, for a quick "is anything obviously off" read. */
export function weakestDimension(score: CandidateScore): DimensionContribution | null {
  if (score.breakdown.length === 0) return null;
  return score.breakdown.reduce((worst, item) =>
    item.points / DISCOVERY_DIMENSIONS[item.key].weight <
    worst.points / DISCOVERY_DIMENSIONS[worst.key].weight
      ? item
      : worst,
  );
}
