/**
 * The one place that answers "what code is this process running".
 *
 * Both the `/version` route and the error tracker's release identity read from
 * here. That is the point: the acceptance criterion for the version endpoint is
 * that it reports the SAME commit the error tracker is told about, and two
 * separate reads of `process.env` can drift the moment one of them grows a
 * fallback the other does not have. Importing one value makes them equal by
 * construction rather than by coincidence.
 *
 * There is deliberately NO git subprocess fallback. The production image carries
 * no `.git` directory, so a `git rev-parse` there can only fail, and spending a
 * subprocess on module import to learn nothing is a cost and a failure mode for
 * no benefit.
 *
 * The value is resolved once, at import. It cannot change while the process
 * lives, and a per-request read would suggest otherwise.
 */

/**
 * What is reported when the host supplied nothing usable.
 *
 * The word matters. The previous inline fallback was `dev`, which reads like a
 * deliberate environment and hides a misconfigured production container behind a
 * plausible-looking answer. `unknown` is not plausible: it is a build stamp
 * saying it does not know, which is the honest state and the one worth alerting
 * on.
 */
export const UNKNOWN_COMMIT = "unknown";

/**
 * A full SHA. Exactly 40 lowercase hex characters, nothing shorter.
 *
 * The contract promises a full commit, and a looser pattern would let this
 * endpoint publish any short hex string the host happened to put in that
 * variable. Since the value is served without a session, "looks vaguely like a
 * commit" is not a good enough reason to echo it. The host sets a full SHA; a
 * hand-set stub while debugging reports `unknown`, which is accurate.
 * (review: codex)
 */
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Validate rather than echo.
 *
 * `/version` answers without a session, so whatever this returns is readable by
 * anyone. Passing the environment variable straight through would make an
 * unauthenticated endpoint a mirror for arbitrary host configuration. A value
 * that is not a commit is not reported as one.
 */
export function resolveCommit(raw: string | undefined): string {
  if (raw === undefined) return UNKNOWN_COMMIT;
  const trimmed = raw.trim().toLowerCase();
  return COMMIT_PATTERN.test(trimmed) ? trimmed : UNKNOWN_COMMIT;
}

/** The running build's commit, resolved once at import. */
export const COMMIT: string = resolveCommit(process.env["RENDER_GIT_COMMIT"]);

/**
 * When this PROCESS started, not when the release happened.
 *
 * On this host a deploy restarts the process, so the two usually coincide, but a
 * restart on its own also resets this. The field name has to say what it
 * actually measures, or it becomes a release date that is quietly wrong.
 */
export const STARTED_AT: string = new Date().toISOString();

/** The error tracker's release identity. */
export function sentryRelease(): string {
  return `tme-api@${COMMIT}`;
}

/** The body of `GET /version`. Exactly two keys, and a test pins that. */
export function buildInfo(): { commit: string; started_at: string } {
  return { commit: COMMIT, started_at: STARTED_AT };
}
