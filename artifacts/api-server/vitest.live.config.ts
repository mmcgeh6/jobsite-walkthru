import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.live-test.ts"],
    testTimeout: 20000,
    hookTimeout: 20000,
    fileParallelism: false,
    env: {
      DATABASE_URL:
        process.env.DATABASE_URL ??
        "postgres://postgres:postgres@127.0.0.1:54329/postgres",
      // ONE connection. PGlite's socket server accepts exactly one, and pg's
      // default pool of 10 opens more the moment two statements overlap, which
      // desyncs the protocol: the symptom is "Received unexpected
      // commandComplete message from backend" and then a cascade of unrelated
      // failures that look like real bugs. `lib/db/src/index.ts` documents this
      // variable for the same reason; the local stack hit it first.
      DATABASE_POOL_MAX: "1",
      DATA_DIR: "/tmp/live-verify",
      PORT: "3000",
      GEMINI_API_KEY: "unused",
    },
  },
});
