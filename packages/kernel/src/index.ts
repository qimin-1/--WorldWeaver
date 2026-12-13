/**
 * Public surface of @world-harness/kernel.
 */

export {
  loadConfig,
  describeConfig,
  ConfigError,
  type AppConfig,
  type DatabaseConfig,
  type ModelProviderConfig,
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
  runWeeklyCheck,
  type WeeklyCheckReport,
  type CheckStatus,
  type DailyCheck,
  type DailyCheckReport,
} from './maintenance.js';

export { collectMetrics, type MetricsSnapshot } from './metrics.js';

export {
  createGatewayPorts,
  operationsForAttempt,
  concludeOperation,
  type GatewayPortsOptions,
  type ConsumeApprovalInput,
  type OperationEvidenceRow,
  type OperationVerdict,
} from './tool-gateway.js';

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
  INSPECTOR_CAPABILITIES,
  INSPECTOR_REGION_SLUG,
  raiseInspectorTasksForAlerts,
  type ProactiveOptions,
  type ProactiveReport,
} from './proactive.js';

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

export {
  requestAccountDeletion,
  executeAccountDeletion,
  requestDataTransfer,
  approveDataTransfer,
  completeDataTransfer,
  type DeletionPreview,
} from './data-lifecycle.js';
