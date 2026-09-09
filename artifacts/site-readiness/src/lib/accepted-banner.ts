import type { ReportJob } from "@workspace/api-client-react";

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
 * THE PRUNE IS NOT TIDINESS. Retry re-queues the SAME job id, so a set that
 * only ever grew would suppress the building sentence for ever on a job that is
 * building again, which is this screen's own defect pointing the other way.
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
