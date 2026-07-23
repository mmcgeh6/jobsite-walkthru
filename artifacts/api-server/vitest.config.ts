import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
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
