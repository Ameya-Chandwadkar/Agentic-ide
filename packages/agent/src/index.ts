import { DEFAULT_OLLAMA_BASE_URL } from '@localpilot/llm';
import { PROTOCOL_VERSION } from '@localpilot/protocol';

export interface AgentInfo {
  readonly name: string;
  readonly protocolVersion: number;
  readonly modelEndpoint: string;
}

export function getAgentInfo(modelEndpoint: string = DEFAULT_OLLAMA_BASE_URL): AgentInfo {
  return { name: 'localpilot-agent', protocolVersion: PROTOCOL_VERSION, modelEndpoint };
}

export * from './config.js';
export * from './workspace/workspace.js';
export * from './workspace/change-set.js';
export * from './workspace/ignore.js';
export {
  atomicWrite,
  decodeText,
  encodeText,
  truncateMiddle,
  type DecodedText,
  type Eol,
} from './workspace/text-file.js';
export * from './policy/command-classifier.js';
export * from './policy/policy.js';
export { parseShell, type ParsedShell, type ShellSegment } from './policy/shell-parse.js';
export * from './process/run-process.js';
export * from './tools/types.js';
export * from './tools/index.js';
export * from './tools/executor.js';
export {
  applyEditBlocks,
  similarity,
  type EditBlock,
  type EditOutcome,
  type AppliedBlock,
  type MatchStrategy,
} from './tools/edit-match.js';
export { changedRanges, type LineRange } from './tools/edit-diff.js';
export { defaultShell, type ShellSpec } from './tools/run-terminal-command.js';
export { resolveRgPath, type GrepMatch } from './tools/grep-search.js';
export * from './context/context.js';
export * from './context/repo-map.js';
export * from './agent/loop.js';
export { detectVerifyCommands } from './agent/verify.js';
export { buildSystemPrompt, type PromptInput } from './agent/prompt.js';
export * from './agent/handoff.js';
export * from './agent/pipeline.js';
export * from './session/session-log.js';
export * from './insight/explainer.js';
export * from './server/server.js';
export * from './server/session.js';
export * from './server/fs-service.js';
export * from './server/wire.js';
