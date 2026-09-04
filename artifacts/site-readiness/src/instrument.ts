/**
 * Side-effect module: initialize Sentry before the app's module graph
 * evaluates. MUST stay the FIRST import in main.tsx — ESM evaluates static
 * imports before the importing module's body runs, so an `initSentry()` call
 * in main.tsx would fire only AFTER App and everything it pulls in already
 * evaluated, missing load-time throws. (codex) DSN-gated no-op in local dev;
 * see lib/observability.ts for the gating and content policy.
 */
import { initSentry } from "./lib/observability";

/**
 * The return value is READ, and only in a production build.
 *
 * `VITE_SENTRY_DSN` is inlined at build time, so a production bundle built
 * without it is silently unmonitored: nothing throws, nothing logs, and the
 * upload telemetry that now depends on this sink reports nothing while every
 * test stays green. This project has already shipped a feature disarmed by an
 * unset variable, which is why the check is here rather than trusted.
 *
 * Silent in dev, where an absent DSN is the normal and intended state.
 */
if (!initSentry() && import.meta.env.PROD) {
  console.warn(
    "monitoring: this build has no DSN, so errors and upload telemetry are not being reported",
  );
}
