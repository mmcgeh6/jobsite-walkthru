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
  buildDrizzleKitArgv,
  buildMigrateUrl,
  isExpectedLockTimeout,
} from "@workspace/db/migrate-url";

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
describe("the parameter name", () => {
  it("is lock_timeout", () => {
    expect(LOCK_TIMEOUT_PARAM).toBe("lock_timeout");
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
    expect(() => buildMigrateUrl("host=localhost dbname=db", 5000)).toThrow();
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
    expect(LOCK_TIMEOUT_READBACK_SQL).toContain("setting");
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
    const READER_STATEMENT_BUDGET_MS = 30_000;
    expect(LOCK_TIMEOUT_MS).toBeLessThan(READER_STATEMENT_BUDGET_MS / 4);
  });

  it("is far above the longest measured gap inside one of this product's transactions", () => {
    const LONGEST_MEASURED_IN_TRANSACTION_MS = 78.2;
    expect(LOCK_TIMEOUT_MS).toBeGreaterThan(
      LONGEST_MEASURED_IN_TRANSACTION_MS * 20,
    );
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
  const code = runner
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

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
    const printed = code.match(/console\.(log|warn|error)\([\s\S]*?\);/g) ?? [];
    expect(printed.length).toBeGreaterThan(0);
    for (const call of printed) {
      expect(call).not.toContain("migrateUrl");
      expect(call).not.toContain("DATABASE_URL");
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
   * The companion to the branch above, and the reason that fallback is `1`
   * rather than `0`. A battery flipped it and nothing noticed: an exit status
   * of null with no signal would then report a migration that did not run as a
   * successful pre-deploy.
   */
  it("falls back to a failing exit code, not a passing one", () => {
    expect(code).toMatch(/process\.exit\(\s*code\s*\?\?\s*1\s*\)/);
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
   * A bare env object drops PATH and the child dies with ENOENT.
   */
  it("spreads the existing environment into the child", () => {
    expect(code).toMatch(/\.\.\.process\.env/);
  });

  it("names the opt-out exactly once, and only as the shared constant", () => {
    expect(code).toContain("PREFLIGHT_ENV");
    expect(code).not.toContain(`"${PREFLIGHT_ENV}"`);
    expect(code).not.toContain(`"${PREFLIGHT_OFF}"`);
  });

  /**
   * The refusal has to be DERIVED from the environment. A battery replaced the
   * whole expression with `true` and all 33 tests stayed green, which turns the
   * refusal into a permanent warning and lets a server that never received the
   * parameter migrate unbounded. That is the entire failure this command
   * exists to prevent, and it was invisible because the happy path returns
   * before the flag is ever read.
   */
  it("derives the skip from the environment rather than hard-coding it", () => {
    expect(code).toMatch(
      /const skip\s*=\s*process\.env\[PREFLIGHT_ENV\]\s*===\s*PREFLIGHT_OFF/,
    );
  });
});
