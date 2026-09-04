import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as SentryTypes from "@sentry/node";

/** vi.mock, not vi.spyOn: @sentry/node is an ESM namespace, whose exports
 * are not configurable — spying throws. The scrub functions never call the
 * SDK, so mocking it wholesale costs those tests nothing. */
const sentryMock = vi.hoisted(() => ({
  withScope: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  init: vi.fn(),
  setupExpressErrorHandler: vi.fn(),
  onUnhandledRejectionIntegration: vi.fn(() => ({
    name: "OnUnhandledRejection",
  })),
}));
vi.mock("@sentry/node", () => sentryMock);

afterEach(() => {
  vi.unstubAllEnvs();
  sentryMock.init.mockReset();
});

import { UPLOAD_REQUEST_TIMEOUT_MS } from "./server-timeouts";
import {
  captureJobError,
  initSentry,
  reportWalkthroughReceipt,
  walkthroughQuarter,
  scrubBreadcrumb,
  scrubEvent,
  scrubTransaction,
  stripUrl,
  stripUrlsInText,
} from "./observability";

/** The scrub contract is the security posture of the whole card: stack traces
 * out; bodies, headers, cookies, query strings and fragments never. Each test
 * asserts on the surviving values, so it fails if the scrub were absent. */

// v2.1 returns `| null` (fail-closed); tests that assert on fields use these
// non-null helpers.
function scrubEvent2(event: unknown) {
  const out = scrubEvent(event as never);
  if (out === null) throw new Error("unexpected null from scrubEvent");
  return out;
}
function scrubTransaction2(event: unknown) {
  const out = scrubTransaction(event as never);
  if (out === null) throw new Error("unexpected null from scrubTransaction");
  return out;
}

describe("scrubEvent", () => {
  it("strips request context wholesale and reduces the URL to its path", () => {
    const event = {
      request: {
        url: "https://api/reports/3?dropboxToken=secret#frag",
        data: { videoPath: "/uploads/site.mp4" },
        headers: { authorization: "Bearer x" },
        cookies: "session=abc",
        query_string: "dropboxToken=secret",
      },
    } as unknown as SentryTypes.ErrorEvent;
    expect(scrubEvent2(event).request).toEqual({
      url: "https://api/reports/3",
    });
  });

  it("strips query and fragment from breadcrumb URLs on the event", () => {
    const event = {
      breadcrumbs: [
        { category: "http", data: { url: "https://dropbox/api?token=abc" } },
        { category: "log", message: "plain" },
      ],
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubEvent2(event);
    expect(out.breadcrumbs?.[0].data?.url).toBe("https://dropbox/api");
    expect(out.breadcrumbs?.[1]).toEqual({ category: "log", message: "plain" });
  });

  it("passes events without request or breadcrumbs through", () => {
    const event = { message: "x" } as unknown as SentryTypes.ErrorEvent;
    expect(scrubEvent2(event)).toEqual({ message: "x" });
  });

  it("scrubs message text, exception values, logentry and extra (v2)", () => {
    const event = {
      message: "boom at https://api/reports?dropboxToken=t here",
      logentry: {
        formatted: "job failed for https://dropbox/api?token=t",
        params: ["https://d/a?x=1", 3],
      },
      extra: { detail: "GET https://api/x?cursor=abc 500", count: 2 },
      exception: {
        values: [
          { type: "Error", value: "fetch https://api/x?token=t failed" },
          null,
        ],
      },
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubEvent2(event) as unknown as Record<string, unknown>;
    expect(out["message"]).toBe("boom at https://api/reports here");
    expect((out["logentry"] as Record<string, unknown>)["formatted"]).toBe(
      "job failed for https://dropbox/api",
    );
    expect((out["logentry"] as Record<string, unknown>)["params"]).toEqual([
      "https://d/a",
      3,
    ]);
    expect((out["extra"] as Record<string, unknown>)["detail"]).toBe(
      "GET https://api/x 500",
    );
    const values = (out["exception"] as { values: unknown[] }).values;
    expect((values[0] as { value: string }).value).toBe(
      "fetch https://api/x failed",
    );
  });

  it("scrubs breadcrumb side keys, console arguments, and keeps relative paths (v2)", () => {
    const event = {
      breadcrumbs: [
        {
          category: "http",
          data: { url: "/api/jobs?cursor=1", "http.query": "cursor=1" },
        },
        {
          category: "console",
          message: "log https://api/x?t=1 done",
          data: { arguments: ["raw https://api/x?t=1"] },
        },
      ],
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubEvent2(event);
    const first = out.breadcrumbs?.[0].data as Record<string, unknown>;
    expect(first["url"]).toBe("/api/jobs");
    expect(first["http.query"]).toBe("");
    const second = out.breadcrumbs?.[1];
    expect(second?.data?.["arguments"]).toBeUndefined();
    expect(second?.message).toBe("log https://api/x done");
  });

  it("scrubs root-span trace context and drops request headers there (v2)", () => {
    const event = {
      contexts: {
        trace: {
          data: {
            "url.full": "https://api/reports?dropboxToken=t",
            "http.query": "dropboxToken=t",
            "http.request.header.authorization": "Bearer x",
            "otel.kind": "server",
          },
        },
      },
    } as unknown as SentryTypes.ErrorEvent;
    const data = scrubEvent2(event).contexts?.["trace"]?.["data"] as Record<
      string,
      unknown
    >;
    expect(data["url.full"]).toBe("https://api/reports");
    expect(data["http.query"]).toBe("");
    expect(data["http.request.header.authorization"]).toBeUndefined();
    expect(data["otel.kind"]).toBe("server");
  });

  it("fail-open: a failing scrub step drops that section, later sections still scrub (v2)", () => {
    const event = {
      get breadcrumbs() {
        throw new Error("boom");
      },
      message: "later https://api/x?t=1 scrubbed",
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubEvent2(event);
    expect(out).toBe(event);
    expect(out.breadcrumbs).toBeUndefined();
    expect(out.message).toBe("later https://api/x scrubbed");
  });
});

describe("stripUrlsInText (v2)", () => {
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
    expect(stripUrlsInText("dsn postgres://u:p@h/db?ssl=on x")).toBe(
      "dsn postgres://h/db x",
    );
    // The v1 regex took ~31s at 64k chars on this shape; v2 must be instant.
    expect(stripUrlsInText("https://x?" + ".".repeat(262144) + "x")).toBe(
      "https://x",
    );
  });
});

describe("scrubTransaction (v2)", () => {
  it("scrubs transaction name, span descriptions (absolute and relative) and span data", () => {
    const event = {
      transaction: "/api/reports?cursor=1",
      spans: [
        {
          description: "GET https://api/jobs?cursor=abc",
          data: {
            "url.full": "https://api/jobs?cursor=abc",
            "url.query": "cursor=abc",
          },
        },
        { description: "GET /api/jobs?cursor=abc" },
        { description: "SELECT * FROM jobs WHERE id = ?" },
      ],
    } as unknown as Parameters<typeof scrubTransaction>[0];
    const out = scrubTransaction2(event) as unknown as Record<string, unknown>;
    expect(out["transaction"]).toBe("/api/reports");
    const spans = out["spans"] as Array<Record<string, unknown>>;
    expect(spans[0]["description"]).toBe("GET https://api/jobs");
    expect((spans[0]["data"] as Record<string, unknown>)["url.full"]).toBe(
      "https://api/jobs",
    );
    expect((spans[0]["data"] as Record<string, unknown>)["url.query"]).toBe("");
    expect(spans[1]["description"]).toBe("GET /api/jobs");
    expect(spans[2]["description"]).toBe("SELECT * FROM jobs WHERE id = ?");
  });
});

describe("scrubBreadcrumb", () => {
  it("strips url/from/to on any category", () => {
    const out = scrubBreadcrumb({
      category: "navigation",
      data: { from: "/a?x=1", to: "/b#y", url: "https://c/d?z=2" },
    });
    expect(out.data).toEqual({ from: "/a", to: "/b", url: "https://c/d" });
  });
});

describe("initSentry", () => {
  it("does not init without a DSN", () => {
    vi.stubEnv("SENTRY_DSN", "");
    sentryMock.init.mockReset();
    expect(initSentry()).toBe(false);
    expect(sentryMock.init).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("wires the scrubbers and the quiet defaults into init", () => {
    // The contract that actually ships: removing beforeSend from init would
    // keep every pure-function test green while the scrub stops applying.
    vi.stubEnv("SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    vi.stubEnv("SENTRY_ENVIRONMENT", "test-env");
    sentryMock.init.mockReset();
    expect(initSentry()).toBe(true);
    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    const options = sentryMock.init.mock.calls[0][0];
    expect(options.beforeSend).toBe(scrubEvent);
    expect(options.beforeSendTransaction).toBe(scrubTransaction);
    expect(options.beforeBreadcrumb).toBe(scrubBreadcrumb);
    expect(options.tracesSampleRate).toBe(0);
    expect(options.sendDefaultPii).toBe(false);
    expect(options.environment).toBe("test-env");
    // Deliberately NOT `expect(options.release).toBe(sentryRelease())`.
    //
    // That was the first attempt and it is a TAUTOLOGY in CI. The commit
    // variable is unset there, so both sides collapse onto the same literal
    // "tme-api@unknown" and the assertion holds no matter what the source
    // does. Proven: replacing the release with the literal "tme-api@" +
    // "unknown" passed, while leaving the import in place so the source scans
    // in build-info.test.ts passed too. It also made the suite's coverage
    // depend on an ambient host variable, so a laptop and CI measured
    // different things.
    //
    // The real assertion lives below, under a stubbed commit, where the two
    // sides cannot be equal by default.
    // "strict" preserves crash-on-unhandled-rejection, which the restart →
    // boot-reconcile job recovery depends on.
    expect(sentryMock.onUnhandledRejectionIntegration).toHaveBeenCalledWith({
      mode: "strict",
    });
    vi.unstubAllEnvs();
  });
});

describe("captureJobError", () => {
  beforeEach(() => {
    sentryMock.withScope.mockReset();
    sentryMock.captureException.mockReset();
  });

  it("never throws, even when the SDK explodes", () => {
    sentryMock.withScope.mockImplementation(() => {
      throw new Error("sdk exploded");
    });
    expect(() =>
      captureJobError(new Error("job failed"), "report_generation", 7),
    ).not.toThrow();
  });

  it("tags the job type and id on the capture scope", () => {
    const tags: Record<string, string> = {};
    sentryMock.withScope.mockImplementation(
      (cb: (scope: { setTag: (k: string, v: string) => void }) => void) => {
        cb({
          setTag: (k, v) => {
            tags[k] = v;
          },
        });
      },
    );
    captureJobError(new Error("boom"), "drain_loop");
    expect(tags).toEqual({ "job.type": "drain_loop" });

    captureJobError(new Error("boom"), "report_generation", 42);
    expect(tags).toEqual({ "job.type": "report_generation", "job.id": "42" });
    expect(sentryMock.captureException).toHaveBeenCalledTimes(2);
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
    const out = scrubEvent2(event);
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
    const data = scrubEvent2(event).contexts?.["trace"]?.["data"] as Record<
      string,
      unknown
    >;
    expect(data["http.response.header.set_cookie"]).toBeUndefined();
  });
});

describe("v2.1 review round", () => {
  it("strips userinfo through the structured request path (mutation guard)", () => {
    const out = scrubEvent2({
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
    const out = scrubEvent2({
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
    const out = scrubEvent2({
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
    const out = scrubTransaction2(event) as unknown as Record<string, unknown>;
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
    vi.stubEnv("SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    expect(initSentry()).toBe(false);
  });
});

describe("cross-review fixes", () => {
  it("strips userinfo in protocol-relative refs, walks nested extra, scrubs transaction on error events", () => {
    expect(stripUrlsInText("img //u:p@dl.host.com/m.jpg?sig=t x")).toBe(
      "img //dl.host.com/m.jpg x",
    );
    const out = scrubEvent2({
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

// The release Sentry actually RECEIVES, under a commit the environment supplies.
//
// This is the assertion the tautology above could not make. The module is
// re-imported with the variable stubbed, so `tme-api@<sha>` cannot be produced
// by a hardcoded literal, by a second read of the environment, or by both sides
// collapsing onto "unknown". A build stamp and an error report that name
// different commits is the failure this pairing exists to prevent, and it only
// shows up during an incident.
describe("the error tracker is given the host's commit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    sentryMock.init.mockReset();
  });

  it("passes the commit through to init, not a baked-in constant", async () => {
    const sha = "c".repeat(40);
    vi.resetModules();
    vi.stubEnv("RENDER_GIT_COMMIT", sha);
    vi.stubEnv("SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    sentryMock.init.mockReset();
    const fresh = await import("./observability");
    expect(fresh.initSentry()).toBe(true);
    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    expect(sentryMock.init.mock.calls[0][0].release).toBe(`tme-api@${sha}`);
  });
});

describe("walkthroughQuarter", () => {
  it("maps a byte ratio to the quarter it reached, capped at 4", () => {
    expect(walkthroughQuarter(0, 100)).toBe("0");
    expect(walkthroughQuarter(24, 100)).toBe("0");
    expect(walkthroughQuarter(25, 100)).toBe("1");
    expect(walkthroughQuarter(50, 100)).toBe("2");
    expect(walkthroughQuarter(99, 100)).toBe("3");
    expect(walkthroughQuarter(100, 100)).toBe("4");
    // More than declared can arrive on a chunked body; the tag must not
    // read "5", which no query would ever ask for.
    expect(walkthroughQuarter(150, 100)).toBe("4");
  });

  it("is undefined, so the key is omitted, when the length was not declared", () => {
    expect(walkthroughQuarter(10, null)).toBeUndefined();
    expect(walkthroughQuarter(10, 0)).toBeUndefined();
  });
});

describe("reportWalkthroughReceipt", () => {
  beforeEach(() => {
    sentryMock.captureMessage.mockReset();
  });

  function lastCall(): {
    message: string;
    context: {
      level?: string;
      user?: { id: string };
      tags?: Record<string, string>;
      extra?: Record<string, unknown>;
    };
  } {
    const call = sentryMock.captureMessage.mock.calls.at(-1);
    if (!call) throw new Error("captureMessage was never called");
    return { message: call[0] as string, context: call[1] as never };
  }

  it("reports a received body with the person, quarter 4 and the counts", () => {
    reportWalkthroughReceipt({
      outcome: "received",
      userId: 7,
      bytesReceived: 1000,
      bytesDeclared: 1000,
      elapsedMs: 240,
    });
    const { message, context } = lastCall();
    expect(message).toBe("walkthrough body received");
    expect(context.level).toBe("info");
    expect(context.user).toEqual({ id: "7" });
    expect(context.tags).toEqual({
      "walkthrough.outcome": "received",
      "walkthrough.quarter": "4",
    });
    expect(context.extra).toEqual({
      bytes_received: 1000,
      bytes_declared: 1000,
      elapsed_ms: 240,
    });
  });

  it("reports a received body with no quarter when the length was not declared", () => {
    // The count equals the declared length on an untouched body, so 4 falls
    // out of the ratio; forcing it would hide a proxy that re-chunked the
    // body, which is what the production verification looks for.
    reportWalkthroughReceipt({
      outcome: "received",
      userId: 7,
      bytesReceived: 900,
      bytesDeclared: null,
      elapsedMs: 5,
    });
    expect("walkthrough.quarter" in (lastCall().context.tags ?? {})).toBe(
      false,
    );
    reportWalkthroughReceipt({
      outcome: "received",
      userId: 7,
      bytesReceived: 900,
      bytesDeclared: 1000,
      elapsedMs: 5,
    });
    expect(lastCall().context.tags?.["walkthrough.quarter"]).toBe("3");
  });

  it("reports an aborted body with the quarter it reached", () => {
    reportWalkthroughReceipt({
      outcome: "aborted",
      userId: 7,
      bytesReceived: 600,
      bytesDeclared: 1000,
      elapsedMs: 12000,
    });
    const { message, context } = lastCall();
    expect(message).toBe("walkthrough body aborted");
    expect(context.tags).toEqual({
      "walkthrough.outcome": "aborted",
      "walkthrough.quarter": "2",
    });
  });

  it("omits the quarter key, not sets it undefined, when the length was not declared", () => {
    reportWalkthroughReceipt({
      outcome: "aborted",
      userId: 7,
      bytesReceived: 600,
      bytesDeclared: null,
      elapsedMs: 5,
    });
    const { context } = lastCall();
    expect("walkthrough.quarter" in (context.tags ?? {})).toBe(false);
    expect(context.extra?.["bytes_declared"]).toBeNull();
  });

  it("tags a body the total-request bound ended, and only that", () => {
    reportWalkthroughReceipt({
      outcome: "aborted",
      userId: 7,
      bytesReceived: 600,
      bytesDeclared: 1000,
      elapsedMs: UPLOAD_REQUEST_TIMEOUT_MS,
    });
    expect(lastCall().context.tags?.["walkthrough.timed_out"]).toBe("true");
    reportWalkthroughReceipt({
      outcome: "aborted",
      userId: 7,
      bytesReceived: 600,
      bytesDeclared: 1000,
      elapsedMs: UPLOAD_REQUEST_TIMEOUT_MS - 1,
    });
    expect("walkthrough.timed_out" in (lastCall().context.tags ?? {})).toBe(
      false,
    );
  });

  it("carries no user key at all when nobody was signed in", () => {
    reportWalkthroughReceipt({
      outcome: "aborted",
      userId: undefined,
      bytesReceived: 0,
      bytesDeclared: 1000,
      elapsedMs: 1,
    });
    expect("user" in lastCall().context).toBe(false);
  });

  it("swallows a monitoring failure", () => {
    sentryMock.captureMessage.mockImplementation(() => {
      throw new Error("sdk exploded");
    });
    expect(() =>
      reportWalkthroughReceipt({
        outcome: "received",
        userId: 1,
        bytesReceived: 1,
        bytesDeclared: 1,
        elapsedMs: 1,
      }),
    ).not.toThrow();
    expect(sentryMock.captureMessage).toHaveBeenCalledTimes(1);
  });

  it("the request scrub drops the multipart fields an info event would carry", () => {
    // The Node SDK's requestData integration attaches req.body to every
    // event, and on this route req.body is multer's parsed text fields, one
    // of which is a jobsite name. This is the scrub that keeps it out of the
    // receipt event, and nothing named it before the receipt existed.
    const event = {
      message: "walkthrough body received",
      request: {
        url: "https://api.example/api/reports/generate",
        data: { new_project_name: "Baytown Shell" },
        headers: { cookie: "session=abc" },
      },
    } as unknown as SentryTypes.ErrorEvent;
    const scrubbed = scrubEvent(event);
    expect(JSON.stringify(scrubbed)).not.toContain("Baytown");
    expect(JSON.stringify(scrubbed)).not.toContain("session=");
    expect(scrubbed?.request?.url).toBe(
      "https://api.example/api/reports/generate",
    );
  });
});
