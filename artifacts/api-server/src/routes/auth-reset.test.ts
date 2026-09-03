import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * The two password reset routes.
 *
 * What these can show: the answers, and the property that matters most about
 * them, which is that a disarmed deployment and an armed one both answer a
 * known and an unknown address IDENTICALLY. An endpoint that refuses only the
 * addresses it does not recognise is an account oracle, and that is a mistake
 * you make once and never see, because every response looks reasonable read on
 * its own.
 *
 * What these cannot show: that redeeming a token is single use, which lives in
 * a WHERE clause. `credential-fence-gate.mjs` executes that against a real
 * engine.
 */
const sent: { to: string; link: string }[] = [];
let knownEmails: string[] = [];
let redeemedRows: { userId: number }[] = [];
let accountRows: { id: number }[] = [];
let updateCalls = 0;
const deletedSessionUserIds: number[] = [];

vi.mock("../lib/reset-delivery", () => ({
  resolveResetDelivery: () =>
    process.env.PASSWORD_RESET_DELIVERY
      ? {
          describe: "test",
          send: async (to: string, link: string) => {
            sent.push({ to, link });
          },
        }
      : null,
  resetLinkBase: () => process.env.PASSWORD_RESET_LINK_BASE ?? null,
}));

vi.mock("@workspace/db", () => {
  const select = {
    from: () => select,
    where: () => select,
    limit: () => select,
    then: (resolve: (v: unknown) => void) =>
      resolve(knownEmails.length > 0 ? [{ id: 1 }] : []),
  };
  const insert = { values: async () => undefined };
  // Two updates run in the reset transaction and they must be told apart, or a
  // test cannot distinguish "the token was refused" from "the account was
  // gone". First call is the token redemption, second is the password write.
  const tx = {
    update: () => {
      const first = updateCalls === 0;
      updateCalls += 1;
      return {
        set: () => ({
          where: () => ({
            returning: async () => (first ? redeemedRows : accountRows),
          }),
        }),
      };
    },
    delete: () => ({
      where: async (arg: unknown) => {
        deletedSessionUserIds.push(Number((arg as { __v?: number })?.__v));
      },
    }),
  };
  return {
    db: {
      select: () => select,
      insert: () => insert,
      delete: () => ({ where: async () => undefined }),
      transaction: async (fn: (t: unknown) => unknown) => fn(tx),
      $count: () => ({}),
    },
    usersTable: { id: "users.id", email: "users.email" },
    sessionsTable: { userId: "sessions.user_id" },
    passwordResetTokensTable: {},
  };
});

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (_c: unknown, v: unknown) => ({ __v: v }),
  and: (...a: unknown[]) => ({ __and: a }),
  gt: (_c: unknown, v: unknown) => ({ __v: v }),
  isNull: () => ({ __isNull: true }),
}));

const authRouter = (await import("./auth")).default;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { log: unknown }).log = {
      error: () => {},
      warn: () => {},
      info: () => {},
    };
    next();
  });
  a.use("/api/auth", authRouter);
  return a;
}

const priorDelivery = process.env.PASSWORD_RESET_DELIVERY;
const priorBase = process.env.PASSWORD_RESET_LINK_BASE;

beforeEach(() => {
  sent.length = 0;
  deletedSessionUserIds.length = 0;
  knownEmails = [];
  redeemedRows = [];
  accountRows = [{ id: 1 }];
  updateCalls = 0;
  delete process.env.PASSWORD_RESET_DELIVERY;
  delete process.env.PASSWORD_RESET_LINK_BASE;
});

afterEach(() => {
  if (priorDelivery === undefined) delete process.env.PASSWORD_RESET_DELIVERY;
  else process.env.PASSWORD_RESET_DELIVERY = priorDelivery;
  if (priorBase === undefined) delete process.env.PASSWORD_RESET_LINK_BASE;
  else process.env.PASSWORD_RESET_LINK_BASE = priorBase;
});

function arm() {
  process.env.PASSWORD_RESET_DELIVERY = "test";
  process.env.PASSWORD_RESET_LINK_BASE = "https://example.invalid/app";
}

describe("POST /api/auth/forgot-password, disarmed", () => {
  it("refuses, and sends nothing", async () => {
    knownEmails = ["pm@tmeco.com"];

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "pm@tmeco.com" });

    expect(res.status).toBe(503);
    expect(sent).toEqual([]);
  });

  it("refuses an UNKNOWN address the same way, so it is not an oracle", async () => {
    knownEmails = ["pm@tmeco.com"];
    const known = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "pm@tmeco.com" });

    knownEmails = [];
    const unknown = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "nobody@tmeco.com" });

    expect(known.status).toBe(unknown.status);
    expect(known.body).toEqual(unknown.body);
  });
});

describe("POST /api/auth/forgot-password, armed", () => {
  it("accepts a known address and sends a link to it", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "pm@tmeco.com" });

    expect(res.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("pm@tmeco.com");
    expect(sent[0].link).toContain("/reset-password?token=");
  });

  it("answers an unknown address IDENTICALLY, and sends nothing", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];
    const known = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "pm@tmeco.com" });

    sent.length = 0;
    knownEmails = [];
    const unknown = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "nobody@tmeco.com" });

    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(sent).toEqual([]);
  });

  it("never puts the token in the response, only in the link", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "pm@tmeco.com" });

    const token = sent[0].link.split("token=")[1];
    expect(token.length).toBeGreaterThan(20);
    expect(JSON.stringify(res.body)).not.toContain(token);
  });

  it("throttles repeated requests for one account", async () => {
    arm();
    knownEmails = ["throttle@tmeco.com"];
    const a = app();

    let last = 0;
    for (let i = 0; i < 8; i += 1) {
      const res = await request(a)
        .post("/api/auth/forgot-password")
        .send({ email: "throttle@tmeco.com" });
      last = res.status;
    }

    expect(last).toBe(429);
  });

  it("rejects a malformed address before doing any work", async () => {
    arm();

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "not-an-address" });

    expect(res.status).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe("POST /api/auth/reset-password", () => {
  it("refuses a password under the minimum, before touching the token", async () => {
    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "a-token", password: "short" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("12");
  });

  it("refuses a token the redeeming update did not match", async () => {
    // Expired, unknown and already used all arrive here as zero rows, and all
    // three are answered the same way on purpose.
    redeemedRows = [];

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "stale", password: "a-long-enough-password" });

    expect(res.status).toBe(400);
    expect(deletedSessionUserIds).toEqual([]);
  });

  it("sets the password and ends every session for that account", async () => {
    redeemedRows = [{ userId: 42 }];

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "good", password: "a-long-enough-password" });

    expect(res.status).toBe(204);
    expect(deletedSessionUserIds).toEqual([42]);
  });

  it("does not spend the token when the account is gone", async () => {
    // The grant and the redemption are minutes apart, so the account can be
    // removed between them. Throwing rolls the whole transaction back; a
    // return would COMMIT and mark the token spent for a change that never
    // happened, leaving somebody with a dead link and no way to ask again.
    redeemedRows = [{ userId: 42 }];
    accountRows = [];

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "good", password: "a-long-enough-password" });

    expect(res.status).toBe(500);
    expect(deletedSessionUserIds).toEqual([]);
  });
});
