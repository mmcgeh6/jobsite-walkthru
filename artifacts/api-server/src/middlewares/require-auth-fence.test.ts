import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  hashToken,
  plantedCookiePaths,
  SESSION_COOKIE,
  SESSION_COOKIE_PARENT_DOMAIN,
} from "../lib/auth";

/**
 * The credential fence in requireAuth: a session is valid only under the
 * password hash it was minted with.
 *
 * These drive the middleware directly rather than through the router, because
 * the subject is the gate itself and mounting the router drags in every other
 * route's module-load work for nothing.
 *
 * The row this fake returns IS the join requireAuth performs, so a test can put
 * a session and an account into disagreement, which is the whole point. What it
 * CANNOT show is that the query really renders that join against a real engine.
 * `credential-fence-gate.mjs` executes it against Postgres for that.
 */
let joinResult: unknown[] = [];
const deletedTokenHashes: string[] = [];
// Counted so "the duplicate was refused before any lookup" is observable
// rather than inferred from the status code, which a lookup that found
// nothing would also produce.
let selectCalls = 0;

vi.mock("@workspace/db", () => {
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["select", "from", "where", "innerJoin", "limit"]) {
    c[m] = () => c;
  }
  c.then = (resolve) => resolve(joinResult);

  // The delete branch records rather than returning the join, so "the stale row
  // was dropped" is observable instead of assumed.
  const del = {
    where: (arg: unknown) => {
      deletedTokenHashes.push(String((arg as { __token?: string })?.__token));
      return Promise.resolve({ rowCount: 1 });
    },
  };
  return {
    db: {
      select: () => {
        selectCalls += 1;
        return c;
      },
      delete: () => del,
    },
    usersTable: {},
    sessionsTable: {},
  };
});

// eq() is stubbed to hand the compared value through, so the delete fake can
// report WHICH row was dropped rather than merely that one was.
vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (_col: unknown, value: unknown) => ({ __token: value }),
}));

const { requireAuth } = await import("./require-auth");

const TOKEN = "a-session-token";
const TOKEN_HASH = hashToken(TOKEN);
const CURRENT_HASH =
  "$2a$12$currentcurrentcurrentcurrentcurrentcurrentcurrentcurrent";
const OLD_HASH =
  "$2a$12$oldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldold";

function appWithProbe() {
  const app = express();
  // pino-http supplies req.log in the real app; these drive the middleware
  // directly, so the harness supplies it.
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    next();
  });
  const probe = (req: express.Request, res: express.Response) => {
    res.json({ userKeys: Object.keys(req.user ?? {}).sort(), user: req.user });
  };
  app.get("/probe", requireAuth, probe);
  // A deeper mount, because the recovery a refusal emits is derived from the
  // request path and a single-segment route cannot show that.
  app.get("/api/deep/probe", requireAuth, probe);
  app.get("/api/deep/probe;x", requireAuth, probe);
  return app;
}

function sessionRow(fingerprint: string | null) {
  return {
    id: 7,
    email: "pm@tmeco.com",
    name: "A Project Manager",
    expiresAt: new Date(Date.now() + 60_000),
    passwordHash: CURRENT_HASH,
    credentialFingerprint: fingerprint,
  };
}

function get() {
  return request(appWithProbe())
    .get("/probe")
    .set("Cookie", `${SESSION_COOKIE}=${TOKEN}`);
}

beforeEach(() => {
  joinResult = [];
  deletedTokenHashes.length = 0;
  selectCalls = 0;
});

describe("the query the fence depends on", () => {
  // The fake below hands back both columns whatever the middleware asks for,
  // so every behaviour test in this file stays green if the projection drops
  // them and the fence starts comparing undefined. That is this repository's
  // own recorded trap, a recording fake hiding a dropped column, and only
  // reading the source closes it.
  const source = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "require-auth.ts"),
    "utf8",
  );
  const projection = source.slice(
    source.indexOf(".select({"),
    source.indexOf("})", source.indexOf(".select({")),
  );

  it("selects the session's fingerprint", () => {
    expect(projection).toContain(
      "credentialFingerprint: sessionsTable.credentialFingerprint",
    );
  });

  it("selects the account hash it compares against", () => {
    expect(projection).toContain("passwordHash: usersTable.passwordHash");
  });
});

describe("requireAuth credential fence", () => {
  it("accepts a session minted under the account's current credential", async () => {
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await get();

    expect(res.status).toBe(200);
    expect(deletedTokenHashes).toEqual([]);
  });

  it("REFUSES a session minted under a credential that has since changed", async () => {
    // The racing case. This session was inserted AFTER the password change
    // committed, so nothing about its timing marks it stale. Only what it was
    // minted under does, which is why this is a fingerprint and not a clock.
    joinResult = [sessionRow(hashToken(OLD_HASH))];

    const res = await get();

    expect(res.status).toBe(401);
  });

  it("drops the refused row, so a stale session cannot accumulate", async () => {
    joinResult = [sessionRow(hashToken(OLD_HASH))];

    await get();

    expect(deletedTokenHashes).toEqual([TOKEN_HASH]);
  });

  it("accepts a session with no fingerprint, which predates the column", async () => {
    // Sessions minted before this shipped carry NULL. Refusing them would sign
    // every project manager out on deploy day; they drain within the TTL.
    joinResult = [sessionRow(null)];

    const res = await get();

    expect(res.status).toBe(200);
    expect(deletedTokenHashes).toEqual([]);
  });

  it("refuses with the SAME body as an unknown token, revealing nothing", async () => {
    joinResult = [sessionRow(hashToken(OLD_HASH))];
    const stale = await get();

    joinResult = [];
    const unknown = await get();

    expect(stale.status).toBe(unknown.status);
    expect(stale.body).toEqual(unknown.body);
  });

  it("never lets the password hash reach req.user", async () => {
    // The fence reads password_hash in order to compare it. This pins that it
    // stays a local: req.user is the projection this middleware's header
    // promises, and spreading the row into it would ship the account's hash.
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await get();

    expect(res.body.userKeys).toEqual(["email", "id", "name"]);
    expect(JSON.stringify(res.body)).not.toContain(CURRENT_HASH);
  });
});

describe("requireAuth reads the cookie the browser meant", () => {
  it("decodes a percent-encoded token before hashing it", async () => {
    // Sign out pins this on its side. Without it here, dropping the decode
    // survives every test in this file, because the fixture token happens to
    // contain nothing that needs encoding.
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await request(appWithProbe())
      .get("/probe")
      .set("Cookie", `${SESSION_COOKIE}=%61${TOKEN.slice(1)}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email: "pm@tmeco.com" });
  });
});

describe("requireAuth with two session cookies", () => {
  const both = () =>
    request(appWithProbe())
      .get("/probe")
      .set("Cookie", `${SESSION_COOKIE}=planted; ${SESSION_COOKIE}=${TOKEN}`);

  it("refuses rather than quietly using the first one", async () => {
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await both();

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
    expect(selectCalls).toBe(0);
  });

  it("clears ONLY domain-scoped cookies, never the victim's own", async () => {
    // A cookie set with Domain is a different cookie from a host-only one, so
    // this clear cannot touch the credential the person signed in with. The
    // reverse would be a gift: with a plant at a narrower Path, clearing the
    // host-only cookie leaves the planted one as the sole survivor and the
    // next request authenticates the attacker.
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await both();

    const setCookie = res.headers["set-cookie"] as unknown as string[];
    for (const cookie of setCookie) {
      expect(cookie).toContain(`${SESSION_COOKIE}=;`);
      expect(cookie).toContain(`Domain=${SESSION_COOKIE_PARENT_DOMAIN}`);
    }
    expect(
      setCookie.map((c) => /Path=([^;]*)/.exec(c)?.[1] ?? "").sort(),
    ).toEqual([...plantedCookiePaths("/probe")].sort());
  });

  it("answers 401, not 500, when the path carries a character a cookie cannot", async () => {
    // `;` is legal in a URL path, a browser sends it unencoded, and the
    // cookie serialiser throws on it. The throw lands inside requireAuth's
    // try, so the refusal became a generic 500 that cleared nothing and
    // filed an error report, from one line of curl with no session.
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await request(appWithProbe())
      .get("/api/deep/probe;x")
      .set("Cookie", `${SESSION_COOKIE}=planted; ${SESSION_COOKIE}=${TOKEN}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });

  it("names every path the plant could hold, so the refusal is recoverable", async () => {
    // Path=/ alone is not a recovery. A plant at Path=/api is sent with every
    // request under /api and is cleared by nothing, so the victim's every
    // request answers 401 for ever and re-authenticating does not help.
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];

    const res = await request(appWithProbe())
      .get("/api/deep/probe")
      .set("Cookie", `${SESSION_COOKIE}=planted; ${SESSION_COOKIE}=${TOKEN}`);

    const paths = (res.headers["set-cookie"] as unknown as string[]).map(
      (c) => /Path=([^;]*)/.exec(c)?.[1] ?? "",
    );
    expect(paths.sort()).toEqual(
      [...plantedCookiePaths("/api/deep/probe")].sort(),
    );
  });

  it("leaves the victim signed in once the planted cookie is gone", async () => {
    // The recovery, as a sequence: refuse, clear the plant, and the person's
    // own session still works on the very next request.
    joinResult = [sessionRow(hashToken(CURRENT_HASH))];
    const refused = await both();
    expect(refused.status).toBe(401);

    const after = await get();

    expect(after.status).toBe(200);
    expect(after.body.user).toMatchObject({ email: "pm@tmeco.com" });
    expect(deletedTokenHashes).toEqual([]);
  });
});
