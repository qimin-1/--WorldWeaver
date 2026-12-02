/**
 * Public surface of @world-harness/simulations (§35.9).
 *
 * Everything exported here is a simulation. No export in this package can reach a real payment
 * account or a real service manager.
 */

export {
  SimulatedPaymentProvider,
  type ChargeRequest,
  type PaymentScript,
} from './simulated-payment.js';
export { SimulatedServiceRestartProvider, type RestartRequest } from './simulated-restart.js';
export {
  CAPABILITY_TARGETS,
  REQUIRED_GRADE,
  executeHighRiskAction,
  prepareHighRiskAction,
  reconcileHighRiskAction,
  type ExecuteInput,
  type ExecuteResult,
  type HighRiskCapability,
  type LoopDeps,
  type PrepareInput,
} from './high-risk-loop.js';
export type { SimulatedReceipt, SimulationOutcome } from './types.js';
