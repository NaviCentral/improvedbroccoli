import { defineConfig } from 'vitest/config';

// Unit tests live beside the code as *.test.ts. They use synthetic data only (the data boundary
// in CLAUDE.md). On CI (GitHub sets CI=true): a longer test timeout for the 2-core runner, a
// compact console reporter, and a JUnit report that the Checks workflow uploads when a run
// fails. Locally nothing changes.
const onCI = Boolean(process.env.CI);

export default defineConfig({
  test: {
    include: ['packages/**/*.test.{ts,tsx,mts}', 'apps/**/*.test.{ts,tsx,mts}', 'tools/**/*.test.mts'],
    environment: 'node',
    ...(onCI
      ? {
          testTimeout: 15000, // the mutation runner gives its runs the same limit (TEST_TIMEOUT_MS in tools/mutation/_mutlib.py): keep them equal
          reporters: ['dot', 'junit', 'github-actions'],
          outputFile: { junit: 'test-results/junit.xml' },
        }
      : {}),
  },
});
