/**
 * Public surface of @world-harness/knowledge.
 */

export {
  validateKnowledge,
  draftKnowledge,
  publishKnowledge,
  markNeedsReview,
  withdrawKnowledge,
  reviewDue,
  searchKnowledge,
  type KnowledgeStatus,
  type DraftKnowledgeInput,
  type KnowledgeRecord,
} from './knowledge.js';
