import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The local stack is a script rather than a module, so it is tested the way
 * `check-render-config` tests its gate: as a PROCESS, by its exit code and its
 * output. They are process tests rather than unit tests because every defect
 * they pin lived in process behaviour: which database a run writes to, whether
 * it writes at all, and what code a caller actually observes.
 *
 * Every case here came from a review round finding something real, so the list
 * grows; do not treat any count written in prose as current.
 */
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const STACK = path.join(REPO_ROOT, "scripts/local-stack.mjs");
const SEED = path.join(REPO_ROOT, "scripts/local-stack-seed.mjs");

/**
 * A throwaway data directory, so no test here can write FILES into the
 * developer's own stack even if the subject regresses.
 *
 * CONTAINMENT, NOT TIDINESS. The seed defaults `DATA_DIR` to
 * `<repo>/.local-stack`, which is the developer's real one, and the first
 * version of this file DID write there: measured on 2026-08-15, projects went 4
 * to 5 and findings 20 to 25 on a single run. That was fixed by making the seed
 * exit earlier, which means containment rested entirely on the thing under
 * test. This is the structural half, and it is what lets a dry-run test assert
 * on the FILESYSTEM rather than on the transcript.
 *
 * IT CONTAINS THE FILESYSTEM AND NOT THE DATABASE, and that distinction is the
 * whole reason the tests below that do not pass `--dry-run` also pass a
 * `LOCAL_STACK_DATABASE_URL` on port 1. This directory only redirects the
 * JPEGs; the default connection string still points at 127.0.0.1:55432, which
 * is the live stack. Measured while mutation-testing this very branch: the
 * mutant that makes the argument guard ignore an unrecognised flag ran the seed
 * for real and put six more projects into the developer's database, because the
 * test that exists to kill that mutant carried no database override.
 */
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "local-stack-tests-"));

/**
 * A loopback address nothing can be listening on: port 1 needs root to bind.
 * Passes the seed's loopback guard, so the code path under test is unchanged,
 * and cannot reach a database, so a regression fails to connect instead of
 * writing.
 */
const UNREACHABLE_LOOPBACK = "postgres://postgres:postgres@localhost:1/x";

afterAll(() => {
  // mkdtempSync leaves a directory per run otherwise, on every `pnpm run test`,
  // for ever. Thirteen had already accumulated in os.tmpdir() on this machine.
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

/** Run a script with a clean-ish env, never inheriting the developer's .env. */
function run(
  script: string,
  env: Record<string, string> = {},
  args: string[] = [],
) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    // Deliberately short, and deliberately shorter than vitest's own budget.
    // `spawnSync` BLOCKS the worker thread, so vitest cannot preempt it and its
    // 5s default `testTimeout` is inert here; whatever is set on this line is
    // the real bound on a hang. Every case in this file is measured in tens of
    // milliseconds, so this is still around a hundredfold headroom. The seed's
    // own `connectionTimeoutMillis` is kept below it, so a slow connect reports
    // the script's message rather than being killed from out here.
    timeout: 4_000,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      LOCAL_STACK_DATA_DIR: path.join(SCRATCH, "data"),
      // The database half of the containment, and it is not belt-and-braces.
      // Measured: with only the data directory redirected, a mutant that made
      // `--dry-run` fall through to the seeding path still wrote two projects
      // into the live stack, because every dry-run case resolves the DEFAULT
      // connection string and that is 127.0.0.1:55432. Moving the default port
      // to 1, which cannot be bound without root, makes the whole file
      // unreachable rather than only unwritable.
      //
      // WHAT THIS TRADES AWAY, said plainly: no test here asserts that the real
      // default port is 55432 any more. That is the cost of not being able to
      // touch it, and it is the right way round: a wrong default is a loud
      // failure the first time anyone runs the stack, while a test that seeds a
      // developer's database is silent.
      LOCAL_STACK_DB_PORT: "1",
      ...env,
    },
  });

  // A timeout or a spawn failure leaves `status` null and `signal` SIGTERM, and
  // every assertion below then reads "expected null to be 2" with nothing
  // anywhere naming the timeout. Fail on the real reason instead.
  if (result.error) {
    throw new Error(
      `${path.basename(script)} did not run to completion: ` +
        `${(result.error as NodeJS.ErrnoException).code ?? "error"} ` +
        `(signal ${result.signal ?? "none"}). ${result.error.message}`,
    );
  }
  return result;
}

describe("local-stack seeding refuses a database that is not its own", () => {
  /**
   * WHY THESE ASK FOR `--dry-run` RATHER THAN LETTING THE SEED RUN.
   *
   * The first version of this block proved the guard by expecting a CONNECTION
   * FAILURE: run the seed with a remote `DATABASE_URL`, and if it exited 2
   * having named loopback, it must have ignored the remote address. That reads
   * the wrong signal. It is not the refusal that produced the 2, it is nothing
   * listening on 127.0.0.1:55432, so the assertion held only while the
   * developer was NOT running the harness this repository ships.
   *
   * Both halves of that were measured on 2026-08-15, and the second is the one
   * that matters. With the stack up the seed CONNECTED and exited 0, so the
   * test failed. It also succeeded: one run of this single test inserted a
   * project, a report and five findings into the developer's database and wrote
   * five JPEGs to disk. Counted before and after, projects went 4 to 5 and
   * findings 20 to 25. A test that mutates the machine it is measuring is worse
   * than a test that fails on it.
   *
   * `--dry-run` resolves the target and applies the guard without opening a
   * connection, so what these assert is the decision itself rather than a
   * side effect of it, and the result is the same whether or not anything is
   * listening on any port.
   */
  it("ignores DATABASE_URL entirely, even when it points somewhere remote", () => {
    const result = run(
      SEED,
      { DATABASE_URL: "postgres://user:pw@db.example.com:5432/production" },
      ["--dry-run"],
    );

    // Exit 0 is load-bearing here and is NOT the old 2. A dry run that refused
    // would exit 2 naming the host it refused, so asserting 0 plus the target
    // line rules out both failure shapes: the remote host was neither used nor
    // refused, because it was never consulted.
    //
    // The port is 1 because `run()` sets it there for containment, not because
    // it is the product default. What this proves is unchanged: the host came
    // from the built-in loopback template rather than from `DATABASE_URL`.
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("target 127.0.0.1:1");
    expect(result.stdout).not.toContain("db.example.com");
    expect(result.stderr).not.toContain("db.example.com");
  });

  /**
   * The half the assertion above cannot see: what the seed DID, not what it
   * said.
   *
   * THIS TEST USED TO BE HOLLOW, and its own docstring admitted it while
   * reading as if it were a strength. It asserted the absence of two stdout
   * strings, which separates "did not SAY Seeded" from "said Seeded" and says
   * nothing whatsoever about writing. Measured by mutation: adding a
   * `mkdirSync` plus `writeFileSync` inside the seed's dry-run branch, before
   * its `process.exit(0)`, left the whole file GREEN and put the write in the
   * developer's real `.local-stack`.
   *
   * So it asserts the filesystem now. `LOCAL_STACK_DATA_DIR` points at a path
   * that does not exist, and the real seed path would have to CREATE it
   * (`fs.mkdirSync(reportDir, { recursive: true })`), which makes its continued
   * absence the observation.
   */
  it("writes nothing at all on a dry run", () => {
    const dataDir = path.join(SCRATCH, "dry-run-must-not-create-this");
    expect(fs.existsSync(dataDir)).toBe(false);

    const result = run(SEED, { LOCAL_STACK_DATA_DIR: dataDir }, ["--dry-run"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing was written");
    // The observation. Everything below is corroboration, not the assertion.
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(result.stdout).not.toMatch(/Seeded\./);
    expect(result.stdout).not.toMatch(/sign in/);
  });

  /**
   * A typo must not seed. `--dry-runn` silently ignored is the same accident
   * the flag was added to prevent, arriving through the flag itself.
   */
  it("refuses an argument it does not recognise rather than seeding", () => {
    // NOT a dry run, deliberately: the point is that the guard stops a typo
    // BEFORE the seeding path, which makes this the one case here that would
    // write for real if the guard regressed. Measured while mutation-testing
    // this branch: the very mutant this test exists to kill seeded the
    // developer's live stack six times over.
    //
    // The override is a SECOND layer, not the only one. `run()` already pins
    // `LOCAL_STACK_DB_PORT` to 1 for every case, so this is already unreachable
    // without it. It is spelled out here anyway because this is the case where
    // being wrong writes to a real database, and a later edit that gives this
    // test its own port would otherwise silently remove the only thing
    // stopping it.
    const result = run(
      SEED,
      { LOCAL_STACK_DATABASE_URL: UNREACHABLE_LOOPBACK },
      ["--dry-runn"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/unrecognised argument/i);
    expect(result.stdout).not.toContain("target ");
  });

  it("refuses a LOCAL_STACK_DATABASE_URL whose host is not loopback", () => {
    // Asked as a dry run for the same reason as above, and the refusal is
    // reached before any connection either way, so this measures the guard.
    const result = run(
      SEED,
      {
        LOCAL_STACK_DATABASE_URL:
          "postgres://user:pw@db.example.com:5432/production",
      },
      ["--dry-run"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/refusing to seed/i);
    expect(result.stderr).toMatch(/not loopback/i);
    // A refusal that still announced the target would mean the guard ran after
    // the resolution was already published, which is the order that lets a
    // later edit connect first and refuse second.
    expect(result.stdout).not.toContain("target ");
  });

  /**
   * The hole a cross-model review found in the version above, confirmed against
   * the real driver before it was fixed.
   *
   * `pg` honours a `host` QUERY PARAMETER, and it beats the host in the
   * authority section. So `postgres://u:pw@localhost/db?host=db.example.com`
   * reads as `localhost` to `new URL()`, passes a loopback check written that
   * way, and connects to `db.example.com`. The guard predates the dry run; what
   * made this urgent is that the dry run would have printed a confident
   * `localhost` over a run that was seeding someone else's server.
   *
   * The fix asks `pg` for `connectionParameters` rather than parsing the query
   * string here, so this stays true if the driver grows another way to say it.
   */
  it("refuses a loopback URL whose query parameter redirects pg elsewhere", () => {
    const result = run(
      SEED,
      {
        LOCAL_STACK_DATABASE_URL:
          "postgres://u:pw@localhost/db?host=db.example.com",
      },
      ["--dry-run"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/refusing to seed/i);
    // Naming the host it is really going to, not the one in the URL.
    expect(result.stderr).toContain("db.example.com");
    expect(result.stdout).not.toContain("target ");
  });

  it("accepts an explicitly local override", () => {
    // Deliberately NOT a dry run: this is the one case that exercises the real
    // connection path, and port 1 cannot be bound without root, so it fails to
    // CONNECT rather than being refused and it cannot write. The distinction is
    // the whole point: the guard must not reject loopback.
    const result = run(SEED, {
      LOCAL_STACK_DATABASE_URL: "postgres://postgres:postgres@localhost:1/x",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).not.toMatch(/refusing to seed/i);
    expect(result.stdout).toContain("target localhost:1");
    expect(result.stderr).toContain("cannot reach the database at localhost:1");

    /**
     * THE ONE ASSERTION HERE THE SEED DOES NOT AUTHOR, and the reason the two
     * above are not enough on their own.
     *
     * A previous version of this comment claimed those two strings agreeing
     * proved the printed target matches where the connection really went. They
     * cannot disagree: both are the same `describeTarget()` call, printed
     * twice. Measured by mutation: repointing the real client at
     * `127.0.0.1:2` left both of them green while the process connected
     * somewhere else entirely.
     *
     * `ECONNREFUSED 127.0.0.1:1` comes from the OS through pg. It is the only
     * thing in this output that reports where the socket actually went, so it
     * is what makes the pair above mean anything. The seed now builds ONE
     * client for the guard, the printed line and the connection, and this is
     * what holds that together from the outside.
     */
    // Either address family. Where `localhost` resolves to both ::1 and
    // 127.0.0.1 (stock macOS, stock Debian, but not this box and not GitHub's
    // ubuntu runners), Node's Happy Eyeballs reports both, and a check pinned to
    // one of them is red on those machines only.
    expect(result.stderr).toMatch(/ECONNREFUSED (?:127\.0\.0\.1|\[?::1\]?):1/);
  });

  /**
   * The bypass a security review found after the `?host=` one was closed, and
   * the worst of the three because it ENDED IN A REASSURING MESSAGE.
   *
   * `new URL()` accepts an opaque scheme, so a connection string pasted without
   * its `postgres://` prefix parses: the "scheme" becomes the username and the
   * hostname comes out empty, at which point pg falls back to its own default
   * of `localhost`. The loopback guard then approved it, the run retargeted at
   * whatever sits on loopback:5432, and the target line printed
   * `localhost:5432/unter2@prod.example.com:5432/tmeprod`, with the tail of the
   * password inside the database name.
   */
  it("refuses a connection string that is missing its postgres:// scheme", () => {
    const result = run(
      SEED,
      { LOCAL_STACK_DATABASE_URL: "dbuser:hunter2@prod.example.com:5432/db" },
      ["--dry-run"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/must start with postgres:\/\//i);
    // It must not have been resolved to pg's localhost default and waved past.
    expect(result.stdout).not.toContain("target ");
    // And the refusal must not repeat any part of what was pasted. The scheme
    // is the USERNAME in this exact failure, so echoing "the scheme" leaks it.
    expect(result.stderr).not.toContain("hunter2");
    expect(result.stderr).not.toContain("dbuser");
    expect(result.stderr).not.toContain("prod.example.com");
  });

  /**
   * The half the check above missed on its first attempt, found by a red team
   * after the no-scheme case was closed.
   *
   * ONE MISSING SLASH keeps `parsed.protocol` equal to "postgres:" and moves
   * the entire authority into the path, so a check written against the protocol
   * passes and pg falls back to its own `localhost` default. It is the same
   * reassuring-localhost failure as the case above, one keystroke away from a
   * correct Render URL, and it printed the whole password on stdout. The empty
   * authority form is refused for the same reason: it silently resolves to
   * loopback on pg's default port rather than the stack's.
   */
  it.each([
    [
      "a dropped slash after the scheme",
      "postgres:/tme_user:Rw9xQ2vLp0@dpg-abc.oregon-postgres.render.com:5432/db",
    ],
    ["no authority at all", "postgres:///somedb"],
  ])("refuses %s", (_name, url) => {
    const result = run(SEED, { LOCAL_STACK_DATABASE_URL: url }, ["--dry-run"]);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/must start with postgres:\/\//i);
    expect(result.stdout).not.toContain("target ");
    expect(result.stdout).not.toContain("Rw9xQ2vLp0");
    expect(result.stderr).not.toContain("Rw9xQ2vLp0");
  });

  /**
   * The malformed path had no test at all, and it was echoing the raw value.
   *
   * A string reaches here precisely because a human pasted it, which is exactly
   * when it is a real deployed credential rather than the `postgres:postgres`
   * default. A single underscore in the username is enough: `_` is not legal in
   * a URL scheme, so an ordinary Render connection string lands here.
   */
  it("names a malformed URL without repeating it", () => {
    const result = run(
      SEED,
      {
        LOCAL_STACK_DATABASE_URL:
          "tme_user:Rw9xQ2vLp0@dpg-abc123.oregon-postgres.render.com:5432/tme_prod",
      },
      ["--dry-run"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/is not a URL/i);
    expect(result.stderr).not.toContain("Rw9xQ2vLp0");
    expect(result.stderr).not.toContain("tme_user");
    expect(result.stderr).not.toContain("oregon-postgres.render.com");
    // Refused for being malformed, not mistaken for a host pg guessed out of
    // it: pg reads this shape as a host of "base" if it is asked at all.
    expect(result.stderr).not.toContain("refusing to seed base");
  });

  /**
   * `new Client()` is not an inert constructor. pg reads `sslcert`, `sslkey`
   * and `sslrootcert` with `readFileSync` while parsing the string, so building
   * it outside a guard turned a missing file into an uncaught ENOENT with a raw
   * stack trace and exit 1, breaking the header's promise of exit 2 on any
   * failure. It also meant a `--dry-run`, documented as opening nothing, did a
   * FILE READ.
   */
  it("exits 2 with a message when the connection settings cannot be read", () => {
    const result = run(
      SEED,
      {
        LOCAL_STACK_DATABASE_URL:
          "postgres://u:pw@db.example.com:5432/x?sslrootcert=/nope/missing.pem",
      },
      ["--dry-run"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/could not read the connection settings/i);
    expect(result.stderr).not.toContain("at Object.openSync");
  });

  /**
   * Credentials. The default URL carries `postgres:postgres`, and this line is
   * printed on EVERY run, including the ones a developer pastes into a card.
   */
  it("prints the target without the credentials in the URL", () => {
    const result = run(
      SEED,
      { LOCAL_STACK_DATABASE_URL: "postgres://someone:hunter2@127.0.0.1:1/x" },
      ["--dry-run"],
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("target 127.0.0.1:1");
    expect(result.stdout).not.toContain("hunter2");
    expect(result.stdout).not.toContain("someone");
  });
});

describe("local-stack reports the exit code it documents", () => {
  /**
   * The defect this pins: `die()` used to schedule `process.exit` on an unref'd
   * timer and then return. With no child holding the loop open Node exited
   * naturally with 0, so a missing prerequisite read as success. This repo's
   * rule is that a gate which checked nothing must not be mistakable for a pass.
   */
  it("exits 2, not 0, when PGLITE_PATH is missing", () => {
    const result = run(STACK);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("PGLITE_PATH");
  });

  /**
   * The half of that defect these inputs actually reach, and the reason this
   * assertion is about the MESSAGE COUNT rather than the exit code.
   *
   * Reverting `die` to the scheduled exit still produced 2 here, because the
   * flow ran on, spawned a child, and the timer fired before that child died.
   * So the exit code alone cannot tell the two versions apart at this input,
   * and a test that only checked it would have been measuring nothing. What
   * does separate them is visible: the old version reported the missing
   * PGLITE_PATH, carried on, and then reported "points at undefined" and a
   * missing PGLITE_SOCKET_PATH, three fatal messages for one fault.
   */
  it("stops at the first fatal error rather than cascading", () => {
    const result = run(STACK);

    const fatals = result.stderr.match(/^local-stack: /gm) ?? [];
    expect(fatals).toHaveLength(1);
    expect(result.stderr).not.toContain("points at undefined");
  });

  it("exits 2, not 0, when PGLITE_PATH points at nothing", () => {
    const result = run(STACK, {
      PGLITE_PATH: path.join(REPO_ROOT, "does-not-exist.js"),
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("does not exist");
  });
});

describe("local-stack rejects a bad port where it reads it", () => {
  /**
   * `Number("nope")` is NaN, which used to travel: into the connection URL as a
   * literal "NaN" and into `net.connect`, surfacing much later as an opaque
   * driver error or a wait that never ends.
   *
   * The second case is a defect introduced BY the first fix and caught by
   * running it. This validation happens at module load, and `die` reaches
   * `shuttingDown`, which is a `let` that was still declared below it. A bad
   * port printed the right message and then died of a ReferenceError with exit
   * 1, so the contract was broken by the code meant to enforce it. These assert
   * the exit code as well as the message for exactly that reason.
   */
  it.each([
    ["nope", "not a number"],
    ["99999", "out of range"],
    ["0", "below the first valid port"],
    ["-1", "negative"],
  ])("exits 2 for LOCAL_STACK_DB_PORT=%s (%s)", (value) => {
    const result = run(STACK, { LOCAL_STACK_DB_PORT: value });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("LOCAL_STACK_DB_PORT");
    expect(result.stderr).not.toContain("ReferenceError");
  });

  it("names the port variable, not the URL, when the seed's port is bad", () => {
    // The seed builds its default URL from this port. Before validation it
    // failed with "LOCAL_STACK_DATABASE_URL is not a URL", blaming a variable
    // the caller had not set.
    const result = run(SEED, { LOCAL_STACK_DB_PORT: "nope" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("LOCAL_STACK_DB_PORT");
    expect(result.stderr).not.toContain("LOCAL_STACK_DATABASE_URL");
  });
});
