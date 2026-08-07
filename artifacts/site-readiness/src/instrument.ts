/**
 * Side-effect module: initialize Sentry before the app's module graph
 * evaluates. MUST stay the FIRST import in main.tsx — ESM evaluates static
 * imports before the importing module's body runs, so an `initSentry()` call
 * in main.tsx would fire only AFTER App and everything it pulls in already
 * evaluated, missing load-time throws. (codex) DSN-gated no-op in local dev;
 * see lib/observability.ts for the gating and content policy.
 */
import { initSentry } from "./lib/observability";

initSentry();
