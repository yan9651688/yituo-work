import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@yituo-work/core': resolve('packages/core/src/index.ts'),
      '@shared': resolve('src/shared'),
    },
  },
  test: {
    include: ['packages/core/tests/**/*.test.ts', 'tests/unit/**/*.test.ts'],
    exclude: ['experiments/fixtures/**', 'node_modules/**'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 20_000,
  },
})
