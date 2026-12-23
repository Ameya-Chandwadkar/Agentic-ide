import { describe, expect, it } from 'vitest';
import { formatBytes, formatTokens, previewArgs } from './format.js';

describe('format helpers', () => {
  it('formats sizes and token counts', () => {
    expect(formatBytes(1.8 * 1024 ** 3)).toBe('1.8 GB');
    expect(formatBytes(512 * 1024 ** 2)).toBe('512 MB');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(8192)).toBe('8.2k');
  });
  it('previews tool arguments compactly', () => {
    expect(previewArgs({ path: 'src/a.ts', blocks: [] })).toBe('src/a.ts');
    expect(previewArgs({ command: 'npm test' })).toBe('npm test');
    expect(previewArgs({ x: 'y'.repeat(200) }, 20)).toHaveLength(20);
  });
});
