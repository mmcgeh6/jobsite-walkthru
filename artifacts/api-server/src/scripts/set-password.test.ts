import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The module imports @workspace/db at load, which builds a real pg Pool from
// DATABASE_URL. Nothing here should open a socket, and a live Pool would leave
// an open handle, so the whole package is stubbed. Only `liveDeps` touches it,
// and every test below injects its own deps instead.
vi.mock("@workspace/db", () => ({
  db: {},
  pool: { end: vi.fn() },
  usersTable: {},
  sessionsTable: {},
}));

import {
  resetPassword,
  normaliseEmail,
  describeTarget,
  type ResetDeps,
} from "./set-password";

const TARGET = "db.example.com:5432/tme_site_visit_db";

/**
 * A recording stand-in for the database side. `applyReset` invokes the
 * `recordCredential` callback the way the real transaction does.
 *
 * READ THIS BEFORE TRUSTING THE ORDERING TESTS BELOW: this fake is hand-written
 * to satisfy the contract, so tests that assert against it prove `resetPassword`
 * DELEGATES correctly, not that the real `db.transaction` in `liveDeps` honours
 * the same ordering. A mutation run confirmed the difference matters: moving
 * `recordCredential()` out of the real transaction leaves every test here green.
 * The real transaction is unreachable without Postgres and is tracked as its own
 * piece of work.
 */
function fakeDeps(overrides: Partial<ResetDeps> = {}) {
  const calls: string[] = [];
  const hashed: string[] = [];
  const recorded: Array<{ email: string; password: string }> = [];

  const deps: ResetDeps = {
    async findUser(email) {
      calls.push(`findUser:${email}`);
      return { id: 7, name: "Ryan Williamson" };
    },
    confirm() {
      calls.push("confirm");
      return true;
    },
    async applyReset(userId, passwordHash, recordCredential) {
      calls.push(`applyReset:${userId}:${passwordHash}`);
      recordCredential();
      calls.push("applyReset:committed");
      return 4;
    },
    generatePassword() {
      calls.push("generatePassword");
      return "generated-pw";
    },
    async hash(plaintext) {
      calls.push("hash");
      hashed.push(plaintext);
      return `hash-of(${plaintext})`;
    },
    recordCredential(email, password) {
      calls.push("recordCredential");
      recorded.push({ email, password });
      return "2026-08-05T12:00:00.000Z";
    },
    ...overrides,
  };

  return { deps, calls, hashed, recorded };
}

describe("resetPassword", () => {
  it("reports usage and touches nothing when no email is given", async () => {
    const { deps, calls } = fakeDeps();

    expect(await resetPassword(undefined, TARGET, deps)).toEqual({
      status: "usage",
    });
    expect(await resetPassword("", TARGET, deps)).toEqual({ status: "usage" });
    expect(await resetPassword("   ", TARGET, deps)).toEqual({
      status: "usage",
    });

    // Negative assertion, so it needs a live recorder to mean anything: an empty
    // `calls` is also what a fake with every push removed produces. The positive
    // control is the run below, through the SAME deps object.
    expect(calls).toEqual([]);
    await resetPassword("someone@tmeco.com", TARGET, deps);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("refuses an unknown email instead of creating the account", async () => {
    const { deps, calls, recorded } = fakeDeps();
    // Replaced in place rather than through `overrides` so it still writes to
    // `calls`; the `findUser:` entry is the positive control for the mostly
    // negative assertion that follows.
    deps.findUser = async (email) => {
      calls.push(`findUser:${email}`);
      return undefined;
    };

    expect(await resetPassword("nobody@tmeco.com", TARGET, deps)).toEqual({
      status: "unknown-email",
      email: "nobody@tmeco.com",
    });

    // Nothing generated, hashed, applied or recorded. A mutant that "helpfully"
    // creates the missing account fails here. So does one that asks for
    // confirmation before knowing whether the account exists.
    expect(calls).toEqual(["findUser:nobody@tmeco.com"]);
    expect(recorded).toEqual([]);
  });

  it("changes nothing when the operator declines", async () => {
    const { deps, calls, recorded } = fakeDeps();
    deps.confirm = () => {
      calls.push("confirm");
      return false;
    };

    expect(await resetPassword("rwilliamson@tmeco.com", TARGET, deps)).toEqual({
      status: "cancelled",
      email: "rwilliamson@tmeco.com",
      name: "Ryan Williamson",
    });

    // The whole point of the prompt: declining must leave the account alone.
    expect(calls).toEqual(["findUser:rwilliamson@tmeco.com", "confirm"]);
    expect(recorded).toEqual([]);
  });

  it("asks only after the account resolves, and before anything changes", async () => {
    const { deps, calls } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", TARGET, deps);

    const askedAt = calls.indexOf("confirm");
    const lookedUpAt = calls.findIndex((c) => c.startsWith("findUser:"));
    const generatedAt = calls.indexOf("generatePassword");

    // Asking before the lookup means the prompt cannot name the account, which
    // is the only thing that catches a typo onto a DIFFERENT real PM.
    expect(askedAt).toBeGreaterThan(lookedUpAt);
    expect(askedAt).toBeLessThan(generatedAt);
  });

  it("puts the resolved name and the target database in the prompt", async () => {
    const { deps } = fakeDeps();
    let prompt = "";
    deps.confirm = (p) => {
      prompt = p;
      return true;
    };

    await resetPassword("rwilliamson@tmeco.com", TARGET, deps);

    // rvera@ vs mrivera@ and cbrown@ vs tbrown@ are both in the seeded PM list,
    // so the name is what makes a mis-targeted reset visible before it happens.
    expect(prompt).toContain("rwilliamson@tmeco.com");
    expect(prompt).toContain("Ryan Williamson");
    expect(prompt).toContain(TARGET);
  });

  it("looks the account up by the normalised email", async () => {
    const { deps, calls } = fakeDeps();

    const outcome = await resetPassword("  Ryan@TMECO.com  ", TARGET, deps);

    expect(calls[0]).toBe("findUser:ryan@tmeco.com");
    expect(outcome).toMatchObject({ email: "ryan@tmeco.com" });
  });

  it("records exactly the password it hashed", async () => {
    const { deps, hashed, recorded } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", TARGET, deps);

    // The failure this guards against is silent and unrecoverable: hash one
    // string, hand the operator a different one, and the account is bricked with
    // a password nobody knows.
    expect(hashed).toEqual(["generated-pw"]);
    expect(recorded).toEqual([
      { email: "rwilliamson@tmeco.com", password: "generated-pw" },
    ]);
  });

  it("applies the hash of the generated password, not the plaintext", async () => {
    const { deps, calls } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", TARGET, deps);

    expect(calls).toContain("applyReset:7:hash-of(generated-pw)");
    expect(calls.some((c) => c.includes("applyReset:7:generated-pw"))).toBe(
      false,
    );
  });

  it("passes recordCredential to applyReset rather than calling it itself", async () => {
    const { deps, calls } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", TARGET, deps);

    const recordedAt = calls.indexOf("recordCredential");
    const startedAt = calls.findIndex((c) => c.startsWith("applyReset:7:"));
    const committedAt = calls.indexOf("applyReset:committed");

    // Named for what it checks. Whether the REAL transaction then commits after
    // the callback is a property of db.transaction that no test here reaches —
    // see the note on fakeDeps.
    expect(startedAt).toBeGreaterThanOrEqual(0);
    expect(recordedAt).toBeGreaterThan(startedAt);
    expect(recordedAt).toBeLessThan(committedAt);
  });

  it("does not swallow a throw from recordCredential", async () => {
    const { deps } = fakeDeps({
      recordCredential() {
        throw new Error("disk full");
      },
    });

    // resetPassword must let this out. In liveDeps the callback runs inside
    // db.transaction, so the throw is what aborts the password change — that
    // abort itself is the database's behaviour, not something asserted here.
    await expect(
      resetPassword("rwilliamson@tmeco.com", TARGET, deps),
    ).rejects.toThrow("disk full");
  });

  it("returns the account name, the stamp, and the sessions revoked", async () => {
    const { deps } = fakeDeps();

    expect(await resetPassword("rwilliamson@tmeco.com", TARGET, deps)).toEqual({
      status: "reset",
      email: "rwilliamson@tmeco.com",
      name: "Ryan Williamson",
      revokedSessions: 4,
      stamp: "2026-08-05T12:00:00.000Z",
    });
  });

  it("reports zero revoked sessions as zero, not as absent", async () => {
    // The count is what the operator reads to confirm the reset bit. A PM who
    // never logged in has none, and that must not render as blank or falsy.
    const { deps } = fakeDeps({ applyReset: async () => 0 });

    expect(await resetPassword("rwilliamson@tmeco.com", TARGET, deps)).toEqual({
      status: "reset",
      email: "rwilliamson@tmeco.com",
      name: "Ryan Williamson",
      revokedSessions: 0,
      stamp: "",
    });
  });
});

describe("normaliseEmail", () => {
  it("trims and lowercases, matching how accounts are stored and looked up", () => {
    expect(normaliseEmail("  Ryan@TMECO.com ")).toBe("ryan@tmeco.com");
  });
});

describe("describeTarget", () => {
  it("names the host and database without the credentials", () => {
    const described = describeTarget(
      "postgresql://someuser:hunter2@db.example.com:5432/tme_site_visit_db",
    );

    expect(described).toBe("db.example.com:5432/tme_site_visit_db");
    expect(described).not.toContain("hunter2");
    expect(described).not.toContain("someuser");
  });

  it("does not leak the password from a URL with no authority", () => {
    // `postgresql:user:pw@host/db` (no `//`) parses as an opaque path: host is
    // empty and the password lands in pathname. Returning host+pathname would
    // print the database password to stdout, which on Render goes to log
    // aggregation.
    const described = describeTarget(
      "postgresql:someuser:hunter2@db.example.com:5432/tme_site_visit_db",
    );

    expect(described).toBe("(unparseable DATABASE_URL)");
    expect(described).not.toContain("hunter2");
  });

  it("degrades to a placeholder rather than throwing", () => {
    expect(describeTarget(undefined)).toBe("(unparseable DATABASE_URL)");
    expect(describeTarget("not a url")).toBe("(unparseable DATABASE_URL)");
  });
});

describe("the entry-point guard", () => {
  it("still runs main() when the script is invoked directly", () => {
    // The guard's dangerous direction is the silent one: if the argv[1]
    // comparison ever stops matching, the script exits 0 having reset nothing,
    // and every test above still passes because they import the logic directly.
    // Running it as a real subprocess with no email is what proves main() fired.
    // DATABASE_URL only has to parse — the usage path returns before any query.
    //
    // COST: this spawns tsx and is by far the slowest test in the package
    // (~3.3s idle, ~7.7s when the root `pnpm run test` puts three vitest
    // instances on four cores). It is kept because nothing in-process can
    // observe the guard. `timeout` is on execFileSync rather than left to
    // vitest: vitest cannot interrupt synchronous code, so without it this test
    // is bounded by nothing and a tsx stall hangs the run until CI kills the job.
    const script = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "set-password.ts",
    );

    let status = 0;
    let stderr = "";
    try {
      execFileSync("tsx", [script], {
        env: {
          ...process.env,
          DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test_unused",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15000,
        killSignal: "SIGKILL",
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      status = e.status ?? 0;
      stderr = e.stderr ?? "";
    }

    expect(status).toBe(1);
    expect(stderr).toContain("Usage: set:password <email>");
  });
});
