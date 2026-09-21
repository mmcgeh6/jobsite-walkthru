import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  hashPassword,
  hashToken,
  SESSION_COOKIE,
  SESSION_COOKIE_PARENT_DOMAIN,
} from "../lib/auth";

// Drizzle query results are steered per-test through this variable. The mock
// builder below is a thenable that resolves to it for every awaited query, which
// is enough for the auth flows under test (single-row lookups + insert/delete
// whose return value the routes ignore).
let selectResult: unknown[] = [];

// The token hashes each DELETE statement names, one entry per statement. A
// count cannot tell "ended both sessions" from "ended the first one twice",
// and the NUMBER of statements is under test too: a caller chooses how many
// cookies to send, so one statement per cookie is work an unauthenticated
// request gets to multiply.
const deleteStatements: string[][] = [];

/**
 * The bound values inside a drizzle condition. inArray carries the bare array
 * of values among its query chunks, so reading them back says which sessions a
 * statement ends rather than how many statements ran.
 */
function hashesIn(condition: unknown): string[] {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return [];
  const values: string[] = [];
  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) continue;
    for (const value of chunk)
      if (typeof value === "string") values.push(value);
  }
  return values;
}

// reports.ts (pulled in by routes/index) imports gemini at module load; stub it
// so importing the router never reaches the real SDK.
vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));

// Steers `verifyPassword` the same way `selectResult` steers the database, and
// exactly one test turns it on: the throttle test, whose subject is the failure
// COUNTER and not bcrypt.
//
// Every other login test keeps the real compare, so the cost-12 work factor and
// the equal-time path for an unknown email are still exercised end to end by
// "returns a generic 401 for an unknown email", "returns a generic 401 for a
// wrong password", and "logs in with the correct password". Those three pay it
// once each. The throttle test paid it ELEVEN times for an assertion that reads
// `expect(res.status).toBe(429)`, which no amount of bcrypt makes truer: the
// route's guard is `entry.count >= MAX_FAILS` and it cannot tell why a login
// failed. That was ~3.3s of the api-server suite, it was the single most
// expensive test in the repo, and it was the first thing to fall over whenever
// the machine was busy.
//
// Do NOT widen this to the whole file to make the suite faster. The moment no
// test runs a real compare, "the password check works" stops being covered and
// nothing goes red.
let skipRealPasswordCompare = false;

vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return {
    ...actual,
    verifyPassword: (plaintext: string, hash: string) =>
      skipRealPasswordCompare
        ? Promise.resolve(false)
        : actual.verifyPassword(plaintext, hash),
  };
});

vi.mock("@workspace/db", () => {
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of [
    "select",
    "from",
    "where",
    "innerJoin",
    "limit",
    "values",
    "groupBy",
    "orderBy",
    "set",
    "returning",
  ]) {
    c[m] = () => c;
  }
  c.then = (resolve) => resolve(selectResult);
  return {
    db: {
      select: () => c,
      insert: () => c,
      delete: () => ({
        ...c,
        where: (condition: unknown) => {
          deleteStatements.push(hashesIn(condition));
          return c;
        },
      }),
      update: () => c,
      transaction: async (fn: (tx: unknown) => unknown) => fn(c),
      // Built at module load by routes/projects.ts, so its absence fails this
      // whole suite's import rather than a test.
      $count: () => ({}),
    },
    usersTable: {},
    sessionsTable: {},
    reportsTable: {},
    findingsTable: {},
    projectsTable: {},
    // Needed even though nothing here queries it: this file mounts the whole
    // router, and routes/projects.ts builds its count subqueries at module
    // load, so an export missing from this mock fails the IMPORT rather than a
    // test. That is why the failure reads as the entire suite collapsing.
    reportJobsTable: {},
  };
});

let app: express.Express;
let tempDataDir: string;
let passwordHash: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-test-"));
  process.env.DATA_DIR = tempDataDir;
  passwordHash = await hashPassword("correct-horse-battery");

  const router = (await import("./index")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    next();
  });
  app.use("/api", router);
});

afterAll(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

describe("auth gate", () => {
  it("blocks unauthenticated access to report data", async () => {
    const res = await request(app).get("/api/reports");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });

  it("blocks unauthenticated access to the PDF and screenshot routes", async () => {
    const pdf = await request(app).get("/api/reports/1/pdf");
    expect(pdf.status).toBe(401);
    const shot = await request(app).get(
      "/api/reports/1/screenshots/frame_1.jpg",
    );
    expect(shot.status).toBe(401);
  });

  it("blocks unauthenticated access to stats, a single report, and generate", async () => {
    // Every report route sits behind the same parent-router gate; assert each so
    // a future route-wiring change cannot silently expose one of them.
    expect((await request(app).get("/api/reports/stats")).status).toBe(401);
    expect((await request(app).get("/api/reports/1")).status).toBe(401);
    const gen = await request(app).post("/api/reports/generate");
    expect(gen.status).toBe(401);
  });

  // The promise in the comment above only holds if this list grows with the
  // router. It did not: /projects shipped behind requireAuth but unasserted, and
  // deleting the middleware from routes/index.ts left the whole suite green.
  // The jobsite list names client sites that have not been announced publicly.
  // The picker's three routes, asserted here for the reason the comment above
  // gives and one of its own: two of them STREAM BYTES off the mounted disk, and
  // the third permanently replaces a picture in a document that is delivered to
  // the client's general contractor. Their own test file mounts this router
  // directly, so an auth assertion written there would pass with the gate
  // deleted.
  it("blocks unauthenticated access to the frame picker", async () => {
    const list = await request(app).get("/api/reports/1/findings/2/frames");
    expect(list.status).toBe(401);
    expect(list.body).toEqual({ error: "Authentication required" });

    const thumb = await request(app).get(
      "/api/reports/1/findings/2/frames/3/thumbnail",
    );
    expect(thumb.status).toBe(401);

    const full = await request(app).get(
      "/api/reports/1/findings/2/frames/3/image",
    );
    expect(full.status).toBe(401);

    const choose = await request(app)
      .post("/api/reports/1/findings/2/frame")
      .send({ frame_index: 1, expected_revision: 1 });
    expect(choose.status).toBe(401);
    expect(choose.body).toEqual({ error: "Authentication required" });
  });

  it("blocks unauthenticated access to the project list", async () => {
    const res = await request(app).get("/api/projects");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });

  it("blocks unauthenticated access to the job list", async () => {
    // The router scopes every query to req.user, so without this gate an
    // unauthenticated request would reach a handler whose scoping key is
    // undefined. It answers 401 itself as a second line of defence, but the
    // mount is what has to hold.
    const res = await request(app).get("/api/jobs");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });

  // The list above only holds if it grows with the router, and this is the entry
  // that most needs it: the folder-link route can CREATE a shared link inside
  // the client's own Dropbox, so an unauthenticated caller reaching it would be
  // making access-control objects in somebody else's storage.
  //
  // IT HAS TO BE ASSERTED HERE rather than in the route's own test file.
  // `reports-dropbox-folder-link.test.ts` mounts the reports router directly,
  // while `requireAuth` is applied on the parent mount in routes/index.ts, so an
  // auth assertion over there would answer 409 or 200 and prove nothing while
  // reading as coverage.
  it("blocks unauthenticated access to the Dropbox folder link", async () => {
    const res = await request(app).post("/api/reports/1/dropbox-folder-link");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });

  // Its sibling write, for the same reason: it is the other route on this screen
  // that reaches the client's Dropbox, and it was never asserted either.
  it("blocks unauthenticated access to the Dropbox push", async () => {
    const res = await request(app).post("/api/reports/1/dropbox-sync");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });

  it("returns 401 for /auth/me without a session", async () => {
    const res = await request(app).get("/api/auth/me");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });
});

describe("POST /auth/login", () => {
  it("rejects a request with missing credentials (400)", async () => {
    const res = await request(app).post("/api/auth/login").send({});
    expect(res.status).toBe(400);
  });

  it("returns a generic 401 for an unknown email", async () => {
    selectResult = [];
    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "nobody@tmeco.com", password: "whatever" });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Invalid email or password" });
  });

  it("returns a generic 401 for a wrong password", async () => {
    selectResult = [
      { id: 1, email: "ryan@tmeco.com", name: "Ryan", passwordHash },
    ];
    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "ryan@tmeco.com", password: "wrong-password" });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Invalid email or password" });
  });

  it("logs in with the correct password, sets an httpOnly cookie, and never returns the hash", async () => {
    selectResult = [
      { id: 1, email: "ryan@tmeco.com", name: "Ryan", passwordHash },
    ];
    const res = await request(app)
      .post("/api/auth/login")
      // Mixed-case email proves the lookup is case-insensitive.
      .send({ email: "Ryan@TMECO.com", password: "correct-horse-battery" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: { id: 1, email: "ryan@tmeco.com", name: "Ryan" },
    });
    expect(JSON.stringify(res.body)).not.toContain(passwordHash);

    const setCookie = res.headers["set-cookie"]?.[0] ?? "";
    expect(setCookie).toContain("sid=");
    expect(setCookie).toContain("HttpOnly");
  });

  // This test used to carry an inline 30s budget and a comment arguing that the
  // eleven real bcrypt compares were irreducible because removing them "would
  // weaken what the test covers". That was wrong, and it was wrong in this
  // repo's recurring shape: the comment described a property (equal response
  // time for an unknown email, so accounts cannot be enumerated) that NOTHING
  // here asserts. There is no timing assertion in this file. The only assertion
  // below is on a status code produced by a counter.
  //
  // So the compare is stubbed for this one test and the budget is gone. See
  // `skipRealPasswordCompare` at the top of the file for what still covers the
  // real bcrypt path.
  it("throttles (429) after too many failed attempts for one email", async () => {
    selectResult = []; // unknown email → every attempt fails
    skipRealPasswordCompare = true;
    const email = "throttle-me@tmeco.com";
    try {
      for (let i = 0; i < 10; i++) {
        await request(app)
          .post("/api/auth/login")
          .send({ email, password: "wrong" });
      }
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email, password: "wrong" });
      expect(res.status).toBe(429);
    } finally {
      // try/finally, not a bare reset after the assertion: a failing expect
      // throws, and leaking this flag would silently disarm the real password
      // check for every test that runs after it.
      skipRealPasswordCompare = false;
    }
  });
});

describe("authenticated access", () => {
  it("reaches /auth/me with a valid, unexpired session cookie", async () => {
    selectResult = [
      {
        id: 1,
        email: "ryan@tmeco.com",
        name: "Ryan",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        // requireAuth compares the session's fingerprint against the account's
        // current hash, so a fixture standing in for that join has to carry
        // BOTH sides. Omit them and the middleware hashes undefined, which
        // reads as a 500 rather than as a missing fixture.
        passwordHash,
        credentialFingerprint: hashToken(passwordHash),
      },
    ];
    const res = await request(app)
      .get("/api/auth/me")
      .set("Cookie", "sid=any-token-the-mock-ignores");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: { id: 1, email: "ryan@tmeco.com", name: "Ryan" },
    });
  });

  // The gate lives on the parent router (routes/index.ts), so the only thing
  // proving a logged-in user still *reaches* a /reports handler is a request
  // that goes all the way through it. Without this, a wiring change that made
  // requireAuth reject or swallow valid sessions would leave every 401 test
  // green while the app was unusable for real users.
  it("lets a logged-in user fetch a screenshot the report owns", async () => {
    // Two reports hold a frame with the SAME positional filename — the exact
    // collision that made the old readdir-scan serve another report's image.
    // Distinct trailing bytes make it provable which file was streamed.
    const ownFrame = path.join(tempDataDir, "report_1", "frame_1.jpg");
    const otherFrame = path.join(tempDataDir, "report_2", "frame_1.jpg");
    fs.mkdirSync(path.dirname(ownFrame), { recursive: true });
    fs.mkdirSync(path.dirname(otherFrame), { recursive: true });
    // SOI + EOI JPEG markers, with a distinguishing byte in the middle.
    fs.writeFileSync(ownFrame, Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
    fs.writeFileSync(otherFrame, Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]));

    // One row serves both awaited queries: requireAuth's session lookup reads
    // the user/expiry fields, the route's findings lookup reads screenshotPath.
    selectResult = [
      {
        id: 1,
        email: "ryan@tmeco.com",
        name: "Ryan",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        // requireAuth compares the session's fingerprint against the account's
        // current hash, so a fixture standing in for that join has to carry
        // BOTH sides. Omit them and the middleware hashes undefined, which
        // reads as a 500 rather than as a missing fixture.
        passwordHash,
        credentialFingerprint: hashToken(passwordHash),
        screenshotPath: ownFrame,
      },
    ];

    const res = await request(app)
      .get("/api/reports/1/screenshots/frame_1.jpg")
      .set("Cookie", "sid=any-token-the-mock-ignores")
      // Without this superagent discards the binary body instead of buffering.
      .responseType("blob");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/jpeg");
    // The bytes, not just the status: proves report 1's frame was served and
    // not report 2's same-named file.
    expect(Buffer.from(res.body)).toEqual(fs.readFileSync(ownFrame));
  });

  it("404s a logged-in request for a frame the report does not own", async () => {
    // Authenticated, but this report's findings do not include the requested
    // filename. A 404 (not a 401) is what proves the gate let the request
    // through and the ownership lookup — not the session check — refused it.
    //
    // The fixture deliberately does NOT plant a same-named file in another
    // report's directory. resolveOwnedScreenshotPath matches by basename
    // against THIS report's own findings and returns the stored path, so a
    // finding pointing anywhere on disk is served by design — the DB row is the
    // source of truth. Cross-report protection comes from the reportId-scoped
    // query, and is unit-tested in lib/screenshots.test.ts.
    selectResult = [
      {
        id: 1,
        email: "ryan@tmeco.com",
        name: "Ryan",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        // requireAuth compares the session's fingerprint against the account's
        // current hash, so a fixture standing in for that join has to carry
        // BOTH sides. Omit them and the middleware hashes undefined, which
        // reads as a 500 rather than as a missing fixture.
        passwordHash,
        credentialFingerprint: hashToken(passwordHash),
        screenshotPath: path.join(tempDataDir, "report_2", "frame_9.jpg"),
      },
    ];

    const res = await request(app)
      .get("/api/reports/1/screenshots/frame_1.jpg")
      .set("Cookie", "sid=any-token-the-mock-ignores");

    expect(res.status).toBe(404);
  });

  it("rejects an expired session with 401", async () => {
    selectResult = [
      {
        id: 1,
        email: "ryan@tmeco.com",
        name: "Ryan",
        expiresAt: new Date(Date.now() - 1000), // already expired
      },
    ];
    const res = await request(app)
      .get("/api/auth/me")
      .set("Cookie", "sid=any-token-the-mock-ignores");

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Authentication required" });
  });
});

// Session tokens are 43 base64url characters, and sign out filters by that
// shape before hashing, so a test token has to look like one.
const TOKEN_REAL = "r".repeat(43);
const TOKEN_PLANTED = "p".repeat(43);
const TOKEN_SAME = "s".repeat(43);

describe("sign out with a planted second cookie", () => {
  const clears = (res: { headers: Record<string, unknown> }) =>
    (res.headers["set-cookie"] as unknown as string[]) ?? [];
  const pathOf = (setCookie: string) =>
    /Path=([^;]*)/.exec(setCookie)?.[1] ?? "";
  const logout = (cookie?: string) => {
    const req = request(app).post("/api/auth/logout");
    return cookie ? req.set("Cookie", cookie) : req;
  };

  beforeEach(() => {
    deleteStatements.length = 0;
    selectResult = [];
  });

  it("ends every session the request presented, in one statement", async () => {
    // The requester holds both tokens, so destroying both grants nothing and
    // is the only way out: ending one leaves the other alive for its 30 day
    // TTL while the screen says signed out.
    const res = await logout(
      `${SESSION_COOKIE}=${TOKEN_PLANTED}; ${SESSION_COOKIE}=${TOKEN_REAL}`,
    );

    expect(res.status).toBe(204);
    expect(deleteStatements).toHaveLength(1);
    expect(deleteStatements[0]).toEqual([
      hashToken(TOKEN_PLANTED),
      hashToken(TOKEN_REAL),
    ]);
  });

  it("costs ONE statement however many cookies the caller sends", async () => {
    // This route takes no session, and Node's 16KB header ceiling still fits
    // around three hundred token-shaped values, so a statement per value is
    // an amplifier a bare curl aims at a pool of ten connections.
    const flood = Array.from(
      { length: 300 },
      (_v, i) => `${SESSION_COOKIE}=${`t${i}`.padEnd(43, "x")}`,
    ).join("; ");

    const res = await logout(flood);

    expect(res.status).toBe(204);
    expect(deleteStatements).toHaveLength(1);
    expect(deleteStatements[0]).toHaveLength(300);
  });

  it("does not hash a value that cannot be a session token", async () => {
    // Every token in the table was minted as 43 base64url characters, so a
    // value of any other shape cannot match a row and hashing it is work a
    // caller gets to ask for at will.
    const junk = Array.from(
      { length: 500 },
      (_v, i) => `${SESSION_COOKIE}=t${i}`,
    ).join("; ");

    const res = await logout(junk);

    expect(res.status).toBe(204);
    expect(deleteStatements).toEqual([]);
  });

  it("names a repeated token once", async () => {
    await logout(
      `${SESSION_COOKIE}=${TOKEN_SAME}; ${SESSION_COOKIE}=${TOKEN_SAME}`,
    );

    expect(deleteStatements[0]).toEqual([hashToken(TOKEN_SAME)]);
  });

  it("ends the session for the value requireAuth would have accepted", async () => {
    // requireAuth hashes the DECODED cookie value. Hashing the raw one here
    // would answer 204 while the row it meant to delete lives on. %41 is an
    // ordinary "A", which also puts the decode before the shape filter: the
    // raw string is 45 characters and would be discarded unread.
    const decoded = `A${"b".repeat(42)}`;

    await logout(`${SESSION_COOKIE}=%41${"b".repeat(42)}`);

    expect(deleteStatements[0]).toEqual([hashToken(decoded)]);
  });

  it("clears the host-only cookie and the plant at every path it could hold", async () => {
    // A plant is only sent if its Path matches this request, and a clear only
    // removes a cookie whose path it names exactly. Naming just "/" leaves a
    // Path=/api plant in place, and with it a permanent 401 on every request.
    const res = await logout(
      `${SESSION_COOKIE}=${TOKEN_PLANTED}; ${SESSION_COOKIE}=${TOKEN_REAL}`,
    );

    const emitted = clears(res);
    const hostOnly = emitted.filter(
      (c) => !c.includes("Domain=") && c.includes(`${SESSION_COOKIE}=;`),
    );
    // Its PATH matters as much as the domain ones: cleared at /api it leaves
    // the browser holding a session cookie at / after sign out.
    expect(hostOnly).toHaveLength(1);
    expect(pathOf(hostOnly[0])).toBe("/");
    const cleared = emitted
      .filter((c) => c.includes(`Domain=${SESSION_COOKIE_PARENT_DOMAIN}`))
      .map(pathOf)
      .sort();
    // Written out rather than read back from the helper the route uses: an
    // expectation derived from the code under test agrees with it however
    // wrong it is.
    expect(cleared).toEqual(
      [
        "/",
        "/api",
        "/api/",
        "/api/auth",
        "/api/auth/",
        "/api/auth/logout",
      ].sort(),
    );
  });

  it("still ends one session for one cookie, and none for none", async () => {
    const one = await logout(`${SESSION_COOKIE}=${TOKEN_REAL}`);
    expect(one.status).toBe(204);
    expect(deleteStatements).toEqual([[hashToken(TOKEN_REAL)]]);

    deleteStatements.length = 0;
    const none = await logout();
    expect(none.status).toBe(204);
    expect(deleteStatements).toEqual([]);
  });
});

describe("signing in removes a planted cookie", () => {
  it("emits the session cookie and nothing but the domain-scoped clears", async () => {
    // Authenticating is the one moment the person is definitely who they say
    // they are, so it is the right moment to drop a cookie a sibling host
    // planted at the parent domain. The count is asserted because a host-only
    // clear added here would sign the person straight back out, and a pair of
    // some() checks cannot see an extra cookie.
    selectResult = [
      { id: 1, email: "ryan@tmeco.com", name: "Ryan", passwordHash },
    ];

    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "ryan@tmeco.com", password: "correct-horse-battery" });

    expect(res.status).toBe(200);
    const emitted = (res.headers["set-cookie"] as unknown as string[]) ?? [];
    // One session cookie and one clear per path a plant could sit at under
    // /api/auth/login, counted rather than sampled: a host-only clear added
    // here would sign the person straight back out and a some() check cannot
    // see an extra cookie.
    expect(emitted).toHaveLength(7);
    expect(
      emitted.filter((c) => c.includes("HttpOnly") && !c.includes("Domain=")),
    ).toHaveLength(1);
    expect(
      emitted
        .filter(
          (c) =>
            c.includes(`Domain=${SESSION_COOKIE_PARENT_DOMAIN}`) &&
            c.includes(`${SESSION_COOKIE}=;`),
        )
        .map((c) => /Path=([^;]*)/.exec(c)?.[1] ?? "")
        .sort(),
    ).toEqual(
      [
        "/",
        "/api",
        "/api/",
        "/api/auth",
        "/api/auth/",
        "/api/auth/login",
      ].sort(),
    );
  });
});
