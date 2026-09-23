import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  db,
  usersTable,
  sessionsTable,
  passwordResetTokensTable,
} from "@workspace/db";
import { DB_NOW_NAIVE } from "@workspace/db/schema";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  DUMMY_PASSWORD_HASH,
  verifyPassword,
  newSessionToken,
  hashToken,
  sessionCookieOptions,
  sessionCookieClearOptions,
  decodeCookieValue,
  readCookieValues,
  SESSION_TOKEN_SHAPE,
  hashPassword,
} from "../lib/auth";
import {
  resolveResetDelivery,
  resetLinkBase,
  RESET_TOKEN_TTL_MS,
  ResetSendRefused,
} from "../lib/reset-delivery";
import { requireAuth } from "../middlewares/require-auth";

const router = Router();

const loginSchema = z.object({
  // Bounded lengths so an oversized body cannot be fed into bcrypt: 254 is the
  // practical max email length; bcrypt only uses the first 72 bytes of a
  // password, so 256 is already generous.
  email: z.string().trim().min(1).max(254).email(),
  password: z.string().min(1).max(256),
});

// Per-account failed-login throttle. Keyed by email (not IP): behind Render's
// proxy every request shares the proxy IP, so an IP key would let one user lock
// everyone out, while an email key still blocks password-guessing on a specific
// account. In-memory and per-instance — fine for a single-instance pilot; if the
// API is ever scaled out this moves to the database or a shared cache.
const MAX_FAILS = 10;
const WINDOW_MS = 15 * 60 * 1000;
// Hard cap on tracked emails so a spray of distinct addresses cannot grow the
// map without bound: expired entries are pruned first, and if the map is still
// full (an attack in progress) the oldest entry is evicted before adding a new
// one. A single-instance in-memory throttle is right-sized for this pilot; a
// horizontally scaled deployment would move these counters to a shared store.
const MAX_TRACKED = 5000;
const failures = new Map<string, { count: number; resetAt: number }>();

function pruneExpired(now: number): void {
  for (const [key, entry] of failures) {
    if (now > entry.resetAt) failures.delete(key);
  }
}

function isThrottled(email: string): boolean {
  const entry = failures.get(email);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    failures.delete(email);
    return false;
  }
  return entry.count >= MAX_FAILS;
}

function recordFailure(email: string): void {
  const now = Date.now();
  const entry = failures.get(email);
  if (entry && now <= entry.resetAt) {
    entry.count += 1;
    return;
  }

  // Starting a new window for this email — keep the map bounded first.
  if (failures.size >= MAX_TRACKED) {
    pruneExpired(now);
    if (failures.size >= MAX_TRACKED) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [key, e] of failures) {
        if (e.resetAt < oldestAt) {
          oldestAt = e.resetAt;
          oldestKey = key;
        }
      }
      if (oldestKey !== undefined) failures.delete(oldestKey);
    }
  }

  failures.set(email, { count: 1, resetAt: now + WINDOW_MS });
}

// POST /api/auth/login
router.post("/login", async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Email and password are required" });
    return;
  }

  const email = parsed.data.email.toLowerCase();
  const { password } = parsed.data;

  if (isThrottled(email)) {
    res
      .status(429)
      .json({ error: "Too many login attempts. Try again in a few minutes." });
    return;
  }

  try {
    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.email, email))
      .limit(1);

    // Same generic response for unknown email and wrong password, so the
    // endpoint does not reveal which accounts exist. When there is no user we
    // still run a bcrypt compare against a dummy hash so the response takes the
    // same time either way and cannot be used to enumerate accounts by timing.
    const ok = await verifyPassword(
      password,
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );

    if (!user || !ok) {
      recordFailure(email);
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    // Success: clear the failure counter and start a session.
    failures.delete(email);

    const token = newSessionToken();
    await db.insert(sessionsTable).values({
      tokenHash: hashToken(token),
      userId: user.id,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      // `user.passwordHash` is the hash verifyPassword actually compared
      // against, deliberately NOT a fresh read. A re-read here would pick up a
      // password change that committed during the compare and mint a session
      // that looks current while the password it was typed against is gone.
      credentialFingerprint: hashToken(user.passwordHash),
    });

    res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
    res.json({ user: { id: user.id, email: user.email, name: user.name } });
  } catch (err) {
    req.log.error({ err }, "Login failed");
    res.status(500).json({ error: "Login failed" });
  }
});

// POST /api/auth/logout — idempotent: ends every session the request presents.
router.post("/logout", async (req: Request, res: Response) => {
  // Every presented token, not the first: a client that sends two would keep
  // the other alive for its 30 day TTL while the screen says signed out. The
  // requester already holds both, so this grants nothing.
  //
  // One statement, whatever arrives. This route takes no session and a Cookie
  // header holds thousands of values, so a statement per cookie would let a
  // bare request multiply itself against a pool of ten connections.
  // Shaped like a token before it is hashed: a caller picks how many values
  // a Cookie header carries, and anything that cannot match a row is work it
  // asked for and nobody needed.
  const tokenHashes = [
    ...new Set(
      readCookieValues(req, SESSION_COOKIE)
        .map(decodeCookieValue)
        .filter(
          (token): token is string =>
            token !== null && SESSION_TOKEN_SHAPE.test(token),
        )
        .map(hashToken),
    ),
  ];
  try {
    if (tokenHashes.length > 0) {
      await db
        .delete(sessionsTable)
        .where(inArray(sessionsTable.tokenHash, tokenHashes));
    }
    res.clearCookie(SESSION_COOKIE, sessionCookieClearOptions());
    res.status(204).end();
  } catch (err) {
    req.log.error({ err }, "Logout failed");
    res.status(500).json({ error: "Logout failed" });
  }
});

// GET /api/auth/me — current user; powers the frontend auth guard.
router.get("/me", requireAuth, (req: Request, res: Response) => {
  res.json({ user: req.user });
});

// --- Password reset -------------------------------------------------------
//
// Both routes are deliberately uninformative. `/forgot-password` answers the
// same way for an address with an account, one without, and one past its
// hourly limit, and a deployment with no delivery configured refuses EVERY
// address rather than only the unknown ones, so neither the armed nor the
// disarmed state can be used to find out who has an account.

// The delivery seam takes a deadline and, until this, nothing passed one, which
// is worse than not having the parameter: it reads as done. The request has
// already been answered by the time a send starts, so this bounds a background
// task rather than a caller's wait, and an unbounded one holds a provider
// socket for as long as the provider feels like it.
const RESET_SEND_TIMEOUT_MS = 10_000;
// bcrypt reads only the first 72 bytes, so the ceiling is generous rather than
// meaningful. The floor is a real policy choice and it applies only to
// passwords set through this route.
const MIN_NEW_PASSWORD_LENGTH = 12;

const forgotSchema = z.object({
  email: z.string().trim().min(1).max(254).email(),
});

const resetSchema = z.object({
  token: z.string().min(1).max(256),
  password: z.string().min(MIN_NEW_PASSWORD_LENGTH).max(256),
});

// Reset requests are throttled per account for the same reason sign in is:
// behind the proxy every request shares one address, so an address key would
// let one person lock everyone out. In memory like sign in, so a restart
// clears it; an administrator reset is the path for somebody locked out.
//
// `count` bounds links SENT. A send the provider refused is given back, so it
// does not count toward the five; `attempts` is never given back, and bounds
// how often a caller who knows an address can drive a provider that refuses.
const RESET_MAX_REQUESTS = 5;
const RESET_MAX_ATTEMPTS = 10;
const RESET_WINDOW_MS = 60 * 60 * 1000;
type ResetWindow = { count: number; attempts: number; resetAt: number };
const resetRequests = new Map<string, ResetWindow>();

function resetThrottled(email: string): boolean {
  const entry = resetRequests.get(email);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    resetRequests.delete(email);
    return false;
  }
  return (
    entry.count >= RESET_MAX_REQUESTS || entry.attempts >= RESET_MAX_ATTEMPTS
  );
}

function recordResetRequest(email: string): ResetWindow {
  const now = Date.now();
  const entry = resetRequests.get(email);
  if (entry && now <= entry.resetAt) {
    entry.count += 1;
    entry.attempts += 1;
    return entry;
  }
  // Same two steps as the sign in throttle above: prune what has expired, and
  // if every tracked entry is still live, evict the oldest. Pruning alone is
  // not a bound. A spray of distinct addresses inside one window expires
  // nothing, so the map would grow past the cap it appears to have.
  if (resetRequests.size >= MAX_TRACKED) {
    for (const [key, e] of resetRequests) {
      if (now > e.resetAt) resetRequests.delete(key);
    }
    if (resetRequests.size >= MAX_TRACKED) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [key, e] of resetRequests) {
        if (e.resetAt < oldestAt) {
          oldestAt = e.resetAt;
          oldestKey = key;
        }
      }
      if (oldestKey !== undefined) resetRequests.delete(oldestKey);
    }
  }
  const fresh = { count: 1, attempts: 1, resetAt: now + RESET_WINDOW_MS };
  resetRequests.set(email, fresh);
  return fresh;
}

// POST /api/auth/forgot-password
router.post("/forgot-password", async (req: Request, res: Response) => {
  const parsed = forgotSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "A valid email address is required" });
    return;
  }
  const email = parsed.data.email.toLowerCase();

  const delivery = resolveResetDelivery(req.log);
  const base = resetLinkBase();
  if (!delivery || !base) {
    // Answered for every address, known or not. See the header above.
    res.status(503).json({
      error:
        "Password reset is not available yet. Ask your administrator to reset it for you.",
    });
    return;
  }

  try {
    // Every well-formed request pays this one indexed lookup before it is
    // answered, throttled or not, so a known, an unknown and a throttled
    // address cost the same.
    const [user] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, email))
      .limit(1);

    // Answered BEFORE the work below, and this ordering is the point. The
    // bodies were always identical, but a known address paid for an INSERT and
    // a provider round trip while an unknown one paid for neither, so the
    // response TIME answered the question the body refuses to. The sign in
    // route spends a whole dummy bcrypt compare to avoid exactly this.
    res.status(202).json({
      message:
        "If that address has an account, a reset link is on its way. At most five links go to one address each hour.",
    });

    if (!user) return;
    // Silently, because a throttled account answering differently from an
    // unknown address would say the account exists. The check and the count
    // have nothing awaited between them, or requests arriving together would
    // all pass the check before any of them counted.
    if (resetThrottled(email)) {
      req.log.info({ userId: user.id }, "Password reset throttled");
      return;
    }
    const slot = recordResetRequest(email);

    const token = newSessionToken();
    // The send comes BEFORE the grant is written. Written first, a send that
    // then failed had already replaced the link the person was holding. The
    // price is a send whose outcome is unknown (a deadline, a dropped
    // connection, a provider 5xx, a restart before the write): if that email
    // did arrive, its link does not work, and the previous one still does.
    try {
      await delivery.send(
        email,
        `${base}/reset-password?token=${token}`,
        AbortSignal.timeout(RESET_SEND_TIMEOUT_MS),
      );
    } catch (err) {
      // Given back only when the provider said no. After a deadline, a
      // dropped connection or a 5xx it may still have delivered the link.
      // Given back to the window it was counted in, so a refusal settling
      // after the hour rolled over cannot discount the new window.
      if (err instanceof ResetSendRefused) slot.count -= 1;
      // Two scalars, never the error object. `reset-delivery.ts` owes this
      // catch a message that is safe to publish, which is the only reason
      // the provider's status can be written out at all, but pino also
      // copies an error's own enumerable properties, and a provider added
      // later through an SDK carries the request it sent on them: the key in
      // a header and a live link in the body.
      req.log.error(
        {
          kind: err instanceof Error ? err.name : typeof err,
          reason: err instanceof Error ? err.message : "",
        },
        "Password reset send failed",
      );
      return;
    }

    // One row per account, held by the unique index on user_id, so requests
    // that race leave one working link: the one whose write lands last, which
    // can be the email that arrived first. The row's primary key is rewritten
    // in place, so a redemption racing this matches nothing, and used_at is
    // cleared or a redeemed grant would pass its redemption to the new token.
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    try {
      await db
        .insert(passwordResetTokensTable)
        .values({ tokenHash, userId: user.id, expiresAt })
        .onConflictDoUpdate({
          target: passwordResetTokensTable.userId,
          set: { tokenHash, expiresAt, usedAt: null, createdAt: DB_NOW_NAIVE },
        });
    } catch (err) {
      // The email just sent carries a link that does not work, so the slot is
      // kept and nothing retries. A refusal by the database leaves the previous
      // link working; after a dropped connection the write's outcome is
      // unknown. drizzle renders bound parameters, the grant's hash among
      // them, into its message, hence the scrubbing.
      req.log.error(
        safeResetFailure(err),
        "Password reset grant write failed after send",
      );
    }
  } catch (err) {
    // The lookup is the one call here that fails at runtime, and it runs
    // before the 202, so the caller is still waiting. Swallowed, this handler resolves having written nothing
    // and the caller holds a socket until it gives up. The same answer a
    // disarmed deployment gives, because a lookup that failed says nothing
    // about whether the address has an account. It binds the address that was
    // typed in, and drizzle renders bound parameters into its message.
    req.log.error(safeResetFailure(err), "Password reset request failed");
    if (!res.headersSent) {
      res.status(503).json({
        error:
          "Password reset is not available yet. Ask your administrator to reset it for you.",
      });
    }
  }
});

/**
 * What is safe to log when a password change fails.
 *
 * NOT the error itself. The new password's hash is a bound parameter of the
 * update inside that transaction, and drizzle renders bound parameters into
 * the message of the error it throws, so logging the error whole writes a
 * password verifier into a log that long outlives the request and is read by
 * more people than the database is. Verified against the installed version:
 * its query error builds `params: ${params}` into the message and also keeps
 * them on the object.
 *
 * The diagnostics worth keeping survive: the class of failure, and the
 * database's own code and constraint, which drizzle puts on the cause rather
 * than the top level.
 */
function safeResetFailure(err: unknown): Record<string, string> {
  const cause = (err as { cause?: { code?: string; constraint?: string } })
    ?.cause;
  return {
    kind: err instanceof Error ? err.name : typeof err,
    ...(cause?.code ? { code: cause.code } : {}),
    ...(cause?.constraint ? { constraint: cause.constraint } : {}),
  };
}

// POST /api/auth/reset-password
router.post("/reset-password", async (req: Request, res: Response) => {
  const parsed = resetSchema.safeParse(req.body);
  if (!parsed.success) {
    // A malformed token is not a password problem, and answering it with the
    // password rule sends somebody to change a password that was never the
    // reason they were refused.
    const passwordFailed = parsed.error.issues.some(
      (issue) => issue.path[0] === "password",
    );
    res.status(400).json({
      error: passwordFailed
        ? `Choose a new password of at least ${MIN_NEW_PASSWORD_LENGTH} characters.`
        : "That reset link has expired or has already been used.",
    });
    return;
  }
  const { token, password } = parsed.data;

  try {
    const now = new Date();
    const tokenHash = hashToken(token);

    // Refuse an unusable token BEFORE spending bcrypt on it. This route takes
    // no session, is not throttled, and unlike the request route it is NOT
    // behind the delivery switch, so it answers in production from the moment
    // this merges. A cost-12 hash is deliberately slow and this package's
    // bcrypt is pure JavaScript, so without this a stranger could spend the
    // instance's CPU at will on a box that also generates reports.
    //
    // This is a cheap REJECT, never an accept: the authoritative check is
    // still the UPDATE below, whose WHERE re-tests the same conditions inside
    // the transaction. A token that passes here can still lose the race.
    const [candidate] = await db
      .select({ id: passwordResetTokensTable.tokenHash })
      .from(passwordResetTokensTable)
      .where(
        and(
          eq(passwordResetTokensTable.tokenHash, tokenHash),
          isNull(passwordResetTokensTable.usedAt),
          gt(passwordResetTokensTable.expiresAt, now),
        ),
      )
      .limit(1);

    if (!candidate) {
      res.status(400).json({
        error: "That reset link has expired or has already been used.",
      });
      return;
    }

    const passwordHash = await hashPassword(password);

    const outcome = await db.transaction(async (tx) => {
      // Redeeming IS the check. `used_at IS NULL` and the expiry live in the
      // WHERE, so two redemptions of one token cannot both succeed and a
      // read-then-write window never exists.
      const redeemed = await tx
        .update(passwordResetTokensTable)
        .set({ usedAt: now })
        .where(
          and(
            eq(passwordResetTokensTable.tokenHash, tokenHash),
            isNull(passwordResetTokensTable.usedAt),
            gt(passwordResetTokensTable.expiresAt, now),
          ),
        )
        .returning({ userId: passwordResetTokensTable.userId });

      if (redeemed.length === 0) return "invalid" as const;

      const updated = await tx
        .update(usersTable)
        .set({ passwordHash })
        .where(eq(usersTable.id, redeemed[0].userId))
        .returning({ id: usersTable.id });

      // The account can be gone between the grant and the redemption. Throwing
      // rather than returning is deliberate: a return COMMITS, which would mark
      // the token spent for a password change that never happened.
      if (updated.length === 0) {
        throw new Error("The account for this reset no longer exists");
      }

      // A password change that leaves live cookies working is not a password
      // change. Any session a sign in mints during this change is refused
      // separately, by the credential fence in require-auth.
      await tx
        .delete(sessionsTable)
        .where(eq(sessionsTable.userId, redeemed[0].userId));

      return "reset" as const;
    });

    if (outcome === "invalid") {
      res.status(400).json({
        error: "That reset link has expired or has already been used.",
      });
      return;
    }

    res.status(204).end();
  } catch (err) {
    req.log.error(safeResetFailure(err), "Password reset failed");
    res.status(500).json({ error: "Password reset failed" });
  }
});

export default router;
