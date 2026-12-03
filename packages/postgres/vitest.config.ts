import { defineConfig } from 'vitest/config';

/** Unit tests run on PGlite (Postgres in WebAssembly), no Docker; the real-server suite is test:integration. */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/**/*.integration.test.ts', '**/node_modules/**'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 60000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'json-summary'],
      all: true,
      thresholds: { statements: 100, functions: 100, lines: 100, branches: 100 },
    },
  },
});
