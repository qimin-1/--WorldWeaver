/**
 * Public surface of @world-harness/models.
 */

export {
  NO_CAPABILITIES,
  type ChatMessage,
  type GenerateRequest,
  type GenerateResult,
  type ModelCapabilities,
  type ModelProvider,
  type ProviderHealth,
  type ProviderHealthState,
  type StreamChunk,
  type StructuredOutputSpec,
  type ToolCall,
  type ToolSchema,
  type Usage,
} from './provider.js';

export {
  FakeProvider,
  AlwaysFailingProvider,
  NoStructuredOutputProvider,
  type FakeProviderOptions,
  type ScriptedResponse,
} from './fake-provider.js';

export {
  Semaphore,
  SemaphoreRegistry,
  CircuitBreaker,
  BreakerRegistry,
  retryWithBackoff,
  type BreakerState,
  type BreakerOptions,
  type RetryOptions,
  type SemaphoreSnapshot,
} from './concurrency.js';

export {
  ModelGateway,
  type BudgetContext,
  type GatewayCallOptions,
  type GatewayOptions,
  type GatewayResult,
  type ModelRoute,
} from './gateway.js';

export {
  OpenAiCompatProvider,
  type OpenAiCompatOptions,
  type OpenAiCompatProfile,
} from './openai-compat.js';

export {
  recordUsage,
  readBudget,
  assertBudget,
  summarizeSpend,
  summarizeTenantSpend,
  listModelRequests,
  type BudgetVerdict,
  type RecordUsageInput,
  type SpendSummary,
  type ModelRequestView,
} from './ledger.js';
