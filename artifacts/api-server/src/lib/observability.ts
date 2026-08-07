import * as Sentry from "@sentry/node";
import { logger } from "./logger";

/**
 * Error monitoring wiring (Sentry, ClickUp 86bba0335). DSN-gated and
 * fail-open: with no SENTRY_DSN the SDK never initializes, every helper here
 * no-ops, and the API behaves exactly as before — the code ships dark and
 * lights up when the Render env var lands.
 *
 * Scope is ERRORS ONLY. The API is an esbuild ESM bundle, where the Node
 * SDK's automatic tracing instrumentation is unreliable — and tracing is off
 * anyway (spans are the Sentry quota that bites). Error capture does not
 * depend on auto-instrumentation: `setupExpressErrorHandler` in app.ts
 * catches route errors, the SDK's global handlers catch crashes, and
 * `captureJobError` covers the background job runner, whose failures are
 * caught and logged via pino — which Sentry never sees on its own.
 *
 * Event content policy (same contract as the other TACL apps): stack traces
 * out; request bodies, headers, cookies, and URL query strings/fragments
 * never. Jobsite media and Dropbox credentials must not ride an error event.
 */

function stripUrl(url: string): string {
  return url.split("?")[0].split("#")[0];
}

type UrlBearing = { url?: unknown; from?: unknown; to?: unknown };

function scrubUrlFields(data: UrlBearing | undefined): void {
  if (!data) return;
  for (const key of ["url", "from", "to"] as const) {
    const value = data[key];
    if (typeof value === "string") {
      data[key] = stripUrl(value);
    }
  }
}

export function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.request) {
    delete event.request.data;
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.query_string;
    if (event.request.url) {
      event.request.url = stripUrl(event.request.url);
    }
  }
  if (event.breadcrumbs) {
    for (const breadcrumb of event.breadcrumbs) {
      scrubUrlFields(breadcrumb.data);
    }
  }
  return event;
}

export function scrubBreadcrumb(
  breadcrumb: Sentry.Breadcrumb,
): Sentry.Breadcrumb {
  scrubUrlFields(breadcrumb.data);
  return breadcrumb;
}

export function initSentry(): boolean {
  const dsn = process.env["SENTRY_DSN"];
  if (!dsn) {
    logger.info("monitoring: Sentry disabled (no SENTRY_DSN)");
    return false;
  }
  try {
    const environment = process.env["SENTRY_ENVIRONMENT"] ?? "development";
    const release = `tme-api@${process.env["RENDER_GIT_COMMIT"] ?? "dev"}`;
    Sentry.init({
      dsn,
      environment,
      release,
      tracesSampleRate: 0,
      sendDefaultPii: false,
      beforeSend: scrubEvent,
      beforeBreadcrumb: scrubBreadcrumb,
      // "strict" preserves Node's crash-on-unhandled-rejection. The SDK's
      // default ("warn") keeps the process ALIVE after an escaped rejection —
      // but this app depends on crash → Render restart → boot reconcile to
      // unstick `running` jobs, so keep-alive would strand a job forever
      // while the PM watches a frozen bar, and only in prod (DSN set),
      // unreproducible locally. Same-name user integrations replace the
      // default. (red team, verified in SDK source)
      integrations: [
        Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
      ],
    });
    logger.info({ environment, release }, "monitoring: Sentry enabled");
    return true;
  } catch (err) {
    // Monitoring is a safety net; a broken safety net must not stop the API.
    logger.warn(
      { err },
      "monitoring: Sentry init failed — continuing without it",
    );
    return false;
  }
}

/**
 * Explicit capture for background-job failures. The job runner catches its
 * own errors and logs via pino, so nothing reaches Sentry automatically —
 * this is the one hand-off point. Safe uninitialized (captureException
 * no-ops) and never throws: a monitoring failure must not change job
 * control flow.
 */
export function captureJobError(
  err: unknown,
  jobType: string,
  jobId?: number,
): void {
  try {
    Sentry.withScope((scope) => {
      scope.setTag("job.type", jobType);
      if (jobId !== undefined) {
        scope.setTag("job.id", String(jobId));
      }
      Sentry.captureException(err);
    });
  } catch {
    // Deliberately swallowed: the caller is already on a failure path.
  }
}
