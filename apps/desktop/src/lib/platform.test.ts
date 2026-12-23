import { describe, expect, it } from 'vitest';
import { endpointFromLocation, endpointOf, isTauri } from './platform.js';

describe('platform', () => {
  it('is not Tauri in a plain browser', () => {
    expect(isTauri()).toBe(false);
  });
  it('builds a loopback endpoint', () => {
    expect(endpointOf({ port: 4000, token: 't' })).toEqual({
      url: 'ws://127.0.0.1:4000',
      token: 't',
    });
  });
  it('reads the dev endpoint from the query string and rejects incomplete ones', () => {
    expect(endpointFromLocation('?port=47800&token=abc')).toEqual({
      url: 'ws://127.0.0.1:47800',
      token: 'abc',
    });
    expect(endpointFromLocation('?port=47800')).toBeNull();
    expect(endpointFromLocation('?port=abc&token=x')).toBeNull();
    expect(endpointFromLocation('')).toBeNull();
  });
});
