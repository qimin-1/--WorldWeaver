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
  listObservations,
  listCandidates,
  type ObservationInput,
  type IntakeResult,
  type TwinUpdateInput,
  type TwinState,
  type CandidateInput,
  type ObservationView,
  type CandidateView,
} from './perception.js';
