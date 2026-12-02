/**
 * Public surface of @world-harness/ui-projection.
 */

export {
  AGENT_ACTIVITIES,
  DEFAULT_STALLED_AFTER_MS,
  activityFor,
  buildWorldView,
  redactPreview,
  tasksInRegion,
  type AgentActivity,
  type AgentView,
  type ApprovalView,
  type ProjectionOptions,
  type RegionView,
  type TaskView,
  type WorldView,
} from './world-view.js';

export {
  readLayout,
  saveLayout,
  resetLayout,
  layoutCount,
  type SaveLayoutInput,
} from './layout.js';
