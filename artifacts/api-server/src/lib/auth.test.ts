import { describe, it, expect } from "vitest";
import type { Request } from "express";
import {
  hashPassword,
  verifyPassword,
  newSessionToken,
  hashToken,
  sessionCookieOptions,
  sessionCookieClearOptions,
  readCookie,
  readCookieValues,
  decodeCookieValue,
  SESSION_TOKEN_SHAPE,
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

  it("carries the __Host- prefix and the attributes the prefix demands", () => {
    // Outside explicit local development the name is prefixed, and a browser
    // stores a __Host- cookie only when it is Secure, host-only and Path=/.
    // Pinned together: a name with the prefix and options without Secure is a
    // cookie the browser silently drops, and nobody can sign in.
    expect(process.env.NODE_ENV).not.toBe("development");
    expect(SESSION_COOKIE).toBe("__Host-sid");
    const opts = sessionCookieOptions();
    expect(opts.secure).toBe(true);
    expect(opts.path).toBe("/");
    expect(opts).not.toHaveProperty("domain");
  });

  it("clears with the same attributes, minus the lifetime", () => {
    const { maxAge: _ttl, ...set } = sessionCookieOptions();
    expect(sessionCookieClearOptions()).toEqual(set);
    expect(sessionCookieClearOptions()).not.toHaveProperty("maxAge");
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

describe("readCookieValues", () => {
  const asReq = (cookie?: string) =>
    ({ headers: cookie ? { cookie } : {} }) as unknown as Request;

  it("returns every value carrying the name, in header order", () => {
    expect(
      readCookieValues(
        asReq(`${SESSION_COOKIE}=planted; other=x; ${SESSION_COOKIE}=real`),
        SESSION_COOKIE,
      ),
    ).toEqual(["planted", "real"]);
  });

  it("returns the value exactly as it arrived, undecoded", () => {
    // This list answers how many cookies of this name the browser sent, and
    // that answer cannot depend on each value being decodable. Decoding is the
    // caller's step, through decodeCookieValue, so a malformed plant is still
    // counted rather than silently dropped out of the duplicate check.
    expect(
      readCookieValues(asReq(`${SESSION_COOKIE}=a%2Bb`), SESSION_COOKIE),
    ).toEqual(["a%2Bb"]);
    expect(
      readCookieValues(asReq(`${SESSION_COOKIE}=a%ZZb`), SESSION_COOKIE),
    ).toEqual(["a%ZZb"]);
  });

  it("returns an empty list when the header or the cookie is absent", () => {
    expect(readCookieValues(asReq(), SESSION_COOKIE)).toEqual([]);
    expect(readCookieValues(asReq("other=x"), SESSION_COOKIE)).toEqual([]);
  });
});

describe("readCookie with more than one match", () => {
  const asReq = (cookie?: string) =>
    ({ headers: cookie ? { cookie } : {} }) as unknown as Request;

  it("returns null rather than the first of two", () => {
    // A sibling host can plant a second cookie of the same name. Picking one
    // is choosing which of two credentials to believe, so ambiguous is
    // treated as absent and the caller refuses.
    expect(
      readCookie(
        asReq(`${SESSION_COOKIE}=planted; ${SESSION_COOKIE}=real`),
        SESSION_COOKIE,
      ),
    ).toBeNull();
  });

  it("still returns the single value when there is exactly one", () => {
    expect(
      readCookie(asReq(`other=x; ${SESSION_COOKIE}=real`), SESSION_COOKIE),
    ).toBe("real");
  });

  it("still treats malformed percent-encoding as no cookie", () => {
    expect(
      readCookie(asReq(`${SESSION_COOKIE}=a%ZZb`), SESSION_COOKIE),
    ).toBeNull();
  });
});

describe("decodeCookieValue", () => {
  it("decodes what the browser percent-encoded", () => {
    expect(decodeCookieValue("a%2Bb")).toBe("a+b");
  });

  it("answers null on malformed encoding rather than throwing", () => {
    // A gate that 500s is a worse gate. Null reaches the caller as "no usable
    // cookie", which is a 401 on the read path and nothing to delete on the
    // sign out path.
    expect(decodeCookieValue("a%ZZb")).toBeNull();
  });
});

describe("the session token shape", () => {
  it("is what every minted token looks like", () => {
    // Sign out filters by this before hashing, so a value that cannot be a
    // token costs nothing. That is only sound while every token in the
    // sessions table was minted here.
    for (let i = 0; i < 100; i += 1) {
      expect(newSessionToken()).toMatch(SESSION_TOKEN_SHAPE);
    }
  });

  it("rejects what a caller can put in a Cookie header", () => {
    expect(SESSION_TOKEN_SHAPE.test("")).toBe(false);
    expect(SESSION_TOKEN_SHAPE.test("t1")).toBe(false);
    expect(SESSION_TOKEN_SHAPE.test("a".repeat(42))).toBe(false);
    expect(SESSION_TOKEN_SHAPE.test("a".repeat(44))).toBe(false);
    expect(SESSION_TOKEN_SHAPE.test(`${"a".repeat(42)}+`)).toBe(false);
    expect(SESSION_TOKEN_SHAPE.test(`${"a".repeat(42)}=`)).toBe(false);
    // Anchored at BOTH ends: 43 valid characters with anything in front of
    // them is not a token, and an unanchored pattern would accept it.
    expect(SESSION_TOKEN_SHAPE.test(`+${"a".repeat(43)}`)).toBe(false);
    expect(SESSION_TOKEN_SHAPE.test(`${"a".repeat(43)}+`)).toBe(false);
  });
});
