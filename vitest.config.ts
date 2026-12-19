import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['server/tests/**/*.test.ts', 'client/tests/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20000,
  },
});
