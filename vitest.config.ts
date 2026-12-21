import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/stress/**', 'node_modules/**'],
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 15000,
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
