import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: '@dit/shared', root: 'packages/shared', include: ['src/**/*.test.ts'] } },
      { test: { name: '@dit/server', root: 'packages/server', include: ['src/**/*.test.ts'] } },
      { test: { name: '@dit/cli', root: 'packages/cli', include: ['src/**/*.test.ts'] } },
      { test: { name: '@dit/web', root: 'packages/web', include: ['src/**/*.test.{ts,tsx}'] } },
      { test: { name: 'tests', root: 'tests', include: ['helpers/**/*.test.ts'] } },
      { test: { name: 'gate-a', root: 'tests/gate-a', include: ['**/*.test.ts'] } },
      { test: { name: 'gate-b', root: 'tests/gate-b', include: ['**/*.test.ts'] } },
    ],
  },
});
