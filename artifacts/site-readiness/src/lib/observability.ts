import * as Sentry from "@sentry/react";

/**
 * Browser error monitoring (Sentry, ClickUp 86bba0335). DSN-gated and
 * fail-open: with no VITE_SENTRY_DSN this is a no-op and the app behaves
 * exactly as before. `VITE_*` values are inlined at build time, so they come
 * from the Render env vars during the frontend build.
 *
 * Errors only — tracing off (spans are the Sentry quota that bites), and no
 * Session Replay: its network waterfall records request URLs outside the
 * scrubbers below (proven adversarially on the LCA rollout); replay is its
 * own card if ever wanted here. URL query strings and fragments are stripped
 * everywhere, same contract as the API and the other TACL apps.
 *
 * `__SENTRY_RELEASE__` is the deploy commit, injected at build time by Vite
 * (`define` in vite.config.ts) from `RENDER_GIT_COMMIT`, so a front-end error
 * links to the same release as the API's.
 */

declare const __SENTRY_RELEASE__: string | undefined;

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
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) {
    return false;
  }
  // Fail-open: monitoring must NEVER block the React render. A bad SDK bump
  // throwing inside Sentry.init degrades to "unmonitored", never a white
  // screen before createRoot().render().
  try {
    const release =
      typeof __SENTRY_RELEASE__ !== "undefined" && __SENTRY_RELEASE__
        ? __SENTRY_RELEASE__
        : "dev";
    Sentry.init({
      dsn,
      environment:
        import.meta.env.VITE_SENTRY_ENVIRONMENT ??
        import.meta.env.MODE ??
        "development",
      release: `tme-frontend@${release}`,
      tracesSampleRate: 0,
      sendDefaultPii: false,
      beforeSend: scrubEvent,
      beforeBreadcrumb: scrubBreadcrumb,
    });
    return true;
  } catch (err) {
    console.warn("monitoring: Sentry init failed, continuing without it", err);
    return false;
  }
}
