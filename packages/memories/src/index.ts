/**
 * Public surface of @world-harness/memories.
 */

export {
  MEMORY_SCOPES,
  MEMORY_KINDS,
  looksLikeAuthorisation,
  assertNotAuthorisation,
  proposeMemory,
  canWriteScope,
  supersedeMemory,
  recallMemories,
  recallConditions,
  deleteMemory,
  expiringMemories,
  listMemories,
  type MemoryScope,
  type MemoryKind,
  type ProposeMemoryInput,
  type MemoryRecord,
  type ReadGrant,
  type RetrievalQuery,
  type RetrievedMemory,
  type MemoryListView,
} from './memory.js';

export {
  InMemoryMemoryIndex,
  indexMemory,
  rebuildMemoryIndex,
  deleteMemoryWithIndex,
  searchMemories,
  type MemoryIndex,
  type IndexDoc,
  type IndexHit,
  type IndexResult,
  type RebuildResult,
  type DeleteWithIndexResult,
  type SearchOutcome,
} from './index-store.js';
