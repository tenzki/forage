import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['*.test.ts'],
    // Integration tests spawn the packaged entries; allow for a busy machine.
    testTimeout: 15_000,
  },
})
