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

/**
 * Secure stays on unless NODE_ENV is explicitly development, so it holds when
 * NODE_ENV is unset on the host (Render serves over HTTPS) instead of silently
 * shipping a non-Secure cookie. Local http dev sets NODE_ENV=development so
 * the browser does not drop the cookie.
 */
const SECURE_COOKIES = process.env.NODE_ENV !== "development";

/**
 * Name of the httpOnly session cookie. With the `__Host-` prefix the browser
 * refuses to store a cookie of this name that carries Domain, a Path other
 * than `/`, or no Secure attribute, so a sibling host under tmeco.com cannot
 * plant one that app.tmeco.com would read. SameSite=Lax does not help there:
 * tmeco.com is one site. The prefix demands Secure, which plain http local
 * development cannot send, so dev keeps the bare name; both read the same
 * flag so they cannot disagree.
 */
export const SESSION_COOKIE = SECURE_COOKIES ? "__Host-sid" : "sid";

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
 * Cookie attributes for the session cookie. Host-only and Path=/ are what the
 * `__Host-` name requires. SameSite=Lax bounds cross-SITE requests, and
 * tmeco.com is ONE site, so keeping sibling hosts out of state-changing
 * requests is require-known-origin.ts's job, not this attribute's. Lax stays
 * because the browser calls the API same-origin (`/api`) and it lets top-level
 * navigations (PDF download links) carry the cookie.
 */
export function sessionCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: SECURE_COOKIES,
    path: "/",
    maxAge: SESSION_TTL_MS,
  };
}

/**
 * Attributes for clearing the session cookie. A browser applies a deletion
 * only when it repeats the attributes the cookie was set with, and for a
 * `__Host-` name that includes Secure: a bare clear is a Set-Cookie the
 * browser drops, and the dead cookie keeps travelling until it expires.
 */
export function sessionCookieClearOptions(): CookieOptions {
  const { maxAge: _ttl, ...attributes } = sessionCookieOptions();
  return attributes;
}

/**
 * What a session token looks like: `newSessionToken` is 32 random bytes as
 * base64url, which is 43 characters and no padding. Every row in the sessions
 * table was minted there, so a cookie value of any other shape cannot match
 * one and is not worth hashing.
 */
export const SESSION_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Every value carrying this name in the raw Cookie header, in header order,
 * exactly as the browser sent it.
 *
 * Undecoded because this answers HOW MANY cookies of this name arrived, and
 * that answer must not depend on each one being decodable: a plant carrying
 * malformed percent-encoding still has to be counted. Decoding is the caller's
 * step, through decodeCookieValue, so that everything which hashes a token
 * hashes the same string the login that minted it stored.
 *
 * More than one is the interesting case. A browser holds one `__Host-` cookie
 * of a name per host, so two arriving means a client that is not a browser,
 * and the header gives no way to tell which is which: the callers refuse
 * rather than choose.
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
 * The value a cookie carried, as the browser meant it. Null on malformed
 * percent-encoding, so a gate answers 401 rather than 500.
 *
 * Every path that hashes a session token goes through here, because the accept
 * path and the revoke path disagreeing about what "the token that arrived"
 * means is a sign-out that answers 204 while the session stays alive.
 */
export function decodeCookieValue(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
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
  return decodeCookieValue(values[0]);
}
