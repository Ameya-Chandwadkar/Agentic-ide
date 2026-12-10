import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@localpilot/protocol';
import { getAgentInfo } from './index.js';

describe('getAgentInfo', () => {
  it('defaults to the local Ollama endpoint', () => {
    expect(getAgentInfo()).toEqual({
      name: 'localpilot-agent',
      protocolVersion: PROTOCOL_VERSION,
      modelEndpoint: 'http://localhost:11434',
    });
  });

  it('accepts an override endpoint', () => {
    expect(getAgentInfo('http://127.0.0.1:8080').modelEndpoint).toBe('http://127.0.0.1:8080');
  });
});
