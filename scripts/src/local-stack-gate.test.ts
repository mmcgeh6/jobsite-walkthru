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
function run(script: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
  });
}

describe("local-stack seeding refuses a database that is not its own", () => {
  /**
   * The defect this pins: the seed used to prefer `process.env.DATABASE_URL`.
   * `scripts/_load-env.sh` puts the repository .env into the environment for
   * the dev scripts, so a developer who had pointed that at a deployed database
   * would have had a fixture user and a fake report inserted into it. The whole
   * harness exists to keep test data away from real systems.
   */
  it("ignores DATABASE_URL entirely, even when it points somewhere remote", () => {
    const result = run(SEED, {
      DATABASE_URL: "postgres://user:pw@db.example.com:5432/production",
    });

    // It must not have tried the remote host. With nothing listening on the
    // local stack's port, the honest outcome is a connection failure naming
    // loopback, not a refusal naming example.com and not a successful insert.
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain("db.example.com");
    expect(result.stderr).toContain("127.0.0.1");
  });

  it("refuses a LOCAL_STACK_DATABASE_URL whose host is not loopback", () => {
    const result = run(SEED, {
      LOCAL_STACK_DATABASE_URL:
        "postgres://user:pw@db.example.com:5432/production",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/refusing to seed/i);
    expect(result.stderr).toMatch(/not loopback/i);
  });

  it("accepts an explicitly local override", () => {
    // Nothing is listening, so this fails to CONNECT rather than being refused.
    // The distinction is the whole point: the guard must not reject loopback.
    const result = run(SEED, {
      LOCAL_STACK_DATABASE_URL: "postgres://postgres:postgres@localhost:1/x",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).not.toMatch(/refusing to seed/i);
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
