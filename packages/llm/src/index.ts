export * from './types.js';
export { LlmError, type LlmErrorCode, isLlmError } from './errors.js';
export { normalizeBaseUrl, DEFAULT_REQUEST_TIMEOUT_MS } from './http.js';
export { OllamaClient, DEFAULT_OLLAMA_BASE_URL } from './ollama.js';
export { OpenAICompatClient, DEFAULT_OPENAI_COMPAT_BASE_URL } from './openai-compat.js';
export { collectChat, type CollectedChat } from './collect.js';
export {
  selectModel,
  findInstalledModel,
  isEmbeddingModel,
  CODER_FAMILY_PATTERNS,
  GENERAL_FAMILY_PATTERNS,
  DEFAULT_MODEL_BUDGET_BYTES,
  modelBudgetForMemory,
  type ModelSelectOptions,
  type ModelSelection,
} from './model-select.js';
export {
  parseJsonLenient,
  stripCodeFences,
  extractFirstJsonObject,
  removeTrailingCommas,
  type RepairStep,
  type JsonRepairResult,
} from './tool-call/json-repair.js';
export {
  buildEnvelopeSchema,
  toModelJsonSchema,
  toToolDefinitions,
  toActionEnvelope,
  formatZodError,
  THOUGHT_MAX_CHARS,
  type ToolSpec,
  type AgentAction,
  type ActionEnvelope,
  type RawEnvelope,
} from './tool-call/envelope.js';
export {
  createToolCallStrategy,
  EnvelopeStrategy,
  NativeToolStrategy,
  type ToolCallStrategy,
  type StrategyMode,
  type ParseOutcome,
} from './tool-call/strategy.js';
export {
  runToolCallTurn,
  DEFAULT_MAX_REPAIRS,
  type RepairEvent,
  type ToolCallTurnOptions,
  type ToolCallTurnResult,
} from './tool-call/run-turn.js';
export {
  planSwap,
  LARGE_MODEL_BYTES,
  type SwapPlan,
  type SwapPlanInput,
} from './router/swap-plan.js';
export {
  ModelRouter,
  MODEL_ROLES,
  type ModelRole,
  type ModelLease,
  type ModelRouterOptions,
  type RoleConfig,
  type RoleMap,
  type RouterEvent,
} from './router/model-router.js';
