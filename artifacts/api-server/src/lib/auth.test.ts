import { describe, it, expect } from "vitest";
import type { Request } from "express";
import {
  hashPassword,
  verifyPassword,
  newSessionToken,
  hashToken,
  sessionCookieOptions,
  readCookie,
  SESSION_COOKIE,
} from "./auth";

describe("password hashing", () => {
  it("verifies a correct password and rejects a wrong one", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    expect(hash).not.toBe("correct-horse-battery-staple"); // never plaintext
    expect(await verifyPassword("correct-horse-battery-staple", hash)).toBe(
      true,
    );
    expect(await verifyPassword("wrong", hash)).toBe(false);
  });

  it("returns false (does not throw) on a malformed stored hash", async () => {
    expect(await verifyPassword("anything", "not-a-bcrypt-hash")).toBe(false);
  });
});

describe("session tokens", () => {
  it("mints unique tokens and hashes them deterministically", () => {
    const a = newSessionToken();
    const b = newSessionToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(20);
    // The stored value is the hash, never the raw token, and it is stable.
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toBe(a);
    expect(hashToken(a)).not.toBe(hashToken(b));
  });
});

describe("sessionCookieOptions", () => {
  it("is httpOnly and lax so the token is not script-readable", () => {
    const opts = sessionCookieOptions();
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("lax");
    expect(opts.path).toBe("/");
    expect(opts.maxAge).toBeGreaterThan(0);
  });
});

describe("readCookie", () => {
  const asReq = (cookie?: string) =>
    ({ headers: cookie ? { cookie } : {} }) as unknown as Request;

  it("extracts a named cookie from the header", () => {
    expect(readCookie(asReq(`${SESSION_COOKIE}=abc123`), SESSION_COOKIE)).toBe(
      "abc123",
    );
    expect(
      readCookie(
        asReq(`other=x; ${SESSION_COOKIE}=abc123; more=y`),
        SESSION_COOKIE,
      ),
    ).toBe("abc123");
  });

  it("returns null when the header or cookie is absent", () => {
    expect(readCookie(asReq(), SESSION_COOKIE)).toBeNull();
    expect(readCookie(asReq("other=x"), SESSION_COOKIE)).toBeNull();
  });
});
