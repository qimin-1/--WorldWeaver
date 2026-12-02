/**
 * Simulated providers (WH-SPEC-001 §35.9).
 *
 * The stage gate is explicit: **no real payment and no real production restart without the
 * user's authorisation**. So the providers here are simulations that say so on every receipt,
 * and the transport they would use in production is absent rather than stubbed — there is no
 * code path in this package that could reach a real account.
 *
 * They are still useful: they model the two hard properties the loop must handle — one-shot
 * idempotency and "the side effect happened but the answer was lost" — which is what makes the
 * approval → execute → verify path testable without a vendor sandbox.
 */

/** Every receipt carries `simulated: true`; a consumer that forgets is at least visibly wrong. */
export interface SimulatedReceipt {
  readonly simulated: true;
  readonly provider: string;
  readonly externalId: string;
  readonly at: string;
  readonly detail: Record<string, unknown>;
}

export type SimulationOutcome =
  | { readonly kind: 'succeeded'; readonly receipt: SimulatedReceipt }
  | { readonly kind: 'failed'; readonly code: string; readonly message: string }
  | {
      readonly kind: 'unknown';
      readonly reason: string;
      readonly externalId?: string;
    };
