import type { Logger } from "pino";
import { z } from "zod";

/**
 * How a password reset link reaches the person who asked for it.
 *
 * WHY THIS IS A SEAM RATHER THAN A PROVIDER. This product has never sent an
 * email: there is no provider, no account, no sending domain and no credential.
 * Choosing one is a decision with a client-visible consequence, since the
 * message arrives at a project manager's inbox from some sender, so the choice
 * does not belong to whoever merges this. The flow therefore ships COMPLETE and
 * DISARMED, the way the walkthrough archive and the orphan sweep already do
 * here: merging deploys the code and switches nothing on.
 *
 * WHAT DISARMED MEANS, precisely. `resolveResetDelivery` returns null, the
 * route answers that reset is unavailable, and it answers that for EVERY
 * address. That last part is the load-bearing half: a disarmed deployment must
 * not become an account oracle by refusing known addresses differently from
 * unknown ones.
 *
 * ADDING A PROVIDER is a new branch here plus its own variables in
 * `.env.example` and `render.yaml`. Nothing else in the product changes: the
 * route reads this seam and nothing else. `resend` is the first such branch and
 * it ships disarmed like the rest, because the key and the sending domain are
 * the client's to supply.
 */
export interface ResetDelivery {
  /** Human-readable, for the boot log. Never a credential. */
  readonly describe: string;
  /**
   * The signal is in the signature while there is still only one
   * implementation, because this repository already learned that lesson on its
   * storage client: a provider added at a seam with no deadline hangs the
   * request that awaits it, and retrofitting the parameter afterwards means
   * touching every caller at the moment it is least convenient.
   */
  send(to: string, link: string, signal?: AbortSignal): Promise<void>;
}

/**
 * Writes the link to the log instead of sending it. For local work only: it
 * puts a live reset link in the log, so it is refused when NODE_ENV says
 * production rather than trusted to be configured correctly.
 */
function logDelivery(log: Logger): ResetDelivery {
  return {
    describe: "log (local only, the link is written to the log)",
    async send(to, link) {
      log.warn({ to, link }, "Password reset link NOT sent, written here");
    },
  };
}

/**
 * How long a reset grant lives, named in the message that carries the link
 * because a link that has quietly expired looks identical to one that never
 * worked. It lives here rather than beside the route that mints the grant so
 * that the delivery can state it without importing a route, and so that the
 * number a reader is told and the number the row is given are one value.
 *
 * An hour is long enough for somebody to walk back to a signal and short enough
 * that a link left in an inbox stops working the same day.
 */
export const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

const RESEND_SEND_URL = "https://api.resend.com/emails";

/**
 * The provider answered with a 4xx and said no, so nothing was delivered.
 *
 * Distinct from a transport failure on purpose: after a deadline or a dropped
 * connection the provider may still have sent the message, and the route gives
 * a request back to the hourly limit only when it is certain nothing went out.
 */
export class ResetSendRefused extends Error {
  override readonly name = "ResetSendRefused";
}

/**
 * How much of a refused response to read before deciding what it says.
 *
 * The body is only ever used to name the failure, and the thing on the other
 * end when this matters most is not Resend: it is whatever proxy answered 502
 * with an HTML page. Reading it whole would size an allocation from a remote
 * body, inside a request handler.
 */
const RESEND_ERROR_BODY_LIMIT = 2_000;

const SENDER_ADDRESS = z.string().email();

/**
 * Whether a configured sender is SHAPED like something an email can leave from.
 *
 * Deliberately a shape check and nothing more. Whether the domain is verified
 * with the provider is the provider's answer to give, at send time, and it is
 * the client's domain rather than ours: a check here that knew the expected
 * domain would turn the client changing it into a code change.
 *
 * The address half is zod's, which is what the route already asks the same
 * question with on the requester's address. Hand-rolling it here would let the
 * sender we accept and the requester we accept drift apart one file apart.
 * Only the display-name form is ours, because an address is all zod judges.
 */
function isDeliverableSender(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  // One mailbox, and nothing the provider will read as two. A display name is
  // free text, so it swallows a whole second address happily, and the flow
  // would arm on a `from` the provider then refuses at send time.
  if (/[\u0000-\u001f]/.test(value)) return false;
  const named = /^(.*?)\s*<([^<>]*)>$/.exec(value);
  if (named && /[@,<>]/.test(named[1])) return false;
  return SENDER_ADDRESS.safeParse(named ? named[2] : value).success;
}

async function readBoundedText(res: Response, limit: number): Promise<string> {
  const body = res.body;
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      // Cut BEFORE it is decoded. Testing the length afterwards bounds the
      // loop and not the allocation, and so does slicing the decoded string:
      // `decode` materialises the whole chunk either way, and how big a chunk
      // is belongs to whatever answered. A byte budget is a ceiling on
      // characters, so the cut is at most this many either way.
      text += decoder.decode(value.subarray(0, limit - text.length), {
        stream: true,
      });
    }
  } catch {
    // A body that stops mid-read still leaves the status worth reporting.
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text.slice(0, limit);
}

/**
 * Every error identifier the provider documents, as of 2026-09-21.
 * https://resend.com/docs/api-reference/errors
 *
 * A LIST RATHER THAN A SHAPE, and the difference is the whole point. What comes
 * back is the provider's choice, and it lands in a message the route writes to
 * a log that outlives the request while the grant the failed send was carrying
 * is still valid. An endpoint that reflects the request into its error body, or
 * a proxy in front of it, would otherwise publish whatever it liked. A shape
 * test only narrows that: `re_` and thirty lowercase characters is a label by
 * any such rule and is also the shape of this provider's own key.
 *
 * So what gets published is a string from this file, matched, never a string
 * from the wire. A name added upstream and not yet here is dropped, and the
 * status still names the failure, which is the half the runbook asks for.
 */
const RESEND_ERROR_NAMES = new Set([
  "application_error",
  "concurrent_idempotent_requests",
  "daily_quota_exceeded",
  "email_above_quota",
  "invalid_attachment",
  "invalid_idempotency_key",
  "invalid_idempotent_request",
  "invalid_parameter",
  "invalid_permission",
  "method_not_allowed",
  "missing_api_key",
  "missing_required_field",
  "missing_required_parameter",
  "monthly_quota_exceeded",
  "not_found",
  "rate_limit_exceeded",
  "resource_locked",
  "restricted_api_key",
  "service_unavailable",
  "suspended_api_key",
  "validation_error",
]);

/**
 * Transport faults are named from OUR side of the call, never the wire: the
 * code a runtime puts on a socket error, or the class name of the error it
 * threw. Both are shapes no reset link or key can take.
 */
const TRANSPORT_LABEL = /^(?:[A-Z][A-Z0-9_]{1,31}|[A-Za-z]{1,28}Error)$/;

function transportLabel(raw: string): string {
  return TRANSPORT_LABEL.test(raw) ? raw : "";
}

function propertyOf(value: unknown, key: string): string {
  if (typeof value !== "object" || value === null) return "";
  const found = (value as Record<string, unknown>)[key];
  return typeof found === "string" ? found : "";
}

/**
 * Names a failure that happened before any status existed.
 *
 * A deadline, a host that does not resolve and a certificate that does not
 * check are three different problems with three different fixes, and `fetch`
 * reports the last two identically as "fetch failed" with the real cause one
 * level down. Reading them apart here is what stops all three arriving in the
 * log as the same sentence.
 */
function describeTransportFailure(err: unknown): string {
  const name = propertyOf(err, "name");
  if (name === "TimeoutError" || name === "AbortError") {
    return "Resend did not answer the password reset send within the deadline";
  }
  const cause = (err as { cause?: unknown } | null)?.cause;
  const code =
    transportLabel(propertyOf(cause, "code")) ||
    transportLabel(propertyOf(err, "code")) ||
    transportLabel(propertyOf(cause, "name")) ||
    transportLabel(name) ||
    "unknown";
  return `Resend could not be reached to send the password reset email (${code})`;
}

function resetMessage(link: string): string {
  return [
    "Someone asked to reset the password for this address.",
    "",
    "Open this link to choose a new one. It works once and stops working in " +
      `${RESET_TOKEN_TTL_MS / 60_000} minutes:`,
    "",
    link,
    "",
    "If this was not you, nothing has changed and you can ignore this message.",
  ].join("\n");
}

/**
 * Resend's send endpoint, hand-rolled for the same reason the storage client
 * is: one request, and the deadline has to reach it.
 *
 * WHAT IT THROWS IS PUBLISHED. The route logs the caught error whole, and
 * pino's serializer walks message, stack and `cause`, so anything attached here
 * is written into a log that outlives the request and is read by more people
 * than the environment is. That is why the failure carries only the status and
 * the provider's error NAME, with no cause, no response and no link: the
 * request it describes carries the key in a header and a live reset link in
 * its body.
 *
 * NOTHING RETRIES. A refusal is terminal however transient it was, so a 429 or
 * a 503 is one lost message, and the person sees the same answer either way.
 * The response has gone by the time a send starts, and the grant is written
 * only after a send succeeds, so a lost message leaves the previous link
 * working.
 */
function resendDelivery(
  key: string,
  from: string,
  fetchImpl: typeof fetch,
): ResetDelivery {
  return {
    describe: `resend (from ${from})`,
    async send(to, link, signal) {
      let res: Response;
      try {
        res = await fetchImpl(RESEND_SEND_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from,
            to,
            subject: "Reset your password",
            text: resetMessage(link),
          }),
          // A cross-origin redirect drops the Authorization header and keeps
          // the BODY, and the body is the live link.
          redirect: "error",
          signal,
        });
      } catch (err) {
        throw new Error(describeTransportFailure(err));
      }

      if (res.ok) {
        // Drained, not dropped. An unconsumed body holds its connection until
        // the response is collected, and `dropbox-client.ts` drains every
        // success path here for that reason.
        await readBoundedText(res, RESEND_ERROR_BODY_LIMIT);
        return;
      }

      // The status first and unconditionally, the provider's word for it
      // second. Reaching for the parsed body before the status is recorded is
      // how a 502 of HTML becomes a failure that says nothing at all.
      let providerError = "";
      try {
        const parsed: unknown = JSON.parse(
          await readBoundedText(res, RESEND_ERROR_BODY_LIMIT),
        );
        const named = propertyOf(parsed, "name");
        providerError = RESEND_ERROR_NAMES.has(named) ? named : "";
      } catch {
        // Not JSON. The status is the whole report.
      }

      const message =
        `Resend refused the password reset email: ${res.status}` +
        (providerError ? ` (${providerError})` : "");
      // A 5xx is Resend's "an unexpected error occurred", which does not say
      // nothing went out, so only a 4xx carries the refusal type.
      if (res.status >= 500) throw new Error(message);
      throw new ResetSendRefused(message);
    },
  };
}

/**
 * Said once per process rather than once per request, for THIS branch.
 *
 * The resolver runs on every forgot-password attempt, before the throttle, so
 * an unlatched refusal writes a line per attempt. The first call is the boot
 * probe in `index.ts`, which is where somebody asking why no link arrived will
 * read it.
 *
 * The two refusals above are deliberately left unlatched. Both are reachable
 * only from a machine somebody is working on: `log` mode is refused outside
 * development, and an unknown mode is a typo being iterated on. Going quiet
 * after the first line is what a deployment wants and the opposite of what a
 * developer changing the variable between requests wants.
 */
let resendRefusalSaid = false;

function refuseResend(log: Logger, reason: string): null {
  if (!resendRefusalSaid) {
    resendRefusalSaid = true;
    log.error(reason);
  }
  return null;
}

export function resolveResetDelivery(
  log: Logger,
  fetchImpl: typeof fetch = fetch,
): ResetDelivery | null {
  const mode = process.env.PASSWORD_RESET_DELIVERY;
  if (!mode) return null;

  if (mode === "log") {
    // The same polarity the session cookie uses, and for the same reason:
    // NODE_ENV is not guaranteed to be set on the host, so a check for
    // "production" fails OPEN and would write a live reset link into the log
    // of a deployment that simply never set the variable.
    if (process.env.NODE_ENV !== "development") {
      log.error(
        "PASSWORD_RESET_DELIVERY=log is refused unless NODE_ENV is explicitly " +
          "development: it writes a live reset link into the log. Password " +
          "reset stays disarmed.",
      );
      return null;
    }
    return logDelivery(log);
  }

  if (mode === "resend") {
    const key = process.env.RESEND_API_KEY?.trim();
    const from = process.env.PASSWORD_RESET_FROM?.trim();

    if (!key) {
      return refuseResend(
        log,
        "PASSWORD_RESET_DELIVERY=resend needs RESEND_API_KEY, which is unset. " +
          "Password reset stays disarmed.",
      );
    }
    if (!from) {
      return refuseResend(
        log,
        "PASSWORD_RESET_DELIVERY=resend needs PASSWORD_RESET_FROM, which is " +
          "unset. Password reset stays disarmed.",
      );
    }
    if (!isDeliverableSender(from)) {
      return refuseResend(
        log,
        "PASSWORD_RESET_FROM is not shaped like an address a message can be " +
          "sent from. Use an address on the domain verified with the provider, " +
          "on its own or as a display name in angle brackets. Password reset " +
          "stays disarmed.",
      );
    }

    return resendDelivery(key, from, fetchImpl);
  }

  log.error(
    { mode },
    "PASSWORD_RESET_DELIVERY is set to a value with no delivery behind it. " +
      "Password reset stays disarmed.",
  );
  return null;
}

/**
 * The address a reset link points at. Separate from the delivery choice because
 * the link is built even when nothing sends it, and a wrong base silently
 * produces links that go nowhere.
 */
export function resetLinkBase(): string | null {
  const base = process.env.PASSWORD_RESET_LINK_BASE;
  if (!base) return null;
  // Refused unless it is an absolute web address. This is the only variable in
  // the flow that decides WHERE a live single-use grant is sent, and it is the
  // only one nothing else would catch: a host with no scheme renders as plain
  // text nobody can click, and anything else mails the grant somewhere.
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return null;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    return null;
  }
  // Credentials in the address make the host before the `@` decoration, and a
  // query or a fragment would swallow the `?token=` appended after it.
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  // The PARSED form, never the text it came from. `new URL()` drops control
  // characters while parsing, so a raw value can carry a second line the
  // validation never saw, and mailed it is a second clickable address.
  const normalized = parsed.origin + parsed.pathname;
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}
