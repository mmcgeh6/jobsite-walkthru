import * as Sentry from "@sentry/react";

/**
 * Browser error monitoring (Sentry, ClickUp 86bba0335; scrub contract v2,
 * ClickUp 86bbajkbp). DSN-gated and fail-open: with no VITE_SENTRY_DSN this
 * is a no-op and the app behaves exactly as before. `VITE_*` values are
 * inlined at build time, so they come from the Render env vars during the
 * frontend build.
 *
 * Errors only — tracing off (spans are the Sentry quota that bites), and no
 * Session Replay: its network waterfall records request URLs outside the
 * scrubbers below (proven adversarially on the LCA rollout); replay is its
 * own card if ever wanted here. URL query strings and fragments are stripped
 * everywhere, same contract as the API and the other TACL apps.
 *
 * `__SENTRY_RELEASE__` is the deploy commit, injected at build time by Vite
 * (`define` in vite.config.ts) from `RENDER_GIT_COMMIT`, so a front-end error
 * links to the same release as the API's.
 *
 * v2 contract notes (ported from the FEP hardening, every item found by
 * review and verified against the SDKs): linear-time scrubbing (the v1
 * regex showed measured quadratic backtracking — 31s on a 64k-char string,
 * on the browser MAIN thread via beforeBreadcrumb, which the SDK feeds
 * untruncated); per-section scrubbing where a failing section is REMOVED
 * instead of sent raw (a throwing beforeSend silently DROPS the event);
 * console breadcrumbs drop raw data.arguments; span/trace data covers both
 * http.* and OTel url.* attribute generations, including the root span in
 * contexts.trace.data.
 */

declare const __SENTRY_RELEASE__: string | undefined;

// Any scheme is matched (wss:// URLs carry keys in the query), userinfo is
// dropped, query/fragment die. A pure punctuation run at the word boundary
// is prose (")." after a parenthesized URL) and survives. The punctuation
// split is a manual backwards scan on purpose: '.' is prose punctuation, so
// a [...]*$ regex backtracks quadratically on a long dot run.
// Scheme characters for the MANUAL "://" scan below — a scheme-prefix regex
// like [a-zA-Z][a-zA-Z0-9+.-]*:// re-tries the run at every letter of a long
// alphanumeric blob and goes quadratic (measured 17s on a 100k-char token
// run NEXT TO a URL, through untruncated console breadcrumbs).
// (performance specialist + red team)
const SCHEME_CHARS = new Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+.-".split(""),
);
const IS_LETTER = /[a-zA-Z]/;
// Anchored to the scheme separator so a later "//…@" inside a PATH can never
// be mistaken for credentials; greedy across "@" so a raw "@" inside a
// password cannot leak its remainder. (coderabbit + security specialist)
const USERINFO = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^/\s]*@/;
// Relative request shapes in free text need an HTTP verb to be safely
// distinguishable from prose ("what /then?" is prose; "GET /jobs?t=1" is a
// request). Span descriptions get a looser start-anchored variant below.
const RELATIVE_REQUEST_IN_TEXT =
  /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/[^\s?#]*)[?#]\S*/gi;
// Span descriptions get a looser start-anchored variant: no verb required,
// but the path must open the string, so a SQL description with a bare "?"
// placeholder never matches. (coderabbit + maintainability)
const RELATIVE_REQUEST_IN_DESCRIPTION = /^((?:[A-Z]+ )?\/[^\s?#]*)[?#]\S*/;
// Protocol-relative refs ("//host.tld/path?sig=…") carry signed queries too;
// host must contain a dot so "// comment" prose is never eaten. Anchored at
// start-of-string/whitespace, so it cannot backtrack across long runs.
// (security specialist)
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
      if (end === idx + 3) {
        idx = out.indexOf("://", idx + 3);
        continue;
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
  // (coderabbit)
  if (out.includes("/")) {
    out = out.replace(RELATIVE_REQUEST_IN_TEXT, "$1 $2");
  }
  return out;
}

// URL-bearing keys are path-stripped (works for relative URLs too — blanking
// them would erase WHICH endpoint a span hit); query/fragment keys are
// emptied. Both attribute generations: legacy http.* and OTel url.*
// (@sentry/browser 10.x writes url.full — query included — on XHR spans).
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
// moment tracing is enabled. (security specialist)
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
// objects/arrays the top-level string pass would skip. (coderabbit)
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
// request scrub nor a spans loop sees; the SDK copies request headers and
// URL attributes there.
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
    console.warn(
      "monitoring: breadcrumb scrub failed — keeping as-is (the event-time breadcrumbs step is the backstop that scrubs or drops it)",
      err,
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
      // (coderabbit + maintainability)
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
        // NESTED object the string pass would skip. (security specialist)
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
            // Absolute URLs go through the text scrub; fetch/navigation
            // spans can also carry RELATIVE request shapes
            // ("GET /api/jobs?cursor=…") the "://" gate would miss.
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
      console.warn(
        `monitoring: scrub step ${name} failed — dropping that section from the event`,
        err,
      );
      try {
        drop(event);
      } catch {
        // Can neither scrub nor remove the section (e.g. a frozen object):
        // fail CLOSED — losing one event beats shipping a raw section.
        // beforeSend returning null discards the event. (security)
        console.warn(
          `monitoring: could not drop section ${name} — discarding the event`,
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
  NonNullable<Sentry.BrowserOptions["beforeSendTransaction"]>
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
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) {
    return false;
  }
  // Fail-open: monitoring must NEVER block the React render. A bad SDK bump
  // throwing inside Sentry.init degrades to "unmonitored", never a white
  // screen before createRoot().render().
  try {
    const release =
      typeof __SENTRY_RELEASE__ !== "undefined" && __SENTRY_RELEASE__
        ? __SENTRY_RELEASE__
        : "dev";
    Sentry.init({
      dsn,
      environment:
        import.meta.env.VITE_SENTRY_ENVIRONMENT ??
        import.meta.env.MODE ??
        "development",
      release: `tme-frontend@${release}`,
      tracesSampleRate: 0,
      sendDefaultPii: false,
      beforeSend: scrubEvent,
      // Transactions never pass through beforeSend; wired now so the scrub
      // holds the moment tracing is ever enabled.
      beforeSendTransaction: scrubTransaction,
      beforeBreadcrumb: scrubBreadcrumb,
    });
    return true;
  } catch (err) {
    console.warn("monitoring: Sentry init failed, continuing without it", err);
    return false;
  }
}
