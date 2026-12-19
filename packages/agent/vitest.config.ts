import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/testing/network-guard.ts'],
    testTimeout: 20_000,
    // Eval fixtures contain deliberately failing tests of their own.
    exclude: ['**/node_modules/**', '**/dist/**', 'fixtures/**'],
  },
});
