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
  generateTempPassword,
  type ResetDeps,
} from "./set-password";

/**
 * A recording stand-in for the database side. `applyReset` invokes the
 * `recordCredential` callback the way the real transaction does, so the ordering
 * guarantee is exercised rather than assumed.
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
    },
    ...overrides,
  };

  return { deps, calls, hashed, recorded };
}

describe("resetPassword", () => {
  it("reports usage and touches nothing when no email is given", async () => {
    const { deps, calls } = fakeDeps();

    expect(await resetPassword(undefined, deps)).toEqual({ status: "usage" });
    expect(await resetPassword("", deps)).toEqual({ status: "usage" });
    expect(await resetPassword("   ", deps)).toEqual({ status: "usage" });

    // The point is not the return value but that nothing was generated,
    // recorded or written for an invocation that was a mistake.
    expect(calls).toEqual([]);
  });

  it("refuses an unknown email instead of creating the account", async () => {
    const { deps, calls, recorded } = fakeDeps();
    // Replace findUser in place rather than through `overrides` so it still
    // writes to `calls`. The assertion below is mostly negative, and a negative
    // assertion against a dead recorder passes for the wrong reason — the
    // `findUser:` entry is the positive control that proves it is live.
    deps.findUser = async (email) => {
      calls.push(`findUser:${email}`);
      return undefined;
    };

    expect(await resetPassword("nobody@tmeco.com", deps)).toEqual({
      status: "unknown-email",
      email: "nobody@tmeco.com",
    });

    // No password generated, none hashed, none applied, none recorded. A mutant
    // that "helpfully" creates the missing account fails here.
    expect(calls).toEqual(["findUser:nobody@tmeco.com"]);
    expect(recorded).toEqual([]);
  });

  it("looks the account up by the normalised email", async () => {
    const { deps, calls } = fakeDeps();

    const outcome = await resetPassword("  Ryan@TMECO.com  ", deps);

    expect(calls[0]).toBe("findUser:ryan@tmeco.com");
    expect(outcome).toMatchObject({ email: "ryan@tmeco.com" });
  });

  it("records exactly the password it hashed", async () => {
    const { deps, hashed, recorded } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", deps);

    // The failure this guards against is silent and unrecoverable: hash one
    // string, hand the operator a different one, and the account is bricked with
    // a password nobody knows. Assert the two are the same value, not merely
    // that both happened.
    expect(hashed).toEqual(["generated-pw"]);
    expect(recorded).toEqual([
      { email: "rwilliamson@tmeco.com", password: "generated-pw" },
    ]);
  });

  it("applies the hash of the generated password, not the plaintext", async () => {
    const { deps, calls } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", deps);

    expect(calls).toContain("applyReset:7:hash-of(generated-pw)");
    // Belt and braces: the plaintext must never be what reaches the database.
    expect(calls.some((c) => c.includes("applyReset:7:generated-pw"))).toBe(
      false,
    );
  });

  it("records the credential through applyReset, before it commits", async () => {
    const { deps, calls } = fakeDeps();

    await resetPassword("rwilliamson@tmeco.com", deps);

    const recordedAt = calls.indexOf("recordCredential");
    const startedAt = calls.findIndex((c) => c.startsWith("applyReset:7:"));
    const committedAt = calls.indexOf("applyReset:committed");

    // Ordering IS the guarantee: a credential written after the commit can be
    // lost while the new password is already live, which locks the account out
    // permanently. Calling it outside applyReset entirely would put it before
    // startedAt and fail here too.
    expect(startedAt).toBeGreaterThanOrEqual(0);
    expect(recordedAt).toBeGreaterThan(startedAt);
    expect(recordedAt).toBeLessThan(committedAt);
  });

  it("propagates a failed credential write so the change can roll back", async () => {
    const { deps } = fakeDeps({
      recordCredential() {
        throw new Error("disk full");
      },
    });

    // resetPassword must not swallow this. The real applyReset runs the callback
    // inside db.transaction, so the throw is what aborts the password change and
    // leaves the old password working.
    await expect(resetPassword("rwilliamson@tmeco.com", deps)).rejects.toThrow(
      "disk full",
    );
  });

  it("returns the account name and the number of sessions revoked", async () => {
    const { deps } = fakeDeps();

    expect(await resetPassword("rwilliamson@tmeco.com", deps)).toEqual({
      status: "reset",
      email: "rwilliamson@tmeco.com",
      name: "Ryan Williamson",
      revokedSessions: 4,
    });
  });
});

describe("normaliseEmail", () => {
  it("trims and lowercases, matching how accounts are stored and looked up", () => {
    expect(normaliseEmail("  Ryan@TMECO.com ")).toBe("ryan@tmeco.com");
  });
});

describe("generateTempPassword", () => {
  it("is url-safe and long enough to be worth generating", () => {
    const pw = generateTempPassword();
    // 9 random bytes in base64url = 12 chars, ~72 bits.
    expect(pw).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  it("does not repeat", () => {
    const seen = new Set(
      Array.from({ length: 50 }, () => generateTempPassword()),
    );
    expect(seen.size).toBe(50);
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
