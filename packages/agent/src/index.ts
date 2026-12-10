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
