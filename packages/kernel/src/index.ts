/**
 * Public surface of @world-harness/kernel.
 */

export {
  loadConfig,
  describeConfig,
  ConfigError,
  type AppConfig,
  type DatabaseConfig,
} from './config.js';

export {
  readGlobalStop,
  stopWorld,
  resumeWorld,
  assertMayStartWork,
  isAgentPaused,
  isRegionAcceptingWork,
  type StopScope,
  type StopState,
  type StopWorldInput,
} from './control.js';

export {
  runWorkerTick,
  startWorkerLoop,
  jsonLineSink,
  discardSink,
  assertWorkerOptions,
  type WorkerOptions,
  type WorkerTickReport,
  type TenantSweep,
  type WorkerLoop,
} from './worker.js';

export {
  runDailyCheck,
  type CheckStatus,
  type DailyCheck,
  type DailyCheckReport,
} from './maintenance.js';

export { collectMetrics, type MetricsSnapshot } from './metrics.js';

export {
  raiseAlert,
  listAlerts,
  acknowledgeAlert,
  raiseAlertsForDailyCheck,
  countOpenAlerts,
  type AlertSeverity,
  type AlertInput,
  type AlertView,
} from './alerts.js';

export {
  DATA_EXPORT_FORMAT,
  collectDataInventory,
  exportTenantData,
  dataLineage,
  type SensitivityCounts,
  type DataInventory,
  type TenantDataExport,
  type LineageResult,
} from './data-governance.js';
