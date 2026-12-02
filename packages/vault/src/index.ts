/**
 * Public surface of @world-harness/vault (§23).
 *
 * Note what is absent: there is no function here that returns material to a caller other than
 * `consumeGrant`, and that one requires a live, bound, unexpired grant.
 */

export {
  EncryptedFileSecretProvider,
  VaultConfigurationError,
  type EncryptedFileOptions,
} from './encrypted-file-provider.js';
export { InMemorySecretProvider } from './memory-provider.js';
export {
  createSecret,
  rotateSecret,
  revokeSecret,
  listSecrets,
  findUsableSecret,
  type CreateSecretInput,
  type RotateSecretInput,
  type SecretDeps,
} from './registry.js';
export {
  GrantRefusedError,
  consumeGrant,
  grantsForTask,
  issueGrant,
  revokeGrant,
  revokeGrantsForTask,
  type ConsumeGrantInput,
  type IssueGrantInput,
} from './grants.js';
export { assertNoMaterial, findMaterialLeak, maskSecret } from './redaction.js';
export { appendVaultEvent, VAULT_EVENTS, type VaultEventData } from './events.js';
export type {
  GrantRefusal,
  ResolvedSecret,
  SecretGrantView,
  SecretMetadataView,
  SecretProvider,
} from './types.js';
