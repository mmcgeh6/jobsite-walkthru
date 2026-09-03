import { Router, type Request, type Response } from "express";
import { z } from "zod";
import {
  db,
  usersTable,
  sessionsTable,
  passwordResetTokensTable,
} from "@workspace/db";
import { and, eq, gt, isNull } from "drizzle-orm";
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  DUMMY_PASSWORD_HASH,
  verifyPassword,
  newSessionToken,
  hashToken,
  sessionCookieOptions,
  readCookie,
  hashPassword,
} from "../lib/auth";
import { resolveResetDelivery, resetLinkBase } from "../lib/reset-delivery";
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

// POST /api/auth/logout — idempotent: clears whatever session cookie is present.
router.post("/logout", async (req: Request, res: Response) => {
  const token = readCookie(req, SESSION_COOKIE);
  try {
    if (token) {
      await db
        .delete(sessionsTable)
        .where(eq(sessionsTable.tokenHash, hashToken(token)));
    }
    res.clearCookie(SESSION_COOKIE, { path: "/" });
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
// same way for an address with an account and one without, and a deployment
// with no delivery configured refuses EVERY address rather than only the
// unknown ones, so neither the armed nor the disarmed state can be used to
// find out who has an account.

// An hour is long enough for somebody to walk back to a signal and short
// enough that a link left in an inbox stops working the same day.
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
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
// let one person lock everyone out.
const RESET_MAX_REQUESTS = 5;
const RESET_WINDOW_MS = 60 * 60 * 1000;
const resetRequests = new Map<string, { count: number; resetAt: number }>();

function resetThrottled(email: string): boolean {
  const entry = resetRequests.get(email);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    resetRequests.delete(email);
    return false;
  }
  return entry.count >= RESET_MAX_REQUESTS;
}

function recordResetRequest(email: string): void {
  const now = Date.now();
  const entry = resetRequests.get(email);
  if (entry && now <= entry.resetAt) {
    entry.count += 1;
    return;
  }
  if (resetRequests.size >= MAX_TRACKED) {
    for (const [key, e] of resetRequests) {
      if (now > e.resetAt) resetRequests.delete(key);
    }
  }
  resetRequests.set(email, { count: 1, resetAt: now + RESET_WINDOW_MS });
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

  if (resetThrottled(email)) {
    res
      .status(429)
      .json({ error: "Too many reset requests. Try again later." });
    return;
  }
  recordResetRequest(email);

  try {
    const [user] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, email))
      .limit(1);

    if (user) {
      const token = newSessionToken();
      await db.insert(passwordResetTokensTable).values({
        tokenHash: hashToken(token),
        userId: user.id,
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      });
      await delivery.send(email, `${base}/reset-password?token=${token}`);
    }

    // Identical for a known and an unknown address, and identical whether or
    // not delivery threw: a send failure must not become an account oracle.
    res.status(202).json({
      message: "If that address has an account, a reset link is on its way.",
    });
  } catch (err) {
    req.log.error({ err }, "Password reset request failed");
    res.status(202).json({
      message: "If that address has an account, a reset link is on its way.",
    });
  }
});

// POST /api/auth/reset-password
router.post("/reset-password", async (req: Request, res: Response) => {
  const parsed = resetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: `Choose a new password of at least ${MIN_NEW_PASSWORD_LENGTH} characters.`,
    });
    return;
  }
  const { token, password } = parsed.data;

  try {
    // Hash before opening the transaction. bcrypt at cost 12 is deliberately
    // slow and there is no reason to hold a pool client while it runs.
    const passwordHash = await hashPassword(password);
    const now = new Date();

    const outcome = await db.transaction(async (tx) => {
      // Redeeming IS the check. `used_at IS NULL` and the expiry live in the
      // WHERE, so two redemptions of one token cannot both succeed and a
      // read-then-write window never exists.
      const redeemed = await tx
        .update(passwordResetTokensTable)
        .set({ usedAt: now })
        .where(
          and(
            eq(passwordResetTokensTable.tokenHash, hashToken(token)),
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
    req.log.error({ err }, "Password reset failed");
    res.status(500).json({ error: "Password reset failed" });
  }
});

export default router;
