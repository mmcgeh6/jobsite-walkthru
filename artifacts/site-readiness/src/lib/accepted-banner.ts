import type { ReportJob } from "@workspace/api-client-react";

import { isSettledClientError } from "./query-retry";

/**
 * Whether the upload screen may still claim the accepted walkthrough is
 * building.
 *
 * Two rules rather than a condition in the render, because the `jobs` half
 * below only decides the single paint between the failed row arriving and the
 * effect that remembers it committing. jsdom cannot observe that paint, so an
 * inline gate would ship a branch nothing could kill; driven here it is one
 * call with an argument.
 */

/**
 * The ids this screen has seen fail, minus any that are back in the list under
 * another status.
 *
 * THE PRUNE IS DEFENSIVE, and nothing on the server reaches it today: the two
 * writers of `queued` both select `running` rows, and retry inserts a NEW row
 * and deletes the old one to keep the runner's (id, attempts) fencing token
 * intact, so a failed id never comes back under another status. It is kept
 * because this screen cannot rule that out from a polled list, and a set that
 * only ever grew would suppress the building sentence for ever, which is this
 * screen's own defect pointing the other way.
 *
 * Returns `previous` unchanged when no job's failed-ness moved, so a poll that
 * only changed a stage or a timestamp costs no render of its own. It does not
 * bound what the query itself does: that is the observer's `notifyOnChangeProps`
 * in `home.tsx`.
 *
 * The memory is keyed to no particular job on purpose. It is populated from the
 * whole list before anything is accepted, so the accepted job's failure is
 * already known on the paint that first reads it.
 */
export function nextFailedJobIds(
  previous: ReadonlySet<number>,
  jobs: readonly ReportJob[],
): ReadonlySet<number> {
  const next = new Set(previous);
  let moved = false;
  for (const job of jobs) {
    if (job.status === "failed") {
      if (!next.has(job.id)) {
        next.add(job.id);
        moved = true;
      }
    } else if (next.delete(job.id)) {
      moved = true;
    }
  }
  return moved ? next : previous;
}

/**
 * Did the job this screen was told about fail?
 *
 * Matched by id, never by "any job failed": an unrelated failure sitting in the
 * list would otherwise silence a perfectly good upload's banner. The live
 * `jobs` half covers the paint before `failedJobIds` has caught up; the
 * remembered half covers the row being dismissed, which removes it from `jobs`
 * entirely.
 */
export function acceptedJobFailed(
  jobId: number | null,
  jobs: readonly ReportJob[],
  failedJobIds: ReadonlySet<number>,
): boolean {
  if (jobId === null) return false;
  return failedJobIds.has(jobId) || acceptedJobFailedRowListed(jobId, jobs);
}

/**
 * Is that failure still on screen, as a row under Uploads?
 *
 * A separate question from the one above, and the replay panel needs this one:
 * it may only send the project manager to the row while the row is there. The
 * remembered half of `acceptedJobFailed` is true precisely when it is not, a
 * dismissal being what empties the list.
 */
export function acceptedJobFailedRowListed(
  jobId: number | null,
  jobs: readonly ReportJob[],
): boolean {
  if (jobId === null) return false;
  return jobs.some((job) => job.id === jobId && job.status === "failed");
}

/** What this screen may truthfully say about the walkthrough it accepted. */
export type AcceptedReportState = "building" | "succeeded" | "failed";

/**
 * Which of the three, from every source that knows anything.
 *
 * ONE QUESTION PER STATE rather than a precedence list, and that is the shape
 * two ordering bugs came out of. A remembered failure ranked above a live probe
 * leaves a job reading "failed" for ever; a probe's cached `running` ranked
 * above a list that has just returned `failed` keeps the building sentence on
 * screen. Asking "is it failed" of everything at once has neither.
 *
 * FAILURE WINS OVER EVERY OTHER SOURCE. The only thing that gives up is a job
 * going failed and then succeeded, which the product cannot reach: retry mints
 * a new id and deletes the old row, and no runner path rewrites a failed row to
 * succeeded.
 *
 * `probed` absent is NOT "gone", and must never become "failed". A 404 from the
 * detail route is deliberately indistinguishable from a job belonging to
 * another project manager, which a tab that changed hands reaches, and the
 * dismissed-row case that matters is already carried by `failedJobIds`. So an
 * unanswered probe falls back to `seed`, the status the server itself put in
 * its own 202, which is the last authoritative word about this job. That is a
 * stale answer, never an invented one, and the building sentence already names
 * the list that resolves it.
 */
export function acceptedReportState(
  jobId: number | null,
  seed: ReportJob["status"] | null,
  probed: ReportJob["status"] | undefined,
  jobs: readonly ReportJob[],
  failedJobIds: ReadonlySet<number>,
): AcceptedReportState {
  if (
    acceptedJobFailed(jobId, jobs, failedJobIds) ||
    probed === "failed" ||
    seed === "failed"
  ) {
    return "failed";
  }
  if (probed === "succeeded" || seed === "succeeded") return "succeeded";
  return "building";
}

/**
 * May the probe on the accepted job ask again?
 *
 * A FAILED REQUEST IS NOT ONE THING, and collapsing the two is how this screen
 * stalls. A 404 or a 403 is the server ANSWERING about the job: the id is gone
 * or was never this person's, asking again gets the same answer, so the probe
 * stops and the sentence falls back to the server's own 202. A dropped link on
 * a jobsite answers nothing, and stopping there would leave the building
 * sentence standing for ever with nothing left that could revise it, because
 * the list omits succeeded jobs by construction.
 *
 * The live states are named rather than the terminal ones, so a status added
 * server-side reaches an old bundle as a word it has never seen and STOPS the
 * asking. The other way round polls one id every few seconds for as long as
 * the tab is open, on a phone, and nothing on this screen could see it happen.
 */
export function shouldKeepProbing(
  probed: ReportJob["status"] | undefined,
  error: unknown,
): boolean {
  if (isSettledClientError(error)) return false;
  if (probed === undefined) return true;
  return probed === "queued" || probed === "running";
}
