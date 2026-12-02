/**
 * Vault contracts (WH-SPEC-001 §23.1, §23.2).
 *
 * The centre database stores metadata and a reference. Material lives with a `SecretProvider`,
 * and only two places ever see it: the provider itself and the executor at the moment of use.
 * Nothing in this file can be handed to a model.
 */

/** A provider that can store material and hand it back to the execution boundary. */
export interface SecretProvider {
  /** Stable identifier recorded in metadata, so a rotation can pick the right implementation. */
  readonly kind: string;

  /** Store a new secret. The reference is opaque; it never contains the material. */
  create(reference: string, material: string): Promise<void>;

  /** Read material **only** at the execution boundary (§23.2). */
  read(reference: string): Promise<string>;

  /** Replace the material behind an existing reference, keeping the reference stable. */
  rotate(reference: string, material: string): Promise<void>;

  /** Destroy the material. After this the reference resolves to nothing (§44.6 SC-05). */
  remove(reference: string): Promise<void>;

  healthCheck(): Promise<{ readonly ok: boolean; readonly detail?: string }>;
}

/** Everything the UI and the audit trail are allowed to know about a secret. */
export interface SecretMetadataView {
  readonly secret_id: string;
  readonly name: string;
  readonly provider_kind: string;
  readonly scopes: readonly string[];
  readonly created_at: string;
  readonly rotated_at: string | null;
  readonly expires_at: string | null;
  readonly revoked_at: string | null;
}

/** A grant's public shape: who may use which secret, for what, for how long. */
export interface SecretGrantView {
  readonly grant_id: string;
  readonly secret_id: string;
  readonly secret_name: string;
  readonly task_id: string;
  readonly capability: string;
  readonly target_service: string;
  readonly node_id: string | null;
  readonly max_uses: number;
  readonly used_count: number;
  readonly expires_at: string;
  readonly revoked_at: string | null;
}

/**
 * A resolved secret. Deliberately a distinct type from `SecretGrantView`, with a comment that
 * cannot be mistaken for ordinary data: it must not be serialised, logged, cached or returned
 * over HTTP.
 */
export interface ResolvedSecret {
  readonly grant: SecretGrantView;
  /** The material. Use it, then let it go out of scope. */
  readonly material: string;
  readonly secret_name: string;
}

/** Why a grant could not be consumed. Every one of these is a refusal, never a silent retry. */
export type GrantRefusal =
  | 'GRANT_NOT_FOUND'
  | 'GRANT_REVOKED'
  | 'GRANT_EXPIRED'
  | 'GRANT_EXHAUSTED'
  | 'GRANT_NOT_BOUND'
  | 'SECRET_REVOKED'
  | 'SECRET_UNAVAILABLE';
