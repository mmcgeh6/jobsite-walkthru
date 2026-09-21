import { randomBytes, createHash } from "crypto";
import bcrypt from "bcryptjs";
import type { Request, Response } from "express";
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
 * does not drop the cookie.
 *
 * SameSite=Lax bounds cross-SITE requests, and tmeco.com is ONE site, so it
 * says nothing about a sibling host under the same registrable domain. Keeping
 * sibling hosts out is require-known-origin.ts's job, not this attribute's.
 * Lax stays because the browser calls the API same-origin (`/api`) and it lets
 * top-level navigations (PDF download links) carry the cookie.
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
 * How many cookie paths one response will clear. The deepest route this API
 * serves, `/api/reports/:reportId/findings/:findingId/frames/:frameIndex/thumbnail`,
 * needs sixteen, so this is twice that.
 *
 * Both bounds exist because the request path is the caller's to choose: the
 * `/reports` mount matches by prefix, so a request can be as deep and as long
 * as it likes. The COUNT alone is not enough, which is the dimension that was
 * missed first: thirty-two clears of a five hundred character path overflow a
 * stock client's 16KB header buffer, and the response nobody can read is the
 * 401-and-recover this exists to deliver. Paths are dropped longest first,
 * which keeps the ancestors a plant is likeliest to sit at.
 */
const MAX_PLANTED_COOKIE_PATHS = 32;
const MAX_PLANTED_COOKIE_PATH_BYTES = 1024;

/**
 * What a cookie `Path` may contain, from RFC 6265's `path-value` and enforced
 * by the serialiser express hands these to. `;` and `<` are legal in a URL
 * path and a browser does not encode them, and passing either one THROWS: in
 * requireAuth that throw turns the 401 recovery into a generic 500 that
 * clears nothing, for any caller who puts a semicolon in the path.
 */
const COOKIE_PATH_VALUE = /^[\u0020-\u003A\u003D-\u007E]*$/;

/**
 * Every cookie path a session cookie carried on THIS request could have been
 * set at. RFC 6265 path-matching sends a cookie whose path is the request
 * path, any ancestor, or any ancestor with a trailing slash, and each of those
 * is a DIFFERENT cookie that only a clear naming that exact path removes.
 *
 * The set matters because a clear naming `/` alone is not a recovery: a plant
 * at `Path=/api` is sent with every API request, survives the clear, survives
 * signing in again, and leaves the duplicate refusal answering 401 for ever.
 */
export function plantedCookiePaths(requestPath: string): string[] {
  const path = requestPath.split("?")[0];
  // Literal prefixes, never a split and rejoin. Rebuilding from segments
  // normalises the path, and every normalisation is a cookie path that stays
  // behind: `/api/auth/me/` is a route Express serves and a cookie path of
  // its own, and so is the second slash in `/api//jobs`.
  const paths = ["/"];
  for (let i = 1; i < path.length; i += 1) {
    if (path[i] === "/") {
      paths.push(path.slice(0, i), path.slice(0, i + 1));
    }
  }
  if (path.length > 1) paths.push(path);

  const emitted: string[] = [];
  let bytes = 0;
  for (const candidate of new Set(paths)) {
    if (!COOKIE_PATH_VALUE.test(candidate)) continue;
    if (emitted.length >= MAX_PLANTED_COOKIE_PATHS) break;
    if (bytes + candidate.length > MAX_PLANTED_COOKIE_PATH_BYTES) break;
    emitted.push(candidate);
    bytes += candidate.length;
  }
  return emitted;
}

/**
 * What a session token looks like: `newSessionToken` is 32 random bytes as
 * base64url, which is 43 characters and no padding. Every row in the sessions
 * table was minted there, so a cookie value of any other shape cannot match
 * one and is not worth hashing.
 */
export const SESSION_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Removes every session cookie a sibling host could have planted at the parent
 * domain where this request would carry it. A Set-Cookie carrying Domain is a
 * DIFFERENT cookie from a host-only one (RFC 6265 keys on name, domain and
 * path), so none of this touches the credential the person signed in with.
 */
export function clearPlantedSessionCookies(req: Request, res: Response): void {
  for (const path of plantedCookiePaths(req.originalUrl)) {
    res.clearCookie(SESSION_COOKIE, {
      path,
      domain: SESSION_COOKIE_PARENT_DOMAIN,
    });
  }
}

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
