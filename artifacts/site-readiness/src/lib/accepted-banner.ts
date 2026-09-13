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

/** What the probe on the accepted job keeps from a row it fetched. */
export type ProbedJob = {
  status: ReportJob["status"];
  needsNewRecording: boolean;
};

/**
 * Strict on purpose: an API older than the field sends nothing, and a stub can
 * send anything, and neither may read as "needs a new recording".
 */
function needsNewRecording(job: ReportJob): boolean {
  return job.needs_new_recording === true;
}

/**
 * Module-level rather than inline, and the reason is the observer: react-query
 * re-runs `select` whenever the function's identity changes, which an inline
 * arrow does on every render.
 */
export const selectProbedJob = (job: ReportJob): ProbedJob => ({
  status: job.status,
  needsNewRecording: needsNewRecording(job),
});

/**
 * The failures this screen has seen, by id, and whether each one needs a new
 * recording. The value is the only thing that separates "send it again" from
 * "record a new one", and the row carrying it is gone the moment it is
 * dismissed.
 */
export type FailedJobs = ReadonlyMap<number, boolean>;

/**
 * The failures this screen has seen, minus any that are back in the list under
 * another status.
 *
 * THE PRUNE IS DEFENSIVE, and nothing on the server reaches it today: the two
 * writers of `queued` both select `running` rows, and retry inserts a NEW row
 * and deletes the old one to keep the runner's (id, attempts) fencing token
 * intact, so a failed id never comes back under another status. It is kept
 * because this screen cannot rule that out from a polled list, and a memory
 * that only ever grew would suppress the building sentence for ever, which is
 * this screen's own defect pointing the other way.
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
export function nextFailedJobs(
  previous: FailedJobs,
  jobs: readonly ReportJob[],
): FailedJobs {
  const next = new Map(previous);
  let moved = false;
  for (const job of jobs) {
    if (job.status === "failed") {
      const flag = needsNewRecording(job);
      if (next.get(job.id) !== flag) {
        next.set(job.id, flag);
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
 * `jobs` half covers the paint before `failedJobs` has caught up; the
 * remembered half covers the row being dismissed, which removes it from `jobs`
 * entirely.
 */
export function acceptedJobFailed(
  jobId: number | null,
  jobs: readonly ReportJob[],
  failedJobs: FailedJobs,
): boolean {
  if (jobId === null) return false;
  return failedJobs.has(jobId) || acceptedJobFailedRowListed(jobId, jobs);
}

/**
 * Does the failed walkthrough need a NEW recording, or can the same one go
 * again? `undefined` while no source has said, and that is a third answer
 * rather than "no": the probe may still be loading, or another tab dismissed
 * the row and the probe answers 404, and a sentence that guesses "send it
 * again" is wrong for exactly the population this exists for.
 *
 * Three sources, each covering a path the others cannot: the listed row while
 * it is there, the memory once it is dismissed, the probe when the row aged
 * out of the list before this screen ever saw it.
 */
export function acceptedJobNeedsNewRecording(
  jobId: number | null,
  probed: boolean | undefined,
  jobs: readonly ReportJob[],
  failedJobs: FailedJobs,
): boolean | undefined {
  if (jobId === null) return undefined;
  const listed = jobs.find(
    (job) => job.id === jobId && job.status === "failed",
  );
  if (listed) return needsNewRecording(listed);
  // The memory outranks the probe: it was read off the row while it was
  // listed, and the probe's copy cannot be newer than that for a terminal row.
  return failedJobs.get(jobId) ?? probed;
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
 * dismissed-row case that matters is already carried by `failedJobs`. So an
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
  failedJobs: FailedJobs,
): AcceptedReportState {
  if (
    acceptedJobFailed(jobId, jobs, failedJobs) ||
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
