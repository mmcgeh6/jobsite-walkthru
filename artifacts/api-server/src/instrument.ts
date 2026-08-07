/**
 * Side-effect module: initialize Sentry before anything else evaluates.
 * MUST stay the FIRST import in index.ts — ESM evaluates imports in order,
 * so this is what puts the SDK in place before express and the job runner
 * load. See lib/observability.ts for the gating and content policy.
 */
import { initSentry } from "./lib/observability";

initSentry();
