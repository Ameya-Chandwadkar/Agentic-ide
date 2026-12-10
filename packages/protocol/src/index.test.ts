import { describe, expect, it } from 'vitest';
import { HelloMessage, PROTOCOL_VERSION, isCompatibleHello } from './index.js';

describe('HelloMessage', () => {
  it('accepts a valid hello and reports compatibility', () => {
    const msg = HelloMessage.parse({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      role: 'ui',
    });
    expect(isCompatibleHello(msg)).toBe(true);
  });

  it('rejects an unknown role', () => {
    const result = HelloMessage.safeParse({ type: 'hello', protocolVersion: 1, role: 'cloud' });
    expect(result.success).toBe(false);
  });

  it('flags a version mismatch', () => {
    expect(
      isCompatibleHello({ type: 'hello', protocolVersion: PROTOCOL_VERSION + 1, role: 'agent' }),
    ).toBe(false);
  });
});
