import { useEffect, useRef, useState } from "react";
import { Loader2, AlertCircle, RotateCcw, X } from "lucide-react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  useListReportJobs,
  useDismissReportJob,
  useRetryReportJob,
  getListReportJobsQueryKey,
  getListReportsQueryKey,
  getListProjectsQueryKey,
  getListReportOwnersQueryKey,
  getGetReportStatsQueryKey,
  type ReportJob,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { RetryButton } from "@/components/retry-button";
import { isRetryingAfterFailure } from "@/lib/query-retry";
import { isConflict, isNotFound, reasonOf } from "@/lib/api-errors";
import { useViewerId } from "@/lib/auth";
import { reportJobsQueryKey } from "@/lib/report-jobs";
import { useToast } from "@/hooks/use-toast";

/**
 * One identity for an empty list, never a fresh literal.
 *
 * The effect below depends on `jobs`, and a viewer change swaps to a key with
 * nothing cached, so `data` returns to undefined and a literal here would make
 * that effect run on every render for as long as the refetch takes.
 */
const NO_JOBS: readonly ReportJob[] = [];

/** Also the cadence the upload screen probes one accepted job on. */
export const ACTIVE_POLL_MS = 3000;

function isActive(job: ReportJob): boolean {
  return job.status === "queued" || job.status === "running";
}

// The stage is progress text and nothing branches on it, so an unrecognised
// value has to read as "still working" rather than as a fault. A new stage added
// server-side must not make an old bundle render an empty line.
function stageLabel(job: ReportJob): string {
  switch (job.stage) {
    case "analyzing":
      return "Analyzing the walkthrough";
    case "extracting":
      return "Capturing screenshots";
    case "rendering":
      return "Building the PDF";
    default:
      return job.status === "queued" ? "Waiting to start" : "Working";
  }
}

/**
 * Everything that goes stale the moment a report exists.
 *
 * TWO CALLERS THAT MUST AGREE. This panel notices a job going from active to
 * finished; the upload screen's probe on the one job it accepted notices the
 * same finish, and notices it alone when the job started and ended between two
 * of this panel's polls. A list that only one of them refreshed is a screen
 * half telling the truth.
 *
 * getListReportsQueryKey() with no arguments is the PREFIX of every filtered
 * variant, so it still reaches a list currently narrowed by a filter. That is a
 * property of the generated key and of react-query's prefix matching, not an
 * accident, and there is a test for it.
 *
 * The other three are not under that prefix and none is reached by it:
 *
 *  - projects: the upload may have created the jobsite it was filed under.
 *  - owners: a report by a PM who had never generated one before adds a name to
 *    the filter's dropdown. Without this they stay unselectable until a reload.
 *  - stats: total_reports is the M in the list's "N OF M" counter. N comes from
 *    the freshly invalidated list, so leaving M stale is how the counter ends
 *    up reading "7 OF 6" right after an upload lands.
 */
export function invalidateAfterReportCompleted(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: getListReportsQueryKey() });
  queryClient.invalidateQueries({ queryKey: getListProjectsQueryKey() });
  queryClient.invalidateQueries({ queryKey: getListReportOwnersQueryKey() });
  queryClient.invalidateQueries({ queryKey: getGetReportStatsQueryKey() });
}

/**
 * In-flight and recently failed uploads, above the reports list.
 *
 * This exists because the whole point of the async pipeline is that the PM walks
 * away. Without somewhere to look when they come back, a job that failed while
 * they were gone is indistinguishable from one that was never started: the
 * report simply never appears and they conclude the tool is broken.
 */
export function JobStatusPanel() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  // Poll only while something is actually running. Starting at false still
  // fetches once on mount, which is what makes a job survive a page reload:
  // the first response turns polling on.
  const [polling, setPolling] = useState(false);

  // The route answers for whoever the cookie says is asking, so the answer is
  // cached under that person. This panel reads no session otherwise, and it
  // needs one: on a shared phone the next person to sign in was painted the
  // previous one's uploads out of a cache entry they shared.
  const viewerId = useViewerId();

  const jobsQuery = useListReportJobs({
    query: {
      queryKey: reportJobsQueryKey(viewerId),
      refetchInterval: polling ? ACTIVE_POLL_MS : false,
    },
  });
  const { data: jobs = NO_JOBS, isError, isFetching, refetch } = jobsQuery;
  // See `isRetryingAfterFailure`: `isError` alone unmounts this panel, and its
  // Retry with it, the instant that Retry is pressed.
  // Named showFailure rather than failed: a `failed` already exists further
  // down for a job whose UPLOAD failed, which is a different thing entirely.
  // TWO SHAPES FOR ONE FAILURE, split by whether there is anything to show.
  // The red box REPLACES the list, so reaching it with rows in hand costs the
  // PM their whole uploads list for a request they did not make, and the panel
  // reaches that now that a failed dismiss refetches: offline, the dismiss
  // fails and the refetch behind it fails too. With rows in hand it is a notice
  // above them instead, because saying nothing leaves a list that has stopped
  // updating looking current and takes away the only control that re-checks it.
  // The `jobs.length` test belongs to `isError` alone: the helper next door
  // needs `isPending`, which this query only reaches with no data at all.
  const showFailure =
    (isError && jobs.length === 0) || isRetryingAfterFailure(jobsQuery);
  const showStaleNotice = isError && jobs.length > 0;
  /**
   * WHOSE REQUEST IS IN FLIGHT, not whether one is.
   *
   * The red box above reads `isFetching`, correctly, because nothing else
   * fetches while it is up: an empty list turns polling off. The notice is the
   * opposite case. It is shown over rows, so a walkthrough may still be
   * processing and the poll still running, and every failed dismiss now
   * refetches as well. A busy flag built on `isFetching` would put this
   * control into "working" for most of the wall clock on the connection it
   * exists for, and `RetryButton` refuses the press while it says that.
   */
  const [checkingAgain, setCheckingAgain] = useState(false);
  // Where focus goes when the notice, and the button inside it, stop existing.
  // `RetryButton` documents that this is the call site's job, because only the
  // call site knows what is left on screen afterwards.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const checkAgainRef = useRef<HTMLButtonElement>(null);
  const isLoading = jobsQuery.isLoading && !showFailure;

  /**
   * THE DISMISS CALLBACKS LIVE ON THE HOOK, not on the `mutate` call, and that
   * is load-bearing rather than style. One mutation instance serves every row,
   * and a per-call callback is held by the OBSERVER: starting a second dismiss
   * replaces the first one's, and unmounting the panel drops them. Two failed
   * uploads side by side is a bad afternoon on a jobsite rather than an exotic
   * shape, and a PM who cleared both would have the first failure reported to
   * them by nothing and reconciled by nothing. `handleRetry` below still
   * carries the same exposure; it is not what this list was refetching for.
   *
   * INVALIDATED ON FAILURE TOO, and the 404 named without naming a cause. The
   * removal matches only the caller's own failed row that is not already
   * dismissed, so several different states answer 404: a second press, a Retry
   * that replaced the row, a jobsite removal that swept it, a row belonging to
   * somebody else, a bundle older than the list it read. A sentence naming any
   * one of them is wrong for the rest, so the copy says only that the list this
   * tap came from was behind, and the refetch is what stops that being true a
   * moment later.
   */
  const dismissMutation = useDismissReportJob({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({
          queryKey: getListReportJobsQueryKey(),
        });
      },
      onError: (err) => {
        queryClient.invalidateQueries({
          queryKey: getListReportJobsQueryKey(),
        });
        toast({
          title: isNotFound(err)
            ? "Could not dismiss this upload"
            : "Could not dismiss",
          description: isNotFound(err)
            ? "Your uploads list was out of date. Refreshing it now."
            : "Check your signal and try again.",
          variant: "destructive",
        });
      },
    },
  });
  const retryMutation = useRetryReportJob();
  /**
   * WHICH row is being retried, not WHETHER one is.
   *
   * One mutation instance serves every failed row, so its `isPending` is true
   * for all of them the moment any one is pressed. Two failed uploads is not a
   * rare shape here: a bad afternoon on a jobsite produces exactly that, and
   * disabling the second PM's control with no explanation is a button that
   * looks broken.
   */
  const retryingJobId = retryMutation.isPending
    ? retryMutation.variables?.jobId
    : undefined;
  // The same question for dismiss, which had the same defect and was harder to
  // see while it was the only control on the row. Fixing one and leaving the
  // other is worse than either: the two sit side by side, so a PM would watch
  // one of them behave per row and the other not.
  const dismissingJobId = dismissMutation.isPending
    ? dismissMutation.variables?.jobId
    : undefined;

  // Which jobs were in flight last time we looked. A job leaving this set is the
  // only signal we get that it finished, because a succeeded job drops out of
  // the list entirely (the report is the result, so there is nothing left to
  // show here).
  const previouslyActive = useRef<Set<number>>(new Set());
  // Which person the set above is about. A job leaving the list is read as
  // that job finishing, and the list is per person, so a handover answers with
  // an empty one: every job of the previous person reads as finished at once
  // and the newcomer is told a report they never asked for is ready.
  const trackedViewer = useRef(viewerId);

  useEffect(() => {
    const active = new Set(jobs.filter(isActive).map((j) => j.id));
    setPolling(active.size > 0);

    if (trackedViewer.current !== viewerId) {
      trackedViewer.current = viewerId;
      previouslyActive.current = active;
      return;
    }

    const finished = [...previouslyActive.current].filter(
      (id) => !active.has(id),
    );
    previouslyActive.current = active;
    if (finished.length === 0) return;

    const failedNow = new Map(
      jobs.filter((j) => j.status === "failed").map((j) => [j.id, j]),
    );
    const succeeded = finished.filter((id) => !failedNow.has(id));

    if (succeeded.length > 0) {
      invalidateAfterReportCompleted(queryClient);
      toast({
        title:
          succeeded.length === 1
            ? "Report ready"
            : `${succeeded.length} reports ready`,
        description: "It is at the top of the reports list below.",
      });
    }

    for (const id of finished) {
      const failed = failedNow.get(id);
      // Toasted as well as listed: the PM may have scrolled past the panel, and
      // a failure that only exists off-screen is the silence this card exists to
      // remove.
      if (failed) {
        toast({
          title: "Report failed",
          description: failed.error ?? "The upload could not be processed.",
          variant: "destructive",
        });
      }
    }
    // jobs and the person it was fetched for are the real inputs; the rest are
    // stable references.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs, viewerId]);

  /**
   * Run a failed upload again over the walkthrough already on the server.
   *
   * THE JOBS LIST IS INVALIDATED ON FAILURE TOO, and that is not defensive
   * tidying. The server's commit can land and its acknowledgement be lost, so a
   * 500 here can mean the retry is already queued and the failed row this panel
   * is still drawing no longer exists. Refetching is the only way the panel
   * finds out; without it the row sits there offering a button that will now
   * answer 404.
   *
   * A 409 gets its own words because it is the one outcome the project manager
   * can act on: the walkthrough has been reclaimed and the only way forward is
   * another upload. Everything else is "try again".
   */
  const handleRetry = (job: ReportJob) => {
    retryMutation.mutate(
      { jobId: job.id },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({
            queryKey: getListReportJobsQueryKey(),
          });
          toast({
            title: "Processing again",
            description: `${job.project_name} is back in the queue.`,
          });
        },
        onError: (err) => {
          queryClient.invalidateQueries({
            queryKey: getListReportJobsQueryKey(),
          });
          // Only a poll older than the refusal can press this on a refused
          // row; the one thing it must not hear is "upload it again".
          const refused =
            isConflict(err) && reasonOf(err) === "recording_refused";
          toast({
            title: refused
              ? "That recording could not be read"
              : isConflict(err)
                ? "The video is no longer stored"
                : "Could not start it again",
            description: refused
              ? "Film the walkthrough again and upload the new recording."
              : isConflict(err)
                ? "Upload the walkthrough again to process it."
                : "Check your signal and try again.",
            variant: "destructive",
          });
        },
      },
    );
  };

  const handleDismiss = (job: ReportJob) => {
    dismissMutation.mutate({ jobId: job.id });
  };

  if (showFailure) {
    return (
      <section
        aria-labelledby="jobs-heading"
        className="border-2 border-destructive/50 bg-destructive/5 p-3 space-y-2"
      >
        <h2 id="jobs-heading" className="sr-only">
          Uploads in progress
        </h2>
        <p className="text-xs font-mono text-destructive flex items-start gap-1.5">
          <AlertCircle className="w-3 h-3 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="min-w-0">
            Could not check on your uploads. Check your signal and try again.
          </span>
        </p>
        <RetryButton
          variant="outline"
          size="sm"
          // `isFetching`, NOT the `isRetryingAfterFailure` helper next
          // door, and the two are different questions. That helper answers
          // "may this panel unmount", which needs `isPending` because it is
          // about a query with NOTHING to show. This answers "is the button
          // working", and a query that already had data never returns to
          // pending, so a busy flag built on the helper says nothing on the
          // surface a PM is most likely to be looking at: a list that was
          // working a minute ago and came back empty. A list that came back
          // with rows reaches the notice below instead, which carries the same
          // control for the same reason. Swapping to the helper here to save
          // re-renders was a correctness regression, caught by the review
          // bot and pinned by "says so even when the list had already
          // loaded once".
          isRetrying={isFetching}
          label="Retry"
          onRetry={() => void refetch()}
          className="font-mono text-xs uppercase rounded-none min-h-11 touch-manipulation"
        />
      </section>
    );
  }

  // Nothing in flight and nothing recently failed is the normal state, and an
  // empty box saying "no uploads" would be permanent noise on the screen this
  // tool is used on most. Silence is correct here, unlike the failure case above.
  if (isLoading || jobs.length === 0) return null;

  const active = jobs.filter(isActive);
  const failed = jobs.filter((j) => j.status === "failed");

  return (
    <section aria-labelledby="jobs-heading" className="border-2 border-border">
      <h2
        id="jobs-heading"
        ref={headingRef}
        // Not reachable by tab, only somewhere to PUT focus: the notice below
        // unmounts with the pressed control inside it when the list comes back.
        tabIndex={-1}
        className="font-bold uppercase text-xs tracking-wider px-3 py-2 border-b-2 border-border bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        Uploads
      </h2>

      {/* polite, not assertive: stage changes every couple of minutes should be
          announced without interrupting whatever the PM is reading. */}
      <ul aria-live="polite" className="divide-y divide-border">
        {active.map((job) => (
          <li
            key={job.id}
            className="flex items-start gap-3 px-3 py-3 font-mono text-sm"
          >
            <Loader2
              className="w-4 h-4 shrink-0 mt-0.5 animate-spin motion-reduce:animate-none text-muted-foreground"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{job.project_name}</p>
              <p className="text-xs text-muted-foreground">
                {stageLabel(job)}
                <span aria-hidden="true">…</span>
              </p>
            </div>
          </li>
        ))}

        {failed.map((job) => (
          <li
            key={job.id}
            className="flex items-start gap-3 px-3 py-3 font-mono text-sm bg-destructive/5"
          >
            <AlertCircle
              className="w-4 h-4 shrink-0 mt-0.5 text-destructive"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate font-bold">{job.project_name}</p>
              {/* break-words, not truncate: a failure reason is the whole point
                  of this row, so it wraps rather than being cut off. */}
              <p className="text-xs text-destructive break-words">
                {job.error ?? "The upload could not be processed."}
              </p>
              {/* WHAT TO DO LIVES HERE, NOT IN THE STORED MESSAGE. The server
                  writes the failure sentence once, at the moment it fails, and
                  whether a retry is possible depends on whether the walkthrough
                  is still stored, which changes afterwards. So the row says
                  what happened and this line says what is left to do, and it
                  appears only when the button does not.

                  UNLESS THE STORED SENTENCE ALREADY PRESCRIBES ONE, which is
                  what needs_new_recording says. A walkthrough the provider
                  refused cannot be sent again at all, so this line would tell
                  the PM to do the one thing that is certain not to work, under
                  a sentence that has just told them to film a new one. */}
              {/* NOT muted. This is the only thing on the screen telling the
                  PM what is left to do, read on a phone in daylight on a
                  jobsite, and the lowest-contrast token in the theme is the
                  wrong place for the one actionable sentence in the row. */}
              {!job.can_retry && !job.needs_new_recording && (
                <p className="text-xs text-foreground break-words">
                  Upload the walkthrough again to try.
                </p>
              )}
            </div>
            {/* THE TWO CONTROLS ARE SEPARATED, and the gap is the safety
                feature. They do opposite things: one runs the walkthrough
                again, one permanently clears the only record of why it failed
                and releases the walkthrough itself. Touching at the edges makes
                a mis-tap on a gloved thumb land on the destructive one, and
                Dismiss has no confirmation and no undo. */}
            <div className="flex shrink-0 items-start gap-2">
              {/* ONLY WHEN THE SERVER SAYS THE WALKTHROUGH IS STILL THERE.
                  A retry with nothing to run is a button that fails every time
                  it is pressed, which teaches a PM to distrust the one control
                  that saves them a drive back to the site. The server answers
                  this per row rather than the client guessing from the age of
                  the failure. */}
              {job.can_retry && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    // The guard that replaces `disabled`. pointer-events-none
                    // stops a second tap, but a keyboard Enter reaches this
                    // handler regardless, so the refusal has to be here too.
                    if (retryingJobId === job.id) return;
                    handleRetry(job);
                  }}
                  // aria-disabled, NOT disabled, and the repository enforces
                  // this: a disabled element cannot hold focus, so switching
                  // this off with the tap that pressed it hands focus back to
                  // the top of the document for the whole request. The same
                  // reasoning `retry-button.tsx` sets out at length.
                  //
                  // PER ROW, not per mutation. One `useRetryReportJob` serves
                  // every failed row, so `retryMutation.isPending` alone
                  // switches off the control on rows nobody pressed, with
                  // nothing on screen saying why. Reading the variables of the
                  // call in flight is what keeps it where the press was.
                  aria-disabled={retryingJobId === job.id}
                  aria-busy={retryingJobId === job.id}
                  // 44px, and the pair of controls is the reason it matters
                  // more here than on a lone button: an undersized target is
                  // not a missed tap but the wrong one, on the button that
                  // throws the upload away.
                  className={`h-11 w-11 p-0 rounded-none touch-manipulation ${
                    retryingJobId === job.id ? "pointer-events-none" : ""
                  }`}
                >
                  {/* A SPINNER RATHER THAN A GREYED ICON. A disabled icon with
                      no other change reads as broken on a phone, and this
                      request can take a moment on a jobsite connection. Same
                      motion-reduce treatment as the in-flight rows above. */}
                  {retryingJobId === job.id ? (
                    <Loader2
                      className="w-4 h-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : (
                    <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span className="sr-only">
                    {retryingJobId === job.id
                      ? `Starting ${job.project_name} again…`
                      : `Try ${job.project_name} again`}
                  </span>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => handleDismiss(job)}
                disabled={dismissingJobId === job.id}
                // 44px, not the 32px an h-8 icon button would give. This is
                // tapped with a thumb, in a glove, on a jobsite, and a mis-tap
                // permanently clears the only record of why the upload failed.
                // It used to say this button sat beside nothing else, which
                // stopped being true when Retry landed next to it; what
                // replaced that argument is the gap on the wrapper above.
                className="h-11 w-11 p-0 rounded-none touch-manipulation"
              >
                <X className="w-4 h-4" aria-hidden="true" />
                <span className="sr-only">
                  Dismiss the failed upload for {job.project_name}
                </span>
              </Button>
            </div>
          </li>
        ))}
      </ul>

      {/* BELOW THE LIST, and always inside this container. Above it, the
          notice appearing and going again on a flapping connection shifted
          every row by its own height, under a thumb aimed at a control that
          throws an upload away with no confirmation and no undo. And the
          container is rendered whether or not it has anything to say, because
          `error-panel.tsx` records the measurement: a live region INSERTED
          already populated is announced unreliably, iOS VoiceOver being the
          case this field tool actually meets. Updating one that is already
          there is the shape that works. */}
      <div aria-live="polite">
        {showStaleNotice && (
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-t-2 border-destructive/50 bg-destructive/5">
            <p className="text-xs font-mono text-destructive flex items-start gap-1.5 min-w-0 flex-1">
              <AlertCircle
                className="w-3 h-3 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <span className="min-w-0">
                Could not refresh your uploads. These may be out of date.
              </span>
            </p>
            <RetryButton
              variant="outline"
              size="sm"
              ref={checkAgainRef}
              isRetrying={checkingAgain}
              retryingLabel="Checking…"
              label="Check again"
              onRetry={() => {
                setCheckingAgain(true);
                // Read before the answer arrives: by then the person may have
                // moved on, and taking focus back from wherever they went is
                // worse than leaving it where they put it.
                const hadFocus =
                  document.activeElement === checkAgainRef.current;
                void refetch()
                  .then((result) => {
                    if (!result.isError && hadFocus) {
                      headingRef.current?.focus();
                    }
                  })
                  .finally(() => setCheckingAgain(false));
              }}
              className="font-mono text-xs uppercase rounded-none min-h-11 touch-manipulation"
            />
          </div>
        )}
      </div>
    </section>
  );
}
