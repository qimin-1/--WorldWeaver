/**
 * The sandbox adapter port (WH-SPEC-001 §22.2, §49.16).
 *
 * Lives here, next to the capability contracts, because it is the same idea one level up: a region
 * adapter receives a capability name and typed parameters and must answer with a declared outcome.
 * The creator's sandbox consumes it; domain regions implement it; neither has to depend on the
 * other.
 *
 * `parameters` carries the sandbox's fault switches (`__fault: 'throw' | 'timeout'`). A production
 * call never sets them; the sandbox does, to prove the adapter maps faults instead of leaking
 * exceptions.
 */

export type SandboxOutcome =
  | { readonly kind: 'ok'; readonly detail?: string }
  | { readonly kind: 'failed'; readonly detail: string }
  | { readonly kind: 'unknown'; readonly detail: string };

export interface SandboxAdapter {
  /** Matches the first segment of every capability the adapter implements (`quant.*` → `quant`). */
  readonly name: string;
  invoke(input: {
    readonly capability: string;
    readonly parameters: Record<string, unknown>;
  }): Promise<SandboxOutcome>;
  /** Resources created since the run started (temporaries, fixtures, workspace files). */
  created(): readonly string[];
  /** Release everything created; returns how many were released. */
  releaseAll(): Promise<number>;
}
