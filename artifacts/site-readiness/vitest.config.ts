import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

// A SEPARATE config from vite.config.ts, deliberately, and it must stay that
// way. vite.config.ts throws at module load when PORT or BASE_PATH is unset,
// because a dev server and a production build both genuinely need them. Tests
// need neither. Vitest resolves vitest.config.* ahead of vite.config.* and
// ignores the latter once this file exists, so the throw never runs.
//
// Do not "simplify" this by moving the `test` block into vite.config.ts. That
// makes `pnpm run test` require a populated .env for every developer, and it
// fails outright in CI, where neither variable is set.
//
// The cost of the split is that the `@` alias and the React plugin are declared
// twice. If you add a resolve alias to vite.config.ts, add it here too.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
    // Same reason as the app build: two copies of React in one render tree
    // breaks hooks, and the workspace can hoist a second one.
    dedupe: ["react", "react-dom"],
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    // Vitest's default is 5000ms, and it assumes a test does almost nothing.
    // These do not. Measured on an idle 4-core box, the slowest test here is
    // ~1.0s alone and ~1.7s when the root `pnpm run test` has all three
    // packages running at once; under CPU contention it reaches ~2.5s. That
    // leaves the default with a margin of about 2x, and the tail is what
    // spends it: a starved worker overshoots by far more than the median moves.
    // The observed symptom was a DIFFERENT test timing out on each run, in both
    // this package and api-server, which reads like a broken feature and is
    // really the budget.
    //
    // 20s is not a licence for a slow test. It is the point past which a test
    // is not slow but hung, and it is deliberately far above the ~2.5s
    // worst case rather than just above it, so that a busy laptop or a noisy CI
    // runner does not decide the outcome. If a test here starts needing more
    // than a couple of seconds on an idle machine, fix the test.
    //
    // What did NOT work, both measured before landing this and worth not
    // retrying: `userEvent.setup({ delay: null })` (14% off the slowest file,
    // still red 4/4) and serialising the packages with
    // `--workspace-concurrency=1` (red 4/4). The cost is real work per
    // keystroke, not scheduling.
    testTimeout: 20000,
    // A separate budget from testTimeout, with its own 10s default. Raised for
    // the same reason and kept equal so there is one number to reason about.
    hookTimeout: 20000,
    setupFiles: ["./src/test/setup.ts"],
    // Matches the api-server config: describe/it/expect are imported, not
    // ambient. The one consequence is that testing-library's automatic
    // cleanup does not register itself, so setup.ts does it by hand.
    globals: false,
    // Undo vi.stubGlobal between tests. The fetch stub in src/test/utils.tsx
    // relies on this, so a test that forgets to clean up cannot leak its
    // stub into the next one.
    unstubGlobals: true,
  },
});
