import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/stress/**/*.stress.test.ts'],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 60_000,
    clearMocks: true,
  },
  resolve: {
    alias: {
      '@tomato-live/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@tomato-live/api': path.resolve(__dirname, 'apps/api/src'),
      '@tomato-live/worker': path.resolve(__dirname, 'apps/worker/src'),
    },
  },
});
