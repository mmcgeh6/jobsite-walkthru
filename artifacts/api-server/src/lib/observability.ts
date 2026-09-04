import * as Sentry from "@sentry/node";
import { logger } from "./logger";
import { sentryRelease } from "./build-info";
import { UPLOAD_REQUEST_TIMEOUT_MS } from "./server-timeouts";

/**
 * Error monitoring wiring (Sentry, ClickUp 86bba0335; scrub contract v2,
 * ClickUp 86bbajkbp). DSN-gated and fail-open: with no SENTRY_DSN the SDK
 * never initializes, every helper here no-ops, and the API behaves exactly
 * as before — the code ships dark and lights up when the Render env var
 * lands.
 *
 * Scope is ERRORS ONLY. The API is an esbuild ESM bundle, where the Node
 * SDK's automatic tracing instrumentation is unreliable — and tracing is off
 * anyway (spans are the Sentry quota that bites). Error capture does not
 * depend on auto-instrumentation: `setupExpressErrorHandler` in app.ts
 * catches route errors, the SDK's global handlers catch crashes, and
 * `captureJobError` covers the background job runner, whose failures are
 * caught and logged via pino — which Sentry never sees on its own.
 *
 * Event content policy (same contract as the other TACL apps): stack traces
 * out; request bodies, headers, cookies, and URL query strings/fragments
 * never. Jobsite media and Dropbox credentials must not ride an error event.
 *
 * v2 contract notes (ported from the FEP hardening, where every item below
 * was found by review and verified against the SDKs):
 * - Scrubbing is linear-time: the v1 lazy-quantifier regex showed measured
 *   quadratic backtracking on adversarial strings, and even a [...]*$
 *   trailing-punctuation regex is quadratic because '.' is punctuation —
 *   hence the manual backwards scan.
 * - Each event section is scrubbed independently; a section whose scrub
 *   throws is REMOVED from the event. A throwing beforeSend makes the SDK
 *   silently DROP the whole event, so the scrubber never lets that happen.
 * - Console breadcrumbs carry the raw arguments next to the message
 *   (data.arguments) — dropped wholesale.
 * - Span/trace data carries both attribute generations (http.* and OTel
 *   url.*), and root-span attributes live in contexts.trace.data.
 */

// URLs embedded in free text (an exception message, a console breadcrumb).
// Any scheme is matched (wss://, DSNs), userinfo is dropped, query/fragment
// die. A pure punctuation run at the word boundary is prose and survives.
// Scheme characters for the MANUAL "://" scan below — a scheme-prefix regex
// like [a-zA-Z][a-zA-Z0-9+.-]*:// re-tries the run at every letter of a long
// alphanumeric blob and goes quadratic (measured 17s on a 100k-char token
// run NEXT TO a URL, through untruncated console breadcrumbs).
const SCHEME_CHARS = new Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+.-".split(""),
);
const IS_LETTER = /[a-zA-Z]/;
// Anchored to the scheme separator so a later "//…@" inside a PATH can never
// be mistaken for credentials; greedy across "@" so a raw "@" inside a
// password cannot leak its remainder.
const USERINFO = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^/\s]*@/;
// Relative request shapes in free text need an HTTP verb to be safely
// distinguishable from prose ("what /then?" is prose; "GET /jobs?t=1" is a
// request). Span descriptions get a looser start-anchored variant below.
const RELATIVE_REQUEST_IN_TEXT =
  /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/[^\s?#]*)[?#]\S*/gi;
// Span descriptions get a looser start-anchored variant: no verb required,
// but the path must open the string, so a SQL description with a bare "?"
// placeholder never matches.
const RELATIVE_REQUEST_IN_DESCRIPTION = /^((?:[A-Za-z]+ )?\/[^\s?#]*)[?#]\S*/;
// Protocol-relative refs ("//host.tld/path?sig=…") carry signed queries too;
// host must contain a dot so "// comment" prose is never eaten. Anchored at
// start-of-string/whitespace, so it cannot backtrack across long runs.
const PROTOCOL_RELATIVE_IN_TEXT =
  /(^|\s)(\/\/[^\s?#/]+\.[^\s?#/]+[^\s?#]*)[?#]\S*/g;
const PROSE_PUNCT = new Set([
  ")",
  "]",
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "'",
  '"',
  "}",
  ">",
]);

function trailingPunct(tail: string): string {
  let i = tail.length;
  while (i > 0 && PROSE_PUNCT.has(tail[i - 1] as string)) {
    i -= 1;
  }
  return tail.slice(i);
}

export function stripUrl(url: string): string {
  const cut = url.search(/[?#]/);
  const base = cut === -1 ? url : url.slice(0, cut);
  return base.replace(USERINFO, "$1//");
}

function isSpace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v"
  );
}

export function stripUrlsInText(text: string): string {
  let out = text;
  if (out.includes("://")) {
    // Single forward pass over "://" occurrences with bounded backward
    // scans — every character is visited O(1) times regardless of shape.
    const pieces: string[] = [];
    let last = 0;
    const n = out.length;
    let idx = out.indexOf("://");
    while (idx !== -1) {
      let start = idx;
      while (start > 0 && SCHEME_CHARS.has(out[start - 1] as string)) {
        start -= 1;
      }
      while (start < idx && !IS_LETTER.test(out[start] as string)) {
        start += 1;
      }
      if (start === idx) {
        idx = out.indexOf("://", idx + 3);
        continue;
      }
      let end = idx + 3;
      while (
        end < n &&
        !isSpace(out[end] as string) &&
        out[end] !== "?" &&
        out[end] !== "#"
      ) {
        end += 1;
      }
      let tailEnd = end;
      while (tailEnd < n && !isSpace(out[tailEnd] as string)) {
        tailEnd += 1;
      }
      const base = out.slice(start, end).replace(USERINFO, "$1//");
      pieces.push(
        out.slice(last, start),
        base,
        trailingPunct(out.slice(end, tailEnd)),
      );
      last = tailEnd;
      idx = out.indexOf("://", tailEnd);
    }
    pieces.push(out.slice(last));
    out = pieces.join("");
  }
  if (out.includes("//")) {
    out = out.replace(
      PROTOCOL_RELATIVE_IN_TEXT,
      (_m, pre: string, base: string) => pre + base.replace(USERINFO, "$1//"),
    );
  }
  // "GET /jobs?token=abc" carries the query with no absolute URL in sight.
  if (out.includes("/")) {
    out = out.replace(RELATIVE_REQUEST_IN_TEXT, "$1 $2");
  }
  return out;
}

// URL-bearing keys are path-stripped (works for relative URLs too — blanking
// them would erase WHICH endpoint a span hit); query/fragment keys are
// emptied. Both attribute generations: legacy http.* and OTel url.*.
const DATA_URL_KEYS = [
  "url",
  "http.url",
  "url.full",
  "http.target",
  "from",
  "to",
] as const;
const DATA_QUERY_KEYS = [
  "http.query",
  "http.fragment",
  "url.query",
  "url.fragment",
] as const;

// Header and body attributes are deleted wholesale — the requestdata
// integration writes serialized request BODIES to http.request.body.* the
// moment tracing is enabled.
const DATA_DROP_PREFIXES = [
  "http.request.header.",
  "http.response.header.",
  "http.request.body.",
  "http.response.body.",
];

function scrubUrlData(data: Record<string, unknown> | undefined): void {
  if (!data || typeof data !== "object") return;
  for (const key of Object.keys(data)) {
    if (DATA_DROP_PREFIXES.some((p) => key.startsWith(p))) {
      delete data[key];
    }
  }
  for (const key of DATA_URL_KEYS) {
    const value = data[key];
    if (typeof value === "string") {
      data[key] = stripUrl(value);
    }
  }
  for (const key of DATA_QUERY_KEYS) {
    if (typeof data[key] === "string") {
      data[key] = "";
    }
  }
}

// Bounded deep walk for extra: captureException(err, { extra }) nests
// objects/arrays the top-level string pass would skip.
function scrubStringsDeep(value: unknown, depth: number): void {
  if (depth > 4 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const v = value[i];
      if (typeof v === "string") value[i] = stripUrlsInText(v);
      else scrubStringsDeep(v, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string")
      (value as Record<string, unknown>)[k] = stripUrlsInText(v);
    else scrubStringsDeep(v, depth + 1);
  }
}

// Root-span attributes live in contexts.trace.data, which neither the
// request scrub nor a spans loop sees; SDKs copy request headers and URL
// attributes there.
function scrubTraceContext(event: Sentry.Event): void {
  const data = event.contexts?.["trace"]?.["data"] as
    | Record<string, unknown>
    | undefined;
  if (!data || typeof data !== "object") return;
  scrubUrlData(data);
}

function scrubBreadcrumbInner(
  breadcrumb: Sentry.Breadcrumb,
): Sentry.Breadcrumb {
  if (!breadcrumb || typeof breadcrumb !== "object") {
    return breadcrumb;
  }
  const data = breadcrumb.data as Record<string, unknown> | undefined;
  if (data && typeof data === "object") {
    // Console breadcrumbs carry the raw console arguments — the unscrubbed
    // twin of the message.
    delete data["arguments"];
    scrubUrlData(data);
  }
  if (typeof breadcrumb.message === "string") {
    breadcrumb.message = stripUrlsInText(breadcrumb.message);
  }
  return breadcrumb;
}

export function scrubBreadcrumb(
  breadcrumb: Sentry.Breadcrumb,
): Sentry.Breadcrumb {
  try {
    return scrubBreadcrumbInner(breadcrumb);
  } catch (err) {
    logger.warn(
      { err },
      "monitoring: breadcrumb scrub failed — keeping as-is (the event-time breadcrumbs step is the backstop that scrubs or drops it)",
    );
    return breadcrumb;
  }
}

// Known constraint (red team): under tracing, span "data" is the live OTel
// attribute object by reference — the scrub mutates it in place. Fine while
// Sentry is the only span consumer (policy: traces stay 0); a second span
// exporter would need a deep copy here first.
// Each section is scrubbed independently, paired with the fallback that
// REMOVES that section outright if its scrub step throws: the event always
// ships, and every section is either scrubbed or gone, never sent raw.
type ScrubStep = [
  name: string,
  step: (event: Sentry.Event) => void,
  drop: (event: Sentry.Event) => void,
];

const EVENT_SCRUB_STEPS: ScrubStep[] = [
  [
    "request",
    (event) => {
      if (event.request && typeof event.request === "object") {
        delete event.request.data;
        delete event.request.headers;
        delete event.request.cookies;
        delete event.request.query_string;
        delete event.request.env;
        if (typeof event.request.url === "string") {
          event.request.url = stripUrl(event.request.url);
        }
      }
    },
    (event) => delete event.request,
  ],
  [
    "user",
    (event) => {
      // sendDefaultPii keeps the SDK from adding this, but an explicit
      // setUser call would bypass that — ALLOWLIST: keep only the opaque
      // id, so unknown PII keys (name, geo, custom fields) die too.
      if (event.user && typeof event.user === "object") {
        event.user = "id" in event.user ? { id: event.user.id } : {};
      }
    },
    (event) => delete event.user,
  ],
  [
    "breadcrumbs",
    (event) => {
      if (Array.isArray(event.breadcrumbs)) {
        for (const breadcrumb of event.breadcrumbs) {
          scrubBreadcrumbInner(breadcrumb);
        }
      }
    },
    (event) => delete event.breadcrumbs,
  ],
  [
    "message",
    (event) => {
      if (typeof event.message === "string") {
        event.message = stripUrlsInText(event.message);
      }
    },
    (event) => delete event.message,
  ],
  [
    "logentry",
    (event) => {
      // captureMessage with params lands here instead of event.message.
      const logentry = (event as Record<string, unknown>)["logentry"] as
        | Record<string, unknown>
        | undefined;
      if (logentry && typeof logentry === "object") {
        for (const key of ["message", "formatted"]) {
          if (typeof logentry[key] === "string") {
            logentry[key] = stripUrlsInText(logentry[key] as string);
          }
        }
        const params = logentry["params"];
        if (Array.isArray(params)) {
          logentry["params"] = params.map((p) => {
            if (typeof p === "string") return stripUrlsInText(p);
            if (typeof p === "number" || typeof p === "boolean" || p == null)
              return p;
            return "[object]";
          });
        }
      }
    },
    (event) => delete (event as Record<string, unknown>)["logentry"],
  ],
  [
    "extra",
    (event) => {
      if (event.extra && typeof event.extra === "object") {
        // Non-Error captures land their fully-serialized payload here as a
        // NESTED object the string pass would skip.
        delete event.extra["__serialized__"];
        scrubStringsDeep(event.extra, 0);
      }
    },
    (event) => delete event.extra,
  ],
  [
    "exception",
    (event) => {
      if (event.exception && Array.isArray(event.exception.values)) {
        for (const value of event.exception.values) {
          if (!value || typeof value !== "object") continue;
          if (typeof value.value === "string") {
            value.value = stripUrlsInText(value.value);
          }
          // Stack frames can carry full URLs (browser: cache-busted or
          // signed script URLs, the page URL for inline frames; harmless
          // no-op on Node file paths — kept in both mirrors). (security)
          const frames = value.stacktrace?.frames;
          if (Array.isArray(frames)) {
            for (const frame of frames) {
              if (!frame || typeof frame !== "object") continue;
              if (typeof frame.filename === "string") {
                frame.filename = stripUrl(frame.filename);
              }
              if (typeof frame.abs_path === "string") {
                frame.abs_path = stripUrl(frame.abs_path);
              }
            }
          }
        }
      }
    },
    (event) => delete event.exception,
  ],
  [
    "transaction",
    (event) => {
      if (typeof event.transaction === "string") {
        event.transaction = stripUrl(event.transaction);
      }
    },
    (event) => delete event.transaction,
  ],
  [
    "trace-context",
    scrubTraceContext,
    (event) => {
      if (event.contexts && typeof event.contexts === "object") {
        delete event.contexts["trace"];
      }
    },
  ],
];

const TRANSACTION_SCRUB_STEPS: ScrubStep[] = [
  ...EVENT_SCRUB_STEPS,
  [
    "spans",
    (event) => {
      const spans = (event as Record<string, unknown>)["spans"];
      if (Array.isArray(spans)) {
        for (const span of spans) {
          if (!span || typeof span !== "object") continue;
          const record = span as Record<string, unknown>;
          if (typeof record["description"] === "string") {
            const description = record["description"];
            // Absolute URLs go through the text scrub; spans can also carry
            // RELATIVE request shapes ("GET /jobs?cursor=…") the "://" gate
            // would miss. Only the request shape is matched — a SQL
            // description with a bare "?" placeholder never is.
            record["description"] = description.includes("://")
              ? stripUrlsInText(description)
              : description.replace(RELATIVE_REQUEST_IN_DESCRIPTION, "$1");
          }
          scrubUrlData(record["data"] as Record<string, unknown> | undefined);
        }
      }
    },
    (event) => delete (event as Record<string, unknown>)["spans"],
  ],
];

function runScrubSteps<E extends Sentry.Event>(
  event: E,
  steps: ScrubStep[],
): E | null {
  for (const [name, step, drop] of steps) {
    try {
      step(event);
    } catch (err) {
      logger.warn(
        { err, section: name },
        "monitoring: scrub step failed — dropping that section from the event",
      );
      try {
        drop(event);
      } catch {
        // Can neither scrub nor remove the section (e.g. a frozen object):
        // fail CLOSED — losing one event beats shipping a raw section.
        // beforeSend returning null discards the event. (security)
        logger.warn(
          { section: name },
          "monitoring: could not drop section — discarding the event",
        );
        return null;
      }
    }
  }
  return event;
}

export function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent | null {
  if (!event || typeof event !== "object") {
    return event;
  }
  return runScrubSteps(event, EVENT_SCRUB_STEPS);
}

// The SDK does not export TransactionEvent directly; derive it from the
// option signature so the callback type always matches the installed SDK.
type TransactionEvent = Parameters<
  NonNullable<Sentry.NodeOptions["beforeSendTransaction"]>
>[0];

export function scrubTransaction(
  event: TransactionEvent,
): TransactionEvent | null {
  if (!event || typeof event !== "object") {
    return event;
  }
  return runScrubSteps(event, TRANSACTION_SCRUB_STEPS);
}

export function initSentry(): boolean {
  const dsn = process.env["SENTRY_DSN"];
  if (!dsn) {
    logger.info("monitoring: Sentry disabled (no SENTRY_DSN)");
    return false;
  }
  try {
    const environment = process.env["SENTRY_ENVIRONMENT"] ?? "development";
    // From build-info, NOT a second read of the environment. GET /version has
    // to report the same commit this release string carries, and two
    // independent reads drift the moment one grows a fallback the other lacks.
    // One import makes them equal by construction. The unset fallback is now
    // `unknown` rather than `dev`, which is the honest word for a container
    // that was never told: `dev` reads like a deliberate environment.
    const release = sentryRelease();
    Sentry.init({
      dsn,
      environment,
      release,
      tracesSampleRate: 0,
      sendDefaultPii: false,
      beforeSend: scrubEvent,
      // Transactions never pass through beforeSend; if tracing is ever
      // sampled above 0, spans carry full URLs. Wired now so the scrub holds
      // the moment tracing is enabled.
      beforeSendTransaction: scrubTransaction,
      beforeBreadcrumb: scrubBreadcrumb,
      // "strict" preserves Node's crash-on-unhandled-rejection. The SDK's
      // default ("warn") keeps the process ALIVE after an escaped rejection —
      // but this app depends on crash → Render restart → boot reconcile to
      // unstick `running` jobs, so keep-alive would strand a job forever
      // while the PM watches a frozen bar, and only in prod (DSN set),
      // unreproducible locally. Same-name user integrations replace the
      // default. (red team, verified in SDK source)
      integrations: [
        Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
      ],
    });
    logger.info({ environment, release }, "monitoring: Sentry enabled");
    return true;
  } catch (err) {
    // Monitoring is a safety net; a broken safety net must not stop the API.
    logger.warn(
      { err },
      "monitoring: Sentry init failed — continuing without it",
    );
    return false;
  }
}

/**
 * Explicit capture for background-job failures. The job runner catches its
 * own errors and logs via pino, so nothing reaches Sentry automatically —
 * this is the one hand-off point. Safe uninitialized (captureException
 * no-ops) and never throws: a monitoring failure must not change job
 * control flow.
 */
export function captureJobError(
  err: unknown,
  jobType: string,
  jobId?: number,
): void {
  try {
    Sentry.withScope((scope) => {
      scope.setTag("job.type", jobType);
      if (jobId !== undefined) {
        scope.setTag("job.id", String(jobId));
      }
      Sentry.captureException(err);
    });
  } catch {
    // Deliberately swallowed: the caller is already on a failure path.
  }
}

/** The quarter count. The trigger query in the decision record depends on it. */
const QUARTERS = 4;
type WalkthroughQuarter = "0" | "1" | "2" | "3" | "4";

/**
 * Which quarter of a declared walkthrough body arrived, as a tag value, or
 * undefined when the length was not declared so the key is omitted rather
 * than sent as the string "undefined", which a search would match like any
 * other. A received body reads 4 because the count equals the declared
 * length; a received body with no quarter, or one below 4, is the host's
 * proxy re-chunking or altering the body, which is exactly what the
 * production verification of the decision record looks for.
 *
 * Quarters rather than the byte count because tags are what Sentry indexes
 * and they are strings: a search can ask for `[1,2,3]`, it cannot ask for
 * `>= 25%`. The exact counts ride in `extra` for reading.
 */
export function walkthroughQuarter(
  bytesReceived: number,
  bytesDeclared: number | null,
): WalkthroughQuarter | undefined {
  if (bytesDeclared === null || bytesDeclared <= 0) return undefined;
  const quarter = Math.min(
    QUARTERS,
    Math.floor((QUARTERS * bytesReceived) / bytesDeclared),
  );
  return String(quarter) as WalkthroughQuarter;
}

/** What the API saw of one walkthrough body. */
export type WalkthroughReceipt = {
  /** `received`: multer finished storing the file. `aborted`: the client went away first. */
  outcome: "received" | "aborted";
  /** The signed-in person, when the request carried one. */
  userId: number | undefined;
  /** Body bytes the API consumed, in the same unit as `bytesDeclared`. */
  bytesReceived: number;
  /** The request's Content-Length, or null when the client did not send one. */
  bytesDeclared: number | null;
  /** From the moment the route started reading the body. */
  elapsedMs: number;
};

/**
 * The count that decides whether an interrupted upload is worth resuming.
 * Why it is taken on the server, and what it cannot see, is in the decision
 * record on interrupted uploads under docs/adr; the traps that live in this
 * function are below.
 *
 * A CONSTANT MESSAGE, on purpose. The browser SDK enables the Dedupe
 * integration by default, and there a counter needs `Sentry.parameterize`
 * to escape it. The Node SDK's default integration list has no Dedupe
 * (measured in `@sentry/node-core` 10.69.0, `getDefaultIntegrations`), so a
 * plain string is the honest form; if Dedupe is ever added to `initSentry`,
 * this counter is what it would silently collapse.
 *
 * `user` carries the opaque id and nothing else, and the `user` scrub step
 * above reduces it to the id even if this ever passes more. The tags are a
 * closed vocabulary. No filename, no jobsite, no path with an id in it.
 *
 * Safe uninitialised and never throws: an upload must not fail, and the
 * error handler must not throw, because monitoring did.
 */
export function reportWalkthroughReceipt(receipt: WalkthroughReceipt): void {
  try {
    const quarter = walkthroughQuarter(
      receipt.bytesReceived,
      receipt.bytesDeclared,
    );
    Sentry.captureMessage(`walkthrough body ${receipt.outcome}`, {
      level: "info",
      ...(receipt.userId === undefined
        ? {}
        : { user: { id: String(receipt.userId) } }),
      tags: {
        "walkthrough.outcome": receipt.outcome,
        ...(quarter === undefined ? {} : { "walkthrough.quarter": quarter }),
        // A body the API's own total-request bound ended is the floor being
        // too high for that site, not the field dropping the link, and a tag
        // is what a search can exclude; the elapsed time in extra cannot be.
        ...(receipt.elapsedMs >= UPLOAD_REQUEST_TIMEOUT_MS
          ? { "walkthrough.timed_out": "true" }
          : {}),
      },
      extra: {
        bytes_received: receipt.bytesReceived,
        bytes_declared: receipt.bytesDeclared,
        elapsed_ms: receipt.elapsedMs,
      },
    });
  } catch (err) {
    logger.warn({ err }, "monitoring: walkthrough receipt capture failed");
  }
}
