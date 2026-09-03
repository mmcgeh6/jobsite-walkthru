export * from "./generated/api";
export * from "./generated/api.schemas";
export {
  // Exported for `custom-fetch-deadline.test.ts`, which exercises the deadline
  // through the published surface rather than a relative path. The generated
  // client reaches it directly, so nothing else here depends on this line.
  customFetch,
  setBaseUrl,
  setAuthTokenGetter,
  RequestTimeoutError,
  // Exported for the walkthrough uploader, which is the one request in the
  // product that cannot go through `customFetch` (XHR is the only transport
  // that reports bytes sent). It builds the SAME error type rather than a
  // parallel one, so status handling, the message text and `error.data.error`
  // stay identical to every other call in the app.
  ApiError,
} from "./custom-fetch";
export type { AuthTokenGetter } from "./custom-fetch";
