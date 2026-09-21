import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { Request } from "express";
import {
  hashPassword,
  verifyPassword,
  newSessionToken,
  hashToken,
  sessionCookieOptions,
  readCookie,
  readCookieValues,
  decodeCookieValue,
  plantedCookiePaths,
  SESSION_TOKEN_SHAPE,
  SESSION_COOKIE,
  SESSION_COOKIE_PARENT_DOMAIN,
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

describe("SESSION_COOKIE_PARENT_DOMAIN", () => {
  it("is the registrable domain the app is served from", () => {
    // The scope a sibling host can plant a cookie in, and therefore the only
    // scope a clear can reach. It is NOT the scope the session is set in:
    // sessionCookieOptions stays host-only.
    expect(SESSION_COOKIE_PARENT_DOMAIN).toBe("tmeco.com");
    expect(sessionCookieOptions()).not.toHaveProperty("domain");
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

describe("plantedCookiePaths", () => {
  it("names every path a cookie reaching this request could have been set at", () => {
    // RFC 6265 path matching accepts the request path, every ancestor, and
    // each ancestor with a trailing slash, and those are all DIFFERENT
    // cookies. A clear removes only the path it names, so the recovery has to
    // name the whole set or a plant survives it.
    expect(plantedCookiePaths("/api/auth/me")).toEqual([
      "/",
      "/api",
      "/api/",
      "/api/auth",
      "/api/auth/",
      "/api/auth/me",
    ]);
  });

  it("is the root alone for a root request", () => {
    expect(plantedCookiePaths("/")).toEqual(["/"]);
    expect(plantedCookiePaths("")).toEqual(["/"]);
  });

  it("omits the trailing-slash form of the last segment, which cannot match", () => {
    expect(plantedCookiePaths("/probe")).toEqual(["/", "/probe"]);
  });

  it("ignores a query string, which is not part of the cookie path", () => {
    expect(plantedCookiePaths("/api/jobs?limit=5")).toEqual([
      "/",
      "/api",
      "/api/",
      "/api/jobs",
    ]);
  });

  it("names the trailing-slash form when the request itself carries one", () => {
    // Express serves /api/auth/me/ as well as /api/auth/me, and the two are
    // different cookie paths. Deriving from segments loses the trailing
    // slash, and a plant sitting there survives the recovery.
    expect(plantedCookiePaths("/api/auth/me/")).toEqual([
      "/",
      "/api",
      "/api/",
      "/api/auth",
      "/api/auth/",
      "/api/auth/me",
      "/api/auth/me/",
    ]);
  });

  it("keeps a doubled slash, which is its own path to a browser", () => {
    expect(plantedCookiePaths("/api//jobs")).toEqual([
      "/",
      "/api",
      "/api/",
      "/api//",
      "/api//jobs",
    ]);
  });

  it("reaches the deepest route this API serves", () => {
    // Written out rather than computed. The assertion and the code it checks
    // must not share a derivation, or a truncation is invisible to both: the
    // first version of this capped the list at twelve and silently stopped
    // four paths short of the frame image routes.
    expect(
      plantedCookiePaths("/api/reports/12/findings/3/frames/1/thumbnail"),
    ).toEqual([
      "/",
      "/api",
      "/api/",
      "/api/reports",
      "/api/reports/",
      "/api/reports/12",
      "/api/reports/12/",
      "/api/reports/12/findings",
      "/api/reports/12/findings/",
      "/api/reports/12/findings/3",
      "/api/reports/12/findings/3/",
      "/api/reports/12/findings/3/frames",
      "/api/reports/12/findings/3/frames/",
      "/api/reports/12/findings/3/frames/1",
      "/api/reports/12/findings/3/frames/1/",
      "/api/reports/12/findings/3/frames/1/thumbnail",
    ]);
  });

  it("drops a path a Set-Cookie cannot carry", () => {
    // `;` and `<` are legal in a URL path and a browser does not encode
    // them, and the cookie serialiser refuses both. Emitting one THROWS,
    // which inside requireAuth turns the 401 recovery into a 500 that clears
    // nothing, so the path is left out and its clean ancestors still go.
    expect(plantedCookiePaths("/api/reports/1;x/pdf")).toEqual([
      "/",
      "/api",
      "/api/",
      "/api/reports",
      "/api/reports/",
    ]);
    expect(plantedCookiePaths("/api/a<b")).toEqual(["/", "/api", "/api/"]);
  });

  it("stays bounded in BYTES, not only in count", () => {
    // The count cap says nothing about the length of each path, and the
    // path is the caller's to choose: 32 clears of a 500 character path
    // overflow the 16KB header buffer of a stock client, so the recovery
    // response becomes the one response nobody can read.
    const long = `/api/reports/${"x".repeat(600)}/a/b/c/d/e/f`;

    const paths = plantedCookiePaths(long);

    expect(paths.join("").length).toBeLessThanOrEqual(1024);
    expect(paths).toContain("/");
    expect(paths).toContain("/api");
  });

  it("keeps more than the deepest real route needs", () => {
    // Pins the cap from BELOW. Without this, lowering it to sixteen passes
    // every other test here while truncating the deepest route at exactly
    // its own boundary.
    const twelve = `/${Array.from({ length: 12 }, (_v, i) => `s${i}`).join("/")}`;

    expect(plantedCookiePaths(twelve)).toHaveLength(24);
  });

  it("stays bounded for a path no route serves", () => {
    // The /reports mount matches by prefix, so a caller picks the depth and
    // an unbounded set would be an unbounded Set-Cookie header count.
    const deep = `/api/reports/${Array.from({ length: 200 }, (_v, i) => i).join("/")}`;

    const paths = plantedCookiePaths(deep);

    expect(paths.length).toBeLessThanOrEqual(32);
    expect(paths[0]).toBe("/");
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

describe("SESSION_COOKIE_PARENT_DOMAIN against the blueprint", () => {
  // The literal is pinned above against itself, which proves nothing. This
  // reads the host the product is actually served on: if the app moves to a
  // deeper host, a clear naming the wrong scope is a silent no-op and the
  // planted-cookie recovery stops working with nothing red.
  const blueprint = fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../..",
      "render.yaml",
    ),
    "utf8",
  );

  it("is the registrable domain of every custom domain the blueprint declares", () => {
    const domains = /^ {4}domains:\n((?: {6}- \S+\n)+)/m.exec(blueprint);
    if (domains === null) throw new Error("render.yaml declares no domains");
    const hosts = domains[1]
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^ {6}- /, ""));

    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) {
      // One label in front of it. A clear can only name ONE parent scope, so
      // `a.b.tmeco.com` would leave `b.tmeco.com` plantable and unclearable.
      expect(host).toBe(
        `${host.split(".")[0]}.${SESSION_COOKIE_PARENT_DOMAIN}`,
      );
    }
  });
});
