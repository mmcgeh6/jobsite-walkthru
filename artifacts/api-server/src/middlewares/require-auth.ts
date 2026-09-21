import type { Request, Response, NextFunction } from "express";
import { db, sessionsTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { SESSION_COOKIE, readCookie, hashToken } from "../lib/auth";

// The authenticated user attached to the request by requireAuth. Deliberately a
// small, safe projection — never the password hash.
export interface AuthUser {
  id: number;
  email: string;
  name: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/**
 * Gate that rejects any request without a valid, unexpired session. Applied to
 * the entire /reports router (which also serves PDFs and screenshots), so no
 * report data or file can be reached unauthenticated. On success it attaches
 * req.user for downstream handlers (e.g. report ownership).
 *
 * The 401 body uses the documented { error } shape. It is intentionally the same
 * message whether the cookie is missing, unknown, or expired — the client only
 * needs to know it must log in, not why.
 */
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // Null for two cookies of the name as well as for none: refuse rather
    // than pick, and before any lookup.
    const token = readCookie(req, SESSION_COOKIE);
    if (!token) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const tokenHashValue = hashToken(token);

    const [row] = await db
      .select({
        id: usersTable.id,
        email: usersTable.email,
        name: usersTable.name,
        expiresAt: sessionsTable.expiresAt,
        // Read for the credential fence below and then discarded. It must
        // never reach req.user, whose shape is the projection this file's
        // header promises; require-auth-fence.test.ts pins that key set.
        passwordHash: usersTable.passwordHash,
        credentialFingerprint: sessionsTable.credentialFingerprint,
      })
      .from(sessionsTable)
      .innerJoin(usersTable, eq(sessionsTable.userId, usersTable.id))
      .where(eq(sessionsTable.tokenHash, tokenHashValue))
      .limit(1);

    if (!row) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    if (row.expiresAt.getTime() <= Date.now()) {
      // Expired: drop the stale row so it does not accumulate, then reject.
      await db
        .delete(sessionsTable)
        .where(eq(sessionsTable.tokenHash, tokenHashValue));
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    // A session is valid only under the credential it was minted with. A
    // stale fingerprint can never become current again, so drop the row for
    // the same reason the expiry branch above does. NULL predates the column
    // and is accepted; see the schema for why those drain rather than
    // needing a backfill.
    if (
      row.credentialFingerprint !== null &&
      row.credentialFingerprint !== hashToken(row.passwordHash)
    ) {
      await db
        .delete(sessionsTable)
        .where(eq(sessionsTable.tokenHash, tokenHashValue));
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    req.user = { id: row.id, email: row.email, name: row.name };
    next();
  } catch (err) {
    // Unexpected DB error — hand to the error handler, which returns a generic
    // 500 without leaking detail.
    next(err);
  }
}
