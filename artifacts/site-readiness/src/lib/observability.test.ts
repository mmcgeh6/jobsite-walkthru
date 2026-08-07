import { afterEach, describe, expect, it, vi } from "vitest";
import type * as SentryTypes from "@sentry/react";

/** vi.mock, not vi.spyOn: ESM namespace exports are not configurable. The
 * scrub functions never call the SDK, so mocking it costs those tests
 * nothing, and it lets the init-wiring tests assert what actually ships. */
const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
}));
vi.mock("@sentry/react", () => sentryMock);

import { initSentry, scrubBreadcrumb, scrubEvent } from "./observability";

afterEach(() => {
  vi.unstubAllEnvs();
  sentryMock.init.mockReset();
});

/** Mirrors the API's observability tests — one scrub contract across the
 * whole app. Written so each test fails if the scrub were absent. */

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
    expect(scrubEvent(event).request).toEqual({ url: "https://app/reports" });
  });

  it("scrubs breadcrumb URLs attached to the event, any category", () => {
    const event = {
      breadcrumbs: [
        { category: "fetch", data: { url: "/api/reports?job=7" } },
        { category: "navigation", data: { from: "/a?b=1", to: "/c#d" } },
      ],
    } as unknown as SentryTypes.ErrorEvent;
    const out = scrubEvent(event);
    expect(out.breadcrumbs?.[0].data?.url).toBe("/api/reports");
    expect(out.breadcrumbs?.[1].data).toEqual({ from: "/a", to: "/c" });
  });
});

describe("scrubBreadcrumb", () => {
  it("leaves non-URL data alone", () => {
    const breadcrumb = {
      category: "console",
      message: "plain",
      data: { arguments: ["a"] },
    };
    expect(scrubBreadcrumb(breadcrumb)).toEqual(breadcrumb);
  });
});

describe("initSentry", () => {
  it("is a no-op without VITE_SENTRY_DSN", () => {
    // Stubbed, not ambient: a dev with the var exported locally must not
    // turn this into a real init. (coderabbit)
    vi.stubEnv("VITE_SENTRY_DSN", "");
    expect(initSentry()).toBe(false);
    expect(sentryMock.init).not.toHaveBeenCalled();
  });

  it("wires the scrubbers and the quiet defaults into init", () => {
    // The contract that actually ships: removing beforeSend from init keeps
    // every pure-function test green while the scrub stops applying. (review)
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
