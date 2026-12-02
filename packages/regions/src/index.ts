/**
 * Public surface of @world-harness/regions.
 */

export {
  DEFAULT_CAPACITY,
  capacityForRegion,
  enterRegion,
  assertSessionUsable,
  revokeSession,
  closeSession,
  expireElapsedSessions,
  sessionsInRegion,
  suspendAllSessions,
  suspendSessionsForTask,
  type RegionCapacity,
  type PresencePurpose,
  type EnterRegionInput,
  type PresenceSession,
} from './presence.js';

export { beginDrain, cancelDrain, completeDrain, drainStatus, type DrainReport } from './drain.js';

export {
  MIGRATION_STAGES,
  MIGRATION_TERMINAL_STAGES,
  MIGRATION_FAILURE_STAGES,
  canAdvance,
  requestMigration,
  advanceMigration,
  listMigrations,
  getMigration,
  type MigrationStage,
  type MigrationPlan,
  type MigrationView,
  type RequestMigrationInput,
} from './migration.js';

export {
  REGION_TEMPLATES,
  validateRegionTemplates,
  findRegionTemplate,
  type RegionTemplate,
} from './templates.js';
