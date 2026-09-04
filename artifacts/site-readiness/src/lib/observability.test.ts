import { afterEach, describe, expect, it, vi } from "vitest";
import type * as SentryTypes from "@sentry/react";

/** vi.mock, not vi.spyOn: ESM namespace exports are not configurable. The
 * scrub functions never call the SDK, so mocking it costs those tests
 * nothing, and it lets the init-wiring tests assert what actually ships. */
const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
  captureMessage: vi.fn(),
  /**
   * Enough of the real tag to be driven: it records the template and the
   * substitutions so a test can read them back. The REAL one's behaviour, that
   * it leaves `event.message` unset and so escapes Dedupe, cannot be mocked
   * and is measured against a live client in
   * `upload-telemetry-dedupe.test.ts`.
   */
  parameterize: vi.fn(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({
      template: strings.join("%s"),
      values,
    }),
  ),
}));
vi.mock("@sentry/react", () => sentryMock);

import {
  initSentry,
  reportUploadOutcome,
  stripAttributeValues,
  scrubBreadcrumb,
  scrubEvent,
  scrubTransaction,
  stripUrl,
  stripUrlsInText,
} from "./observability";

afterEach(() => {
  vi.unstubAllEnvs();
  sentryMock.init.mockReset();
  // mockReset, never clearAllMocks: a throwing implementation left behind by
  // the fail-open test would otherwise poison every test after it.
  sentryMock.captureMessage.mockReset();
});

/** Mirrors the API's observability tests — one scrub contract across the
 * whole app. Written so each test fails if the scrub were absent. */

// `scrubEvent` is fail-closed: it answers `null` to DROP an event rather than
// to report nothing interesting. Every test below that reads a field off the
// result goes through this, so a scrub that started dropping fails on the line
// that says so instead of on a property read. The two tests that assert the
// drop itself call `scrubEvent` directly, and must keep doing so.
function scrubbedEvent(event: unknown) {
  const out = scrubEvent(event as never);
  if (out === null) throw new Error("unexpected null from scrubEvent");
  return out;
}

describe("scrubEvent", () => {
  it("strips request context and reduces URLs to their path", () => {
    const event = {
      request: {
        url: "https://app/reports?project=acme#frag",
        headers: { Referer: "https://app/prev?query=1" },
        cookies: "session=abc",
        data: { form: "contents" },
        query_string: "project=acme",
      },
    } as unknown as SentryTypes.ErrorEvent;
    expect(scrubbedEvent(event).request).toEqual({
      url: "https://app/reports",
    });
  });

  it("scrubs breadcrumb URLs attached to the event, any category", () => {
    const event = {
      breadcrumbs: [
        { category: "fetch", data: { url: "/api/reports?job=7" } },
        { category: "navigation", data: { from: "/a?b=1", to: "/c#d" } },
      ],
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubbedEvent(event);
    expect(out.breadcrumbs?.[0].data?.url).toBe("/api/reports");
    expect(out.breadcrumbs?.[1].data).toEqual({ from: "/a", to: "/c" });
  });
});

describe("scrubBreadcrumb", () => {
  it("leaves non-URL breadcrumb data alone (literal post-state)", () => {
    const out = scrubBreadcrumb({
      category: "ui.click",
      message: "plain",
      data: { level: "info" },
    });
    expect(out.message).toBe("plain");
    expect(out.data).toEqual({ level: "info" });
  });
});

describe("initSentry", () => {
  it("is a no-op without VITE_SENTRY_DSN", () => {
    // Stubbed, not ambient: a dev with the var exported locally must not
    // turn this into a real init.
    vi.stubEnv("VITE_SENTRY_DSN", "");
    expect(initSentry()).toBe(false);
    expect(sentryMock.init).not.toHaveBeenCalled();
  });

  it("wires the scrubbers and the quiet defaults into init", () => {
    // The contract that actually ships: removing beforeSend from init keeps
    // every pure-function test green while the scrub stops applying.
    vi.stubEnv("VITE_SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    vi.stubEnv("VITE_SENTRY_ENVIRONMENT", "test-env");
    expect(initSentry()).toBe(true);
    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    const options = sentryMock.init.mock.calls[0][0];
    expect(options.beforeSend).toBe(scrubEvent);
    expect(options.beforeBreadcrumb).toBe(scrubBreadcrumb);
    expect(options.tracesSampleRate).toBe(0);
    expect(options.sendDefaultPii).toBe(false);
    expect(options.environment).toBe("test-env");
  });
});

describe("v2 contract", () => {
  it("scrubs message text and exception values", () => {
    const event = {
      message: "boom at https://app/reports?project=acme here",
      exception: {
        values: [
          { type: "Error", value: "fetch https://api/x?token=t failed" },
          null,
        ],
      },
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubbedEvent(event);
    expect(out.message).toBe("boom at https://app/reports here");
    expect(out.exception?.values?.[0]?.value).toBe(
      "fetch https://api/x failed",
    );
  });

  it("scrubs logentry and extra sections (parity with the API artifact)", () => {
    const event = {
      logentry: {
        formatted: "job failed for https://api/x?token=t",
        params: ["https://d/a?x=1", 3],
      },
      extra: { detail: "GET https://api/x?cursor=abc 500", count: 2 },
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubEvent(event) as unknown as Record<string, unknown>;
    expect((out["logentry"] as Record<string, unknown>)["formatted"]).toBe(
      "job failed for https://api/x",
    );
    expect((out["logentry"] as Record<string, unknown>)["params"]).toEqual([
      "https://d/a",
      3,
    ]);
    expect((out["extra"] as Record<string, unknown>)["detail"]).toBe(
      "GET https://api/x 500",
    );
  });

  it("drops console arguments and scrubs side query keys in breadcrumbs", () => {
    const crumb = scrubBreadcrumb({
      category: "console",
      message: "log https://api/x?t=1 done",
      data: {
        arguments: ["raw"],
        url: "/api/jobs?cursor=1",
        "http.query": "cursor=1",
      },
    });
    const data = crumb.data as Record<string, unknown>;
    expect(data["arguments"]).toBeUndefined();
    expect(data["url"]).toBe("/api/jobs");
    expect(data["http.query"]).toBe("");
    expect(crumb.message).toBe("log https://api/x done");
  });

  it("is scheme-agnostic, drops userinfo, keeps prose punctuation, stays linear", () => {
    expect(stripUrlsInText("failed (https://api/x?token=t).")).toBe(
      "failed (https://api/x).",
    );
    expect(stripUrlsInText('{"url":"https://api/x?q=1"}')).toBe(
      '{"url":"https://api/x"}',
    );
    expect(stripUrlsInText("rt wss://x/socket?apikey=K down")).toBe(
      "rt wss://x/socket down",
    );
    expect(stripUrlsInText("basic https://u:p@api/x?q=1 y")).toBe(
      "basic https://api/x y",
    );
    // The v1 regex froze the main thread ~31s at 64k chars on this shape.
    expect(stripUrlsInText("https://x?" + ".".repeat(262144) + "x")).toBe(
      "https://x",
    );
  });

  it("scrubs root-span trace context and transaction fields", () => {
    const event = {
      transaction: "/reports?project=acme",
      contexts: {
        trace: {
          data: {
            "url.full": "https://app/reports?project=acme",
            "http.request.header.user_agent": "UA",
          },
        },
      },
      spans: [
        { data: { "url.full": "https://api/t?q=1", "url.query": "q=1" } },
        { description: "GET /api/jobs?cursor=abc" },
      ],
    } as unknown as Parameters<typeof scrubTransaction>[0];
    const out = scrubTransaction(event) as unknown as Record<string, unknown>;
    expect(out["transaction"]).toBe("/reports");
    const trace = (out["contexts"] as Record<string, Record<string, unknown>>)[
      "trace"
    ]["data"] as Record<string, unknown>;
    expect(trace["url.full"]).toBe("https://app/reports");
    expect(trace["http.request.header.user_agent"]).toBeUndefined();
    const spans = out["spans"] as Array<Record<string, unknown>>;
    expect((spans[0]["data"] as Record<string, unknown>)["url.full"]).toBe(
      "https://api/t",
    );
    expect((spans[0]["data"] as Record<string, unknown>)["url.query"]).toBe("");
    expect(spans[1]["description"]).toBe("GET /api/jobs");
  });

  it("fail-open: a failing scrub step drops that section, later sections still scrub", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const event = {
      get breadcrumbs() {
        throw new Error("boom");
      },
      message: "later https://api/x?t=1 scrubbed",
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubbedEvent(event);
    expect(out).toBe(event);
    expect(out.breadcrumbs).toBeUndefined();
    expect(out.message).toBe("later https://api/x scrubbed");
    warn.mockRestore();
  });

  it("wires beforeSendTransaction at init", () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    expect(initSentry()).toBe(true);
    const options = sentryMock.init.mock.calls[0][0];
    expect(options.beforeSendTransaction).toBe(scrubTransaction);
  });
});

describe("v2.1 review fixes", () => {
  it("scrubs verb-anchored relative requests in text, leaves prose slashes alone", () => {
    expect(stripUrlsInText("failed GET /jobs?token=abc now")).toBe(
      "failed GET /jobs now",
    );
    expect(stripUrlsInText("what /then? nothing")).toBe("what /then? nothing");
  });

  it("keeps the opaque user id, drops user pii, and strips path //…@ safely", () => {
    const event = {
      user: {
        id: "u1",
        email: "a@b.c",
        username: "ryan",
        ip_address: "1.2.3.4",
      },
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubbedEvent(event);
    expect(out.user).toEqual({ id: "u1" });
    // a "//…@" inside a PATH is not credentials
    expect(stripUrlsInText("see https://h/p//user@host end")).toBe(
      "see https://h/p//user@host end",
    );
  });

  it("drops response headers from trace context too", () => {
    const event = {
      contexts: {
        trace: { data: { "http.response.header.set_cookie": "sid=1" } },
      },
    } as unknown as SentryTypes.ErrorEvent;
    const data = scrubbedEvent(event).contexts?.["trace"]?.["data"] as Record<
      string,
      unknown
    >;
    expect(data["http.response.header.set_cookie"]).toBeUndefined();
  });
});

describe("v2.1 review round", () => {
  it("strips userinfo through the structured request path (mutation guard)", () => {
    const out = scrubEvent({
      request: { url: "https://user:secret@api/x?q=1" },
    } as never);
    expect(out?.request?.url).toBe("https://api/x");
    expect(stripUrl("//u:p@h/x?q=1")).toBe("//h/x");
    // last-@ semantics: a raw @ inside the password cannot leak its tail
    expect(stripUrl("https://user:p@ss@host.example/path?q=1")).toBe(
      "https://host.example/path",
    );
  });

  it("scrubs protocol-relative refs and lowercase verbs; leaves comments alone", () => {
    expect(
      stripUrlsInText("img //dl.dropbox.com/apitl/1/m.jpg?raw=1&sig=tok fails"),
    ).toBe("img //dl.dropbox.com/apitl/1/m.jpg fails");
    expect(stripUrlsInText("get /jobs?token=abc failed")).toBe(
      "get /jobs failed",
    );
    expect(stripUrlsInText("see // comment here")).toBe("see // comment here");
    expect(stripUrlsInText("GET /jobs#frag x")).toBe("GET /jobs x");
  });

  it("drops __serialized__ and body attributes; strips http.target and frames", () => {
    const out = scrubEvent({
      extra: { __serialized__: { url: "https://a/x?token=t" }, ok: "x" },
      contexts: {
        trace: {
          data: {
            "http.request.body.data": "payload",
            "http.target": "/x?q=1",
            "http.url": "https://api/x?q=1",
            "http.fragment": "f",
            "url.fragment": "f",
          },
        },
      },
      exception: {
        values: [
          {
            type: "Error",
            value: "boom",
            stacktrace: {
              frames: [
                {
                  filename: "https://app/cb?code=pkce",
                  abs_path: "https://app/cb?x=1#f",
                },
              ],
            },
          },
        ],
      },
    } as never);
    const raw = out as unknown as Record<string, Record<string, unknown>>;
    expect(raw["extra"]["__serialized__"]).toBeUndefined();
    const data = (raw["contexts"]["trace"] as Record<string, unknown>)[
      "data"
    ] as Record<string, unknown>;
    expect(data["http.request.body.data"]).toBeUndefined();
    expect(data["http.target"]).toBe("/x");
    expect(data["http.url"]).toBe("https://api/x");
    expect(data["http.fragment"]).toBe("");
    expect(data["url.fragment"]).toBe("");
    const frame = (
      (raw["exception"]["values"] as Array<Record<string, unknown>>)[0][
        "stacktrace"
      ] as Record<string, unknown[]>
    )["frames"][0] as Record<string, unknown>;
    expect(frame["filename"]).toBe("https://app/cb");
    expect(frame["abs_path"]).toBe("https://app/cb");
  });

  it("scrubs logentry.message as well as formatted", () => {
    const out = scrubEvent({
      logentry: {
        message: "at https://a/x?t=1 %s",
        formatted: "at https://a/x?t=1 v",
      },
    } as never) as unknown as Record<string, Record<string, unknown>>;
    expect(out["logentry"]["message"]).toBe("at https://a/x %s");
    expect(out["logentry"]["formatted"]).toBe("at https://a/x v");
  });

  it("stays linear on a token run next to a URL (scheme-prefix adversarial)", () => {
    const big = "Failed to fetch blob:https://app/x: " + "A".repeat(262144);
    expect(
      stripUrlsInText(big).startsWith("Failed to fetch blob:https://app/x:"),
    ).toBe(true);
  });

  it("fails CLOSED when a section can neither be scrubbed nor dropped", () => {
    const event = Object.freeze({
      request: Object.freeze({ url: "https://api/x?token=t" }),
    }) as never;
    expect(scrubEvent(event)).toBe(null);
  });

  it("fail-open on transaction steps: throwing spans getter drops spans only", () => {
    const event = {
      transaction: "/x?q=1",
      get spans() {
        throw new Error("boom");
      },
    } as never;
    const out = scrubTransaction(event) as unknown as Record<string, unknown>;
    expect(out["transaction"]).toBe("/x");
    expect(out["spans"]).toBeUndefined();
  });

  it("null/undefined inputs pass through every scrubber unchanged", () => {
    expect(scrubEvent(null as never)).toBe(null);
    expect(scrubTransaction(null as never)).toBe(null);
    expect(scrubBreadcrumb(null as never)).toBe(null);
  });

  it("init failure is fail-open: a throwing Sentry.init returns false", () => {
    sentryMock.init.mockImplementationOnce(() => {
      throw new Error("bad sdk");
    });
    vi.stubEnv("VITE_SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    expect(initSentry()).toBe(false);
  });
});

describe("cross-review fixes", () => {
  it("strips userinfo in protocol-relative refs, walks nested extra, scrubs transaction on error events", () => {
    expect(stripUrlsInText("img //u:p@dl.host.com/m.jpg?sig=t x")).toBe(
      "img //dl.host.com/m.jpg x",
    );
    const out = scrubbedEvent({
      transaction: "/reports?cursor=1",
      extra: { nested: { deep: ["GET https://x/y?t=1 500"] } },
    });
    const raw = out as unknown as Record<string, unknown>;
    expect(raw["transaction"]).toBe("/reports");
    const nested = (raw["extra"] as Record<string, Record<string, unknown[]>>)[
      "nested"
    ];
    expect(nested["deep"][0]).toBe("GET https://x/y 500");
  });
});

describe("empty-host shapes", () => {
  it("scrubs scheme://?query instead of skipping it", () => {
    expect(stripUrlsInText("x https://?token=t y")).toBe("x https:// y");
  });
});

describe("reportUploadOutcome", () => {
  /** The context object `captureMessage` was handed. */
  function lastContext(): {
    level?: string;
    tags?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  } {
    const call = sentryMock.captureMessage.mock.calls.at(-1);
    if (!call) throw new Error("captureMessage was never called");
    return call[1] as ReturnType<typeof lastContext>;
  }

  const FAILED = {
    outcome: "failed" as const,
    failure: "receipt-unknown" as const,
    bytesSent: 500,
    bytesTotal: 500,
    percent: 100,
    elapsedMs: 24000,
    bodySentMs: 21000,
    bodyFullySent: true,
  };

  it("sends the outcome through parameterize, not as a plain string", () => {
    // The plain string is what Dedupe collapses. This asserts the call SHAPE;
    // that the shape actually survives the real integration is measured
    // against a live client in upload-telemetry-dedupe.test.ts.
    reportUploadOutcome(FAILED);
    expect(sentryMock.parameterize).toHaveBeenCalled();
    expect(sentryMock.captureMessage.mock.calls[0]?.[0]).toEqual({
      template: "walkthrough upload %s",
      values: ["failed"],
    });
  });

  it("carries exactly these extras, at info level", () => {
    reportUploadOutcome(FAILED);
    expect(lastContext().level).toBe("info");
    expect(lastContext().extra).toEqual({
      bytes_sent: 500,
      bytes_total: 500,
      percent: 100,
      elapsed_ms: 24000,
      body_sent_ms: 21000,
      body_fully_sent: true,
    });
  });

  it("omits the optional tags rather than sending them undefined", () => {
    // An `upload.status` of the literal string "undefined" is a tag value that
    // sorts and filters like any other, so a Sentry search for uploads with no
    // server answer would silently match nothing.
    reportUploadOutcome({ ...FAILED, failure: undefined });
    expect(Object.keys(lastContext().tags ?? {}).sort()).toEqual([
      "upload.outcome",
    ]);
  });

  it("puts the failure KIND on the tag and never a failure message", () => {
    // `refused` and `jobsite-conflict` both carry a sentence from the server,
    // and the 409 sentence names the jobsite. Nothing in the scrub chain reads
    // `tags`, so this rule has no backstop anywhere else.
    reportUploadOutcome({
      ...FAILED,
      failure: "jobsite-conflict" as const,
      status: 409,
    });
    expect(lastContext().tags).toEqual({
      "upload.outcome": "failed",
      "upload.failure": "jobsite-conflict",
      "upload.status": "409",
    });
  });

  it("records a duplicate success as its own tag value", () => {
    // Without this, a resend that replayed an existing report counts as a
    // second submission and the denominator stops meaning walkthroughs.
    reportUploadOutcome({
      outcome: "succeeded",
      duplicate: true,
      bytesSent: 500,
      bytesTotal: 500,
      percent: 100,
      elapsedMs: 100,
      bodySentMs: 90,
      bodyFullySent: true,
    });
    expect(lastContext().tags?.["upload.duplicate"]).toBe("true");
  });

  it("refuses a failure value that is not one of the kinds", () => {
    // A TYPE assertion, and it is enforced rather than decorative: every test
    // file in this package is inside the typecheck program, so `pnpm run
    // typecheck` fails if this line ever compiles. That is what turns "only the
    // discriminant reaches a tag" from a rule somebody has to remember into one
    // the compiler keeps, which matters because two of the kinds carry a server
    // sentence and one of those names the jobsite.
    reportUploadOutcome({
      ...FAILED,
      // @ts-expect-error a server sentence is not a failure kind
      failure: "This walkthrough was already sent to Baytown Shell.",
    });
    expect(sentryMock.captureMessage).toHaveBeenCalled();
  });

  it("swallows a monitoring failure instead of failing the upload", () => {
    sentryMock.captureMessage.mockImplementation(() => {
      throw new Error("sdk exploded");
    });
    expect(() => reportUploadOutcome(FAILED)).not.toThrow();
  });
});

describe("what makes Dedupe present in production", () => {
  it("ships no integrations override, so the browser defaults apply", () => {
    // The other half of the Dedupe argument, and it can only be seen here.
    // upload-telemetry-dedupe.test.ts proves a parameterized message survives
    // the real Dedupe integration; that only matters for THIS app if the
    // integration is actually in the shipped chain, and it is in the chain
    // precisely because this call passes no `integrations` key. Someone
    // pinning an explicit integration list would make that test true and
    // irrelevant at the same time.
    vi.stubEnv("VITE_SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    expect(initSentry()).toBe(true);
    const options = sentryMock.init.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect("integrations" in options).toBe(false);
    expect("defaultIntegrations" in options).toBe(false);
  });
});

describe("a DOM breadcrumb's selector carries attribute VALUES", () => {
  // Found by review and reproduced against a real client before being fixed:
  // clicking the file card recorded `p[title="<the filename>"]`, because the
  // picker puts the name in a `title` for its truncated label. Every event this
  // app sends carries its breadcrumbs, so the upload telemetry's promise not to
  // name a file was false through a path with nothing to do with the upload.
  it("drops the value and keeps the attribute name", () => {
    expect(
      scrubBreadcrumb({
        category: "ui.click",
        message: 'body > div > p[title="jobsite-walkthrough.mp4"]',
      }).message,
    ).toBe("body > div > p[title]");
  });

  it("stops at the first value rather than stripping each one", () => {
    // The earlier version tried to strip every attribute separately, which
    // means parsing where each value ends, which the SDK's unescaped output
    // makes impossible. Losing the later attribute NAMES is the price of the
    // guarantee, and it is the right side to err on.
    expect(
      stripAttributeValues('input[name="q"][placeholder="Perry\'s yard"]'),
    ).toBe("input[name]");
  });

  it("leaves a selector with no attribute value alone", () => {
    // The positive control for the guard: it must not eat ordinary selectors,
    // which are the whole value of a click trail. The bracketed cases are the
    // ones that reach the scan at all; the first returns at the no-bracket
    // short circuit, so on its own it would be controlling the wrong thing.
    expect(stripAttributeValues("body > div#root > button.primary")).toBe(
      "body > div#root > button.primary",
    );
    expect(stripAttributeValues("button[disabled]")).toBe("button[disabled]");
    expect(stripAttributeValues("div[data-state][aria-hidden] > i")).toBe(
      "div[data-state][aria-hidden] > i",
    );
  });

  it("drops the whole tail once a value begins, because the rest is ambiguous", () => {
    // The SDK does not escape the value, so a value containing a quote has no
    // parse. Both of these are real shapes: the first is a person's name and
    // email in one title, the second a filename with a quote and a bracket.
    // The regex this replaced answered `span[title] · ryan@example.com"]` and
    // `p[title].mov"]`, leaking the tail of the value it claimed to remove.
    expect(
      stripAttributeValues('span[title="Ryan "RJ" Doe [PM] · ryan@x.com"]'),
    ).toBe("span[title]");
    expect(stripAttributeValues('p[title="take "2" [final].mov"]')).toBe(
      "p[title]",
    );
  });

  it("keeps everything before the first value, and nothing after it", () => {
    expect(
      stripAttributeValues('body > div[hidden] > p[title="x.mp4"] > span'),
    ).toBe("body > div[hidden] > p[title]");
  });

  it("leaves a Tailwind arbitrary value in a class token alone", () => {
    // The SDK always writes `="`, so an UNQUOTED equals inside brackets is not
    // an attribute value at all: it is a Tailwind arbitrary value in a class
    // name. This app has twenty of them, including on the upload dropzone, and
    // truncating there would chop the trail on ordinary elements for no safety.
    expect(
      stripAttributeValues("div.data-[state=open]:animate-accordion-down > p"),
    ).toBe("div.data-[state=open]:animate-accordion-down > p");
    // And one of each in the same selector: the class survives, the real
    // attribute value still ends the message.
    expect(
      stripAttributeValues(
        'div.data-[dropzone=chosen]:border-primary[title="x.mp4"]',
      ),
    ).toBe("div.data-[dropzone=chosen]:border-primary[title]");
  });

  it("leaves a message that is not a selector completely alone", () => {
    // A breadcrumb message is not always a CSS selector: console breadcrumbs
    // carry whatever was logged. Without the no-bracket short circuit, a
    // console line that merely CONTAINS an equals and a quote gets truncated
    // (`clicked width="1024" on the panel` becomes `clicked width]`), which
    // destroys legitimate content and is the opposite failure to a leak.
    expect(stripAttributeValues('clicked width="1024" on the panel')).toBe(
      'clicked width="1024" on the panel',
    );
    expect(stripAttributeValues("saving report, revision=7")).toBe(
      "saving report, revision=7",
    );
  });

  it("stays linear on a long run of unclosed brackets", () => {
    // The pairing test to the one this file already keeps for stripUrlsInText.
    // The regex this replaced was quadratic on exactly this shape and ran on
    // the browser main thread: 288ms at 48k characters, 3.85s at 192k, 18.3s
    // at 384k. The bound is deliberately loose so it fails on a return of
    // quadratic behaviour rather than on a slow machine.
    const hostile = "[name=".repeat(64000);
    const started = performance.now();
    stripAttributeValues(hostile);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("still strips URLs in the same message", () => {
    // Both scrubs run on a breadcrumb message and the new one must not have
    // displaced the old.
    expect(
      scrubBreadcrumb({
        message: 'GET /api/reports?token=secret p[alt="x.mp4"]',
      }).message,
    ).toBe("GET /api/reports p[alt]");
  });
});

describe("event tags are scrubbed too", () => {
  // Tags were the one section of an event with no scrub step at all, which was
  // fine while nothing in this app set them and stopped being fine when the
  // upload telemetry did. Every other section has a scrubber AND a
  // drop-on-throw fallback; this one had a docblock.
  it("strips a URL that reached a tag value", () => {
    const out = scrubbedEvent({
      tags: { "upload.failure": "refused GET /api/reports?token=secret" },
    });
    expect((out.tags as Record<string, string>)["upload.failure"]).toBe(
      "refused GET /api/reports",
    );
  });

  it("caps a tag value, because a long one is a sentence in a label slot", () => {
    // A tag is meant to be a short, low cardinality label. Something long is
    // prose somebody put where a label goes, which is the shape client data
    // arrives in: two of the upload failure kinds carry a server sentence and
    // one of those names the jobsite.
    const out = scrubbedEvent({ tags: { "upload.failure": "x".repeat(500) } });
    expect((out.tags as Record<string, string>)["upload.failure"]?.length).toBe(
      64,
    );
  });

  it("leaves a short ordinary tag exactly as it was", () => {
    // The positive control: the scrub must not damage the values the telemetry
    // actually writes.
    const out = scrubbedEvent({
      tags: { "upload.outcome": "succeeded", "upload.status": "202" },
    });
    expect(out.tags).toEqual({
      "upload.outcome": "succeeded",
      "upload.status": "202",
    });
  });
});
