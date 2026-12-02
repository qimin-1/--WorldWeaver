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
  listArtifacts,
  getArtifact,
  type BlobStore,
  type StoreArtifactInput,
  type ArtifactRecord,
  type DownloadGrant,
  type ArtifactView,
} from './artifacts.js';
