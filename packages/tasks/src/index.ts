/**
 * Public surface of @world-harness/tasks.
 */

export {
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  isTerminal,
  canTransitionTask,
  assertTaskTransition,
  validateTaskSpec,
  normalizeInputHash,
  canonicalStringify,
  judgeIdempotency,
  assertAcyclic,
  topologicalOrder,
  type TaskStatus,
  type TaskSpec,
  type TaskBudget,
  type IdempotencyVerdict,
} from './task.js';

export { createTask, type CreateTaskInput, type CreateTaskResult } from './create.js';

export {
  requestCancel,
  acknowledgeCancel,
  assertDispatchable,
  pendingCancellations,
  cancelTasksInStatuses,
  loadTaskStatuses,
  type CancelDeps,
  type CancelOutcome,
  type CancelAck,
  type RequestCancelInput,
} from './cancel.js';

export {
  computeSubtaskRollup,
  rollUpSubtasks,
  type ChildOutcome,
  type SubtaskRollup,
  type RollupInput,
  type RollupResult,
} from './rollup.js';

export {
  admitTask,
  admitNextTask,
  nextQueuedTaskId,
  startTask,
  recordTaskProgress,
  completeTask,
  scheduleRetry,
  type AdmissionDecision,
  type CompletionStatus,
} from './execution.js';

export {
  assertTimezone,
  instantOfLocal,
  nextCronOccurrence,
  parseCron,
  startOfLocalDay,
  zonedParts,
  type CronFields,
  type ZonedParts,
} from './cron.js';

export {
  computeNextRun,
  createSchedule,
  fireDueSchedules,
  getSchedule,
  listDueSchedules,
  listScheduleRuns,
  listSchedules,
  pauseSchedule,
  resumeSchedule,
  unfinishedTasksOf,
  type CatchUpPolicy,
  type CreateScheduleInput,
  type FireDueOptions,
  type FireReport,
  type OverlapPolicy,
  type ScheduleRunOutcome,
  type ScheduleRunView,
  type ScheduleStatus,
  type ScheduleView,
} from './schedule.js';
