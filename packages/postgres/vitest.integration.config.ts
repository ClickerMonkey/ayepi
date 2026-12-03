import { defineConfig } from 'vitest/config';

/**
 * Integration suite on a real Postgres server: AYEPI_POSTGRES_URL when set, otherwise a postgres:16 container
 * started by testcontainers (needs Docker). Files run one after another (they share the server).
 */
export default defineConfig({
  test: {
    include: ['test/**/*.integration.test.ts'],
    environment: 'node',
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 120000,
  },
});
