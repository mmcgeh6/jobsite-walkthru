import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DRIZZLE_CONFIG_PATH,
  LOCK_TIMEOUT_MS,
  LOCK_TIMEOUT_PARAM,
  LOCK_TIMEOUT_READBACK_SQL,
  PREFLIGHT_ENV,
  PREFLIGHT_OFF,
  buildChildEnv,
  buildDrizzleKitArgv,
  buildMigrateUrl,
  classifyPreflight,
  isExpectedLockTimeout,
  isRefusalSkipped,
} from "@workspace/db/migrate-url";
import { STATEMENT_TIMEOUT_MS } from "@workspace/db";

/**
 * These live here rather than in `lib/db` because that package declares no
 * `test` script and the root runs `pnpm -r --if-present run test`, so a test
 * placed beside the source would never execute. `@workspace/video-upload` is
 * tested from this package for the same reason. Do not "tidy" it back.
 */

const BASE = "postgresql://user:pw@host:5432/dbname";

/**
 * The name is pinned to its LITERAL, on its own, because every other assertion
 * in this file reaches for it through the constant and therefore moves with it.
 * A mutation battery found that: renaming it to `statement_timeout` left all 33
 * tests green while the URL carried the wrong GUC entirely, so the lock wait
 * stayed unbounded AND every migration statement gained a five second abort.
 * The value has had this pin since it was written; the name had not.
 */
describe("the names, pinned to their literals", () => {
  it("puts the bound under lock_timeout", () => {
    expect(LOCK_TIMEOUT_PARAM).toBe("lock_timeout");
  });

  it("names the config drizzle-kit is pointed at", () => {
    expect(DRIZZLE_CONFIG_PATH).toBe("./drizzle.config.ts");
  });

  /**
   * `scripts/src/migrate-callers.test.ts` spells this opt-out out again rather
   * than reading the value it is checking. These pins are what tie the two
   * spellings together: without them, renaming the constant leaves both files
   * green and both local harnesses broken.
   */
  it("names the opt-out the callers spell out", () => {
    expect(PREFLIGHT_ENV).toBe("MIGRATE_LOCK_TIMEOUT_PREFLIGHT");
    expect(PREFLIGHT_OFF).toBe("off");
  });
});

describe("buildMigrateUrl", () => {
  it("puts the bound on the URL as an integer of milliseconds", () => {
    const built = new URL(buildMigrateUrl(BASE, 5000));
    expect(built.searchParams.get(LOCK_TIMEOUT_PARAM)).toBe("5000");
  });

  /**
   * Spelled out rather than read through the constant, so this one still fails
   * if the constant is renamed. `pg` reads this exact key.
   */
  it("puts it under the key pg reads, spelled out", () => {
    expect(new URL(buildMigrateUrl(BASE, 5000)).search).toBe(
      "?lock_timeout=5000",
    );
  });

  it("keeps query parameters the URL already carried", () => {
    const built = new URL(
      buildMigrateUrl(`${BASE}?sslmode=require&application_name=x`, 5000),
    );
    expect(built.searchParams.get("sslmode")).toBe("require");
    expect(built.searchParams.get("application_name")).toBe("x");
    expect(built.searchParams.get(LOCK_TIMEOUT_PARAM)).toBe("5000");
  });

  /**
   * `options` is the one existing parameter that can carry spaces, and a
   * careless rebuild re-encodes them. What has to survive is the value a driver
   * READS back, not the bytes, because `URLSearchParams` may legally write a
   * space as `+` and decode it again on the way out.
   */
  it("keeps an options parameter that contains spaces readable", () => {
    const built = new URL(
      buildMigrateUrl(
        `${BASE}?${new URLSearchParams({ options: "-c search_path=app" })}`,
        5000,
      ),
    );
    expect(built.searchParams.get("options")).toBe("-c search_path=app");
  });

  it("keeps a password whose characters must stay encoded", () => {
    const hostile = "postgresql://u:p%24a%2Bs%25s@host:5432/db";
    const built = new URL(buildMigrateUrl(hostile, 5000));
    expect(built.password).toBe(new URL(hostile).password);
    expect(decodeURIComponent(built.password)).toBe("p$a+s%s");
    expect(built.username).toBe("u");
    expect(built.host).toBe("host:5432");
    expect(built.pathname).toBe("/db");
  });

  /**
   * The value belongs to this repository, not to whatever the deployment set.
   * A URL that already names it is overruled rather than left alone.
   */
  it("replaces a lock_timeout the URL already named", () => {
    const built = new URL(
      buildMigrateUrl(`${BASE}?${LOCK_TIMEOUT_PARAM}=0`, 5000),
    );
    expect(built.searchParams.getAll(LOCK_TIMEOUT_PARAM)).toEqual(["5000"]);
  });

  /**
   * `pg` transmits this as `String(parseInt(value, 10))`, so a duration string
   * arrives as a bare number of MILLISECONDS: `5s` would become 5. Nothing
   * downstream can tell that apart from a deliberate 5, which is why it is
   * refused here rather than sent.
   */
  it.each([
    ["a duration string", "5s" as unknown as number],
    ["a float", 5000.5],
    ["zero", 0],
    ["a negative", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["undefined", undefined as unknown as number],
  ])("refuses %s rather than sending it", (_label, value) => {
    expect(() => buildMigrateUrl(BASE, value)).toThrow(/positive integer/);
  });

  it("refuses a DATABASE_URL that is not a URL at all", () => {
    expect(() => buildMigrateUrl("host=localhost dbname=db", 5000)).toThrow(
      /Invalid URL/i,
    );
  });
});

describe("isExpectedLockTimeout", () => {
  it("accepts the reading pg_settings gives for the bound", () => {
    expect(isExpectedLockTimeout("5000", 5000)).toBe(true);
  });

  /**
   * Each of these is something a real server or stand-in answers, and each
   * means the migration would run unbounded.
   */
  it.each([
    ["the parameter never arrived", "0"],
    ["someone asked with SHOW instead of pg_settings", "5s"],
    ["a different bound is in force", "1000"],
    ["the setting was not found", undefined],
    ["the row was null", null],
    ["an empty reading", ""],
  ])("rejects %s", (_label, reported) => {
    expect(isExpectedLockTimeout(reported, 5000)).toBe(false);
  });
});

describe("the readback query", () => {
  /**
   * `SHOW` and `current_setting` render a millisecond setting in the largest
   * exact unit, so 5000 answers `5s`. Measured on the live instance. Comparing
   * that against the constant refuses a correct connection on every deploy,
   * which is why the query must read `pg_settings`.
   */
  it("reads pg_settings rather than SHOW or current_setting", () => {
    expect(LOCK_TIMEOUT_READBACK_SQL).toContain("pg_settings");
    expect(LOCK_TIMEOUT_READBACK_SQL).not.toMatch(/\bshow\b/i);
    expect(LOCK_TIMEOUT_READBACK_SQL).not.toContain("current_setting");
  });

  it("asks for the same setting the URL sets", () => {
    expect(LOCK_TIMEOUT_READBACK_SQL).toContain(`'${LOCK_TIMEOUT_PARAM}'`);
    // `toContain("setting")` was satisfied by `pg_settings` itself, so the half
    // of this that checks WHICH COLUMN is selected was vacuous: `select name`
    // would have passed while `rows[0].setting` was undefined for ever.
    expect(LOCK_TIMEOUT_READBACK_SQL).toMatch(
      /^\s*select\s+setting\s+from\s+pg_settings\b/i,
    );
  });
});

describe("the bound itself", () => {
  it("is five seconds", () => {
    expect(LOCK_TIMEOUT_MS).toBe(5_000);
  });

  /**
   * The literal above is a pin; these are the reasons it is that literal, and
   * they are what should fail first if somebody changes it.
   */
  it("is an integer of milliseconds, which is the only shape pg transmits", () => {
    expect(Number.isInteger(LOCK_TIMEOUT_MS)).toBe(true);
    expect(LOCK_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("is above the server's deadlock_timeout, so a deadlock is still reported as one", () => {
    const DEADLOCK_TIMEOUT_MS = 1_000; // measured on the live instance
    expect(LOCK_TIMEOUT_MS).toBeGreaterThan(DEADLOCK_TIMEOUT_MS);
  });

  /**
   * The ceiling is on the other side of the lock. A reader queued behind our
   * request is on the runtime pool, spending its own statement budget while it
   * waits, so our wait has to leave that reader most of its budget.
   */
  it("leaves a blocked reader most of its own statement budget", () => {
    // The REAL constant, not a copy of it. A hand-written 30_000 asserts the
    // relationship against a snapshot, so dropping the runtime pool's bound to
    // 10s would leave this green while the stated relationship was broken.
    expect(LOCK_TIMEOUT_MS).toBeLessThan(STATEMENT_TIMEOUT_MS / 4);
  });

  it("is far above the longest measured gap inside one of this product's transactions", () => {
    const LONGEST_MEASURED_IN_TRANSACTION_MS = 78.2;
    expect(LOCK_TIMEOUT_MS).toBeGreaterThan(
      LONGEST_MEASURED_IN_TRANSACTION_MS * 20,
    );
  });
});

/**
 * THE PROPERTY THE WHOLE CHANGE RESTS ON. Everything else is pointless if the
 * bounded URL does not reach the process that opens the migration connection:
 * the preflight would connect on the bounded URL, report 5000, pass, and the
 * child would migrate on the raw one. A review found that the only assertion
 * touching this was a scan for the spread, which stays green when the
 * assignment beside it is deleted.
 */
describe("the environment the migration child runs with", () => {
  it("hands the child the bounded URL", () => {
    const built = buildMigrateUrl(BASE, LOCK_TIMEOUT_MS);
    const env = buildChildEnv({ PATH: "/usr/bin" }, built);
    expect(env.DATABASE_URL).toBe(built);
    expect(
      new URL(env.DATABASE_URL ?? "").searchParams.get(LOCK_TIMEOUT_PARAM),
    ).toBe(String(LOCK_TIMEOUT_MS));
  });

  it("does not hand it the unbounded one it was given", () => {
    const env = buildChildEnv(
      { DATABASE_URL: BASE },
      buildMigrateUrl(BASE, 5000),
    );
    expect(env.DATABASE_URL).not.toBe(BASE);
  });

  /**
   * A bare `{ DATABASE_URL }` drops `PATH` and the child dies with ENOENT
   * before it ever reaches the database.
   */
  it("keeps the rest of the environment", () => {
    const env = buildChildEnv(
      { PATH: "/usr/bin", HOME: "/root" },
      buildMigrateUrl(BASE, 5000),
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/root");
  });
});

/**
 * The DECISION, not the flag that feeds it. A battery removed the refusal and
 * every test stayed green, because the runner self-executes and the only
 * instrument available was a regex over its text, which cannot tell
 * `if (isExpected(...))` from `if (true)`. All six cells are asserted here.
 */
describe("classifyPreflight", () => {
  it.each([
    ["the bound arrived", "5000", false, "ok"],
    ["the bound arrived and the opt-out is set anyway", "5000", true, "ok"],
    ["it never arrived and nobody accepted that", "0", false, "fail"],
    ["it never arrived and the opt-out accepts it", "0", true, "warn"],
    ["there was no such setting", undefined, false, "fail"],
    ["SHOW was used and nobody accepted that", "5s", false, "fail"],
  ])("%s", (_label, reported, skip, expected) => {
    expect(classifyPreflight(reported, 5000, skip)).toBe(expected);
  });

  /**
   * The refusal is the default. Anything other than an explicit opt-out has to
   * land on `fail`, because that is what stops an unbounded production
   * migration.
   */
  it("refuses by default on every wrong reading", () => {
    for (const reported of ["0", "", "5s", "1000", null, undefined]) {
      expect(classifyPreflight(reported, 5000, false)).toBe("fail");
    }
  });
});

describe("isRefusalSkipped", () => {
  it("is engaged only by the exact opt-out value", () => {
    expect(isRefusalSkipped({ [PREFLIGHT_ENV]: PREFLIGHT_OFF })).toBe(true);
  });

  /**
   * `=false` and `=0` both satisfy a truthiness test, which is why this is an
   * equality check against one word, the same shape the other armed switches in
   * this product use.
   */
  it.each([["true"], ["1"], ["OFF"], ["off "], [""], ["yes"]])(
    "is not engaged by %s",
    (value) => {
      expect(isRefusalSkipped({ [PREFLIGHT_ENV]: value })).toBe(false);
    },
  );

  it("is not engaged when the variable is absent", () => {
    expect(isRefusalSkipped({})).toBe(false);
  });
});

describe("the drizzle-kit invocation", () => {
  /**
   * Asserted as one ordered string. A bag of substrings passes on an argv whose
   * flag has drifted away from the value it is supposed to bound.
   */
  it("runs migrate against this package's own config", () => {
    expect(buildDrizzleKitArgv().join(" ")).toBe(
      `migrate --config ${DRIZZLE_CONFIG_PATH}`,
    );
  });
});

describe("the runner's source", () => {
  const runner = fs.readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../lib/db/src/migrate.ts",
    ),
    "utf8",
  );
  // Trailing comments come off too, not just whole comment LINES. Measured: a
  // mutant that left the old line as a trailing comment satisfied every regex
  // below, including the one added specifically to stop it. Over-stripping is
  // safe here because these assertions are one-directional.
  const code = runner.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  /**
   * `./index` opens the runtime pool at module load, against the UNBOUNDED
   * URL, and leaves it open. A migration command that imported it would hold a
   * connection for the whole migration and defeat its own purpose. Comments are
   * stripped first: this file's docblock names the module it must not import.
   */
  it("does not import the module that opens the runtime pool", () => {
    // The SPECIFIER, not the `from` clause. A battery defeated the first
    // version of this with a bare `import "./index";`, which has no `from`,
    // still executes the module, and still opens the pool. Typecheck is green
    // on it, so nothing else catches it either.
    expect(code).not.toMatch(/["']\.\/index["']/);
    expect(code).toMatch(/from\s+"\.\/migrate-url"/);
  });

  /**
   * The URL carries the database password and a deploy log is kept for ever.
   */
  it("never prints the URL it built", () => {
    // `fail(...)` is a printing call too: it hands its message to
    // `console.error`. Scanning only `console.*` left every `fail(...)` message
    // unexamined, which is the larger population and the one carrying
    // interpolated detail. Both are scanned now.
    const printed = [
      ...(code.match(/console\.(log|warn|error)\([\s\S]*?\);/g) ?? []),
      ...(code.match(/\bfail\([\s\S]*?\);/g) ?? []),
    ];
    expect(printed.length).toBeGreaterThan(6);
    for (const call of printed) {
      expect(call).not.toContain("migrateUrl");
      expect(call).not.toContain("process.env.DATABASE_URL");
      expect(call).not.toContain("${raw}");
    }
  });

  /**
   * `status` is null when a child is killed, and `process.exit(null)` exits
   * ZERO. Without this branch a killed migration reports a successful deploy.
   */
  it("treats a signalled child as a failure", () => {
    expect(code).toMatch(/signal\s*!==\s*null/);
  });

  /**
   * A signal must reach the MIGRATION, not just this wrapper. Measured: with
   * no relay a SIGTERM to this process alone re-parents drizzle-kit to init
   * and it runs to completion against production with nobody watching.
   */
  /**
   * Forwarding a signal is a request, not an outcome. A child that IGNORES
   * SIGTERM and then exits 0 would have that 0 copied straight out, reporting
   * a cancelled deploy as a successful one, so the signal is LATCHED and the
   * latch decides regardless of what the child eventually says.
   */
  it("latches a cancellation so an ignored signal cannot report success", () => {
    expect(code).toMatch(/cancelledBy\s*=\s*sig/);
    expect(code).toMatch(/if\s*\(cancelledBy\s*!==\s*null\)/);
    // NOT an ordering assertion. An earlier version pinned this branch as
    // coming before the exit code is read, and a battery showed that ordering
    // is not load-bearing: `fail` throws into the top-level catch, which sets
    // exitCode 1 either way, so the mutant that moved it still behaved
    // correctly. Pinning it scored inert code as protected.
  });

  /**
   * A child that ignores the signal must not hold the deploy open for ever,
   * and the escalation timer must not itself be a reason to stay alive.
   */
  it("escalates to SIGKILL after a bounded grace, on an unref'd timer", () => {
    expect(code).toMatch(/child\.kill\("SIGKILL"\)/);
    expect(code).toMatch(/SIGNAL_GRACE_MS\)\.unref\(\)/);
  });

  /**
   * Belt and braces, and labelled as such rather than as a defence. Measured on
   * Node 22: `child.kill()` on a reaped pid RETURNS FALSE, it does not throw,
   * so this guard is inert for the case its first docblock claimed. It is kept
   * because killing a process this one no longer owns can still raise EPERM,
   * and the cost is two lines.
   */
  it("does not let a failed kill escape the relay", () => {
    expect(code).toMatch(/try\s*\{\s*child\.kill\(sig\);\s*\}\s*catch/);
  });

  it("forwards a signal to the migration child", () => {
    expect(code).toMatch(/process\.once\("SIGTERM"/);
    expect(code).toMatch(/process\.once\("SIGINT"/);
    expect(code).toMatch(/child\.kill\(sig\)/);
    // Left attached they keep the loop referenced and the process never exits.
    expect(code).toMatch(/removeListener\("SIGTERM"/);
    expect(code).toMatch(/removeListener\("SIGINT"/);
  });

  /**
   * `process.exit()` forces exit with writes to stderr still pending, and on
   * Linux stderr to a pipe is async. Measured on Node 22: with 200KB already
   * written to that descriptor the refusal line did not survive. The deploy log
   * is this command's only evidence, so nothing may exit that way.
   */
  it("never calls process.exit", () => {
    expect(code).not.toMatch(/process\.exit\(/);
    expect(code).toMatch(/process\.exitCode\s*=/);
  });

  /**
   * The companion to the branch above, and the reason that fallback is `1`
   * rather than `0`. A battery flipped it and nothing noticed: an exit status
   * of null with no signal would then report a migration that did not run as a
   * successful pre-deploy.
   */
  it("falls back to a failing exit code, not a passing one", () => {
    expect(code).toMatch(/process\.exitCode\s*=\s*code\s*\?\?\s*1/);
  });

  /**
   * `spawnSync` BLOCKS the event loop, and the preflight has just closed a
   * connection whose FIN is queued rather than written. Blocking on the same
   * tick means the child connects while our socket is still open, and any
   * endpoint that accepts one connection terminates it. Measured: 8 of 8 runs
   * died with "Connection terminated unexpectedly" and applied no migration,
   * which broke both local harnesses while this suite stayed green. Awaiting an
   * async child lets the loop turn by construction.
   */
  it("does not block the event loop across the spawn", () => {
    expect(code).not.toContain("spawnSync");
    expect(code).toMatch(/child\.once\("close"/);
  });

  /**
   * WHAT IS LEFT FOR A SCAN, now that the decisions are extracted.
   *
   * The env the child gets, and the verdict the preflight acts on, used to be
   * literals inside this file, so the only instrument was a regex, and a regex
   * cannot tell `if (isExpected(...))` from `if (true)`. Both are functions in
   * `migrate-url.ts` now with their own tests, so the ONLY thing still worth
   * scanning is that this file calls them rather than open-coding the same
   * thing beside them. That is a much smaller claim, and it is one a regex can
   * actually make.
   */
  it("delegates the child environment to the tested builder", () => {
    expect(code).toMatch(/env:\s*buildChildEnv\(process\.env,\s*migrateUrl\)/);
    expect(code).not.toMatch(/env:\s*\{/);
  });

  it("delegates the preflight verdict to the tested classifier", () => {
    expect(code).toMatch(/classifyPreflight\(/);
    expect(code).toMatch(/isRefusalSkipped\(process\.env\)/);
    // The old inline forms, which are what a regex could not distinguish from
    // a hard-coded decision.
    expect(code).not.toMatch(/const skip\s*=\s*(true|false)/);
    expect(code).not.toMatch(/if\s*\(\s*isExpectedLockTimeout\(/);
  });

  it("connects the preflight on the bounded URL, not the raw one", () => {
    expect(code).toMatch(/connectionString:\s*migrateUrl/);
  });

  /**
   * `connectionTimeoutMillis` covers connect and handshake ONLY. A peer that
   * completes the handshake and then stops answering left the read waiting on
   * the kernel default, two hours, with the deploy blocked.
   */
  it("bounds the preflight read as well as its connect", () => {
    expect(code).toMatch(/connectionTimeoutMillis:\s*PREFLIGHT_DEADLINE_MS/);
    expect(code).toMatch(/query_timeout:\s*PREFLIGHT_DEADLINE_MS/);
  });

  /**
   * `error` is the one event that throws when unhandled, and pg-pool re-emits
   * what an idle client throws.
   */
  it("listens for the preflight pool's errors", () => {
    expect(code).toMatch(/pool\.on\("error"/);
  });

  /**
   * Cleanup must not replace the failure that brought us here.
   */
  it("does not let closing the pool mask the real error", () => {
    expect(code).toMatch(/pool\.end\(\)\.catch\(/);
  });

  it("names the opt-out exactly once, and only as the shared constant", () => {
    expect(code).toContain("PREFLIGHT_ENV");
    expect(code).not.toContain(`"${PREFLIGHT_ENV}"`);
    expect(code).not.toContain(`"${PREFLIGHT_OFF}"`);
  });
});
