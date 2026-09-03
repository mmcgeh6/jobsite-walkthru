import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { vi } from "vitest";
import {
  getGetCurrentUserQueryKey,
  type AuthUser,
} from "@workspace/api-client-react";
import { noteSessionConfirmed } from "@/lib/auth";

/**
 * Test harness for components that call the generated API client.
 *
 * The pattern here is: stub the one thing at the very bottom of the stack
 * (`fetch`) and run everything above it for real. `useListProjects` and every
 * other hook in @workspace/api-client-react is a thin generated wrapper over
 * `useQuery` plus `customFetch`, which calls global `fetch`.
 *
 * Do NOT vi.mock("@workspace/api-client-react") instead. It looks easier and it
 * quietly guts the tests: loading, error and success stop being real states the
 * component transitions through, and `refetch` stops being React Query's
 * refetch. A test that asserts "Retry refetches" against a mocked hook only
 * asserts that a stub was called, which is true no matter what the component
 * does. Stubbing fetch keeps that assertion honest, because a real second
 * request has to reach the stub for it to pass.
 *
 * Typical use:
 *
 *   const fetchStub = stubFetch(() => jsonResponse([{ id: 1, name: "A" }]));
 *   renderWithClient(<Thing />);
 *   expect(await screen.findByText("A")).toBeInTheDocument();
 *   expect(fetchStub.callsTo("/api/projects")).toHaveLength(1);
 */

/**
 * A QueryClient configured for tests rather than for a jobsite on bad LTE.
 *
 * `retry: false` is the important one. The app retries failed queries, so with
 * the default policy an error-state test would sit through several backed-off
 * attempts before the component ever rendered the error, and the test would
 * either time out or pass for the wrong reason.
 */
export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        // Nothing is shared between tests, so a cache that outlives the render
        // is only a way for one test to see another's data.
        gcTime: 0,
        staleTime: 0,
      },
      mutations: { retry: false },
    },
  });
}

/**
 * Render `ui` inside a real QueryClientProvider. Returns testing-library's
 * usual result plus the client, for tests that need to inspect or invalidate
 * the cache directly.
 *
 * `rerenderWithClient` re-wraps in the SAME provider, which is what you want
 * for a prop change: testing-library's bare `rerender` would replace the whole
 * tree including the provider, remounting every hook and refetching.
 */
export function renderWithClient(
  ui: ReactElement,
  queryClient: QueryClient = createTestQueryClient(),
): RenderResult & {
  queryClient: QueryClient;
  rerenderWithClient: (next: ReactElement) => void;
} {
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
  );
  const result = render(wrap(ui));
  return {
    ...result,
    queryClient,
    rerenderWithClient: (next: ReactElement) => result.rerender(wrap(next)),
  };
}

export const TEST_USER: AuthUser = {
  id: 3,
  email: "pm@texasmetal.example",
  name: "Test PM",
};

/**
 * Write a signed-in session into a client's cache, the way the app does.
 *
 * `AUTH_QUERY_OPTIONS` sets `staleTime` to 60 seconds, which beats the test
 * client's own zero, so a seeded answer is not refetched during a test and no
 * handler has to know about `/api/auth/me`.
 */
function seedSignedIn(
  queryClient: QueryClient,
  user: AuthUser = TEST_USER,
): void {
  queryClient.setQueryData(getGetCurrentUserQueryKey(), { user });
  /**
   * BOTH WRITES, because production makes both and one of them is easy to miss.
   *
   * `setQueryData` does NOT fire the query cache's own `onSuccess`, which is the
   * only other place the session module records who is here. `login.tsx` carries
   * the same pair for the same reason. Seeding only the cache leaves the module
   * saying nobody is signed in, and the draft stash reads the module when an
   * editor opens, so every stash in the test would quietly hold no key.
   */
  noteSessionConfirmed(user.id);
}

/**
 * `renderWithClient`, with a signed-in session already in the cache.
 *
 * USE THIS FOR ANYTHING THAT RENDERS A REPORT EDITOR, and the reason is not
 * convenience. The draft stash keys on the signed-in person. These components
 * are rendered bare, without `RequireAuth` above them, so with no session in
 * the cache the stash holds no key and every operation no-ops. The tests that
 * assert a draft SURVIVES would go red, which is loud and fine. Every test that
 * asserts an ABSENCE, no unsaved-work badge, the saved value rather than the
 * draft, would go GREEN BECAUSE THE FEATURE WAS SWITCHED OFF.
 *
 * A separate function rather than a default inside `renderWithClient`, because
 * the session is a precondition and it belongs at the call site. Making it the
 * default silently authenticated every test in the file that owns
 * `RequireAuth`, whose whole subject is what happens when nobody is signed in.
 */
export function renderSignedIn(
  ui: ReactElement,
  queryClient: QueryClient = createTestQueryClient(),
  user: AuthUser = TEST_USER,
): ReturnType<typeof renderWithClient> {
  seedSignedIn(queryClient, user);
  return renderWithClient(ui, queryClient);
}

export interface RecordedCall {
  url: string;
  method: string;
  /**
   * The request body as the client serialised it, for the write paths.
   *
   * Recorded because for a PATCH the URL and method prove almost nothing: every
   * "edit the summary" test would pass identically against a component that
   * sent the wrong field, sent an untrimmed value, or sent the whole object
   * instead of just what changed. Undefined for GETs.
   */
  body?: string;
  /**
   * The multipart fields, for the upload paths, since `body` above is only
   * populated for a string body and a FormData is not one.
   *
   * Recorded for the same reason `body` is: on a multipart POST the URL and
   * method prove nothing at all. Every "adds a finding with a photo" test would
   * pass identically against a component that sent no photo, sent the wrong
   * revision, or sent an untrimmed title. Text fields come through as strings;
   * a file is reduced to the three properties worth asserting on, because the
   * File object itself is not usefully comparable.
   */
  form?: Record<
    string,
    string | { filename: string; size: number; type: string }
  >;
}

export interface FetchStub {
  /** Every request that reached the stub, oldest first. */
  readonly calls: readonly RecordedCall[];
  /** The subset of `calls` whose URL is exactly `path`. */
  callsTo(path: string): readonly RecordedCall[];
}

export type FetchHandler = (
  url: string,
  init: RequestInit | undefined,
) => Response | Promise<Response>;

/**
 * The same guarded construction the client uses.
 *
 * Unguarded, this throws INSIDE an event listener under the one test that stubs
 * `DOMException` away, jsdom swallows it, and the harness's abort rejection
 * silently never fires. The test still passed on the client's own guard, but it
 * passed by hitting the 20 second timeout instead of failing in milliseconds,
 * which is a harness that has quietly stopped being an instrument.
 */
function abortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Aborted", "AbortError");
  }
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Replace global `fetch` for the duration of one test and record what the
 * component asked for.
 *
 * `unstubGlobals: true` in vitest.config.ts restores the real fetch afterwards,
 * so no teardown is needed here. A component that requests something the
 * handler does not expect gets whatever the handler returns for it; make the
 * handler throw or 404 if you want that to be loud.
 */
export function stubFetch(handler: FetchHandler): FetchStub {
  const calls: RecordedCall[] = [];

  vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
    // customFetch passes the URL through as a plain string, but accept the
    // other two RequestInfo shapes so this helper survives a client change.
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;

    // Read eagerly, here, rather than left on the call for the test to read
    // later: the component may revoke or replace the File as soon as the
    // request resolves, and a lazily-read FormData would then describe
    // something other than what was sent.
    let form: RecordedCall["form"];
    if (init?.body instanceof FormData) {
      form = {};
      for (const [key, value] of init.body.entries()) {
        form[key] =
          typeof value === "string"
            ? value
            : {
                filename: value.name,
                size: value.size,
                type: value.type,
              };
      }
    }

    calls.push({
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      body: typeof init?.body === "string" ? init.body : undefined,
      form,
    });

    const result = Promise.resolve(handler(url, init));

    // THE SIGNAL IS HONOURED, and without this a whole class of behaviour is
    // untestable rather than merely untested. The real `fetch` rejects with an
    // AbortError when its signal aborts; a stub that ignores the signal makes
    // `pendingForever()` genuinely eternal, so a component waiting on a request
    // deadline never re-renders and the test sits until the 20 second budget
    // kills it. That looks like a broken test and is really a blind harness.
    const signal = init?.signal;
    if (!signal) return result;
    if (signal.aborted) return Promise.reject(abortError());
    return Promise.race([
      result,
      new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(abortError()), {
          once: true,
        });
      }),
    ]);
  });

  return {
    calls,
    callsTo(path: string) {
      return calls.filter((call) => call.url === path);
    },
  };
}

/** A 200 JSON response, shaped the way customFetch expects to parse one. */
export function jsonResponse(
  body: unknown,
  { status = 200, headers }: { status?: number; headers?: HeadersInit } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/**
 * A response that makes `customFetch` throw an ApiError, which is how a query
 * reaches its error state.
 */
export function errorResponse(status = 500, detail = "boom"): Response {
  return jsonResponse({ detail }, { status });
}

/** A fetch that never settles, so the component stays in its loading state. */
export function pendingForever(): Promise<Response> {
  return new Promise<Response>(() => {});
}

// ---------------------------------------------------------------------------
// XMLHttpRequest double
// ---------------------------------------------------------------------------

type RecordedForm = RecordedCall["form"];

/** One request the component made, and the handles to drive it. */
export type XhrInstance = {
  method: string;
  url: string;
  withCredentials: boolean;
  /** Read eagerly at `send`, for the same reason `stubFetch` reads eagerly. */
  form: RecordedForm;
  /** True once the product called `abort()`. */
  aborted: boolean;
  /** Emit one upload progress sample. `total` null means not computable. */
  uploadProgress(loaded: number, total?: number | null): void;
  /** The browser's own "the body is gone" signal, `load` on `xhr.upload`. */
  uploadComplete(): void;
  /** The server answered. */
  respond(status: number, body?: unknown): void;
  /** The link died: an `error` event, which carries status 0 and no cause. */
  failTransport(): void;
};

export type XhrStub = {
  instances: XhrInstance[];
  /** The most recent request, or a readable failure if nothing was sent. */
  last(): XhrInstance;
};

/**
 * Replace global `XMLHttpRequest` and record what the component sent.
 *
 * WHY THIS EXISTS AT ALL, and why it is here rather than in one test file. The
 * walkthrough upload is the one request in this product that does not go
 * through `fetch`, because only XHR reports bytes sent. Every other test on
 * that screen drives `stubFetch`. Once the upload moved off `fetch`, any test
 * still asserting the upload through `stubFetch` asserts nothing at all, and
 * does it while staying green. Putting the double beside `stubFetch` is what
 * makes that visible to the next person who opens this file.
 *
 * IT IS A STATE MACHINE, NOT A BAG OF EMITTERS, and that is deliberate. A fake
 * that lets a test emit any event in any order can prove a component survives
 * sequences a real browser never produces, while never exercising the ones it
 * does. So: `open` then `send` then EXACTLY ONE terminal outcome, and driving
 * it out of order throws with the sequence it was in. In particular `abort()`
 * dispatches its own terminal event, because the real one does; a test that had
 * to call `abort()` and then hand-fire the abort event would be proving the
 * product handles an event the browser delivers on its own.
 */
export function stubXhr(): XhrStub {
  const instances: XhrInstance[] = [];

  class FakeXhr {
    status = 0;
    statusText = "";
    responseText = "";
    withCredentials = false;
    readonly upload = new EventTarget();

    #target = new EventTarget();
    #method = "";
    #url = "";
    #state: "new" | "open" | "sent" | "done" = "new";
    #instance: XhrInstance | null = null;

    addEventListener(type: string, fn: EventListener) {
      this.#target.addEventListener(type, fn);
    }
    removeEventListener(type: string, fn: EventListener) {
      this.#target.removeEventListener(type, fn);
    }

    open(method: string, url: string) {
      this.#method = method;
      this.#url = url;
      this.#state = "open";
    }

    abort() {
      if (this.#instance) this.#instance.aborted = true;
      // The real one dispatches this itself. See the docblock.
      if (this.#state === "sent") {
        this.#state = "done";
        this.#target.dispatchEvent(new Event("abort"));
      }
    }

    send(body: unknown) {
      if (this.#state !== "open") {
        throw new Error(`stubXhr: send() called while ${this.#state}`);
      }
      this.#state = "sent";

      let form: RecordedForm;
      if (body instanceof FormData) {
        form = {};
        for (const [key, value] of body.entries()) {
          form[key] =
            typeof value === "string"
              ? value
              : { filename: value.name, size: value.size, type: value.type };
        }
      }

      const xhr = this;
      const guard = (what: string) => {
        if (xhr.#state === "done") {
          throw new Error(
            `stubXhr: ${what} after this request already finished`,
          );
        }
      };

      const instance: XhrInstance = {
        method: this.#method,
        url: this.#url,
        withCredentials: this.withCredentials,
        form,
        aborted: false,
        uploadProgress(loaded, total = undefined) {
          guard("uploadProgress()");
          const computable = total !== null && total !== undefined;
          xhr.upload.dispatchEvent(
            new ProgressEvent("progress", {
              loaded,
              total: computable ? total : 0,
              lengthComputable: computable,
            }),
          );
        },
        uploadComplete() {
          guard("uploadComplete()");
          xhr.upload.dispatchEvent(new ProgressEvent("load"));
        },
        respond(status, responseBody) {
          guard("respond()");
          xhr.#state = "done";
          xhr.status = status;
          xhr.statusText = status === 202 ? "Accepted" : "";
          xhr.responseText =
            responseBody === undefined
              ? ""
              : typeof responseBody === "string"
                ? responseBody
                : JSON.stringify(responseBody);
          xhr.#target.dispatchEvent(new Event("load"));
        },
        failTransport() {
          guard("failTransport()");
          xhr.#state = "done";
          xhr.status = 0;
          xhr.#target.dispatchEvent(new Event("error"));
        },
      };

      this.#instance = instance;
      instances.push(instance);
    }
  }

  vi.stubGlobal("XMLHttpRequest", FakeXhr);

  return {
    instances,
    last() {
      const found = instances[instances.length - 1];
      if (!found) {
        throw new Error("stubXhr: no request was sent");
      }
      return found;
    },
  };
}
