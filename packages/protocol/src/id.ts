/**
 * Identifier generation (WH-SPEC-001 §6.1).
 *
 * The spec requires: every persistent object has a globally unique, non-reusable `id`;
 * default format is UUIDv7 or ULID (time-sortable); the repo must pick ONE format and use
 * it consistently. This module is that single source of truth.
 *
 * Choice: UUIDv7. Reference: RFC 9562 (UUID version 7 = 48-bit big-endian Unix ms
 * timestamp + version nibble + random bits). Rationale: time-sortable (cheap index
 * locality, no separate created_at ordering), 128-bit, no charset ambiguity, and
 * natively supported by PostgreSQL's `uuid` type if we ever need it.
 *
 * UUIDv7 layout (RFC 9562 §5.7):
 *   bits 0..47   unix_ts_ms (big endian)
 *   bits 48..51  version (0b0111 = 7)
 *   bits 52..63  rand_a (12 bits)
 *   bits 64..65  variant (0b10)
 *   bits 66..127 rand_b (62 bits)
 *
 * We use crypto.getRandomValues for randomness (no Math.random: not cryptographically
 * adequate for identifiers that appear in audit trails).
 */

const HEX: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

/**
 * Two independent monotonic high-water marks.
 *
 * They are separate because the two clocks serve different purposes and must not contaminate
 * each other:
 *
 *  - `defaultMs` tracks the process wall clock. Equal milliseconds bump rand_a, and a backwards
 *    wall clock throws — a silent time regression would otherwise reorder audit ids.
 *  - `injectedMs` tracks explicit timestamps supplied by callers (tests, replays). Equal stamps
 *    bump rand_a for deterministic ordering, but a NULL or earlier stamp never throws and never
 *    touches the default mark: a test generating an id "five minutes ago" must not make the next
 *    production id look like a backwards clock.
 *
 * Both are process-wide mutable state, so tests need a way to reset them — see
 * {@link resetIdMonotonicState}.
 */
let defaultMs = -1;
let defaultRandA = 0;
let injectedMs = -1;
let injectedRandA = 0;

/** Test/replay hook: forget both monotonic high-water marks. @internal */
export function resetIdMonotonicState(): void {
  defaultMs = -1;
  defaultRandA = 0;
  injectedMs = -1;
  injectedRandA = 0;
}

function randomBytes(n: number): Uint8Array {
  const buf = new Uint8Array(n);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

/**
 * Mint a UUIDv7 string. Time-sortable, collision-resistant, no external dependency.
 *
 * @param nowMs Optional clock injection for deterministic tests and replays.
 *
 * Monotonicity semantics — deliberately split, because the two cases have different needs:
 *
 *  - **Default clock (no argument)**: a process-wide high-water mark guarantees strictly
 *    increasing ids even inside one millisecond, and a backwards wall clock throws. This is
 *    the production path; a silent time regression would otherwise reorder audit ids.
 *  - **Injected clock (explicit argument)**: the caller is stating the time, so the guard is
 *    skipped entirely — no throw and no global state update. Tests and replays legitimately
 *    generate ids at simulated times (a lease acquired "five minutes ago"), and letting them
 *    poison the shared high-water mark would make unrelated code fail.
 */
export function newId(nowMs?: number): string {
  const injected = nowMs !== undefined;
  const ms = nowMs ?? Date.now();

  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new RangeError(`newId: invalid timestamp ${String(ms)}`);
  }

  const rand = randomBytes(10); // 80 bits of randomness, we need 12 + 62 = 74
  let randA = ((rand[0]! << 8) | rand[1]!) & 0x0fff;

  // Monotonic bump per clock. Equal timestamps bump rand_a so ids minted inside one millisecond
  // still order deterministically; only the default clock refuses a backwards jump.
  const previousMs = injected ? injectedMs : defaultMs;
  const previousRandA = injected ? injectedRandA : defaultRandA;

  if (ms === previousMs) {
    randA = (previousRandA + 1) & 0x0fff;
    if (randA === 0) {
      // rand_a wrapped; extremely unlikely, fall through with the random value
      randA = ((rand[0]! << 8) | rand[1]!) & 0x0fff;
    }
  } else if (!injected && ms < previousMs) {
    throw new RangeError(
      `newId: clock went backwards (${ms} < ${previousMs}); ids must be monotonic`,
    );
  }

  if (injected) {
    // Only advance the injected mark; a simulated earlier time is legitimate and must not
    // affect the production clock's ordering guarantees.
    if (ms >= injectedMs) {
      injectedMs = ms;
      injectedRandA = randA;
    }
  } else {
    defaultMs = ms;
    defaultRandA = randA;
  }

  // timestamp: 48-bit big endian
  const tsHi = Math.floor(ms / 0x10000) & 0xffffffff;
  const tsLo = ms & 0xffff;

  const b = new Uint8Array(16);
  b[0] = (tsHi >>> 24) & 0xff;
  b[1] = (tsHi >>> 16) & 0xff;
  b[2] = (tsHi >>> 8) & 0xff;
  b[3] = tsHi & 0xff;
  b[4] = (tsLo >>> 8) & 0xff;
  b[5] = tsLo & 0xff;
  // version 7
  b[6] = 0x70 | ((randA >>> 8) & 0x0f);
  b[7] = randA & 0xff;
  // variant 0b10
  b[8] = 0x80 | (rand[2]! & 0x3f);
  b[9] = rand[3]!;
  b[10] = rand[4]!;
  b[11] = rand[5]!;
  b[12] = rand[6]!;
  b[13] = rand[7]!;
  b[14] = rand[8]!;
  b[15] = rand[9]!;

  return (
    HEX[b[0]!]! +
    HEX[b[1]!]! +
    HEX[b[2]!]! +
    HEX[b[3]!]! +
    '-' +
    HEX[b[4]!]! +
    HEX[b[5]!]! +
    '-' +
    HEX[b[6]!]! +
    HEX[b[7]!]! +
    '-' +
    HEX[b[8]!]! +
    HEX[b[9]!]! +
    '-' +
    HEX[b[10]!]! +
    HEX[b[11]!]! +
    HEX[b[12]!]! +
    HEX[b[13]!]! +
    HEX[b[14]!]! +
    HEX[b[15]!]!
  );
}

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** True when `value` is a well-formed UUIDv7 as produced by {@link newId}. */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V7_RE.test(value);
}

/** Extract the embedded creation timestamp (ms since epoch). Throws on malformed input. */
export function idTimestamp(id: string): number {
  if (!isId(id)) throw new TypeError(`idTimestamp: not a UUIDv7: ${id}`);
  const hex = id.replace(/-/g, '').slice(0, 12);
  return Number.parseInt(hex, 16);
}

/**
 * Stable, human-readable slug (§6.1): must be non-sensitive and never used for
 * internal references. Pattern from the spec, e.g. `region.server.prod-01`.
 */
const SLUG_RE = /^[a-z0-9][a-z0-9.-]*$/;

export function isSlug(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 128 && SLUG_RE.test(value)
  );
}

export function assertSlug(value: unknown, label = 'slug'): string {
  if (!isSlug(value)) {
    throw new TypeError(`${label}: must match ${SLUG_RE.source}, got ${JSON.stringify(value)}`);
  }
  return value;
}
