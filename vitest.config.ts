import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'

// One project per test environment. Every test file belongs to exactly one project:
// the three declared here, or a package's own `vitest.config.ts` matched by the globs below.
// A new package only needs its own config file to be picked up.
//
// Vite only exposes VITE_-prefixed variables and never writes to process.env, so the
// root .env is loaded explicitly here. Tests that gate on a service being reachable
// (see TEST_DATABASE_URL in apps/server/src/postgres.test.ts) read it from process.env.
// A variable already set in the shell wins, so CI can override without touching .env.
export default defineConfig(({ mode }) => ({
  test: {
    globals: true,
    testTimeout: 15_000,
    env: loadEnv(mode, process.cwd(), ''),
    projects: [
      {
        extends: true,
        test: {
          name: 'desktop',
          environment: 'jsdom',
          setupFiles: ['./apps/desktop/src/test-setup.ts'],
          include: ['apps/desktop/src/**/*.test.{ts,tsx}'],
        },
      },
      {
        extends: true,
        test: {
          name: 'server',
          environment: 'node',
          include: ['apps/server/src/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'contracts',
          environment: 'node',
          include: ['packages/{document,domain,protocol,agent-contracts}/src/**/*.test.ts'],
        },
      },
      'packages/*/vitest.config.ts',
      'extensions/*/vitest.config.ts',
      'apps/desktop/src-tauri/resources/pi/sidecar/vitest.config.ts',
    ],
  },
}))
