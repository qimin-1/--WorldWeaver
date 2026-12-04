/**
 * Unified error model (WH-SPEC-001 §6.5).
 *
 * Every API / tool / node / region error uses the same structure so callers (including
 * the model) can branch on `code`, not on prose. `safe_to_expose` gates whether the
 * message may reach an untrusted consumer; internal detail never rides on it.
 */

export const ERROR_CODES = [
  // auth & permission
  'AUTHENTICATION_FAILED',
  'PERMISSION_DENIED',
  // region & capacity
  'REGION_NOT_ACTIVE',
  'REGION_CAPACITY_FULL',
  'PRESENCE_SESSION_EXPIRED',
  // concurrency
  'TOOL_LEASE_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'VERSION_CONFLICT',
  // state freshness & validation
  'STALE_OBSERVATION',
  'VALIDATION_FAILED',
  'PROVIDER_UNHEALTHY',
  'PROVIDER_TIMEOUT',
  'MODEL_RATE_LIMITED',
  // budget & approval
  'BUDGET_EXCEEDED',
  'APPROVAL_REQUIRED',
  'APPROVAL_STALE',
  'APPROVAL_MISSING',
  // node
  'NODE_OFFLINE',
  'NODE_REVOKED',
  // execution outcome
  'EXECUTION_TIMEOUT',
  'RESULT_UNKNOWN',
  'ARTIFACT_MISSING',
  'VERIFICATION_FAILED',
  'VERSION_INCOMPATIBLE',
  'CONTRACT_MISMATCH',
  'PROJECTION_BEHIND',
  'SECRET_GRANT_EXPIRED',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorDetail {
  readonly [key: string]: unknown;
}

export interface ProtocolErrorPayload {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly retry_after_ms?: number;
  readonly details?: ErrorDetail;
  readonly trace_id?: string;
  readonly safe_to_expose: boolean;
}

export interface ErrorEnvelope {
  readonly error: ProtocolErrorPayload;
}

/**
 * Retry policy per code (§42). This is the single table the whole system consults so
 * "should I retry?" is never re-derived ad hoc. `reconcile_first` is deliberately
 * distinct from both retry and fail: an external side effect may already have happened.
 */
export type RetryPolicy =
  | { readonly kind: 'no_retry' }
  | { readonly kind: 'retry'; readonly baseDelayMs: number; readonly maxAttempts: number }
  | { readonly kind: 'queue' }
  | { readonly kind: 'reconcile_first' };

export const RETRY_POLICY: Readonly<Record<ErrorCode, RetryPolicy>> = {
  AUTHENTICATION_FAILED: { kind: 'no_retry' },
  PERMISSION_DENIED: { kind: 'no_retry' },
  REGION_NOT_ACTIVE: { kind: 'no_retry' },
  REGION_CAPACITY_FULL: { kind: 'queue' },
  PRESENCE_SESSION_EXPIRED: { kind: 'no_retry' },
  TOOL_LEASE_CONFLICT: { kind: 'queue' },
  IDEMPOTENCY_CONFLICT: { kind: 'no_retry' },
  VERSION_CONFLICT: { kind: 'no_retry' },
  STALE_OBSERVATION: { kind: 'no_retry' },
  VALIDATION_FAILED: { kind: 'no_retry' },
  PROVIDER_UNHEALTHY: { kind: 'retry', baseDelayMs: 2_000, maxAttempts: 3 },
  // A timeout is not automatically retryable: for a write the side effect may have happened,
  // so the caller reconciles first (§42 "视副作用").
  PROVIDER_TIMEOUT: { kind: 'reconcile_first' },
  MODEL_RATE_LIMITED: { kind: 'retry', baseDelayMs: 1_000, maxAttempts: 5 },
  BUDGET_EXCEEDED: { kind: 'no_retry' },
  APPROVAL_REQUIRED: { kind: 'no_retry' },
  APPROVAL_STALE: { kind: 'no_retry' },
  APPROVAL_MISSING: { kind: 'no_retry' },
  NODE_OFFLINE: { kind: 'retry', baseDelayMs: 5_000, maxAttempts: 3 },
  NODE_REVOKED: { kind: 'no_retry' },
  EXECUTION_TIMEOUT: { kind: 'reconcile_first' },
  RESULT_UNKNOWN: { kind: 'reconcile_first' },
  ARTIFACT_MISSING: { kind: 'no_retry' },
  VERIFICATION_FAILED: { kind: 'no_retry' },
  VERSION_INCOMPATIBLE: { kind: 'no_retry' },
  CONTRACT_MISMATCH: { kind: 'no_retry' },
  PROJECTION_BEHIND: { kind: 'retry', baseDelayMs: 500, maxAttempts: 10 },
  SECRET_GRANT_EXPIRED: { kind: 'no_retry' },
  INTERNAL: { kind: 'no_retry' },
};

export function retryPolicyFor(code: ErrorCode): RetryPolicy {
  return RETRY_POLICY[code];
}

/**
 * Whether the system will attempt the request again (possibly after waiting in a queue).
 *
 * Mapping follows §42 literally:
 *   no_retry         → 否   → false
 *   retry            → 是   → true
 *   queue            → 是，排队 → true  (the caller is told "wait, position N")
 *   reconcile_first  → 不直接重试 → false (the side effect may already have happened;
 *                                          the caller must query real state first)
 */
export function isRetryable(code: ErrorCode): boolean {
  const kind = retryPolicyFor(code).kind;
  return kind === 'retry' || kind === 'queue';
}

/** Domain-level failure that always serialises to the standard envelope. */
export class ProtocolError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly details: ErrorDetail | undefined;
  readonly traceId: string | undefined;
  readonly safeToExpose: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      retryAfterMs?: number | undefined;
      details?: ErrorDetail | undefined;
      traceId?: string | undefined;
      safeToExpose?: boolean | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProtocolError';
    this.code = code;
    this.retryable = isRetryable(code);
    this.retryAfterMs = options.retryAfterMs;
    this.details = options.details;
    this.traceId = options.traceId;
    this.safeToExpose = options.safeToExpose ?? true;
  }

  toPayload(): ProtocolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterMs === undefined ? {} : { retry_after_ms: this.retryAfterMs }),
      ...(this.details === undefined ? {} : { details: this.details }),
      ...(this.traceId === undefined ? {} : { trace_id: this.traceId }),
      safe_to_expose: this.safeToExpose,
    };
  }

  toEnvelope(): ErrorEnvelope {
    return { error: this.toPayload() };
  }
}

/**
 * Hidden tool / out-of-scope resource access (§4.2, test vectors P-01/P-05).
 * Always the same shape so the model cannot distinguish "does not exist" from
 * "you may not use it" — that distinction is itself a data leak.
 */
export function denied(reason: string, details?: ErrorDetail | undefined): ProtocolError {
  return new ProtocolError('PERMISSION_DENIED', reason, { details });
}

/** Normalise anything thrown into the standard envelope (§6.5). */
export function toErrorEnvelope(err: unknown, traceId?: string): ErrorEnvelope {
  if (err instanceof ProtocolError) {
    const payload = err.toPayload();
    return { error: traceId === undefined ? payload : { ...payload, trace_id: traceId } };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    error: {
      code: 'INTERNAL',
      message,
      retryable: false,
      ...(traceId === undefined ? {} : { trace_id: traceId }),
      safe_to_expose: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Correlation identifiers (§6.1) — kept here because they travel with the error.
// ---------------------------------------------------------------------------

export interface CorrelationIds {
  trace_id?: string;
  correlation_id?: string;
  causation_id?: string;
  task_id?: string;
  attempt_id?: string;
  session_id?: string;
  idempotency_key?: string;
  request_id?: string;
}

/** Copy only the defined correlation fields (exactOptionalPropertyTypes-friendly). */
export function pickCorrelation(ids: {
  readonly [K in keyof CorrelationIds]: CorrelationIds[K] | undefined;
}): CorrelationIds {
  const out: CorrelationIds = {};
  if (ids.trace_id !== undefined) out.trace_id = ids.trace_id;
  if (ids.correlation_id !== undefined) out.correlation_id = ids.correlation_id;
  if (ids.causation_id !== undefined) out.causation_id = ids.causation_id;
  if (ids.task_id !== undefined) out.task_id = ids.task_id;
  if (ids.attempt_id !== undefined) out.attempt_id = ids.attempt_id;
  if (ids.session_id !== undefined) out.session_id = ids.session_id;
  if (ids.idempotency_key !== undefined) out.idempotency_key = ids.idempotency_key;
  if (ids.request_id !== undefined) out.request_id = ids.request_id;
  return out;
}
