import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/testing/network-guard.ts'],
    testTimeout: 20_000,
  },
});
