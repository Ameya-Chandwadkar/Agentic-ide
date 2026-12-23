import {
  type LlmClient,
  MODEL_ROLES,
  type ModelInfo,
  ModelRouter,
  OllamaClient,
  OpenAICompatClient,
  type RoleMap,
  type RouterEvent,
  isModelControl,
  modelBudgetForMemory,
  selectModel,
} from '@localpilot/llm';
import type { Settings } from '@localpilot/protocol';

export function createClient(s: Settings): LlmClient {
  const opts = s.endpoint ? { baseUrl: s.endpoint } : {};
  return s.backend === 'ollama' ? new OllamaClient(opts) : new OpenAICompatClient(opts);
}

export function budgetBytes(s: Settings): number {
  return s.budgetGb > 0 ? Math.floor(s.budgetGb * 1024 ** 3) : modelBudgetForMemory();
}

/** Resolves the default model (the user's choice, else the best installed coder model that fits) and every role's model. */
export function resolveRoles(
  s: Settings,
  installed: readonly ModelInfo[],
): { model: string; roles: RoleMap } {
  const budget = budgetBytes(s);
  const model =
    s.model !== undefined && s.model !== ''
      ? selectModel(installed, { override: s.model }).model
      : selectModel(installed, { maxSizeBytes: budget }).model;
  const roles: RoleMap = {};
  for (const role of MODEL_ROLES) {
    roles[role] = { model: s.roles[role] || model, numCtx: role === 'explainer' ? 4096 : s.numCtx };
  }
  return { model, roles };
}

export function createRouter(
  client: LlmClient,
  s: Settings,
  roles: RoleMap,
  onEvent: (e: RouterEvent) => void,
): ModelRouter {
  return new ModelRouter({ client, roles, budgetBytes: budgetBytes(s), onEvent });
}

export { isModelControl };
