import { describe, expect, it, vi, afterEach } from "vitest";
import { customFetch, RequestTimeoutError } from "@workspace/api-client-react";
import { jsonResponse, stubFetch } from "@/test/utils";

/**
 * The request deadline, tested here rather than in `lib/api-client-react`.
 *
 * WHY THIS FILE LIVES IN THE FRONTEND PACKAGE. `lib/api-client-react` has no
 * test script, no vitest and no config, and the root `test` script is
 * `pnpm -r --if-present run test`, so a spec file added there would not fail,
 * it would simply never run, which is worse. Standing a harness up there means
 * `pnpm add -D vitest`, and CLAUDE.md records that pnpm rewrites
 * `pnpm-workspace.yaml` wholesale when it does that. This package already has
 * the harness and already imports the client.
 *
 * The deadlines used here are milliseconds, not the production values, and real
 * timers rather than fake ones. Fake timers freeze the promise resolution the
 * client depends on, which this repo has already been caught by once.
 */
describe("customFetch request deadline", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives up on a request that never answers", async () => {
    stubFetch(() => new Promise<Response>(() => {}));

    await expect(
      customFetch("/api/slow", { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it("names the budget and the request, and carries no request body", async () => {
    stubFetch(() => new Promise<Response>(() => {}));

    // The success branch is REJECTED here rather than merely typed away.
    // `customFetch` is generic in what it resolves to and defaults to
    // `unknown`, so a bare `.catch` leaves the awaited value `unknown` and
    // every assertion below reads a property off it unchecked. Declaring the
    // success branch impossible with a type argument fixes that and proves
    // nothing: a call that RESOLVED with an object carrying these three fields
    // would still satisfy every expectation in this test.
    const error = await customFetch("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "pm@tmeco.com", password: "hunter2" }),
      timeoutMs: 20,
    }).then(
      () => {
        throw new Error("the request resolved; it was supposed to time out");
      },
      (caught: unknown) => {
        expect(caught).toBeInstanceOf(RequestTimeoutError);
        return caught as RequestTimeoutError;
      },
    );

    expect(error.timeoutMs).toBe(20);
    expect(error.method).toBe("POST");
    expect(error.url).toBe("/api/auth/login");

    // THE PASSWORD MUST NOT BE REACHABLE FROM THE ERROR, by any route. Sentry's
    // LinkedErrors integration walks `cause`, and nothing in observability.ts
    // scrubs a credential that arrives that way. Asserted over the whole
    // serialised error rather than field by field, so a later field carrying
    // the init would fail this too.
    const everything = JSON.stringify({
      ...error,
      message: error.message,
      cause: (error as { cause?: unknown }).cause,
    });
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain("password");
  });

  it("does not report a caller's own cancellation as a timeout", async () => {
    stubFetch(() => new Promise<Response>(() => {}));
    const controller = new AbortController();

    const pending = customFetch("/api/slow", {
      signal: controller.signal,
      // Long enough that the deadline cannot be what ends this.
      timeoutMs: 10_000,
    });
    controller.abort();

    // The distinction the whole design turns on: both causes produce an
    // AbortError, and only one of them is worth telling a person about.
    await expect(pending).rejects.not.toBeInstanceOf(RequestTimeoutError);
  });

  it("still aborts the request when the caller's signal is already spent", async () => {
    stubFetch(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    controller.abort();

    await expect(
      customFetch("/api/slow", {
        signal: controller.signal,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow();
  });

  it("rejects a pre-aborted request on a fetch that ignores the signal", async () => {
    // NOT `stubFetch`, deliberately. That harness honours `init.signal` and
    // rejects for us, which is right everywhere else in this file and is
    // exactly what hid this: with the synchronous reject removed, the test
    // above still passed because the STUB did the aborting. This stub is the
    // runtime `abortError()` exists for, one whose fetch ignores the signal.
    //
    // The defect: `addEventListener("abort")` on an already-aborted signal
    // never fires, so registering the listener after the parent had already
    // aborted the controller left nothing to settle the promise and the request
    // ran on with no deadline at all.
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    const controller = new AbortController();
    controller.abort();

    await expect(
      customFetch("/api/slow", {
        signal: controller.signal,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow();
  });

  it("returns the body normally when the response beats the deadline", async () => {
    stubFetch(() => jsonResponse({ ok: true }));

    await expect(
      customFetch("/api/fast", { timeoutMs: 5_000 }),
    ).resolves.toEqual({ ok: true });
  });

  it("leaves no timer behind when the response is fast", async () => {
    stubFetch(() => jsonResponse({ ok: true }));
    const clear = vi.spyOn(globalThis, "clearTimeout");

    await customFetch("/api/fast", { timeoutMs: 30_000 });

    // Without this the suite would hold a 30s timer open per request. The
    // assertion is on the release, not on the count, because vitest's own
    // internals also schedule timers.
    expect(clear).toHaveBeenCalled();
    clear.mockRestore();
  });

  it("creates no timer at all when no deadline was asked for", async () => {
    stubFetch(() => jsonResponse({ ok: true }));
    const set = vi.spyOn(globalThis, "setTimeout");

    await customFetch("/api/fast");

    // THE GUARD AGAINST A LATER "LET US JUST DEFAULT IT". A blanket deadline
    // here would abort the walkthrough video upload, which on jobsite cellular
    // is legitimately a multi minute request through this same wrapper. That
    // regression would pass every other test in this file.
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });

  it("still gives up on a runtime with no DOMException", async () => {
    // `DOMException` is a browser global and this client explicitly supports
    // non browser runtimes. Constructing one where it is undefined throws
    // INSIDE the abort listener, so the rejection never happens and the request
    // that was being timed out just carries on hanging: the deadline would fail
    // exactly when it is needed. Found by cross model review; jsdom provides
    // the global, so nothing else here could have seen it.
    vi.stubGlobal("DOMException", undefined);
    stubFetch(() => new Promise<Response>(() => {}));

    await expect(
      customFetch("/api/slow", { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it("applies the deadline to the body, not only to the headers", async () => {
    // The ordinary shape of a stall on bad cellular: the response starts and
    // never finishes. A timer cleared when `fetch` resolves would miss it.
    stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start() {
              /* never enqueues, never closes */
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );

    await expect(
      customFetch("/api/slow-body", { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(RequestTimeoutError);
  });
});
