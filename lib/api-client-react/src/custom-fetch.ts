export type CustomFetchOptions = RequestInit & {
  responseType?: "json" | "text" | "blob" | "auto";
  /**
   * Give up after this many milliseconds and throw `RequestTimeoutError`.
   *
   * OPT IN ON PURPOSE, and a default here would be a bug. Every request in the
   * product goes through this wrapper, including the walkthrough video upload,
   * which on jobsite cellular is legitimately a multi minute request. A blanket
   * deadline would abort real uploads that were going to succeed.
   *
   * Reaches a call site through the generated hooks' `request` option, which is
   * typed `SecondParameter<typeof customFetch>`. The bare operation functions
   * still take `RequestInit`, so passing this to one of those directly will not
   * typecheck. That is intentional: nothing needs to.
   */
  timeoutMs?: number;
};

export type ErrorType<T = unknown> = ApiError<T>;

export type BodyType<T> = T;

export type AuthTokenGetter = () => Promise<string | null> | string | null;

const NO_BODY_STATUS = new Set([204, 205, 304]);
const DEFAULT_JSON_ACCEPT = "application/json, application/problem+json";

// ---------------------------------------------------------------------------
// Module-level configuration
// ---------------------------------------------------------------------------

let _baseUrl: string | null = null;
let _authTokenGetter: AuthTokenGetter | null = null;

/**
 * Set a base URL that is prepended to every relative request URL
 * (i.e. paths that start with `/`).
 *
 * Useful for Expo bundles that need to call a remote API server.
 * Pass `null` to clear the base URL.
 */
export function setBaseUrl(url: string | null): void {
  _baseUrl = url ? url.replace(/\/+$/, "") : null;
}

/**
 * Register a getter that supplies a bearer auth token.  Before every fetch
 * the getter is invoked; when it returns a non-null string, an
 * `Authorization: Bearer <token>` header is attached to the request.
 *
 * Useful for Expo bundles making token-gated API calls.
 * Pass `null` to clear the getter.
 *
 * NOTE: This function should never be used in web applications where session
 * token cookies are automatically associated with API calls by the browser.
 */
export function setAuthTokenGetter(getter: AuthTokenGetter | null): void {
  _authTokenGetter = getter;
}

function isRequest(input: RequestInfo | URL): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

function resolveMethod(
  input: RequestInfo | URL,
  explicitMethod?: string,
): string {
  if (explicitMethod) return explicitMethod.toUpperCase();
  if (isRequest(input)) return input.method.toUpperCase();
  return "GET";
}

// Use loose check for URL — some runtimes (e.g. React Native) polyfill URL
// differently, so `instanceof URL` can fail.
function isUrl(input: RequestInfo | URL): input is URL {
  return typeof URL !== "undefined" && input instanceof URL;
}

function applyBaseUrl(input: RequestInfo | URL): RequestInfo | URL {
  if (!_baseUrl) return input;
  const url = resolveUrl(input);
  // Only prepend to relative paths (starting with /)
  if (!url.startsWith("/")) return input;

  const absolute = `${_baseUrl}${url}`;
  if (typeof input === "string") return absolute;
  if (isUrl(input)) return new URL(absolute);
  return new Request(absolute, input as Request);
}

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (isUrl(input)) return input.toString();
  return input.url;
}

function mergeHeaders(...sources: Array<HeadersInit | undefined>): Headers {
  const headers = new Headers();

  for (const source of sources) {
    if (!source) continue;
    new Headers(source).forEach((value, key) => {
      headers.set(key, value);
    });
  }

  return headers;
}

function getMediaType(headers: Headers): string | null {
  const value = headers.get("content-type");
  return value ? value.split(";", 1)[0].trim().toLowerCase() : null;
}

function isJsonMediaType(mediaType: string | null): boolean {
  return (
    mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"))
  );
}

function isTextMediaType(mediaType: string | null): boolean {
  return Boolean(
    mediaType &&
    (mediaType.startsWith("text/") ||
      mediaType === "application/xml" ||
      mediaType === "text/xml" ||
      mediaType.endsWith("+xml") ||
      mediaType === "application/x-www-form-urlencoded"),
  );
}

// Use strict equality: in browsers, `response.body` is `null` when the
// response genuinely has no content.  In React Native, `response.body` is
// always `undefined` because the ReadableStream API is not implemented —
// even when the response carries a full payload readable via `.text()` or
// `.json()`.  Loose equality (`== null`) matches both `null` and `undefined`,
// which causes every React Native response to be treated as empty.
function hasNoBody(response: Response, method: string): boolean {
  if (method === "HEAD") return true;
  if (NO_BODY_STATUS.has(response.status)) return true;
  if (response.headers.get("content-length") === "0") return true;
  if (response.body === null) return true;
  return false;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

function getStringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;

  const candidate = (value as Record<string, unknown>)[key];
  if (typeof candidate !== "string") return undefined;

  const trimmed = candidate.trim();
  return trimmed === "" ? undefined : trimmed;
}

function truncate(text: string, maxLength = 300): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function buildErrorMessage(response: Response, data: unknown): string {
  const prefix = `HTTP ${response.status} ${response.statusText}`;

  if (typeof data === "string") {
    const text = data.trim();
    return text ? `${prefix}: ${truncate(text)}` : prefix;
  }

  const title = getStringField(data, "title");
  const detail = getStringField(data, "detail");
  const message =
    getStringField(data, "message") ??
    getStringField(data, "error_description") ??
    getStringField(data, "error");

  if (title && detail) return `${prefix}: ${title} — ${detail}`;
  if (detail) return `${prefix}: ${detail}`;
  if (message) return `${prefix}: ${message}`;
  if (title) return `${prefix}: ${title}`;

  return prefix;
}

export class ApiError<T = unknown> extends Error {
  readonly name = "ApiError";
  readonly status: number;
  readonly statusText: string;
  readonly data: T | null;
  readonly headers: Headers;
  readonly response: Response;
  readonly method: string;
  readonly url: string;

  constructor(
    response: Response,
    data: T | null,
    requestInfo: { method: string; url: string },
  ) {
    super(buildErrorMessage(response, data));
    Object.setPrototypeOf(this, new.target.prototype);

    this.status = response.status;
    this.statusText = response.statusText;
    this.data = data;
    this.headers = response.headers;
    this.response = response;
    this.method = requestInfo.method;
    this.url = response.url || requestInfo.url;
  }
}

/**
 * The request did not answer inside its deadline.
 *
 * A DISTINCT TYPE RATHER THAN THE BARE `AbortError`, for two reasons, and NOT
 * for the one that first looks obvious. An earlier version of this comment said
 * React Query treats an abort as cancelled rather than failed, so a plain abort
 * would be silently swallowed. That is false, and reading
 * `query-core/build/modern/retryer.js` is what settled it: `CancelledError` is
 * constructed only inside `cancel()`, and nothing anywhere inspects a rejection
 * for `AbortError`. A queryFn rejecting with a `DOMException` is an ordinary
 * failure that reaches the component normally.
 *
 * The two real reasons:
 *
 * 1. A DEADLINE AND A CANCELLATION ARE BOTH `AbortError`, so without a name of
 *    its own there is no way to tell "we gave up waiting" from "the caller
 *    walked away". Only the first is worth reporting to a person.
 * 2. THE RETRY POLICY NEEDS TO SEE IT. `shouldRetryQuery` retries anything
 *    without a status, and a deadline expiry is already the sum of the
 *    transport's own retries. Repeating it buys no new information and
 *    multiplies the wait by the retry count. Worked through in
 *    `lib/query-retry.ts`, which owns that arithmetic: under the app default of
 *    three retries with 1s, 2s and 4s of backoff, a 6 second budget becomes a
 *    31 second wait.
 *
 * CARRIES NO REQUEST BODY, and that is deliberate rather than minimalism. The
 * body of a login request is a plaintext password; Sentry's LinkedErrors
 * integration walks an error's `cause` chain, and the scrubbing in
 * `observability.ts` covers URLs, headers and request data but would not reach
 * a credential smuggled in through here. Method, URL and the budget only.
 */
export class RequestTimeoutError extends Error {
  readonly name = "RequestTimeoutError";
  readonly timeoutMs: number;
  readonly method: string;
  readonly url: string;

  constructor(timeoutMs: number, requestInfo: { method: string; url: string }) {
    super(
      `${requestInfo.method} ${requestInfo.url} did not respond within ${timeoutMs}ms`,
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.timeoutMs = timeoutMs;
    this.method = requestInfo.method;
    this.url = requestInfo.url;
  }
}

export class ResponseParseError extends Error {
  readonly name = "ResponseParseError";
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly response: Response;
  readonly method: string;
  readonly url: string;
  readonly rawBody: string;
  readonly cause: unknown;

  constructor(
    response: Response,
    rawBody: string,
    cause: unknown,
    requestInfo: { method: string; url: string },
  ) {
    super(
      `Failed to parse response from ${requestInfo.method} ${response.url || requestInfo.url} ` +
        `(${response.status} ${response.statusText}) as JSON`,
    );
    Object.setPrototypeOf(this, new.target.prototype);

    this.status = response.status;
    this.statusText = response.statusText;
    this.headers = response.headers;
    this.response = response;
    this.method = requestInfo.method;
    this.url = response.url || requestInfo.url;
    this.rawBody = rawBody;
    this.cause = cause;
  }
}

async function parseJsonBody(
  response: Response,
  requestInfo: { method: string; url: string },
): Promise<unknown> {
  const raw = await response.text();
  const normalized = stripBom(raw);

  if (normalized.trim() === "") {
    return null;
  }

  try {
    return JSON.parse(normalized);
  } catch (cause) {
    throw new ResponseParseError(response, raw, cause, requestInfo);
  }
}

async function parseErrorBody(
  response: Response,
  method: string,
): Promise<unknown> {
  if (hasNoBody(response, method)) {
    return null;
  }

  const mediaType = getMediaType(response.headers);

  // Fall back to text when blob() is unavailable (e.g. some React Native builds).
  if (mediaType && !isJsonMediaType(mediaType) && !isTextMediaType(mediaType)) {
    return typeof response.blob === "function"
      ? response.blob()
      : response.text();
  }

  const raw = await response.text();
  const normalized = stripBom(raw);
  const trimmed = normalized.trim();

  if (trimmed === "") {
    return null;
  }

  if (isJsonMediaType(mediaType) || looksLikeJson(normalized)) {
    try {
      return JSON.parse(normalized);
    } catch {
      return raw;
    }
  }

  return raw;
}

function inferResponseType(response: Response): "json" | "text" | "blob" {
  const mediaType = getMediaType(response.headers);

  if (isJsonMediaType(mediaType)) return "json";
  if (isTextMediaType(mediaType) || mediaType == null) return "text";
  return "blob";
}

async function parseSuccessBody(
  response: Response,
  responseType: "json" | "text" | "blob" | "auto",
  requestInfo: { method: string; url: string },
): Promise<unknown> {
  if (hasNoBody(response, requestInfo.method)) {
    return null;
  }

  const effectiveType =
    responseType === "auto" ? inferResponseType(response) : responseType;

  switch (effectiveType) {
    case "json":
      return parseJsonBody(response, requestInfo);

    case "text": {
      const text = await response.text();
      return text === "" ? null : text;
    }

    case "blob":
      if (typeof response.blob !== "function") {
        throw new TypeError(
          "Blob responses are not supported in this runtime. " +
            'Use responseType "json" or "text" instead.',
        );
      }
      return response.blob();
  }
}

/**
 * An `AbortError` that does not assume `DOMException` exists.
 *
 * `DOMException` is a browser global. This client explicitly supports non
 * browser runtimes (see the React Native notes above), and constructing one
 * where it is undefined THROWS INSIDE THE ABORT LISTENER, which is the worst
 * possible place: the rejection never happens, so a request that was being
 * cancelled or timed out just carries on hanging. The deadline would fail
 * exactly when it was needed. Raised by cross model review.
 */
function abortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Aborted", "AbortError");
  }
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

async function readResponse<T>(
  response: Response,
  responseType: "json" | "text" | "blob" | "auto",
  requestInfo: { method: string; url: string },
): Promise<T> {
  if (!response.ok) {
    const errorData = await parseErrorBody(response, requestInfo.method);
    throw new ApiError(response, errorData, requestInfo);
  }

  return (await parseSuccessBody(response, responseType, requestInfo)) as T;
}

/**
 * Run one fetch under a deadline, without `AbortSignal.any`.
 *
 * `AbortSignal.any` would express this in a line, and it is deliberately not
 * used: this client explicitly supports non browser runtimes (see the React
 * Native notes above), and composing by hand costs a dozen lines and works
 * everywhere.
 *
 * THE PARENT SIGNAL IS COMBINED, NEVER REPLACED. React Query hands its
 * cancellation signal to the generated query functions, which pass it straight
 * through in the same options object. Dropping it would leave a cancelled query
 * still fetching.
 *
 * THE TIMER AND THE LISTENER ARE ALWAYS RELEASED. A response that arrives in
 * 40ms under a 12s deadline must not hold a timer open for the remaining
 * 11.96s, which in a test run is the difference between a suite that exits and
 * one that hangs.
 */
async function fetchWithDeadline<T>(
  input: RequestInfo | URL,
  requestInit: RequestInit,
  timeoutMs: number,
  responseType: "json" | "text" | "blob" | "auto",
  requestInfo: { method: string; url: string },
): Promise<T> {
  const controller = new AbortController();
  const parent = requestInit.signal ?? undefined;

  // WHICH CAUSE GOT THERE FIRST, recorded rather than inferred. Both causes
  // produce the same `AbortError`, so the error itself cannot answer this, and
  // asking `parent.aborted` in the catch is a race: a caller aborting one tick
  // after the deadline fired would make a real timeout look like a
  // cancellation. `??=` is first writer wins, which is the actual question.
  let abortedBy: "deadline" | "caller" | null = null;

  const forwardAbort = () => {
    abortedBy ??= "caller";
    controller.abort();
  };
  const timer = setTimeout(() => {
    abortedBy ??= "deadline";
    controller.abort();
  }, timeoutMs);

  // THE ABORT IS RACED EXPLICITLY RATHER THAN LEFT TO THE PLATFORM. Passing the
  // signal to `fetch` does tear down a real response stream, but only for a
  // response that `fetch` itself produced, and only on a runtime that
  // implements it. Racing makes the deadline mean the same thing everywhere,
  // and it is what covers the body: headers arriving and the body never
  // finishing is the ordinary shape of a stall on bad cellular, and a deadline
  // that ended when `fetch` resolved would miss exactly that.
  //
  // THIS IS BUILT BEFORE THE PARENT IS INSPECTED, AND THE ORDER IS THE WHOLE
  // FIX. `addEventListener("abort")` on a signal that has ALREADY aborted never
  // fires. With the parent check first, a caller passing an already-spent
  // signal aborted the controller before this listener existed, so the promise
  // never settled and the only thing left to end the request was the platform
  // honouring the signal, which is precisely what the paragraph above says this
  // must not depend on. Found independently by two reviewers.
  //
  // The first repair added a synchronous `if (controller.signal.aborted)` here
  // as well. Moving the construction up had already made that unreachable, and
  // a mutation run proved it: deleting the branch changed nothing, which means
  // it was never doing anything. Reordering is the fix; the guard was cargo.
  const abortedFirst = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(abortError()), {
      once: true,
    });
  });
  // Both uses below are `Promise.race`, which attaches a handler, so this
  // rejection is always observed. The extra sink is for the window between
  // them.
  abortedFirst.catch(() => {});

  if (parent) {
    if (parent.aborted) forwardAbort();
    else parent.addEventListener("abort", forwardAbort);
  }

  try {
    const response = await Promise.race([
      fetch(input, { ...requestInit, signal: controller.signal }),
      abortedFirst,
    ]);
    return await Promise.race([
      readResponse<T>(response, responseType, requestInfo),
      abortedFirst,
    ]);
  } catch (error) {
    if (abortedBy === "deadline") {
      throw new RequestTimeoutError(timeoutMs, requestInfo);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", forwardAbort);
  }
}

export async function customFetch<T = unknown>(
  input: RequestInfo | URL,
  options: CustomFetchOptions = {},
): Promise<T> {
  input = applyBaseUrl(input);
  const {
    responseType = "auto",
    timeoutMs,
    headers: headersInit,
    ...init
  } = options;

  const method = resolveMethod(input, init.method);

  if (init.body != null && (method === "GET" || method === "HEAD")) {
    throw new TypeError(`customFetch: ${method} requests cannot have a body.`);
  }

  const headers = mergeHeaders(
    isRequest(input) ? input.headers : undefined,
    headersInit,
  );

  if (
    typeof init.body === "string" &&
    !headers.has("content-type") &&
    looksLikeJson(init.body)
  ) {
    headers.set("content-type", "application/json");
  }

  if (responseType === "json" && !headers.has("accept")) {
    headers.set("accept", DEFAULT_JSON_ACCEPT);
  }

  // Attach bearer token when an auth getter is configured and no
  // Authorization header has been explicitly provided.
  if (_authTokenGetter && !headers.has("authorization")) {
    const token = await _authTokenGetter();
    if (token) {
      headers.set("authorization", `Bearer ${token}`);
    }
  }

  const requestInfo = { method, url: resolveUrl(input) };
  const requestInit: RequestInit = { ...init, method, headers };

  if (timeoutMs === undefined) {
    return readResponse<T>(
      await fetch(input, requestInit),
      responseType,
      requestInfo,
    );
  }

  return fetchWithDeadline<T>(
    input,
    requestInit,
    timeoutMs,
    responseType,
    requestInfo,
  );
}
