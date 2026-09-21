import type { Request, Response, NextFunction } from "express";

/**
 * Refuses a state-changing request that announces an origin this app is not
 * served from.
 *
 * Why it exists: the app answers on `app.tmeco.com`, and `tmeco.com` is one
 * site to the browser, so `SameSite=Lax` stopped isolating sibling hosts the
 * day the custom domain went live. A page on any other `tmeco.com` host can
 * make the browser send a state-changing request carrying the session cookie.
 *
 * Mounted BEFORE the body parsers, so a refused request costs no 10MB buffer
 * and no parse. It does not save the ingress: Node reads and discards the body
 * of an unconsumed request once the response finishes, so the bytes still
 * arrive.
 *
 * Reads are exempt. No GET route creates, mutates or destroys a row on the
 * caller's behalf; the writes a GET does reach (the PDF re-render's stamp, the
 * derived media files, the expired-session sweep) are idempotent
 * materialisations of something the caller is already entitled to. A GET that
 * mutates on the caller's behalf must not be added while GET is exempt.
 *
 * The 403 is deliberately absent from `openapi.yaml`. A 403 from here means a
 * deployment is misconfigured, not a contract state a client should branch on.
 */

/**
 * The origins the product is served from, as a committed constant rather than
 * an environment variable: a constant arms the fence the moment the merge
 * deploys, where a variable would leave production open until somebody typed
 * it into a dashboard. The API's own hostname is deliberately absent, because
 * no page is served from it.
 *
 * `require-known-origin.test.ts` reads this list back from `render.yaml`, so a
 * host added or retired in the blueprint fails here. That gate catches a
 * blueprint-to-allowlist divergence and nothing else: the blueprint has never
 * synced and `app.tmeco.com` was attached in the Render dashboard, and a
 * hostname attached that way is invisible to every gate in the repository.
 */
export const ALLOWED_ORIGINS: readonly string[] = [
  "https://app.tmeco.com",
  "https://tme-site-visit-web.onrender.com",
];

const EXEMPT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Longest prefix of an attacker-controlled origin that reaches a log line. */
const LOGGED_ORIGIN_LIMIT = 128;

let warnedAboutMissingHeaders = false;

/**
 * The origin of a `Referer`, or null when it will not parse. Null means
 * present-and-unknown here, never absent: a header we cannot read is not a
 * header that was not sent.
 */
function refererOrigin(referer: string): string | null {
  try {
    const url = new URL(referer);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * The line to log at boot, or null when there is nothing to say. Both branches
 * matter locally: development disarms the fence, and an unset `NODE_ENV` arms
 * it, which is what running this package directly does, and every POST from the
 * vite dev server then answers a generic 403.
 */
export function originFenceBootWarning(): string | null {
  if (process.env.NODE_ENV === "development") {
    return "Origin fence disarmed: NODE_ENV=development. State-changing requests are accepted from any origin.";
  }
  if (process.env.NODE_ENV === undefined) {
    return "Origin fence armed with NODE_ENV unset. A local browser origin will be refused; set NODE_ENV=development for local work.";
  }
  return null;
}

export function requireKnownOrigin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Read per request, never latched into a module constant: a test and a boot
  // sequence can both change it after this module loads.
  if (process.env.NODE_ENV === "development") {
    next();
    return;
  }

  if (EXEMPT_METHODS.has(req.method)) {
    next();
    return;
  }

  const origin = req.headers.origin;
  const referer = req.headers.referer;

  if (typeof origin !== "string" && typeof referer !== "string") {
    // Allowed on purpose. A browser sends Origin on every state-changing
    // request, same-site and cross-site alike, so no browser path arrives
    // here without one; refusing would only ever refuse a non-browser client,
    // and would refuse the entire product if the hosting rewrite stopped
    // forwarding the header. Said once per process so it is visible without
    // becoming a line per request.
    if (!warnedAboutMissingHeaders) {
      warnedAboutMissingHeaders = true;
      req.log.warn(
        { method: req.method },
        "State-changing request carried neither Origin nor Referer; the origin fence let it through",
      );
    }
    next();
    return;
  }

  // Origin is compared as a raw string and never parsed. A no-referrer form
  // post and any sandboxed iframe send the literal `Origin: null`, and
  // `new URL("null")` throws: a catch around that would drop into the branch
  // above and hand an attacker the whole fence. Origin wins over Referer
  // whenever both are present.
  const claimed =
    typeof origin === "string"
      ? origin
      : typeof referer === "string"
        ? refererOrigin(referer)
        : null;

  if (claimed !== null && ALLOWED_ORIGINS.includes(claimed)) {
    next();
    return;
  }

  req.log.warn(
    {
      origin: (claimed ?? String(referer)).slice(0, LOGGED_ORIGIN_LIMIT),
      method: req.method,
      allowlist: "require-known-origin.ts",
      hint: "A local browser origin is refused unless NODE_ENV=development",
    },
    "Refused a state-changing request from an unknown origin",
  );
  res.status(403).json({ error: "Request origin not allowed" });
}
