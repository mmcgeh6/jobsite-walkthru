import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Same reasoning as site-readiness/vitest.config.ts, which carries the
    // measurements. The case that forced it here is `POST /auth/login`: bcrypt
    // is deliberately expensive CPU work, so it is the first thing to overshoot
    // when the root `pnpm run test` puts three vitest instances on one machine.
    // A login test that times out reads as broken auth and is not.
    //
    // `hookTimeout` is a SEPARATE budget with its own default (10000ms), and
    // raising only `testTimeout` moves the failure into the hook rather than
    // fixing it: auth.test.ts's `beforeAll` hashes a real password at cost 12,
    // so it is CPU-bound in the same way the tests are. That is not
    // hypothetical, it is what the run did after the first half of this change.
    //
    // `auth.test.ts:184` already argued all of this for a single test and gave
    // that one an inline budget. Fixing it per-test is why it came back: the
    // next expensive test starts from the 5s default again.
    testTimeout: 20000,
    hookTimeout: 20000,
    // The api-server imports @workspace/db at module load, which throws when
    // DATABASE_URL is unset. Tests must not depend on a live database; any
    // test that needs one belongs behind an explicit integration tag.
    globals: false,
    // Single place test environment variables are declared. These are
    // syntactically valid but non-functional placeholders — no connection is
    // ever opened by the current tests. NODE_ENV=production disables the
    // pino-pretty transport (a thread-stream worker) that would otherwise
    // leave an open handle and hang the run; see logger.ts.
    env: {
      DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test_unused",
      GEMINI_API_KEY: "test-placeholder-not-a-real-key",
      LOG_LEVEL: "silent",
      NODE_ENV: "production",
    },
  },
});
