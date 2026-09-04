import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The module that ARMS monitoring had no test of any kind.
 *
 * A mutation battery replaced its condition with `if (false)`, which does not
 * merely silence the warning: it deletes the `initSentry()` call, so a build
 * would ship with Sentry never initialised. The whole 1,627 test suite and the
 * root typecheck both stayed green, because nothing imports this file except
 * `main.tsx` and the now-unused import is not an error.
 *
 * That is precisely the failure class the file's own docblock cites, and this
 * project has already shipped a feature disarmed by an unset variable, so
 * "nothing covers the side-effect module" was the wrong place to leave it.
 *
 * `resetModules` before each import because this is a side-effect module: it
 * runs once per module graph, and a cached copy would make the second test
 * observe the first test's call.
 */
const observability = vi.hoisted(() => ({ initSentry: vi.fn(() => true) }));
vi.mock("./lib/observability", () => observability);

beforeEach(() => {
  vi.resetModules();
  observability.initSentry.mockReset();
  observability.initSentry.mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the monitoring side-effect module", () => {
  it("initialises monitoring on import, which is the whole point of it", async () => {
    await import("./instrument");
    expect(observability.initSentry).toHaveBeenCalledTimes(1);
  });

  it("says so when a production build armed nothing", async () => {
    // The disarm is otherwise completely silent: `VITE_SENTRY_DSN` is inlined
    // at build time, so a production bundle built without it reports no errors
    // and no upload telemetry while every test stays green.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    observability.initSentry.mockReturnValue(false);
    vi.stubEnv("PROD", true);

    await import("./instrument");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("no DSN");
  });

  it("stays quiet in a development build, where no DSN is the intended state", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    observability.initSentry.mockReturnValue(false);
    vi.stubEnv("PROD", false);

    await import("./instrument");

    expect(warn).not.toHaveBeenCalled();
  });

  it("stays quiet in a production build that armed", async () => {
    // The positive control for the test above: without it, a warning wired to
    // fire unconditionally would pass the PROD case just as well.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    observability.initSentry.mockReturnValue(true);
    vi.stubEnv("PROD", true);

    await import("./instrument");

    expect(warn).not.toHaveBeenCalled();
  });
});
