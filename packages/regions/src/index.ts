/**
 * Public surface of @world-harness/regions.
 */

export {
  DEFAULT_CAPACITY,
  enterRegion,
  assertSessionUsable,
  revokeSession,
  closeSession,
  expireElapsedSessions,
  sessionsInRegion,
  suspendSessionsForTask,
  type RegionCapacity,
  type PresencePurpose,
  type EnterRegionInput,
  type PresenceSession,
} from './presence.js';

export { beginDrain, cancelDrain, completeDrain, drainStatus, type DrainReport } from './drain.js';
