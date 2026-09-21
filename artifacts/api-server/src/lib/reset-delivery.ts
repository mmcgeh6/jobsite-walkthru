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
  const named = /^(.*?)\s*<([^<>]*)>$/.exec(value);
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
 * A provider's word for a failure, or nothing.
 *
 * WHAT COMES BACK IS THE PROVIDER'S CHOICE, and it lands in a message the route
 * writes to a log that outlives the request, while the grant the failed send
 * was carrying is still valid. An endpoint that reflects the request into its
 * error body, or a proxy that does, would otherwise publish the live link. So
 * the label has to LOOK like a label rather than merely be short: a token here
 * is 43 characters of mixed-case base64url and a link carries a colon and
 * slashes, and neither shape below admits either.
 */
function safeLabel(raw: string, kind: "provider" | "transport"): string {
  const shape =
    kind === "provider"
      ? /^[a-z][a-z0-9_]{0,39}$/
      : /^(?:[A-Z][A-Z0-9_]{1,31}|[A-Za-z]{1,28}Error)$/;
  return shape.test(raw) ? raw : "";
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
    safeLabel(propertyOf(cause, "code"), "transport") ||
    safeLabel(propertyOf(err, "code"), "transport") ||
    safeLabel(propertyOf(cause, "name"), "transport") ||
    safeLabel(name, "transport") ||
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
 * than the environment is. That is why the failure is a plain `Error` carrying
 * the status and the provider's error NAME, with no cause, no response and no
 * link: the request it describes carries the key in a header and a live reset
 * link in its body.
 *
 * NOTHING RETRIES. A refusal is terminal however transient it was, so a 429 or
 * a 503 is one lost message, and the person sees the same answer either way.
 * That is the shape the flow already had: the response has gone by the time a
 * send starts, and the grant it would have carried is invalidated by asking
 * again.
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
        providerError = safeLabel(propertyOf(parsed, "name"), "provider");
      } catch {
        // Not JSON. The status is the whole report.
      }

      throw new Error(
        `Resend refused the password reset email: ${res.status}` +
          (providerError ? ` (${providerError})` : ""),
      );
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
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return base.endsWith("/") ? base.slice(0, -1) : base;
}
