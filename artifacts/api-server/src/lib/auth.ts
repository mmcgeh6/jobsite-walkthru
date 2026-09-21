import { randomBytes, createHash } from "crypto";
import bcrypt from "bcryptjs";
import type { Request } from "express";
import type { CookieOptions } from "express";

// Auth primitives shared by the login/logout routes and the require-auth
// middleware. Kept dependency-light on purpose: bcrypt for password hashing and
// Node crypto for session tokens — no session framework, no cookie-parser (which
// was deliberately removed in a prior cleanup). See the auth design notes.

const BCRYPT_COST = 12;

/**
 * A throwaway bcrypt hash, computed once at startup. The login route compares
 * against it when no user matches the email, so an unknown email costs the same
 * bcrypt work as a wrong password and response timing does not reveal which
 * accounts exist. Its input is random and never used as a real credential.
 */
export const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  randomBytes(16).toString("hex"),
  BCRYPT_COST,
);

/** Name of the httpOnly session cookie. */
export const SESSION_COOKIE = "sid";

/**
 * The registrable domain the app is served from. Not the scope the session
 * cookie is SET in, which stays host-only: this is the scope a sibling host
 * can plant a cookie of the same name in, and therefore the only scope a
 * clear can reach.
 */
export const SESSION_COOKIE_PARENT_DOMAIN = "tmeco.com";

/** How long a session (and its cookie) stays valid. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/** bcrypt hash of a plaintext password. Never store the plaintext. */
export function hashPassword(plaintext: string): Promise<string> {
  return bcrypt.hash(plaintext, BCRYPT_COST);
}

/**
 * Constant-time-ish password check via bcrypt.compare. Returns false rather than
 * throwing on a malformed stored hash, so a corrupt row cannot 500 the login.
 */
export async function verifyPassword(
  plaintext: string,
  hash: string,
): Promise<boolean> {
  try {
    return await bcrypt.compare(plaintext, hash);
  } catch {
    return false;
  }
}

/**
 * A fresh opaque session token. The raw value goes to the client in the cookie;
 * only its hash (below) is ever persisted, so a database leak does not expose
 * live tokens. 32 random bytes = 256 bits of entropy.
 */
export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 of a session token — the value stored in the sessions table. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Cookie attributes for the session cookie. Secure is on by default and only
 * disabled in explicit local development — so it stays on when NODE_ENV is unset
 * on the host (Render serves over HTTPS), rather than silently shipping a
 * non-Secure cookie. Local http dev sets NODE_ENV=development so the browser
 * does not drop the cookie. SameSite=Lax is sufficient because the browser calls
 * the API same-origin (`/api`), and it still lets top-level navigations (PDF
 * download links) carry the cookie.
 */
export function sessionCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV !== "development",
    path: "/",
    maxAge: SESSION_TTL_MS,
  };
}

/**
 * Cookie attributes that remove a session cookie a sibling host planted at the
 * parent domain. A Set-Cookie carrying Domain is a DIFFERENT cookie from a
 * host-only one (RFC 6265 keys on name, domain and path), so this never
 * touches the credential the person signed in with. A plant on a narrower
 * Path is not reachable this way and is not claimed to be.
 */
export function plantedCookieClearOptions(): CookieOptions {
  return { path: "/", domain: SESSION_COOKIE_PARENT_DOMAIN };
}

/**
 * Every value carrying this name in the raw Cookie header, in header order,
 * exactly as the browser sent it. Raw because the caller hashes what arrived:
 * decoding first would hash a different string for any value a proxy
 * percent-encoded, and would throw on a malformed one.
 *
 * More than one is the interesting case. A sibling host can plant a second
 * cookie of the same name, and the header gives no way to tell which is which,
 * which is why the callers refuse rather than choose.
 */
export function readCookieValues(req: Request, name: string): string[] {
  const header = req.headers.cookie;
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      values.push(part.slice(eq + 1).trim());
    }
  }
  return values;
}

/**
 * Read a single cookie value from the raw Cookie header. Avoids re-introducing
 * the cookie-parser dependency for the one cookie this app reads.
 *
 * Returns null unless there is EXACTLY one match: absent and ambiguous answer
 * the same, because picking one of two is choosing which of two credentials to
 * believe. A caller that needs to tell those apart reads readCookieValues.
 */
export function readCookie(req: Request, name: string): string | null {
  const values = readCookieValues(req, name);
  if (values.length !== 1) return null;
  try {
    return decodeURIComponent(values[0]);
  } catch {
    // Malformed percent-encoding: treat as no cookie (→ 401) rather than
    // letting decodeURIComponent throw and turn a gate into a 500.
    return null;
  }
}
