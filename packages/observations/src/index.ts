/**
 * Public surface of @world-harness/observations.
 */

export {
  dedupeKeyFor,
  recordObservation,
  updateTwin,
  readTwin,
  recentObservations,
  recordCandidate,
  convertCandidate,
  type ObservationInput,
  type IntakeResult,
  type TwinUpdateInput,
  type TwinState,
  type CandidateInput,
} from './perception.js';
