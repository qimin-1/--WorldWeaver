/**
 * Public surface of @world-harness/artifacts.
 */

export {
  FilesystemBlobStore,
  storeArtifact,
  readArtifact,
  sha256Hex,
  issueDownloadGrant,
  redeemDownloadGrant,
  revokeDownloadGrant,
  revokeDownloadGrantsForArtifact,
  resetDownloadGrants,
  type BlobStore,
  type StoreArtifactInput,
  type ArtifactRecord,
  type DownloadGrant,
} from './artifacts.js';
