import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Vitest's defaults are 5000ms for a test and 10000ms for a hook, and they
    // assume a test does almost nothing. This package's costs are bcrypt at
    // cost 12, which is deliberately expensive CPU work, so it is the first
    // thing to overshoot when the root `pnpm run test` puts three vitest
    // instances on one four-core machine. A login test that times out reads as
    // broken auth and is not.
    //
    // This package's own numbers, measured on an idle four-core box: one cost-12
    // hash or compare is ~300-400ms, and the three login tests that each run one
    // real compare cost ~280-330ms.
    //
    // The slowest test is NO LONGER one of those. `set-password.test.ts`'s
    // entry-point guard spawns tsx as a subprocess: ~2.6-3.3s idle and ~7.7s
    // under the exact contention this comment describes (root `pnpm run test`,
    // three vitest instances, four cores). So the headroom against 20s is about
    // 2.6x, not the 60x it was. That is still a hang-detector rather than a
    // slow-test allowance, but the margin is mostly spent: the next test that
    // wants seconds rather than milliseconds should go in a manual gate, the way
    // dropbox-sync-sql-gate.mjs and mobile-gate.mjs already do, instead of
    // pushing this number up. That test carries a `timeout` on execFileSync
    // itself, because vitest cannot interrupt synchronous code and would
    // otherwise not bound it at all.
    //
    // `hookTimeout` is a SEPARATE budget and raising only `testTimeout` moves
    // the failure into the hook rather than fixing it. That is not
    // hypothetical: it is what this suite did after the first half of this
    // change. auth.test.ts's `beforeAll` pays both a real cost-12 hash and an
    // `await import("./index")` that pulls in the whole router graph, and the
    // import is the larger half, so do not go looking only at bcrypt.
    //
    // The `throttles (429)` test in auth.test.ts already carried an inline
    // budget for exactly this reason, and fixing it per-test is why the problem
    // came back: before this change the next expensive test started from the 5s
    // default again. That inline budget is gone now, because the cost it was
    // buying room for turned out to be redundant. See the comment on
    // `skipRealPasswordCompare` in that file.
    testTimeout: 20000,
    hookTimeout: 20000,
    // The api-server imports @workspace/db at module load, which throws when
    // DATABASE_URL is unset. Tests must not depend on a live database; any
    // test that needs one belongs behind an explicit integration tag.
    globals: false,
    // Single place test environment variables are declared. These are
    // syntactically valid but non-functional placeholders, and nothing ever
    // connects to the URL below. One test file DOES open real connections:
    // `db-keepalive.test.ts` builds its own pool with `createDatabasePool`
    // against a fake Postgres it starts on a loopback port, because what it
    // checks is driver and socket behaviour that a mock would only assert back
    // at itself. It never touches this URL, and there is still no test that
    // needs a live database. NODE_ENV=production disables the
    // pino-pretty transport (a thread-stream worker) that would otherwise
    // leave an open handle and hang the run; see logger.ts.
    env: {
      DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test_unused",
      GEMINI_API_KEY: "test-placeholder-not-a-real-key",
      LOG_LEVEL: "silent",
      NODE_ENV: "production",
      // Pinned, and it is a GUARD rather than tidiness.
      //
      // Every date this product prints has to be the jobsite's day, and the
      // way that breaks is code formatting with the PROCESS clock instead of
      // an explicit timeZone. Under TZ=UTC those two agree, so a test written
      // to catch it passes anyway. CI runs ubuntu-latest, which is UTC, so the
      // guard was dead in the only place it had to work: measured, a
      // regression of formatCalendarDay to `toLocaleDateString` with no
      // timeZone passed 37 of 37 under UTC and fails here.
      //
      // America/Chicago and not some arbitrary offset: it is where the client
      // is, so a test that only passes under it is telling the truth about
      // production rather than about a fixture.
      //
      // This is safe for the rest of the suite because the code that must not
      // care about the process clock passes an explicit timeZone to Intl, and
      // the code that reads naive timestamps goes through drizzle, which
      // anchors them to UTC. If a test starts failing because of this line,
      // that test found a real timezone dependency.
      TZ: "America/Chicago",
    },
  },
});
