import * as Sentry from "@sentry/react";
import type { UploadFailure } from "./use-walkthrough-upload";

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
// request scrub nor a spans loop sees; the SDK copies request headers and
// URL attributes there.
function scrubTraceContext(event: Sentry.Event): void {
  const data = event.contexts?.["trace"]?.["data"] as
    | Record<string, unknown>
    | undefined;
  if (!data || typeof data !== "object") return;
  scrubUrlData(data);
}

// A ui.click or ui.input breadcrumb's message is a CSS selector the SDK builds
// from the element, and it INCLUDES attribute values: clicking the file card
// records `p[title="whatever-the-pm-filmed.mp4"]`, because the picker puts the
// filename in a `title` for the truncated label. Attribute values are wherever a
// component happened to bind user data, so the value dies and the attribute NAME
// survives, which is the half that helps somebody read the trail. Found by
// review, reproduced against a real client rather than argued: the breadcrumb
// came back carrying the filename, and every event this app sends carries its
// breadcrumbs, so the upload telemetry's promise not to name a file was false
// through a path that has nothing to do with the upload.
//
// IT TRUNCATES RATHER THAN PARSES, and both halves of that were learned the
// expensive way from the regex this replaced.
//
// The SDK writes `[${name}="${value}"]` with NO escaping of the value, so a
// value containing a quote makes the string genuinely ambiguous: there is no
// parse that can tell the closing delimiter from a character somebody typed.
// The regex tried, and leaked the tail. Measured on the real thing:
// `p[title="take "2" [final].mov"]` came back as `p[title].mov"]`, and a
// person's name and email in one `title` came back with the email still on the
// end. A click trail is worth less than a guarantee, so the first attribute
// VALUE ends the message: everything from there on is dropped.
//
// And it is a single forward scan, because the regex's `[^\]]*` fallback
// backtracked over every unclosed `[` and put quadratic work on the browser
// MAIN thread, inside `beforeBreadcrumb`, on input this module's own header
// records the SDK as feeding untruncated. Measured before the rewrite: 3.85s at
// 192k characters and 30.8s at 262k, which is the same defect, in the same
// function position, and within one percent of the same wall time as the v1
// incident the header describes. The scan is 2.4ms at 262k and 4.4ms at 512k.
//
// The cost is paid more than once per breadcrumb, which is what makes linearity
// non negotiable here rather than tidy: this runs at capture through
// `beforeBreadcrumb` AND again over every retained breadcrumb when an event is
// sent, and no `maxBreadcrumbs` is set, so the SDK's default ring of 100
// applies. One hostile breadcrumb would re-pay the whole cost on every event
// sent while it sat in that ring. Phone CPUs are several times slower than the
// machine those numbers came from, so they are a floor.
//
// Attributes with no value (`[disabled]`, `[data-state]`) carry nothing a
// component bound, so they survive intact and so does everything before the
// first valued one.
export function stripAttributeValues(text: string): string {
  const open = text.indexOf("[");
  if (open === -1) return text;

  let out = "";
  let cursor = 0;
  let i = open;
  const n = text.length;

  while (i !== -1 && i < n) {
    // Bounded forward scan for this bracket's end or its `=`. Every character
    // is visited once across the whole loop: `i` only ever moves forward.
    let j = i + 1;
    while (j < n && text[j] !== "]" && text[j] !== "=") j += 1;

    if (j >= n) break;
    if (text[j] === "]") {
      // A valueless attribute. Keep it whole and carry on after it.
      i = text.indexOf("[", j + 1);
      continue;
    }

    // `[name=` with no quote after it is NOT an attribute value. The SDK always
    // writes `[${name}="${value}"]`, so an unquoted one is a Tailwind arbitrary
    // value inside a class token (`data-[state=open]:animate-accordion-down`,
    // and this app has twenty of them, including on the upload dropzone).
    // Truncating there would chop the trail on ordinary elements for no safety.
    if (text[j + 1] !== '"') {
      i = text.indexOf("[", j + 1);
      continue;
    }

    // A quoted value starts here, and from here the string is ambiguous.
    out = text.slice(cursor, i + 1) + text.slice(i + 1, j) + "]";
    cursor = -1;
    break;
  }

  return cursor === -1 ? out : text;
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
    breadcrumb.message = stripAttributeValues(
      stripUrlsInText(breadcrumb.message),
    );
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

/**
 * Tag values are meant to be short, low cardinality labels. A long one is a
 * sentence somebody put where a label goes, which is the shape client data
 * arrives in.
 */
const TAG_VALUE_MAX = 64;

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
    // Tags were the one section with no scrubber at all, which was fine while
    // nothing set them and stopped being fine the moment the upload telemetry
    // did. The values it writes are safe by construction, a bounded failure
    // discriminant and a status, but "safe by construction" is a property of
    // one call site and this is the section with no backstop under it. Two
    // `UploadFailure` kinds carry a server sentence and one of those names the
    // jobsite, so a single careless line is all it would take.
    "tags",
    (event) => {
      if (event.tags && typeof event.tags === "object") {
        for (const [key, value] of Object.entries(event.tags)) {
          if (typeof value === "string") {
            event.tags[key] = stripUrlsInText(value).slice(0, TAG_VALUE_MAX);
          }
        }
      }
    },
    (event) => delete event.tags,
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

/**
 * What one walkthrough upload attempt did.
 *
 * `bytesTotal` is the whole multipart body as the transport counted it, and it
 * is null when the transport could not say. The video's own `File.size` is
 * deliberately never substituted: two different units under one field name is a
 * worse number than a missing one.
 *
 * `bodySentMs` is null when the body never finished leaving the device, and it
 * is what separates a slow link from a slow server. `elapsedMs` alone cannot:
 * it spans the transfer AND the server storing several hundred megabytes, so on
 * its own a slow API reads as a slow jobsite connection.
 */
export type UploadOutcome = {
  outcome: "succeeded" | "failed";
  /**
   * The `UploadFailure` discriminant, as a CLOSED union rather than a string.
   *
   * Two of those kinds carry a sentence from the server and one of those
   * sentences names the jobsite, so "only the kind reaches a tag" is the rule
   * that keeps client data out of the one event section with the weakest
   * backstop. As a `string` that rule lived at one call site and in a test; as
   * a union the compiler refuses the mistake, which is the same reason the tag
   * scrub exists rather than a docblock saying tags are safe.
   *
   * The import is type-only, so it is erased and no runtime cycle is created
   * with the hook that owns the type.
   */
  failure?: UploadFailure["kind"];
  /** Present when the server answered at all. */
  status?: number;
  /** Successes only: the server replayed a report this key had already made. */
  duplicate?: boolean;
  /**
   * Null when the transport delivered no progress sample at all, which a
   * successful upload can do: reporting a hard 0 for "could not say" drags
   * every average toward zero and contradicts `bodyFullySent` on the same
   * event. Measured in this repo's own harness, and the reason `/lab/upload`
   * exists is a real environment that emits zero progress events.
   */
  bytesSent: number | null;
  bytesTotal: number | null;
  percent: number | null;
  elapsedMs: number;
  bodySentMs: number | null;
  bodyFullySent: boolean;
};

/**
 * The upload's only instrument.
 *
 * WHY THIS EXISTS. `report_jobs` gets a row only after the video is stored, so
 * an upload that fails leaves no trace in any table, log or screen. Nothing in
 * the product could say how often an upload fails, how far it got, or how long a
 * jobsite link takes, and two other decisions are parked on that missing number.
 *
 * WHY THE MESSAGE IS PARAMETERIZED, which is the load bearing line in this
 * function. Sentry's browser defaults include the Dedupe integration and this
 * module passes no `integrations`, so it is on. Dedupe drops an event whose
 * `message`, `fingerprint` and stack frames match the previously KEPT event, and
 * it reads neither tags nor extra, which is exactly the shape a counter with a
 * constant message has. `previousEvent` only advances on a keep, so a run of
 * identical outcomes ships ONE: three retries of one failing upload would count
 * as one failure, in the direction that makes the product look healthier than it
 * is. `_isSameMessageEvent` returns false the moment both events lack
 * `event.message`, and a parameterized string populates `logentry` instead, so
 * these events are never candidates. A per-event fingerprint would also work and
 * would scatter every upload into an issue of its own; dropping Dedupe would
 * weaken the error stream to fix a counter. `upload-telemetry-dedupe.test.ts`
 * drives the REAL integration and fails if this stops holding, because a spy on
 * `captureMessage` passes against the broken version.
 *
 * WHAT IT CARRIES, AND WHAT IT MUST NEVER CARRY. The tags and the extra below
 * carry no filename, no jobsite name and no project id. That promise is about
 * THIS payload, and it is worth being exact, because the envelope around it is
 * not empty: Sentry attaches the breadcrumb ring and `event.request.url`, and
 * `stripUrl` removes a query string but keeps the path, so a report or project
 * id in a route still travels. Before this change Sentry only fired on an
 * error; an event per upload attempt makes that routine. Narrowing the id-shaped
 * path segments is its own piece of work and is written up in the gotchas. The filename is the sharp one: `original_filename` is what the
 * server declares to the analysis for a file the phone did not label, so it is
 * client data rather than decoration. Two `UploadFailure` kinds carry a server
 * SENTENCE, and the 409 sentence names the jobsite, so only the discriminant
 * kind is ever put on a tag. Nothing in the scrub chain reads `tags`, so that
 * rule has no backstop in the scrubbers and is asserted directly instead.
 *
 * These are `info` level events on the error quota, which is the cost of reusing
 * the sink that is already armed rather than building a second one. One event
 * per upload attempt, against a product that has produced a single-digit number
 * of reports to date.
 *
 * Safe uninitialized, and never throws: an upload must not fail because
 * monitoring did.
 */
export function reportUploadOutcome(report: UploadOutcome): void {
  try {
    Sentry.captureMessage(
      Sentry.parameterize`walkthrough upload ${report.outcome}`,
      {
        level: "info",
        tags: {
          "upload.outcome": report.outcome,
          ...(report.failure === undefined
            ? {}
            : { "upload.failure": report.failure }),
          ...(report.status === undefined
            ? {}
            : { "upload.status": String(report.status) }),
          ...(report.duplicate === undefined
            ? {}
            : { "upload.duplicate": String(report.duplicate) }),
        },
        extra: {
          bytes_sent: report.bytesSent,
          bytes_total: report.bytesTotal,
          percent: report.percent,
          elapsed_ms: report.elapsedMs,
          body_sent_ms: report.bodySentMs,
          body_fully_sent: report.bodyFullySent,
        },
      },
    );
  } catch (err) {
    // A monitoring failure must not change what the upload screen does.
    console.warn("monitoring: upload outcome capture failed", err);
  }
}
