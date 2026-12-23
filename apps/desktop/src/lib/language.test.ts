import { describe, expect, it } from 'vitest';
import { baseName, dirName, languageFor } from './language.js';

describe('languageFor', () => {
  it('maps common extensions and file names', () => {
    expect(languageFor('src/app.tsx')).toBe('typescript');
    expect(languageFor('a/b/main.py')).toBe('python');
    expect(languageFor('Cargo.toml')).toBe('ini');
    expect(languageFor('docs/README.MD')).toBe('markdown');
    expect(languageFor('Dockerfile')).toBe('dockerfile');
    expect(languageFor('.env')).toBe('ini');
  });
  it('falls back to plain text', () => {
    expect(languageFor('LICENSE')).toBe('plaintext');
    expect(languageFor('data.unknownext')).toBe('plaintext');
  });
  it('splits paths', () => {
    expect(baseName('a/b/c.ts')).toBe('c.ts');
    expect(dirName('a/b/c.ts')).toBe('a/b');
    expect(dirName('c.ts')).toBe('');
  });
});
