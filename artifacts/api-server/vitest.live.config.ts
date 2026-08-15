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
      DATA_DIR: "/tmp/live-verify",
      PORT: "3000",
      GEMINI_API_KEY: "unused",
    },
  },
});
