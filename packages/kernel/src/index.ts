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
