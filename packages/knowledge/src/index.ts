/**
 * Public surface of @world-harness/knowledge.
 */

export {
  validateKnowledge,
  draftKnowledge,
  publishKnowledge,
  markNeedsReview,
  withdrawKnowledge,
  expireKnowledge,
  reviewDue,
  searchKnowledge,
  listKnowledge,
  getKnowledge,
  type KnowledgeStatus,
  type DraftKnowledgeInput,
  type KnowledgeRecord,
  type KnowledgeView,
} from './knowledge.js';
