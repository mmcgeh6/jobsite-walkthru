import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { db, usersTable, sessionsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  DUMMY_PASSWORD_HASH,
  verifyPassword,
  newSessionToken,
  hashToken,
  sessionCookieOptions,
  readCookie,
} from "../lib/auth";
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

export default router;
