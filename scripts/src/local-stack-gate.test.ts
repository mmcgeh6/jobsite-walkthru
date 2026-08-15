import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The local stack is a script rather than a module, so it is tested the way
 * `check-render-config` tests its gate: as a PROCESS, by its exit code.
 *
 * Both cases here come from a cross-model review of the first version, and both
 * were real. They are process tests rather than unit tests because the defects
 * lived in process behaviour: which database a run writes to, and what code a
 * caller actually observes.
 */
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const STACK = path.join(REPO_ROOT, "scripts/local-stack.mjs");
const SEED = path.join(REPO_ROOT, "scripts/local-stack-seed.mjs");

/** Run a script with a clean-ish env, never inheriting the developer's .env. */
function run(
  script: string,
  env: Record<string, string> = {},
  args: string[] = [],
) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
  });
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
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("target 127.0.0.1:55432");
    expect(result.stdout).not.toContain("db.example.com");
    expect(result.stderr).not.toContain("db.example.com");
  });

  /**
   * The half the assertion above cannot see. It proves what the seed WOULD do,
   * and a dry run that quietly wrote anyway would satisfy every line of it.
   */
  it("writes nothing at all on a dry run", () => {
    const result = run(SEED, {}, ["--dry-run"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing was written");
    // The words the real path prints once it has inserted. Their absence is
    // what separates "did not write" from "did not say".
    expect(result.stdout).not.toMatch(/Seeded\./);
    expect(result.stdout).not.toMatch(/sign in/);
  });

  /**
   * A typo must not seed. `--dry-runn` silently ignored is the same accident
   * the flag was added to prevent, arriving through the flag itself.
   */
  it("refuses an argument it does not recognise rather than seeding", () => {
    const result = run(SEED, {}, ["--dry-runn"]);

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
    // The printed target and the address the connection actually tried are one
    // string, built by one function. Asserting both here is what stops the dry
    // run drifting into a description of something the real run does not do:
    // if they ever diverge, the two `localhost:1` below stop agreeing.
    expect(result.stdout).toContain("target localhost:1");
    expect(result.stderr).toContain("cannot reach the database at localhost:1");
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
