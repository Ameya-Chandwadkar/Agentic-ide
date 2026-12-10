import { describe, expect, it } from 'vitest';
import { DEFAULT_OLLAMA_BASE_URL, normalizeBaseUrl } from './index.js';

describe('normalizeBaseUrl', () => {
  it('keeps the default URL unchanged', () => {
    expect(normalizeBaseUrl(DEFAULT_OLLAMA_BASE_URL)).toBe('http://localhost:11434');
  });

  it('strips whitespace and trailing slashes', () => {
    expect(normalizeBaseUrl('  http://127.0.0.1:8080/// ')).toBe('http://127.0.0.1:8080');
  });

  it('rejects non-http protocols', () => {
    expect(() => normalizeBaseUrl('file:///etc/passwd')).toThrow(/Unsupported protocol/);
  });
});
