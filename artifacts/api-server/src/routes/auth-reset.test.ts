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
const logged: unknown[] = [];

/**
 * What a logger would actually WRITE for these arguments.
 *
 * `JSON.stringify` is not that, and using it here made this file's leak test
 * vacuous: an Error's `message` and `name` are non-enumerable, so stringifying
 * one yields `{}` and the assertion passed with the raw error being logged.
 * pino serialises errors properly, so the test has to as well or it proves
 * nothing. Verified by reverting the fix: with this, the test goes red.
 */
function asWritten(entries: unknown[]): string {
  return JSON.stringify(entries, (_key, value) =>
    value instanceof Error
      ? {
          name: value.name,
          message: value.message,
          stack: value.stack,
          cause: value.cause,
        }
      : value,
  );
}
let knownEmails: string[] = [];
let redeemedRows: { userId: number }[] = [];
let accountRows: { id: number }[] = [];
let updateCalls = 0;
let deliveryHangs = false;
let deliveryRejects = false;
let deliveryTimesOut = false;
// Sends held open until a test releases or refuses them, so two requests for
// one account can be in flight at once and settle in an order the test picks.
let holdSends = false;
const held: {
  to: string;
  link: string;
  release: () => void;
  refuse: () => void;
}[] = [];
let throwWithParams = false;
const deletedSessionUserIds: number[] = [];
// Every grant statement, recorded when it is AWAITED: a builder that is built
// and never run must not count as a write.
const grantOps: string[] = [];
// The grant's own values, because the expiry the row is given is what decides
// whether a delivered link works at all, and nothing could see it before.
const grantValues: {
  tokenHash?: string;
  userId?: number;
  expiresAt?: Date;
}[] = [];
const grantConflicts: { target?: unknown; set?: Record<string, unknown> }[] =
  [];
// Sends and grant writes on one timeline, so their order can be asserted.
const events: string[] = [];
const infoLogged: unknown[] = [];
let grantInsertThrowsWithParams = false;
let lookupThrows = false;
// Lookups held until a test answers them all at once, so requests resume
// together instead of one per turn of the event loop.
let holdLookups = false;
const heldLookups: (() => void)[] = [];

vi.mock("../lib/reset-delivery", async (importOriginal) => {
  // The grant's lifetime and the refusal type come from the real module: a
  // value invented here would let the expiry the row is given and the expiry
  // the message states drift, and a look-alike class would never match the
  // route's instanceof.
  const actual = await importOriginal<typeof import("../lib/reset-delivery")>();
  return {
    RESET_TOKEN_TTL_MS: actual.RESET_TOKEN_TTL_MS,
    ResetSendRefused: actual.ResetSendRefused,
    resolveResetDelivery: () =>
      process.env.PASSWORD_RESET_DELIVERY
        ? {
            describe: "test",
            send: async (to: string, link: string) => {
              sent.push({ to, link });
              events.push("send");
              if (holdSends) {
                await new Promise<void>((resolve, reject) => {
                  held.push({
                    to,
                    link,
                    release: resolve,
                    refuse: () =>
                      reject(
                        new actual.ResetSendRefused(
                          "Resend refused the password reset email: 503",
                        ),
                      ),
                  });
                });
              }
              if (deliveryHangs) await new Promise(() => {});
              if (deliveryRejects) {
                throw new actual.ResetSendRefused(
                  "Resend refused the password reset email: 403 (validation_error)",
                );
              }
              if (deliveryTimesOut) {
                throw new Error(
                  "Resend did not answer the password reset send within the deadline",
                );
              }
            },
          }
        : null,
    resetLinkBase: () => process.env.PASSWORD_RESET_LINK_BASE ?? null,
  };
});

const sessionsTableRef = { userId: "sessions.user_id" };

vi.mock("@workspace/db", () => {
  const select = {
    from: () => select,
    where: () => select,
    limit: () => select,
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
      if (lookupThrows) {
        const e = new Error(
          "Failed query: select id from users where email = $1\nparams: pm@tmeco.com",
        );
        e.name = "DrizzleQueryError";
        return reject(e);
      }
      const answer = () => resolve(knownEmails.length > 0 ? [{ id: 1 }] : []);
      if (holdLookups) {
        heldLookups.push(answer);
        return;
      }
      return answer();
    },
  };
  // values() then, optionally, onConflictDoUpdate(), then awaited: the op is
  // recorded only when the builder is run, the way the real one executes.
  const insert = () => {
    let values: { expiresAt?: Date } = {};
    let conflict: { target?: unknown; set?: Record<string, unknown> } | null =
      null;
    const builder = {
      values: (v: { expiresAt?: Date }) => {
        values = v;
        return builder;
      },
      onConflictDoUpdate: (c: {
        target?: unknown;
        set?: Record<string, unknown>;
      }) => {
        conflict = c;
        return builder;
      },
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
        grantOps.push(conflict ? "upsert" : "insert");
        events.push(conflict ? "upsert" : "insert");
        grantValues.push(values);
        if (conflict) grantConflicts.push(conflict);
        if (grantInsertThrowsWithParams) {
          // Shaped like this ORM's own query error: the bound parameters, the
          // grant's hash included, are inside the MESSAGE.
          const e = new Error(
            "Failed query: insert into password_reset_tokens\nparams: 9f2c1b, 1, refused@tmeco.com",
          );
          e.name = "DrizzleQueryError";
          (e as Error & { cause?: unknown }).cause = { code: "23505" };
          return reject(e);
        }
        return resolve(undefined);
      },
    };
    return builder;
  };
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
            returning: async () => {
              if (!first && throwWithParams) {
                // Shaped like this ORM's own query error: the bound
                // parameters, hash included, are inside the MESSAGE.
                const e = new Error(
                  "Failed query: update users set password_hash = $1\nparams: $2a$12$AAAAAAAAAAAAAAAAAAAAAA",
                );
                e.name = "DrizzleQueryError";
                (e as Error & { cause?: unknown }).cause = { code: "23503" };
                throw e;
              }
              return first ? redeemedRows : accountRows;
            },
          }),
        }),
      };
    },
    // A grant delete and the session sweep would both run through a
    // transaction handle, so this branches on the table the way the real call
    // does. Collapsing them would record a cleared grant as a revoked session.
    delete: (table: unknown) => ({
      where: async (arg: unknown) => {
        if (table === sessionsTableRef) {
          deletedSessionUserIds.push(Number((arg as { __v?: number })?.__v));
        } else {
          grantOps.push("delete");
        }
      },
    }),
    insert,
  };
  return {
    db: {
      select: () => select,
      insert,
      delete: () => ({
        where: async () => {
          grantOps.push("delete");
        },
      }),
      transaction: async (fn: (t: unknown) => unknown) => fn(tx),
      $count: () => ({}),
    },
    usersTable: { id: "users.id", email: "users.email" },
    sessionsTable: sessionsTableRef,
    // Distinct markers, so a conflict target or a set key naming the wrong
    // column is a different value rather than one more undefined.
    passwordResetTokensTable: {
      tokenHash: "password_reset_tokens.token_hash",
      userId: "password_reset_tokens.user_id",
      expiresAt: "password_reset_tokens.expires_at",
      usedAt: "password_reset_tokens.used_at",
      createdAt: "password_reset_tokens.created_at",
    },
  };
});

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (_c: unknown, v: unknown) => ({ __v: v }),
  and: (...a: unknown[]) => ({ __and: a }),
  gt: (_c: unknown, v: unknown) => ({ __v: v }),
  isNull: () => ({ __isNull: true }),
}));

const hashSpy = vi.fn();
vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return {
    ...actual,
    hashPassword: (plaintext: string) => {
      hashSpy(plaintext);
      return actual.hashPassword(plaintext);
    },
  };
});

const { RESET_TOKEN_TTL_MS } = await import("../lib/reset-delivery");
const { hashToken } = await import("../lib/auth");
const { DB_NOW_NAIVE } = await import("@workspace/db/schema");
const authRouter = (await import("./auth")).default;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { log: unknown }).log = {
      error: (...args: unknown[]) => {
        logged.push(args);
      },
      warn: () => {},
      info: (...args: unknown[]) => {
        infoLogged.push(args);
      },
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
  grantOps.length = 0;
  grantValues.length = 0;
  grantConflicts.length = 0;
  events.length = 0;
  infoLogged.length = 0;
  held.length = 0;
  holdSends = false;
  heldLookups.length = 0;
  holdLookups = false;
  deliveryTimesOut = false;
  grantInsertThrowsWithParams = false;
  lookupThrows = false;
  redeemedRows = [];
  accountRows = [{ id: 1 }];
  updateCalls = 0;
  deliveryHangs = false;
  deliveryRejects = false;
  throwWithParams = false;
  hashSpy.mockClear();
  logged.length = 0;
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
    knownEmails = ["accepts@tmeco.com"];

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "accepts@tmeco.com" });

    expect(res.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("accepts@tmeco.com");
    expect(sent[0].link).toContain("/reset-password?token=");
  });

  it("answers an unknown address IDENTICALLY, and sends nothing", async () => {
    arm();
    knownEmails = ["identical@tmeco.com"];
    const known = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "identical@tmeco.com" });

    sent.length = 0;
    knownEmails = [];
    const unknown = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "nobody@tmeco.com" });

    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(sent).toEqual([]);
  });

  it("writes the grant only AFTER the send, replacing the account's one row", async () => {
    // Written first, a send that then failed had already replaced the link the
    // person was holding. The upsert on the account is what leaves one row per
    // account, and it has to clear used_at or a replaced, redeemed grant would
    // carry its redemption onto the new token.
    arm();
    knownEmails = ["pm@tmeco.com"];

    await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "upsert-shape@tmeco.com" });

    await vi.waitFor(() => expect(grantOps).toHaveLength(1));
    expect(events).toEqual(["send", "upsert"]);
    expect(grantOps).toEqual(["upsert"]);
    const token = sent[0].link.split("token=")[1];
    expect(grantValues[0]).toMatchObject({
      tokenHash: hashToken(token),
      userId: 1,
    });
    const { target, set } = grantConflicts[0];
    expect(target).toBe("password_reset_tokens.user_id");
    expect(set).toEqual({
      tokenHash: hashToken(token),
      expiresAt: grantValues[0].expiresAt,
      usedAt: null,
      createdAt: DB_NOW_NAIVE,
    });
  });

  it("writes NO grant when the provider refuses the send, so the previous link still works", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];
    deliveryRejects = true;

    await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "refused-no-grant@tmeco.com" });

    await vi.waitFor(() => expect(logged).toHaveLength(1));
    expect(sent).toHaveLength(1);
    expect(grantOps).toEqual([]);
  });

  it("writes NO grant when the send times out either", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];
    deliveryTimesOut = true;

    await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "timeout-no-grant@tmeco.com" });

    await vi.waitFor(() => expect(logged).toHaveLength(1));
    expect(sent).toHaveLength(1);
    expect(grantOps).toEqual([]);
  });

  it("does not count a send the provider refused toward the five an hour", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];
    const a = app();
    const email = "refunded@tmeco.com";

    deliveryRejects = true;
    for (let i = 1; i <= 5; i += 1) {
      await request(a).post("/api/auth/forgot-password").send({ email });
      // The refund happens before the failure is logged, so the log line is
      // the signal that this attempt has settled.
      await vi.waitFor(() => expect(logged).toHaveLength(i));
    }

    deliveryRejects = false;
    await request(a).post("/api/auth/forgot-password").send({ email });

    await vi.waitFor(() => expect(grantOps).toEqual(["upsert"]));
    expect(sent).toHaveLength(6);
  });

  it("stops calling a provider that keeps refusing at ten attempts an hour", async () => {
    // A refund keeps a refused send out of the five, so without a second
    // count a caller who knows an address could drive the provider without
    // limit while it refuses.
    arm();
    knownEmails = ["pm@tmeco.com"];
    const a = app();
    const email = "keeps-refusing@tmeco.com";

    deliveryRejects = true;
    for (let i = 1; i <= 10; i += 1) {
      await request(a).post("/api/auth/forgot-password").send({ email });
      await vi.waitFor(() => expect(logged).toHaveLength(i));
    }
    const past = await request(a)
      .post("/api/auth/forgot-password")
      .send({ email });

    expect(past.status).toBe(202);
    await vi.waitFor(() => expect(infoLogged).toHaveLength(1));
    expect(sent).toHaveLength(10);
  });

  it("DOES count a send that timed out, because it may have been delivered", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];
    const a = app();
    const email = "timed-out@tmeco.com";

    deliveryTimesOut = true;
    for (let i = 1; i <= 5; i += 1) {
      await request(a).post("/api/auth/forgot-password").send({ email });
      await vi.waitFor(() => expect(logged).toHaveLength(i));
    }

    deliveryTimesOut = false;
    const sixth = await request(a)
      .post("/api/auth/forgot-password")
      .send({ email });
    // Positive control: a fresh address in the same process still sends, so
    // the absence below is the throttle and not a broken delivery.
    await request(a)
      .post("/api/auth/forgot-password")
      .send({ email: "timed-out-control@tmeco.com" });

    await vi.waitFor(() => expect(grantOps).toEqual(["upsert"]));
    expect(sixth.status).toBe(202);
    expect(sent.filter((s) => s.to === email)).toHaveLength(5);
    expect(
      sent.filter((s) => s.to === "timed-out-control@tmeco.com"),
    ).toHaveLength(1);
  });

  it("keeps the slot when the grant write fails after the send, and says which write failed", async () => {
    // An email went out, so this attempt is not refunded. The distinct message
    // is what tells a reader the person holds a link that does not work.
    arm();
    knownEmails = ["pm@tmeco.com"];
    const a = app();
    const email = "write-fails@tmeco.com";

    grantInsertThrowsWithParams = true;
    for (let i = 1; i <= 5; i += 1) {
      await request(a).post("/api/auth/forgot-password").send({ email });
      await vi.waitFor(() => expect(logged).toHaveLength(i));
    }
    expect(asWritten(logged)).toContain(
      "Password reset grant write failed after send",
    );
    expect(asWritten(logged)).not.toContain("Password reset request failed");

    grantInsertThrowsWithParams = false;
    await request(a).post("/api/auth/forgot-password").send({ email });
    await request(a)
      .post("/api/auth/forgot-password")
      .send({ email: "write-fails-control@tmeco.com" });

    await vi.waitFor(() => expect(grantOps).toHaveLength(6));
    expect(sent.filter((s) => s.to === email)).toHaveLength(5);
  });

  it("never puts the token in the response, only in the link", async () => {
    arm();
    knownEmails = ["no-token@tmeco.com"];

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "no-token@tmeco.com" });

    const token = sent[0].link.split("token=")[1];
    expect(token.length).toBeGreaterThan(20);
    expect(JSON.stringify(res.body)).not.toContain(token);
  });

  it("past five sent in an hour, answers exactly as for an unknown address and sends nothing", async () => {
    // A distinct answer for a throttled account would say the account exists:
    // an unknown address is never throttled because it is never sent to.
    arm();
    knownEmails = ["pm@tmeco.com"];
    const a = app();
    const email = "throttle@tmeco.com";

    for (let i = 1; i <= 5; i += 1) {
      await request(a).post("/api/auth/forgot-password").send({ email });
      await vi.waitFor(() => expect(grantOps).toHaveLength(i));
    }
    const throttled = await request(a)
      .post("/api/auth/forgot-password")
      .send({ email });

    knownEmails = [];
    const unknown = await request(a)
      .post("/api/auth/forgot-password")
      .send({ email: "nobody-throttle@tmeco.com" });

    knownEmails = ["pm@tmeco.com"];
    await request(a)
      .post("/api/auth/forgot-password")
      .send({ email: "throttle-control@tmeco.com" });
    await vi.waitFor(() => expect(grantOps).toHaveLength(6));

    expect(throttled.status).toBe(202);
    expect(throttled.status).toBe(unknown.status);
    expect(throttled.body).toEqual(unknown.body);
    expect(sent.filter((s) => s.to === email)).toHaveLength(5);
    const info = asWritten(infoLogged);
    expect(info).toContain("Password reset throttled");
    expect(info).toContain('"userId":1');
    expect(info).not.toContain(email);
  });

  it("states the hourly limit in the answer", async () => {
    arm();
    knownEmails = ["pm@tmeco.com"];

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "message@tmeco.com" });

    expect(res.body).toEqual({
      message:
        "If that address has an account, a reset link is on its way. At most five links go to one address each hour.",
    });
  });

  it.each([
    ["the later send lands first", [1, 0]],
    ["the earlier send lands first", [0, 1]],
  ])(
    "two sends in flight for one account each write their own grant as they land (%s)",
    async (_name, order) => {
      // The row is the account's, so whichever write lands last is the one
      // working link. Each write carries its OWN token, whatever the order.
      arm();
      knownEmails = ["pm@tmeco.com"];
      holdSends = true;
      const a = app();
      const email = `in-flight-${order.join("")}@tmeco.com`;

      await request(a).post("/api/auth/forgot-password").send({ email });
      await request(a).post("/api/auth/forgot-password").send({ email });
      await vi.waitFor(() => expect(held).toHaveLength(2));

      const tokenOf = (i: number) => held[i].link.split("token=")[1];
      held[order[0]].release();
      await vi.waitFor(() => expect(grantOps).toHaveLength(1));
      held[order[1]].release();
      await vi.waitFor(() => expect(grantOps).toHaveLength(2));

      expect(grantOps).toEqual(["upsert", "upsert"]);
      expect(grantValues.map((v) => v.tokenHash)).toEqual([
        hashToken(tokenOf(order[0])),
        hashToken(tokenOf(order[1])),
      ]);
      for (const c of grantConflicts) {
        expect(c.target).toBe("password_reset_tokens.user_id");
      }
    },
  );

  it("sends exactly five of seven requests that arrive at once", async () => {
    // The throttle check and the count sit together with nothing awaited
    // between them; with a gap, all seven would pass the check first. The
    // lookups are answered together so all seven resume in one batch.
    arm();
    knownEmails = ["pm@tmeco.com"];
    holdSends = true;
    holdLookups = true;
    const a = app();
    const email = "burst@tmeco.com";

    const pending = Promise.all(
      Array.from({ length: 7 }, () =>
        request(a).post("/api/auth/forgot-password").send({ email }),
      ),
    );
    await vi.waitFor(() => expect(heldLookups).toHaveLength(7));
    for (const answer of heldLookups.splice(0)) answer();
    const answers = await pending;

    expect(answers.map((r) => r.status)).toEqual(Array(7).fill(202));
    await vi.waitFor(() => expect(held).toHaveLength(5));
    expect(sent).toHaveLength(5);
    for (const h of held) h.release();
    await vi.waitFor(() => expect(grantOps).toHaveLength(5));
  });

  it("gives a refused send's slot back only to the window it was taken from", async () => {
    // A refusal that settles after the hour rolled over must not discount the
    // NEW window: that one belongs to requests the old refusal never saw.
    arm();
    knownEmails = ["pm@tmeco.com"];
    const a = app();
    const email = "rollover@tmeco.com";
    const start = Date.now();
    try {
      holdSends = true;
      vi.setSystemTime(start);
      await request(a).post("/api/auth/forgot-password").send({ email });
      await vi.waitFor(() => expect(held).toHaveLength(1));
      holdSends = false;

      vi.setSystemTime(start + 61 * 60 * 1000);
      for (let i = 1; i <= 5; i += 1) {
        await request(a).post("/api/auth/forgot-password").send({ email });
        await vi.waitFor(() => expect(grantOps).toHaveLength(i));
      }
      held[0].refuse();
      await vi.waitFor(() => expect(logged).toHaveLength(1));

      await request(a).post("/api/auth/forgot-password").send({ email });
      await request(a)
        .post("/api/auth/forgot-password")
        .send({ email: "rollover-control@tmeco.com" });
      await vi.waitFor(() => expect(grantOps).toHaveLength(6));

      // One in the old window, five in the new one, and the sixth refused.
      expect(sent.filter((s) => s.to === email)).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers without waiting for the send to finish", async () => {
    // The response used to be sent after the insert and the send resolved, so
    // an address with an account cost a round trip an address without one did
    // not. The bodies were always identical; the TIMING answered the question
    // the body refuses to. A send that never settles proves the wait is gone.
    arm();
    knownEmails = ["no-wait@tmeco.com"];
    deliveryHangs = true;

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "no-wait@tmeco.com" });

    expect(res.status).toBe(202);
  });

  it("records a send that FAILED and answers the requester identically", async () => {
    // The provider is the first thing in this flow that can fail after the
    // response has gone. Two things have to hold at once: the requester cannot
    // be told, because "your link failed to send" says the address has an
    // account, and the failure cannot be lost either, because nothing else in
    // the product would ever report it.
    arm();
    knownEmails = ["pm@tmeco.com"];
    const ok = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "delivered@tmeco.com" });

    sent.length = 0;
    logged.length = 0;
    deliveryRejects = true;
    const failed = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "refused@tmeco.com" });

    expect(failed.status).toBe(ok.status);
    expect(failed.body).toEqual(ok.body);
    expect(sent).toHaveLength(1);

    await vi.waitFor(() => expect(logged.length).toBeGreaterThan(0));
    const written = asWritten(logged);
    expect(written).toContain("403");
    // The line the route writes is the error whole, so the link that was in
    // the request the provider refused must not be reachable from it.
    const token = sent[0].link.split("token=")[1];
    expect(token.length).toBeGreaterThan(20);
    expect(written).not.toContain(token);
    expect(written).not.toContain("/reset-password?token=");
  });

  it("gives the grant the lifetime the message states", async () => {
    // The TTL crosses a module boundary now, and an unresolved import here is
    // silent: `Date.now() + undefined` is an Invalid Date, every link is dead
    // on arrival, and nothing else in this file would notice.
    arm();
    knownEmails = ["pm@tmeco.com"];
    const before = Date.now();

    await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "lifetime@tmeco.com" });

    await vi.waitFor(() => expect(grantValues).toHaveLength(1));
    const expiresAt = grantValues[0].expiresAt;
    expect(expiresAt).toBeInstanceOf(Date);
    expect(Number.isNaN(expiresAt!.getTime())).toBe(false);
    expect(expiresAt!.getTime()).toBeGreaterThanOrEqual(
      before + RESET_TOKEN_TTL_MS,
    );
    expect(expiresAt!.getTime()).toBeLessThan(
      Date.now() + RESET_TOKEN_TTL_MS + 5_000,
    );
  });

  it("does NOT write the query's bound parameters when the grant write fails", async () => {
    // The other error source in this block. Arming delivery is what makes it
    // reachable in production at all, and this ORM puts every bound parameter
    // into the message of the error it throws.
    arm();
    knownEmails = ["pm@tmeco.com"];
    grantInsertThrowsWithParams = true;

    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "refused@tmeco.com" });

    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(logged.length).toBeGreaterThan(0));
    const written = asWritten(logged);
    expect(written).toContain("DrizzleQueryError");
    expect(written).not.toContain("params:");
    expect(written).not.toContain("refused@tmeco.com");
    expect(written).not.toContain("9f2c1b");
  });

  it("ANSWERS when the account lookup itself fails", async () => {
    // The lookup is the one statement in the block that runs BEFORE the 202,
    // so a database blip there is the case where the response has not gone.
    // Swallowed, the handler resolves having written nothing and the caller
    // waits on a socket that will never answer.
    arm();
    knownEmails = ["pm@tmeco.com"];
    lookupThrows = true;

    // Its own address: the throttle is module state and every other test in
    // this file spends attempts on the shared one.
    const res = await request(app())
      .post("/api/auth/forgot-password")
      .send({ email: "lookup-fails@tmeco.com" });

    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain("params:");
    expect(asWritten(logged)).not.toContain("params:");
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

  it("refuses an unusable token WITHOUT spending a password hash on it", async () => {
    // This route takes no session, is not throttled, and is not behind the
    // delivery switch, so it answers in production the moment this merges.
    // A cost-12 hash on every attempt would hand a stranger the instance's
    // CPU on a box that also generates reports.
    knownEmails = [];

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "garbage", password: "a-long-enough-password" });

    expect(res.status).toBe(400);
    expect(hashSpy).not.toHaveBeenCalled();
  });

  it("still hashes when the token looks usable", async () => {
    // The cheap check is a reject, never an accept: the real gate is the
    // UPDATE. This pins that the fast path did not swallow the slow one.
    knownEmails = ["a-candidate"];
    redeemedRows = [{ userId: 42 }];

    await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "good", password: "a-long-enough-password" });

    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses a token the redeeming update did not match", async () => {
    // The cheap pre-check must PASS here, or this never reaches the update and
    // the test measures the wrong refusal. Expired, unknown and already used
    // all arrive at the update as zero rows, and all three are answered the
    // same way on purpose.
    knownEmails = ["a-candidate"];
    redeemedRows = [];

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "stale", password: "a-long-enough-password" });

    expect(res.status).toBe(400);
    expect(deletedSessionUserIds).toEqual([]);
  });

  it("sets the password and ends every session for that account", async () => {
    knownEmails = ["a-candidate"];
    redeemedRows = [{ userId: 42 }];

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "good", password: "a-long-enough-password" });

    expect(res.status).toBe(204);
    expect(deletedSessionUserIds).toEqual([42]);
  });

  it("never writes the new password's hash into the log", async () => {
    // The hash is a bound parameter of the update inside the transaction, and
    // this ORM renders bound parameters into the message of the error it
    // throws. Logging that error whole would put a password verifier in a log
    // that outlives the request and is read by more people than the database.
    knownEmails = ["a-candidate"];
    redeemedRows = [{ userId: 42 }];
    accountRows = [];
    throwWithParams = true;

    const res = await request(app())
      .post("/api/auth/reset-password")
      .send({ token: "good", password: "a-long-enough-password" });

    expect(res.status).toBe(500);
    expect(logged.length).toBeGreaterThan(0);
    const written = asWritten(logged);
    expect(written).not.toContain("$2a$");
    expect(written).not.toContain("a-long-enough-password");
    // The diagnostics that do not carry a credential still survive.
    expect(written).toContain("23503");
  });

  it("refuses rather than reporting success when the account is gone", async () => {
    knownEmails = ["a-candidate"];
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
