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
    // `scripts/**` is here for the pieces of the manual browser gate a normal
    // test CAN reach: serve-dist.test.ts covers the static file server, and
    // font-snapshot.test.ts covers the offline typeface snapshot. Both were
    // extracted out of the gate for exactly that reason: logic left inline there
    // can only ever be checked by a person running the gate by hand.
    // Scoped: this config sets no `root`, and the repo's test script is
    // `pnpm -r --if-present run test`, so each package runs its own config.
    //
    // A test under scripts/ is now both RUN by this config and TYPECHECKED:
    // tsconfig.json includes `scripts/**/*.ts` alongside `src/**/*`, and no
    // longer excludes `**/*.test.ts`. It used to do neither. The cost of that
    // was paid elsewhere in the package, where a fixture under src/lib sat
    // three fields short of the generated type it was annotated as, across at
    // least seven tagged releases, with the compiler silent.
    // `scripts/src/frontend-typecheck-coverage.test.ts` fails if either half
    // of the config is undone.
    //
    // WHAT A TEST HERE MUST NOT IMPORT is `mobile-gate.mjs`. The two .mjs
    // siblings that ARE imported reach the program through `allowJs` and are
    // inferred rather than checked, which is cheap because they are small.
    // Measured, a single typechecked file importing the gate takes the program
    // from 780 to 6,462 lines of JavaScript and check time from 7.3s to 11.2s,
    // and `typecheck` sits inside the required CI check. That is the reason
    // the glob above is extension-qualified: widening it to `scripts/**/*`
    // would pull in all five .mjs at once. Import an extracted pure module,
    // which is what the extraction convention above is describing.
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.{ts,tsx}"],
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
    // keystroke, not scheduling: the draft stash serialises the form and writes
    // it to sessionStorage on every character, which is the feature working.
    testTimeout: 20000,
    // A separate budget with its own 10s default. Raised for SYMMETRY, not on
    // evidence, and the distinction matters: every hook in this package is
    // synchronous (three `sessionStorage.clear()`, one `setUrl`, and the global
    // `afterEach(cleanup)` in src/test/setup.ts), so nothing here has ever come
    // close to 10s. The cost of the symmetry is that the global cleanup runs
    // after all 189 tests, so if an unmount ever starts hanging, this doubles
    // how long the suite takes to say so. Bounded by `timeout-minutes` on the
    // CI job rather than by this number.
    hookTimeout: 20000,
    // Deliberately NOT raised: testing-library's own `asyncUtilTimeout`, which
    // bounds each individual `waitFor`/`findBy*` and defaults to 1000ms. It is
    // a separate budget from both of the above, and there are ~105 call sites
    // here, so it is a real candidate for the next flake. It stays at 1s
    // because across roughly thirty reproduced red runs not one failure was an
    // RTL "Unable to find element" error; every one was a vitest timeout. The
    // individual awaits stay under a second even when the whole test reaches
    // 2.5s. If that ever changes, the symptom will look like a missing element
    // rather than a slow test, and this is the line to revisit.
    setupFiles: ["./src/test/setup.ts"],
    // Matches the api-server config: describe/it/expect are imported, not
    // ambient. The one consequence is that testing-library's automatic
    // cleanup does not register itself, so setup.ts does it by hand.
    globals: false,
    // Undo vi.stubGlobal between tests. The fetch stub in src/test/utils.tsx
    // relies on this, so a test that forgets to clean up cannot leak its
    // stub into the next one.
    unstubGlobals: true,
    env: {
      // Pinned as a GUARD, matching artifacts/api-server/vitest.config.ts.
      //
      // Every date this product shows has to be the jobsite's day, and the way
      // that breaks is formatting with the process clock rather than an
      // explicit rule. Under UTC those two agree, so a test written to catch
      // it passes anyway. CI runs ubuntu-latest, which is UTC, so the guard was
      // dead in the only place it has to work.
      //
      // Measured on this branch: with calendar-day.ts reverted to
      // `format(new Date(day), ...)` — the exact implementation its header
      // forbids — the suite passed 9 of 9 under UTC. That implementation
      // renders August 6 for August 7 for every user of this tool, all of whom
      // are in Central time.
      //
      // America/Chicago rather than an arbitrary negative offset: it is where
      // the client is, so a test that depends on it is telling the truth about
      // production. If a test starts failing because of this line, it has
      // found a real timezone dependency.
      TZ: "America/Chicago",
      // Pinned for the same reason as TZ, and found the same way: a date test
      // written against Intl passes here and fails under LC_ALL=en_GB, where
      // the same instant formats as "1 Jul 2026" rather than "Jul 1, 2026".
      // CI never sees it (its ICU default is en-US), so it only ever fires on a
      // developer machine, in a file they did not touch. The PRODUCT stays
      // locale-adaptive on purpose; this pin belongs to the harness.
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8",
    },
  },
});
