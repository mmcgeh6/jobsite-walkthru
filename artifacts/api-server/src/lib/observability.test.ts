import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SentryTypes from "@sentry/node";

/** vi.mock, not vi.spyOn: @sentry/node is an ESM namespace, whose exports
 * are not configurable — spying throws. The scrub functions never call the
 * SDK, so mocking it wholesale costs those tests nothing. */
const sentryMock = vi.hoisted(() => ({
  withScope: vi.fn(),
  captureException: vi.fn(),
  init: vi.fn(),
  setupExpressErrorHandler: vi.fn(),
  onUnhandledRejectionIntegration: vi.fn(() => ({
    name: "OnUnhandledRejection",
  })),
}));
vi.mock("@sentry/node", () => sentryMock);

import {
  captureJobError,
  initSentry,
  scrubBreadcrumb,
  scrubEvent,
} from "./observability";

/** The scrub contract is the security posture of the whole card: stack traces
 * out; bodies, headers, cookies, query strings and fragments never. Each test
 * asserts on the surviving values, so it fails if the scrub were absent. */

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
    expect(scrubEvent(event).request).toEqual({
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
    const out = scrubEvent(event);
    expect(out.breadcrumbs?.[0].data?.url).toBe("https://dropbox/api");
    expect(out.breadcrumbs?.[1]).toEqual({ category: "log", message: "plain" });
  });

  it("passes events without request or breadcrumbs through", () => {
    const event = { message: "x" } as unknown as SentryTypes.ErrorEvent;
    expect(scrubEvent(event)).toEqual({ message: "x" });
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
    // (review)
    vi.stubEnv("SENTRY_DSN", "https://k@o0.ingest.sentry.io/0");
    vi.stubEnv("SENTRY_ENVIRONMENT", "test-env");
    sentryMock.init.mockReset();
    expect(initSentry()).toBe(true);
    expect(sentryMock.init).toHaveBeenCalledTimes(1);
    const options = sentryMock.init.mock.calls[0][0];
    expect(options.beforeSend).toBe(scrubEvent);
    expect(options.beforeBreadcrumb).toBe(scrubBreadcrumb);
    expect(options.tracesSampleRate).toBe(0);
    expect(options.sendDefaultPii).toBe(false);
    expect(options.environment).toBe("test-env");
    // "strict" preserves crash-on-unhandled-rejection, which the restart →
    // boot-reconcile job recovery depends on. (red team)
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
