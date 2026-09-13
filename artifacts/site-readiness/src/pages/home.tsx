import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useSyncExternalStore,
} from "react";
import { useSearchParams } from "wouter";
import {
  ceilMibLabel,
  isAcceptableVideoUpload,
  isOversizedWalkthrough,
  MAX_WALKTHROUGH_LABEL,
  OVERSIZED_WALKTHROUGH_MESSAGE,
  VIDEO_ACCEPT_ATTRIBUTE,
} from "@workspace/video-upload";
import { Layout } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { UploadFailurePanel } from "@/components/upload-failure-panel";
import { useWalkthroughUpload } from "@/lib/use-walkthrough-upload";
import {
  acknowledgeUploadOutcome,
  useForeignUploadInFlight,
  useUploadActivity,
  useReceiptDoubt,
  type SettledOutcome,
} from "@/lib/upload-activity";
import { refreshReportJobs, reportJobsQueryKey } from "@/lib/report-jobs";
import {
  getWakeLockHeld,
  subscribeToWakeLockHeld,
} from "@/components/upload-lifecycle";
import {
  keyForSubmission,
  mintKey,
  readHeldKey,
  submissionSignature,
  writeHeldKey,
} from "@/lib/walkthrough-idempotency";
import { Card, CardContent } from "@/components/ui/card";
import {
  ProjectPicker,
  type ProjectSelection,
} from "@/components/project-picker";
import {
  UploadCloud,
  Loader2,
  ArrowRight,
  Video,
  X,
  Activity,
  AlertTriangle,
} from "lucide-react";
import {
  useListReports,
  useListReportJobs,
  useGetReportJob,
  getGetReportJobQueryKey,
  useGetReportStats,
  getListReportsQueryKey,
  getListReportJobsQueryKey,
  getListProjectsQueryKey,
  getListReportOwnersQueryKey,
  type ReportJob,
  type ReportJobAccepted,
} from "@workspace/api-client-react";
import {
  acceptedJobFailedRowListed,
  acceptedJobNeedsNewRecording,
  shouldKeepProbing,
  acceptedReportState,
  nextFailedJobs,
  selectProbedJob,
  type FailedJobs,
} from "@/lib/accepted-banner";
import {
  ACTIVE_POLL_MS as JOB_POLL_MS,
  invalidateAfterReportCompleted,
  JobStatusPanel,
} from "@/components/job-status-panel";
import { ReportFiltersBar } from "@/components/report-filters";
import { ReportList } from "@/components/report-list";
import { ManageProjectsSection } from "@/components/manage-projects";
import { confirmedTabUser, useCurrentUser, useViewerId } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { isRetryingAfterFailure } from "@/lib/query-retry";
import {
  EMPTY_FILTERS,
  filtersFromSearchParams,
  hasActiveFilters,
  paramsFromFilters,
  searchParamsFromFilters,
  type ReportFilters,
} from "@/lib/report-filters";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient, keepPreviousData } from "@tanstack/react-query";

// Module scope so the identity holds while the jobs query has no data yet, on
// the first load and on an error. A fresh `[]` per render would be a new
// dependency every render, and this page re-renders on every upload progress
// sample.
const NO_JOBS: readonly ReportJob[] = [];

/** Matches the session probe's budget: long enough for a cold API, short
 * enough that a stall is one wasted tick rather than the end of the asking. */
const ACCEPTED_JOB_PROBE_TIMEOUT_MS = 6_000;

/**
 * What a project manager can do about a failure once no row is left to say
 * it. The recovery differs by refusal, and unknown names the gap instead of
 * guessing: "send it again" is the one instruction certain to fail for a
 * recording the provider could not read.
 */
function recoveryAfterFailure(needsNewRecording: boolean | undefined) {
  return needsNewRecording === true
    ? "Film the walkthrough again and upload the new recording."
    : needsNewRecording === false
      ? "Upload the walkthrough again to try."
      : "Its row under Uploads is gone, so the app cannot say which. Upload it again, and if the same failure comes back, film the walkthrough again.";
}

/** A failure sentence with its recovery, or without one while none is safe. */
function withRecovery(base: string, recovery: string | null) {
  return recovery ? `${base} ${recovery}` : base;
}

export function Home() {
  const { toast, dismiss } = useToast();
  const queryClient = useQueryClient();

  const [file, setFile] = useState<File | null>(null);
  /**
   * Who put that video in the dropzone.
   *
   * The statements above this screen are owner-tagged so they can be hidden
   * from the next person and handed back to the one they are about. The
   * submission needs the same tag for a different reason: it is not a sentence,
   * it can be sent. The dropzone survives a handover, and so does the jobsite
   * beside it, so without this the next person to sign in has a loaded Generate
   * over somebody else's walkthrough, and their own key slot is empty, so the
   * server sees a fresh key and the general contractor gets a second report.
   */
  const [submissionOwner, setSubmissionOwner] = useState<number | null>(null);
  const [pickedProject, setPickedProject] = useState<ProjectSelection | null>(
    null,
  );
  /**
   * Who picked that jobsite.
   *
   * The same tag as `submissionOwner` above and for the same reason: the
   * picker survives a handover, and a jobsite is half of what the send is
   * about. Without it the newcomer's own video would go out against a jobsite
   * chosen by somebody else, which nothing on the screen would have shown them.
   */
  const [projectOwner, setProjectOwner] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // The one refusal on this screen that is NOT a toast, and the asymmetry is
  // deliberate. Its recovery is "leave the app, trim in the camera roll, come
  // back", and a toast cannot survive that: `Toaster` renders
  // `<ToastProvider>` with no `duration`, so Radix's 5000ms default applies,
  // and TOAST_LIMIT is 1 so any later toast evicts it. The PM would come back
  // to an empty dropzone with no record that anything was refused and no idea
  // how much to cut. A wrong file TYPE is recovered without leaving the page,
  // so that refusal keeps its toast.
  //
  // `nonce` is the element key, and it exists for the second tap. Picking the
  // same oversized file twice renders byte-identical content, so React reuses
  // the existing node and mutates nothing, and role="alert" announces on
  // insertion or content change rather than on an identical write: the PM taps,
  // picks their video, and the app appears not to have noticed. A new key
  // remounts the element, which is what announces again.
  //
  // NOT React bailing out of the render, which an earlier version of this
  // comment claimed: `setRefusedForSize` is always called with a fresh object,
  // so Object.is never holds and the render always runs. The reuse is in the
  // DOM diff, not in the state compare.
  //
  // A COUNTER, not a clock. Date.now() has millisecond resolution, so two
  // writes inside one millisecond produce the same key and reintroduce the
  // exact silence this field removes. That is rare between two picker round
  // trips and routine inside jsdom, which would make the test for it flaky.
  const refusalCount = useRef(0);
  // A success statement that outlives a toast, cleared by the next pick.
  /**
   * What the server said about the last accepted upload, or null.
   *
   * An OUTCOME rather than a boolean, because "accepted" now covers three
   * different things to tell a project manager: a job was queued, or this
   * walkthrough was already received and is still building, or it was already
   * received and has finished or failed. Saying "the report is building" about
   * a report that finished ten minutes ago sends the PM to look in a panel that
   * renders nothing.
   */
  const [acceptedRecord, setAcceptedRecord] = useState<{
    ownerId: number;
    jobId: number;
    duplicate: boolean;
    status: ReportJobAccepted["status"];
  } | null>(null);

  /**
   * Who this tab belongs to, for every question on this screen whose answer has
   * to match the request the server will see.
   *
   * `useViewerId` carries why it is read from the module rather than from the
   * rendered session, and `handleGenerate` asks again at tap time, because a
   * tap can land after a confirmation and before any render at all.
   *
   * THE UPLOAD STORE HOOKS BELOW READ IT TOO, where they used to read the
   * rendered session. A sweep in `noteSessionConfirmed` emptied the store in
   * the same synchronous step that changed the confirmed person, so there was
   * nothing of the previous person's left for them to select. That sweep is
   * gone and a record now outlives the handover, so the id they filter on has
   * to be right in the first render after a confirmation.
   */
  const viewer = useViewerId();

  /**
   * The jobs list, read here only to stop this screen claiming a report is
   * building after that report's job has failed.
   *
   * NO INTERVAL. `JobStatusPanel` below owns the polling, and a second observer
   * declaring its own would double the request rate against a list both of them
   * already share.
   *
   * `notifyOnChangeProps` is the other half and it is not a micro-optimisation.
   * The generated hook returns `{ ...query, queryKey }`, and spreading the
   * result reads every field, which defeats the default that would have
   * notified this page only about `data`. Left alone, every poll's
   * `isFetching` flip re-renders this whole page and its unmemoised children,
   * twice a tick, for the minutes a report takes to build, on a phone.
   */
  const { data: jobsData } = useListReportJobs({
    query: {
      queryKey: reportJobsQueryKey(viewer),
      notifyOnChangeProps: ["data"],
    },
  });
  const jobs = jobsData ?? NO_JOBS;
  // STATE rather than a ref, because the render depends on it. A ref written in
  // a passive effect and read while rendering is only correct while passive
  // effects always flush before the next update is processed, which React does
  // not promise.
  const [failedJobs, setFailedJobs] = useState<FailedJobs>(() => new Map());
  useEffect(() => {
    setFailedJobs((previous) => nextFailedJobs(previous, jobs));
  }, [jobs]);
  // The key that makes a resend safe. It lives in sessionStorage rather than in
  // this component, because the event that produces the failure it fences, a
  // phone losing signal or locking mid-upload, is the same event that discards
  // the tab.
  //
  // HELD ONLY WHILE THE OUTCOME IS UNKNOWN. Released as soon as the server
  // answers anything at all, success or refusal, because at that point the
  // question the key exists to answer has an answer.
  const [refusedForSize, setRefusedForSize] = useState<{
    ownerId: number | null;
    name: string;
    bytes: number;
    nonce: number;
  } | null>(null);
  /**
   * Does this belong to somebody who is no longer the person holding the phone?
   *
   * HIDING, NOT CLEARING, which is the rule the statements above already
   * follow and the difference between this and a sweep on identity change.
   * Clearing would cost the owner their own recovery: `handleGenerate` returns
   * early with no file, so the failure panel's Try again becomes a dead
   * control for a walkthrough they are still owed an answer about. It would
   * also arm an abort, since picking any video calls `resetUpload`, which
   * cancels a transfer that is still running.
   *
   * What leaks is the NAME of the file and the jobsite, never the file itself,
   * so hiding is the whole of what is needed.
   */
  const notTheViewers = (owner: number | null) =>
    owner !== null && owner !== viewer;
  const project = notTheViewers(projectOwner) ? null : pickedProject;
  const foreignFile = file !== null && notTheViewers(submissionOwner);
  const foreignRefusal =
    refusedForSize !== null && notTheViewers(refusedForSize.ownerId);

  const refusalPanelRef = useRef<HTMLDivElement>(null);
  const generateButtonRef = useRef<HTMLButtonElement>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Filter state lives in the URL, so tapping into a report and coming back
  // keeps the list where the PM left it. Every change REPLACES rather than
  // pushes: filters are view state, not navigation, and pushing would make the
  // back button step backwards through a debounced search one pause at a time
  // instead of leaving the list.
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = filtersFromSearchParams(searchParams);
  const setFilters = (next: ReportFilters) =>
    setSearchParams(searchParamsFromFilters(next), { replace: true });

  // Both Clear controls (the bar's own, and the one the empty state renders)
  // route through here. The counter is what lets the bar abandon a search the
  // PM typed but never committed: clearing filters does not change
  // `filters.search` when it was still "" , so nothing else would tell the
  // debounce to stand down and it would restore the search 300ms later.
  const [filterResetSignal, setFilterResetSignal] = useState(0);
  // The list's Try again is the page's only recovery control, so it has to
  // revive the whole bar. Refetching only the reports left both dropdowns
  // disabled with "Check your signal" still on screen and no way to retry them,
  // which with an active project filter is a dead end whose only exit is
  // clearing every filter.
  const retryEverything = () => {
    refetchReports();
    queryClient.refetchQueries({ queryKey: getListProjectsQueryKey() });
    queryClient.refetchQueries({ queryKey: getListReportOwnersQueryKey() });
  };

  const clearFilters = () => {
    setFilterResetSignal((n) => n + 1);
    setFilters(EMPTY_FILTERS);
  };

  const currentUser = useCurrentUser();
  const { data: stats } = useGetReportStats();
  const reportParams = paramsFromFilters(filters, currentUser?.id);

  const reportsQuery = useListReports(reportParams, {
    query: {
      // Passed explicitly because the generated options type requires it, the
      // same way AUTH_QUERY_OPTIONS does in lib/auth.tsx. It must be built from
      // the SAME params object as the request, or every filter would read and
      // write one shared cache entry and show the previous filter's rows.
      queryKey: getListReportsQueryKey(reportParams),
      // Hold the previous filter's rows on screen while the next request is in
      // flight. Without this every keystroke in the search box blanks the list
      // to a spinner, which on jobsite cellular is most of the time. ReportList
      // dims them so a stale answer is never mistaken for a fresh one.
      placeholderData: keepPreviousData,
    },
  });
  const {
    data: reports = [],
    isError,
    isFetching: isFetchingReports,
    refetch: refetchReports,
  } = reportsQuery;
  // The failure panel has to survive its own Try again. Without this it
  // unmounts the moment the button inside it is pressed, taking the button and
  // the focus on it with it. See `isRetryingAfterFailure`.
  const isReportsError = isError || isRetryingAfterFailure(reportsQuery);
  const isLoadingReports = reportsQuery.isLoading && !isReportsError;
  // Rows on screen no longer match the selected filters. isFetching rather than
  // isPlaceholderData: the latter is only true when the new key has no cache
  // entry, so re-selecting a combination already cached showed no progress
  // signal at all for the identical gesture (pick project A, then B, then A).
  const isRowsStale = isFetchingReports && !isLoadingReports;

  const upload = useWalkthroughUpload({
    // The job id is deliberately unused: there is no report to navigate to yet,
    // and the uploads panel below already tracks what was queued.
    onAccepted: (job, acceptedBy) => {
      // RELEASED ON ANY ANSWER, including a duplicate. The key answers "did the
      // server receive the previous attempt", and it now has. Holding it past a
      // duplicate would make a genuine second walkthrough of the same jobsite
      // unsendable from this tab for ever: same file, same site, same key, and
      // the server would keep answering with the first job while the screen
      // insisted it was already done.
      // The server has answered, so the doubt a previous attempt left is
      // settled and the warning above Generate comes down.
      setConfirmingDetachedResend(false);
      // The key is spent in the hook now, beside the outcome report, because
      // this callback only runs for a non-empty body and the server has
      // answered either way.
      // The upload is stored and queued; the report does not exist yet. Say
      // that, rather than "analysis complete", and say the part that is the
      // whole point: they can leave.
      //
      // A REPLAY GETS A DIFFERENT TOAST, and this is the difference the whole
      // card buys. The panel has just warned the PM twice that a second report
      // might reach the contractor; answering that with the same "Upload
      // received, building the report now" as a fresh upload tells them the
      // duplicate happened. They go hunting in Uploads, or they call the
      // general contractor to apologise, which is the exact cost this removes.
      // THE ONE THING WITHHELD when the phone changed hands mid-upload. Every
      // other line in this callback is the page tidying up after a submission
      // that is now finished, and it has to happen whoever is holding the
      // phone; a toast is addressed to somebody, and this one is not addressed
      // to them.
      if (!acceptedBy.disowned)
        toast(
          job.duplicate
            ? {
                title: "Already received",
                description:
                  "This is the same walkthrough, so there is no second report.",
              }
            : {
                title: "Upload received",
                description:
                  "Building the report now. You can close this page and come back to it.",
              },
        );
      // A statement that outlives the toast, for the same reason the failure
      // panel is not a toast: the PM may have pocketed the phone for the whole
      // upload, and Radix closes a toast after five seconds. Cleared by the
      // next pick, like every other panel here.
      // AFTER the clear, not before: `clearSelectedFile` resets this flag too,
      // so setting it first meant the success statement was switched on and
      // then immediately off by the next line, and nothing was ever shown.
      clearSelectedFile();
      setAcceptedRecord({
        // FROM THE HOOK, never from `currentUser` here. This callback runs when
        // the server answers, which can be after the tab changed hands, and a
        // callback reading the live person is how one PM's key was spent under
        // another's name. Written even then: the derive below hides it from the
        // newcomer and hands it back to the person it is about.
        ownerId: acceptedBy.userId,
        jobId: job.job_id,
        duplicate: job.duplicate,
        status: job.status,
      });
      setPickedProject(null);
      setProjectOwner(null);
      // Wake the panel immediately instead of waiting for its next poll: it
      // only polls while something is active, and this is what makes
      // something active.
      queryClient.invalidateQueries({
        queryKey: getListReportJobsQueryKey(),
      });
    },
  });
  const isUploading = upload.isBusy;
  /**
   * Whether the transfer this mount is making still belongs to the person
   * looking at it.
   *
   * What it withholds is the IDENTIFIED half: the percentage, the bar and the
   * phase sentences, all of which are progress on a walkthrough that is not
   * this person's. The neutral sentence above the form replaces them.
   *
   * STOP AND THE WAKE LOCK LINE STAY, and that is the deliberate half. Both
   * are about the device rather than about whose walkthrough it is: the tab is
   * busy, the screen is being held on, and whoever is holding the phone can
   * end it. `use-walkthrough-upload.ts` already lets a press earn its own
   * answer for the same reason.
   */
  const uploadIsTheirs = !upload.disowned;

  /**
   * Did THIS mount start the upload whose outcome is in the store?
   *
   * The store is published to unconditionally, so an upload that starts and
   * finishes with this page on screen lands there too. Without this flag the
   * project manager would get the live panel and the returning statement at
   * once, saying the same thing twice. When this mount started it, the live UI
   * has already spoken and the record is consumed silently.
   */
  const startedHereRef = useRef(false);

  const activity = useUploadActivity(viewer);

  /**
   * A walkthrough is going out of this tab for somebody who is no longer the
   * person holding the phone.
   *
   * FROM THE STORE RATHER THAN FROM THE HOOK, because the case survives a
   * remount: the newcomer taps How To and comes back, and the hook is then
   * fresh and idle while the body is still on the wire. A boolean, so nothing
   * here can paint the file name or the jobsite it carries.
   */
  const foreignInFlight = useForeignUploadInFlight(viewer);

  /**
   * An upload this page did not start is still going out.
   *
   * The case is ordinary: tap How To mid-upload, read it, come back. Before
   * this the page painted an empty dropzone, which reads as "it cancelled", and
   * the reasonable next move is to pick the video again and put a second body
   * on a jobsite uplink beside the first.
   */
  const detachedInFlight =
    activity.status === "uploading" && !startedHereRef.current
      ? activity
      : null;

  /**
   * The outcome of an upload whose screen was not there to hear it, COPIED into
   * this component before the store's copy is retired.
   *
   * Reading it straight off the store does not work, and the tests for this are
   * what proved it: the effect below runs on the same commit that would paint
   * the record, so retiring it there took the statement off the screen in the
   * same frame it arrived. The project manager saw nothing at all, which is the
   * defect this whole card exists to remove, reintroduced one layer up.
   *
   * Local state also settles the ownership question. Once copied, the statement
   * belongs to this mount and no later publish can move it.
   */
  const [detachedRecord, setDetachedRecord] = useState<{
    ownerId: number;
    outcome: SettledOutcome;
  } | null>(null);

  /**
   * Both statements, shown only to the project manager they are about.
   *
   * THE SCREEN OUTLIVES THE PERSON. A second tab signing in changes who this
   * one belongs to with no unmount here, so component state written for one PM
   * is still mounted and still painting for the next. `useUploadActivity`
   * filters the STORE the same way and says the same thing: the filter is
   * inside the hook so a consumer cannot forget it.
   *
   * HIDDEN RATHER THAN CLEARED, and that is the difference between this and a
   * sweep on identity change. The session probe answering as somebody else and
   * back again inside one tab is ordinary, and a PM who comes back to their own
   * screen still finds the statement that was already on it.
   *
   * AN ANSWER THAT LANDS WHILE THE TAB BELONGS TO SOMEBODY ELSE COMES BACK
   * TOO. The fence in the hook skips `onAccepted` for it, so this mount says
   * nothing at the time, and the store keeps the record for its owner: the
   * statement is waiting on the screen they left when they sign back in, unless
   * the next person sent a walkthrough of their own in between, which replaces
   * the one record the store holds.
   *
   * The same object when it matches, never a fresh literal: the focus effect
   * below keys on this value, and a new identity per render would move focus on
   * every render for as long as the statement is up.
   */
  const lastAccepted =
    acceptedRecord && acceptedRecord.ownerId === viewer ? acceptedRecord : null;
  const detachedOutcome =
    detachedRecord && detachedRecord.ownerId === viewer ? detachedRecord : null;
  /**
   * LATCHED SEPARATELY FROM THE STATEMENT, and it outlives picking a new video.
   *
   * The statement is a one-shot report and is cleared the moment the project
   * manager moves on. The doubt is not: a report may exist on the server for
   * the rest of this session, so the warning above Generate has to survive
   * exactly the gesture that clears the statement. Cleared only by a send that
   * settles the question.
   */
  // FROM THE STORE, NOT FROM THIS COMPONENT. The doubt has to survive the very
  // gesture this card exists to permit, and leaving the dashboard unmounts
  // everything held here. See `upload-activity.ts` for the whole argument.
  const detachedReceiptUnknown = useReceiptDoubt(viewer);
  /** Second tap armed for the resend above. Same two-step as the live panel. */
  const [confirmingDetachedResend, setConfirmingDetachedResend] =
    useState(false);
  const detachedOutcomeRef = useRef<HTMLParagraphElement>(null);

  // DISARMED WHEN THE JOBSITE CHANGES, the same rule and the same reason as
  // `upload-failure-panel.tsx`, which carries the argument in full: the picker
  // stays interactive while this control is armed, and the armed note names the
  // jobsite, which is exactly what sends a PM's eye to the picker. Arming for A
  // and then correcting to B spends A's confirmation on B, and the signature
  // change mints a fresh key, so that one tap really does queue a second report.
  useEffect(() => {
    setConfirmingDetachedResend(false);
  }, [project]);

  // Announced by MOVING FOCUS, not by trusting the region to speak on mount.
  // See the block's own comment: a populated `role="status"` is the case
  // `error-panel.tsx` records iOS VoiceOver missing, and this statement is
  // shown exactly once.
  useEffect(() => {
    if (!detachedOutcome) return;
    detachedOutcomeRef.current?.focus();
  }, [detachedOutcome]);

  // Consumed in an EFFECT, never during render. React 19 can finish a render
  // and reject it before commit when a `useSyncExternalStore` snapshot moves
  // underneath, which is how this store is read; consuming during render would
  // retire an outcome nobody ever saw. `auth.tsx` documents the same trap at
  // length for the session probe.
  useEffect(() => {
    if (activity.status !== "settled") return;
    // Started here, so the live panel and the success statement have already
    // said it. Retire the record without painting a second copy of the same
    // sentence beside the first.
    if (!startedHereRef.current) {
      setDetachedRecord({
        ownerId: activity.ownerId,
        outcome: activity.outcome,
      });
      // The doubt is NOT recorded here. `settleUpload` records it against the
      // owner, so it is already set whether or not a screen was mounted to see
      // this, and it is not retired by the acknowledgement below.
    }
    acknowledgeUploadOutcome();
  }, [activity]);

  /**
   * The one accepted walkthrough this screen is currently speaking about.
   *
   * TWO SOURCES, NEVER BOTH AT ONCE. `lastAccepted` is an upload this mount
   * watched; `detachedOutcome` is one it did not, copied out of the store on
   * mount. Picking a video clears both, and reaching `onAccepted` requires
   * picking one, so they cannot name two different jobs.
   */
  const acceptedJob = lastAccepted
    ? { jobId: lastAccepted.jobId, seed: lastAccepted.status }
    : detachedOutcome && detachedOutcome.outcome.kind === "accepted"
      ? {
          jobId: detachedOutcome.outcome.jobId,
          seed: detachedOutcome.outcome.status,
        }
      : null;
  const acceptedJobId = acceptedJob ? acceptedJob.jobId : null;
  // Whether a settle would be TELLING the project manager something. A 202 that
  // already carried a terminal status told them at acceptance; only a job that
  // was still working when this screen was told about it can settle later.
  const settleWouldBeNews =
    acceptedJob !== null &&
    (acceptedJob.seed === "queued" || acceptedJob.seed === "running");
  /**
   * What that job is ACTUALLY doing, asked of the one route that can answer.
   *
   * `listReportJobs` selects queued, running and recently failed, so a
   * succeeded job is omitted from it by construction and this screen could
   * never learn a report was ready from the list it already reads. It said "the
   * report is building, see Uploads below" for ever, pointing at a panel that
   * renders nothing precisely because the job succeeded.
   *
   * Four options here are load-bearing rather than tuning:
   *
   * `notifyOnChangeProps` is `data` ALONE, and `error` is deliberately not in
   * it. The generated hook spreads its result, which defeats the default
   * tracking, so the list has to be written out; nothing here renders from the
   * error, and the observer recomputes the interval on every query update
   * whatever the component subscribes to, so adding `error` would buy a
   * re-render of this whole page per failed attempt and nothing else. Nothing
   * wider belongs in it either: `isFetching` and friends flip on every poll.
   *
   * `select` narrows the subscription to the two fields a sentence reads. The
   * endpoint also returns `stage` and `updated_at`, so subscribing to the whole
   * object re-renders this page every time a stage advances for a banner that
   * did not change. Structural sharing keeps an unchanged pair from notifying.
   *
   * `shouldKeepProbing` is what ends it: a server that ANSWERED about this job
   * is the whole of the stop condition, so a deleted id is asked about once
   * rather than for ever, while a dropped jobsite link keeps being retried
   * rather than leaving the building sentence standing with nothing left that
   * could revise it. Retries are already declined for settled client errors by
   * `shouldRetryQuery`, so the 404 does not burn attempts on its way there.
   */
  const { data: probedJob } = useGetReportJob(acceptedJobId ?? 0, {
    query: {
      queryKey: getGetReportJobQueryKey(acceptedJobId ?? 0),
      // NOTHING LEFT TO LEARN once the 202 itself said `succeeded`: a replay of
      // a finished walkthrough is answered in the same breath. A 202 that said
      // `failed` carries no reason, so the one thing left to learn is whether
      // the recovery is a new recording, and the probe stops on that answer.
      enabled:
        acceptedJobId !== null &&
        (settleWouldBeNews || acceptedJob?.seed === "failed"),
      notifyOnChangeProps: ["data"],
      select: selectProbedJob,
      // `JobStatusPanel`'s own cadence. Two intervals of the same period are
      // not one train, their phase is arbitrary, so this is consistency rather
      // than coalescing: the panel and this probe ask at the same rate about
      // the same report.
      refetchInterval: (query) =>
        shouldKeepProbing(query.state.data?.status, query.state.error)
          ? JOB_POLL_MS
          : false,
    },
    // BOUNDED, because an interval tick JOINS a request still in flight rather
    // than replacing it. `customFetch` applies no deadline unless it is given
    // one, so a single response that never arrives would leave this asking
    // into the same dead promise for as long as the tab is open, with the
    // building sentence standing. A deadline is not retried, so each tick
    // costs one bounded attempt.
    request: { timeoutMs: ACCEPTED_JOB_PROBE_TIMEOUT_MS },
  });
  // Whether the failure is still on screen as a row. A separate question from
  // whether it failed: a dismissal empties the list, which is exactly when a
  // sentence naming the row would point at nothing.
  const acceptedFailedRowListed = acceptedJobFailedRowListed(
    acceptedJobId,
    jobs,
  );
  const acceptedState = acceptedReportState(
    acceptedJobId,
    acceptedJob ? acceptedJob.seed : null,
    probedJob?.status,
    jobs,
    failedJobs,
  );
  const acceptedNeedsNewRecording = acceptedJobNeedsNewRecording(
    acceptedJobId,
    probedJob?.needsNewRecording,
    jobs,
    failedJobs,
  );
  // "The row is gone" is a claim about a list somebody has read. Until the
  // first answer, a failure known only from its 202 carries no recovery.
  const failureRecovery =
    acceptedNeedsNewRecording === undefined && jobsData === undefined
      ? null
      : recoveryAfterFailure(acceptedNeedsNewRecording);
  /**
   * The one sentence a project manager using VoiceOver gets about the OUTCOME.
   *
   * It replaces the hook's own announcement in the single live region rather
   * than joining it, because two polite regions describing one event read the
   * sentence twice. The hook is not asked to learn about jobs; the page selects
   * what that node says.
   *
   * NULL WHILE BUILDING, and that is the carve-out that matters. Building is
   * also what an unverifiable state collapses to, so re-announcing here would
   * spend the PM's one interruption saying nothing they can act on.
   */
  /**
   * The one sentence a VoiceOver user gets about the SETTLE, or nothing.
   *
   * SILENT ON THE RETURNING PATH. The panel carrying the revised sentence
   * there is itself a `role="status"`, already mounted, so rewriting its
   * second line is announced; saying it here as well reads one outcome twice.
   *
   * SILENT WHEN THE 202 ITSELF SAID IT. A resend of a finished walkthrough is
   * answered `succeeded` in the same breath, and the fact worth hearing there
   * is the hook's: no second report was made. A settle computed from that same
   * answer is not news and would replace the only sentence that was.
   *
   * NAMES NO PLACE ON FAILURE, and that is the retry. Retry inserts a new job
   * and deletes this one, so the row this id names disappears while the report
   * is being built after all. A sentence that named the row would be REWRITTEN
   * at that moment, and a live region announces every rewrite: the PM would be
   * told the report failed a second time, on the evidence of an id the server
   * no longer has. The visible copy still names the row, where a rewrite is
   * read rather than spoken.
   */
  const settleAnnouncement =
    detachedOutcome !== null || !settleWouldBeNews
      ? null
      : acceptedState === "succeeded"
        ? "The report is ready. It is in Recent Inspections."
        : acceptedState === "failed"
          ? // A refusal has no retry, so the row this id names cannot vanish
            // under the announcement; the recovery can be spoken with it.
            acceptedNeedsNewRecording === true
            ? "The report failed. Film the walkthrough again and upload the new recording."
            : "The report failed."
          : null;
  // Otherwise every sentence below that names Recent Inspections points at a
  // list that has not asked the server since before the report existed:
  // acceptance invalidates the JOBS key only, and the reports query declares no
  // interval of its own. The bare key is a prefix of every filtered variant, so
  // whichever filter the PM is looking at refetches.
  useEffect(() => {
    if (acceptedState !== "succeeded") return;
    invalidateAfterReportCompleted(queryClient);
  }, [acceptedState, queryClient]);

  const wakeLockHeld = useSyncExternalStore(
    subscribeToWakeLockHeld,
    getWakeLockHeld,
    getWakeLockHeld,
  );
  // Pulled out because the hook returns a fresh object every render, so
  // depending on `upload` itself would rebuild `acceptVideoFile` and the drop
  // handlers on every render and defeat their memoisation entirely. `reset` is
  // stable.
  const resetUpload = upload.reset;

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  // Both ways a file enters the page run through here, so they agree on what
  // counts as a video and say the same thing when it is not one.
  //
  // The picker path used to skip this check entirely: the `accept` attribute is
  // a filter the OS dialog offers, not a rule it enforces, and every file dialog
  // has an "All files" escape. So choosing a .txt through the picker was
  // accepted silently, uploaded, and rejected by the API's own multer
  // fileFilter, which a PM sees as a failed upload rather than as "wrong file".
  // Dropping the same .txt raised an immediate toast. Same mistake, two
  // outcomes, and the slower one was on the path most people use.
  //
  // The rule itself lives in `@workspace/video-upload` because the API's filter
  // has to reach the same verdict, and these two share nothing else. It falls
  // back to the file's extension when the phone attached no label at all, which
  // several Android pickers do not.
  const acceptVideoFile = useCallback(
    (candidate: File): boolean => {
      // Cleared for EVERY candidate, before any verdict is reached. Without
      // this, a wrong file type chosen after an oversized one raises the toast
      // while the size panel is still on screen, so the PM reads two refusals
      // about two different files at once.
      //
      // The upload state is cleared on the SAME line, and that is not tidiness.
      // Refusing a candidate does not clear `file`, so a good file survives a
      // size refusal: fail an upload of A, then pick an oversized B, and
      // without this the failure panel for A and the refusal panel for B are on
      // screen together, one of them offering to retry a file the other one is
      // refusing. Found by review; the test drives that exact sequence.
      setRefusedForSize(null);
      setAcceptedRecord(null);
      // The statement about the walkthrough they left behind. Picking a new
      // video is the moment it stops being the answer to anything: without this
      // "that upload did not finish" sits above the new one and survives its
      // success, so the screen carries two contradictory verdicts at once.
      setDetachedRecord(null);
      // Disarmed by a new pick, like the panel's own confirm: the second tap
      // must commit to the submission the PM is looking at now.
      setConfirmingDetachedResend(false);
      // BEFORE the two refusals below, and a red team pass moved it after them
      // before `home-upload-progress.test.tsx` said why it belongs here: a
      // failure panel and a size refusal on screen together are two verdicts
      // about two files, one offering to retry what the other is refusing.
      resetUpload();

      if (
        !isAcceptableVideoUpload({
          filename: candidate.name,
          mimeType: candidate.type,
        })
      ) {
        // Deliberately does NOT tell the PM to rename the file, and that is
        // the whole point of this wording. The files that reach here with a
        // generic label are the ones whose extension we do not take, and the
        // headline member of that set is .mkv, kept out precisely because
        // there is no truthful type to declare for it. "Rename it to .mov"
        // would walk the PM straight through the gate and into a failure
        // minutes later at the analysis, with the product's own copy as the
        // instruction.
        //
        // It also names no extensions, so it cannot be wrong about nine of the
        // eleven that are accepted, and it stays short enough for a phone.
        toast({
          title: "Invalid file type",
          description:
            "We could not read this as a video. Please upload the walkthrough straight from your camera roll.",
          variant: "destructive",
        });
        return false;
      }

      // Asked AFTER the type check, so a text file picked by mistake is told
      // it is not a video rather than that it is too large. The comparison
      // lives in @workspace/video-upload beside the ceiling, because it has to
      // match what busboy does on the far end byte for byte.
      //
      // Returning FALSE is load-bearing rather than tidy. handleFileSelect
      // reads that boolean to do two things: disarm the focus restore, and
      // clear the file input so re-picking the same file still fires a change
      // event instead of looking like a dead control.
      //
      // Only the DISARM is pinned by a test ("does not carry a stale focus
      // restore across a size refusal"). The input clear is not, and cannot
      // usefully be: these tests install `files` with defineProperty and never
      // set `value`, so asserting it is empty afterwards would pass with this
      // line deleted. The browser gate is where re-picking is real.
      if (isOversizedWalkthrough(candidate.size)) {
        // The wrong-type refusal is a toast with Radix's 5000ms default, so
        // without this a .mkv refused four seconds ago is still on screen when
        // this panel mounts, and the PM reads two refusals about two different
        // files at once. The clear at the top of this function guards the other
        // direction; this guards THIS one.
        dismiss();
        refusalCount.current += 1;
        setRefusedForSize({
          // Read from the module for the reason `setSubmissionOwner` below
          // gives: a pick can land after a probe has confirmed somebody new
          // and before the render that reports them.
          ownerId: confirmedTabUser() ?? currentUser?.id ?? null,
          name: candidate.name,
          bytes: candidate.size,
          nonce: refusalCount.current,
        });
        return false;
      }

      setFile(candidate);
      // AFTER BOTH REFUSALS, because a candidate that is turned away is not a
      // new submission: a refusal leaves the previous person's video attached
      // on purpose. Read from the module rather than the render, for the reason
      // `handleGenerate` gives at length: a pick can land in the window where
      // the probe has confirmed somebody new and the render has not caught up.
      setSubmissionOwner(confirmedTabUser() ?? currentUser?.id ?? null);
      return true;
    },
    [toast, dismiss, resetUpload, currentUser?.id],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);

      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        acceptVideoFile(e.dataTransfer.files[0]);
      }
    },
    [acceptVideoFile],
  );

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      // Rejecting leaves the input holding the rejected file, so choosing that
      // same file again would fire no change event and look like a dead
      // control. Clear it on the way out, and disarm: no state change means the
      // restore effect never runs, so the arm would otherwise sit there and be
      // spent on some later, unrelated swap.
      if (!acceptVideoFile(e.target.files[0])) {
        restoreFocusRef.current = false;
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    }
  };

  // Clearing the React state is not enough: the <input type="file"> keeps its
  // own value, and picking the SAME file again then fires no change event at
  // all, so the PM taps the picker, chooses their video and nothing happens.
  // This used to be reachable only by tapping the clear button; queueing now
  // clears the form on every successful upload, which puts it on the main path
  // (re-uploading the same walkthrough after picking the wrong project).
  // The panel sits under a min-h-[300px] dropzone, so on a phone a PM who had
  // scrolled before tapping can get no visible change when the picker returns,
  // which reads as a dead control on the only path a walkthrough enters the
  // product. Focus is deliberately NOT moved: the refusal path disarms the
  // focus restore so the chooser keeps it, and role="alert" already speaks.
  // Keyed on the nonce so a second refusal scrolls again.
  useEffect(() => {
    if (!refusedForSize) return;
    refusalPanelRef.current?.scrollIntoView({ block: "nearest" });
  }, [refusedForSize]);

  /**
   * The jobsite, tagged with whoever chose it.
   *
   * Read from the module rather than the render, the same way the video's own
   * tag is: a pick can land after a probe has confirmed somebody new and
   * before the render that reports them.
   */
  const chooseProject = useCallback(
    (next: ProjectSelection | null) => {
      setPickedProject(next);
      setProjectOwner(confirmedTabUser() ?? currentUser?.id ?? null);
    },
    [currentUser?.id],
  );

  const clearSelectedFile = () => {
    // Armed here because Remove File lives inside the chosen-file container
    // and unmounts itself by running this. Focus therefore has nowhere to go.
    restoreFocusRef.current = true;
    setFile(null);
    setSubmissionOwner(null);
    // Shared by Remove File and by the form clear on a successful upload.
    // Without this line a finished report leaves a stale refusal panel beside
    // an empty dropzone, describing a file the PM dealt with minutes ago.
    setRefusedForSize(null);
    setAcceptedRecord(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // After a failure where the whole body was sent, the walkthrough may already
  // be queued. The panel makes resending take two taps for that reason, and
  // this button sits three inches away with the file and project still
  // selected: without this it re-sends in ONE tap and the confirmation guards
  // nothing. Raised by cross-model review against the confirmation itself.
  /**
   * A walkthrough whose body was fully sent with the answer lost, from EITHER
   * the live attempt or one that settled while this page was gone.
   *
   * The returning half is not decoration. On a fresh mount the hook is idle, so
   * the live half is permanently false, and without this the sequence "upload,
   * navigate away, answer lost, come back, pick the video again" reaches an
   * enabled one-tap Generate with nothing on screen, while the same failure
   * without navigating makes the project manager clear an explicit block first.
   * The held key only fences an IDENTICAL resend: a different jobsite, or a
   * re-encoded file, mints a new key and queues a second report at the general
   * contractor.
   */
  const receiptUncertain =
    (upload.state.status === "failed" &&
      upload.state.failure.kind === "receipt-unknown") ||
    detachedReceiptUnknown;

  // A REFUSAL SPENDS THE KEY TOO, and only a refusal the SERVER gave. A
  // transport failure is the one outcome that leaves "did they receive it"
  // open, and that is the whole case the key exists for, so it survives.
  //
  // Without this the 409 recovery is a loop: "Choose Video Again" clears the
  // file, the PM picks the same video for the same jobsite, the signature
  // rebuilds identically, the held key goes out again and earns the same 409,
  // at the cost of the whole upload each time.
  // The single reason the generate button is disabled, or null when it is
  // enabled. Rendered next to the button rather than left implicit: a greyed-out
  // button with no explanation is the most common way a PM gets stuck on a
  // jobsite with no idea what the app wants from them.
  const blockedReason =
    detachedInFlight || foreignInFlight
      ? "A walkthrough is still uploading. Wait for it to finish."
      : // AHEAD OF "add a video", because there IS one and it is the problem.
        // The dropzone still holds the walkthrough the previous person sent,
        // and the two things that were guarding it have
        // just been taken down with their outcome: acceptance is what empties the
        // dropzone, and the resend confirm is what made a doubtful failure cost
        // two taps. Sending from here files a second report of their walkthrough
        // under this account, whose key slot is empty, so the server sees a fresh
        // key and the general contractor gets it twice.
        file && submissionOwner !== null && submissionOwner !== viewer
        ? "Somebody else added this video. Tap Remove File, then choose your own."
        : !file
          ? "Add a video to continue."
          : !project
            ? "Pick a project, or create one, to continue."
            : receiptUncertain
              ? "Check Uploads below first. That walkthrough may already be building."
              : null;

  // The dropzone renders as a real <button> when it is empty and a plain <div>
  // once a file is chosen, rather than as one <div> with an onClick in both
  // states. Three reasons, in order of how badly each one bites:
  //
  //  - A div with onClick is invisible to assistive technology and unreachable
  //    by Tab. This is the only way a walkthrough enters the product, and the
  //    screen offers no other path to the file picker.
  //  - A real button brings Enter, Space, the focus ring and the "button" role
  //    with it. Bolting role="button" onto the div would advertise an
  //    affordance that the keyboard still could not operate, which is worse
  //    than leaving it alone.
  //  - The two states never coexist, so the button never contains the Remove
  //    File button. A button nested inside a button is invalid, and it is what
  //    a single always-interactive container would have produced.
  //
  // The class list is shared so the box does not change shape between the two,
  // and the drag handlers ride on whichever element is current: a drop target
  // does not have to be focusable, because the button is the keyboard path to
  // the same outcome.
  const dropzoneClassName = `border-2 border-dashed flex flex-col items-center justify-center p-8 text-center transition-colors min-h-[300px] ${
    isDragging
      ? "border-primary bg-primary/5"
      : file
        ? "border-primary bg-secondary/30"
        : "border-border bg-card hover:bg-secondary/50"
  }`;

  const dropHandlers = {
    onDragOver: handleDragOver,
    onDragLeave: handleDragLeave,
    onDrop: handleDrop,
  };

  // FOCUS HAS TO BE HANDED ACROSS THE SWAP, and this is the cost of making the
  // dropzone focusable at all. The two states are different ELEMENT TYPES, so
  // React unmounts one and mounts the other rather than patching in place. A
  // keyboard user who activated the button, chose a video and came back from
  // the file dialog was standing on a node that no longer exists, and the
  // browser's fallback for that is `document.body`: measured, not feared.
  // Tabbing from body starts at the top of the page, so the next thing after
  // choosing a video was hunting for the project picker from the header.
  //
  // Nothing was broken before this card, because an unfocusable div had no
  // focus to lose. That is exactly why it has to be handled here rather than
  // filed as pre-existing.
  //
  // Focus is only moved when the swap was CAUSED by a control inside the
  // dropzone, which is the one case where the user's place disappears. A drop
  // does not arm it: dragging a file in from the desktop leaves focus wherever
  // the PM had it, and yanking it to the dropzone would be a worse bug than
  // the one being fixed. The armed flag is cleared as soon as it is read, so a
  // later unrelated re-render cannot replay the move.
  const chosenStateRef = useRef<HTMLDivElement>(null);
  const dropzoneButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  // Dismissing the file dialog changes no state, so the restore effect never
  // runs and the arm the button set would be left standing for some later swap
  // to spend. Attached imperatively because React's types carry `onCancel` for
  // <dialog> only, and this package typechecks its JSX: the prop form is a
  // build error, not a squiggle.
  //
  // `cancel` on a file input is recent enough that older engines never fire it.
  // That degrades safely rather than silently: the browser restores focus to
  // the button on dismiss, so the guard below sees a real activeElement and
  // declines to move anything.
  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const disarm = () => {
      restoreFocusRef.current = false;
    };
    input.addEventListener("cancel", disarm);
    return () => input.removeEventListener("cancel", disarm);
  }, []);

  useEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;

    // The second half of the guard, and NOT redundant with the flag: it is
    // what stops focus being stolen if something else has already claimed it
    // between the click and this effect. Both halves are mutated separately in
    // home-dropzone.test.tsx so neither can hide the other going missing.
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;

    // `preventScroll` because the dropzone sits above the fold on a phone and
    // yanking the viewport is its own bug.
    const target = file ? chosenStateRef.current : dropzoneButtonRef.current;
    target?.focus({ preventScroll: true });
  }, [file]);

  /**
   * Stop, and hand focus on before the control disappears.
   *
   * Pressing Stop unmounts the button that was pressed, and the browser's
   * fallback for that is `document.body`: a keyboard or screen-reader PM ends
   * up at the top of the document, mid page, having just used a control. Same
   * defect the Generate button and the dropzone both already guard against.
   */
  const refreshJobs = useCallback(() => {
    // The person at PRESS time, like every other identity read in this file: a
    // tap can land after a probe has confirmed somebody new and before the
    // render that reports them, and this names the cache entry to refresh.
    void refreshReportJobs(queryClient, confirmedTabUser() ?? viewer);
  }, [queryClient, viewer]);

  /**
   * The recovery for a file the browser could not read.
   *
   * `clearSelectedFile` alone left the failure panel up, with the same button
   * on it, and the PM still had to find and activate the dropzone that had just
   * reappeared. A button whose label is an instruction has to carry it out.
   */
  const chooseAnotherVideo = () => {
    clearSelectedFile();
    resetUpload();
    restoreFocusRef.current = true;
    fileInputRef.current?.click();
  };

  const handleStop = () => {
    upload.stop();
    generateButtonRef.current?.focus({ preventScroll: true });
  };

  const handleGenerate = () => {
    // `currentUser` cannot actually be missing here: `RequireAuth` renders this
    // page only once the probe has answered with a user. It is in the guard
    // because the upload now carries the owner's id, and a silent no-op is a
    // better failure than starting an upload nobody owns.
    if (!file || !project || !currentUser) {
      // NOT A SILENT RETURN, because Retry on the failure panel reaches here
      // without passing the Generate button, and the jobsite is hidden from
      // whoever did not pick it: the person who comes back to their own failure
      // panel after the next person chose a jobsite has a Try again over
      // nothing. `blockedReason` already says what is missing, and it is
      // described by the button, so moving focus there is what makes the press
      // answer at all.
      generateButtonRef.current?.focus();
      return;
    }

    // A walkthrough belonging to somebody else is still going out of this tab.
    // The store holds one record, so starting a second upload here would
    // replace it and the first person's outcome would be dropped on the id
    // fence when it settles. The button is already blocked; Retry on the
    // failure panel and the detached resend reach this handler without
    // passing it.
    if (foreignInFlight) return;

    // Reads `file` and `project` at PRESS time rather than replaying whatever
    // the first attempt captured. The project picker is interactive again the
    // moment an upload fails, so a PM who notices the wrong jobsite, fixes it
    // and taps Try again must get the jobsite they can see. Filing a report
    // against the previous one would be silent and would reach the general
    // contractor.
    setAcceptedRecord(null);

    /**
     * WHO THIS REQUEST WILL BE, asked at press time.
     *
     * FROM THE MODULE, NOT FROM THE RENDER, and `report-editors.tsx` froze the
     * wrong owner in this same window before it read it this way. React Query
     * updates its observer before it notifies React, and `noteSessionConfirmed`
     * runs synchronously from the query cache's own success handler, so between
     * a probe confirming a new person and the re-render that reports them the
     * rendered value is still the previous one, while the request goes out on
     * the newcomer's cookie.
     *
     * The key is read AND written under this one id. Split between the two
     * sources, a press in that window looked in one person's slot and wrote
     * into another's, so a walkthrough the server may already hold went out
     * under a key it had never seen and the general contractor got it twice.
     */
    const actingUser = confirmedTabUser() ?? currentUser.id;

    // Computed at PRESS time from the same `file` and `project` the send uses,
    // so the key can never describe a different submission than the one going
    // out. The project is encoded the way the ROUTE stores it, by id or by the
    // name it will create; `walkthrough-idempotency.ts` carries why that is not
    // run through the picker's name normaliser.
    const minted = keyForSubmission(
      readHeldKey(actingUser),
      submissionSignature({
        file: {
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
        },
        project:
          project.kind === "existing"
            ? { kind: "existing", id: project.id }
            : { kind: "new", name: project.name },
      }),
      mintKey,
    );
    /**
     * FROM THE MODULE, NOT FROM THE RENDER, and `report-editors.tsx` froze the
     * wrong owner in this same window before it read it this way.
     *
     * React Query updates its observer before it notifies React, and
     * `noteSessionConfirmed` runs from the query cache's own success handler,
     * synchronously. So between a probe confirming a new person and the
     * re-render that reports them, `currentUser` is still the PREVIOUS one, and
     * a tap in that window is served by the newcomer's cookie: the walkthrough
     * is filed under them. Captured from the render instead, the key went to
     * one slot while the report went to another account, and every statement
     * about the upload was then addressed to somebody who had already left.
     */
    // THE SAME QUESTION THE BLOCK ASKS, asked against the identity the request
    // will actually carry, and this is the one that has to hold. The block is
    // computed during a render, and a render lags the confirmed session by a
    // macrotask, so a tap inside that window passes it. Retry on the failure
    // panel and the detached resend reach this handler without passing the
    // button at all. Found by review.
    if (submissionOwner !== null && submissionOwner !== actingUser) return;
    // THE JOBSITE'S TWIN, and it is kept even though no sequence reaches it:
    // reaching it needs the confirmed person to have changed since the jobsite
    // was picked but not since the video was, and picking a video renders,
    // which is what takes the jobsite away. The same reasoning as the
    // `currentUser` guard above, and the same answer, because being wrong here
    // files the newcomer's walkthrough against somebody else's jobsite and the
    // general contractor is the one who reads it.
    if (projectOwner !== null && projectOwner !== actingUser) return;
    writeHeldKey(actingUser, minted);

    upload.start(
      {
        video: file,
        // Exactly one of the two, matching the API contract. Sending both, or
        // neither, is a 400.
        ...(project.kind === "existing"
          ? { projectId: project.id }
          : { newProjectName: project.name }),
        idempotencyKey: minted.key,
      },
      // Read once, HERE, and carried on the attempt from now on. A callback
      // that read the signed-in person live could spend one person's key under
      // another's name; `use-walkthrough-upload.ts` states the trap in full.
      {
        userId: actingUser,
        fileName: file.name,
        projectLabel: project.name,
      },
    );
    startedHereRef.current = true;
  };

  return (
    <Layout>
      <div className="container mx-auto px-4 md:px-8 py-8 max-w-5xl space-y-12">
        {/* Upload Section */}
        <section>
          <div className="mb-6 border-l-4 border-primary pl-4">
            <h1 className="text-3xl font-bold tracking-tight uppercase text-balance">
              New Site Inspection
            </h1>
            {/*
              Word for word what `how-to.tsx` leads with, in the same slot with
              the same classes, and `how-to.test.tsx` pins the two equal. Edit
              one and you must edit the other; nothing else would notice the
              product's central instruction being stated two ways.

              Deliberately NOT in the Analysis Protocol box below: that box is
              the right cell of a `md:grid-cols-2` grid, so on a phone it stacks
              under the dropzone and the picker, off the first screen.
            */}
            <p className="mt-2 text-base font-semibold text-foreground text-balance">
              Talk while you film. The report is built from what you say.
            </p>
          </div>

          <Card className="border-2 shadow-none border-primary/20">
            <CardContent className="p-6 md:p-8">
              {/*
                ABOVE THE GRID, so it is the first thing read on a phone.

                A project manager who navigated away and came back is here to
                find out what happened; the answer cannot sit below the
                dropzone, the picker and the protocol box, which is where the
                live failure panel lives and is fifth on a stacked layout. It is
                also a STATEMENT rather than that panel: every control on the
                panel needs the `File` the remount lost, so Try again would do
                nothing when pressed, which is the exact defect this screen has
                already shipped twice.

                FOCUS MOVES TO IT, rather than trusting the live region alone.
                A `role="status"` that is already populated when it mounts is
                announced inconsistently, and `error-panel.tsx` records iOS
                VoiceOver as the case where it is silently missed. iOS Safari is
                most of this fleet, and this statement is one-shot: it reports
                something that happened while the project manager was away and
                it is never shown again. The role stays for the readers it does
                reach; the focus move is what makes it deterministic.

                It does not race this page's other focus owner. `restoreFocusRef`
                fires on a file pick, which is an event, and this fires on mount.
                The in-flight block below gets no focus move, because it
                describes a state that persists and can simply be read.
              */}
              {detachedOutcome && (
                <div
                  data-testid="detached-upload-outcome"
                  role="status"
                  className="mb-6 border-2 border-foreground p-4 space-y-2"
                >
                  <p
                    ref={detachedOutcomeRef}
                    // Focusable only programmatically: a destination for the
                    // focus move, never a stop in the tab order. Same shape as
                    // `error-panel.tsx`.
                    tabIndex={-1}
                    className="text-base font-semibold text-balance"
                  >
                    {detachedOutcome.outcome.kind === "accepted"
                      ? detachedOutcome.outcome.duplicate
                        ? "Already received while you were away."
                        : "Upload received while you were away."
                      : detachedOutcome.outcome.kind === "stopped"
                        ? "That upload was stopped."
                        : detachedOutcome.outcome.kind === "receipt-unknown"
                          ? "That upload may have gone through."
                          : detachedOutcome.outcome.kind === "refused"
                            ? "That upload was not accepted."
                            : "That upload did not finish."}
                  </p>
                  <p className="text-base text-balance">
                    {detachedOutcome.outcome.kind === "accepted"
                      ? // The HEADLINE above is constant and stays so: focus
                        // moves to it on mount and it must not flicker, and
                        // "upload received" is true whatever the report did
                        // afterwards. This line is the one that has to keep up.
                        acceptedState === "succeeded"
                        ? "The report is done. It is in Recent Inspections below."
                        : acceptedState === "failed"
                          ? acceptedFailedRowListed
                            ? "The report failed. The row under Uploads below says what happened and what to do next."
                            : withRecovery(
                                "The report failed, so nothing was made.",
                                failureRecovery,
                              )
                          : detachedOutcome.outcome.duplicate
                            ? "The same walkthrough, so there is no second report."
                            : "The report is building. See Uploads below."
                      : detachedOutcome.outcome.kind === "receipt-unknown"
                        ? // NEVER "was not sent" for this one. The whole body
                          // reached the server and only the answer was lost, so
                          // a report may already exist; telling the PM to send
                          // it again is how the general contractor gets two.
                          "The whole video was sent but the app did not hear back. Check Uploads below before sending it again."
                        : detachedOutcome.outcome.kind === "refused"
                          ? // The server ANSWERED. Sending the same video again
                            // earns the same answer after another full transfer,
                            // which is why the live panel withholds Try again on
                            // a 409. Saying "was not sent" here would be false
                            // as well as expensive.
                            "The server did not accept it. Sending the same video to the same jobsite again will be refused the same way."
                          : "Your walkthrough was not sent. Choose the video again to send it."}
                  </p>
                </div>
              )}
              {(detachedInFlight || foreignInFlight) && (
                <div
                  data-testid="detached-upload-in-flight"
                  role="status"
                  className="mb-6 border-2 border-foreground p-4 space-y-2"
                >
                  <p className="text-base font-semibold text-balance">
                    A walkthrough is still uploading.
                  </p>
                  <p className="text-base text-balance">
                    Leave this page open or move around the app, either is fine.
                    Do not close the tab.
                  </p>
                </div>
              )}
              <div className="grid md:grid-cols-2 gap-8">
                {/*
                  The left column is a wrapper rather than the dropzone
                  itself, so the size refusal can sit under the control it
                  refused for. On a phone, where everything stacks, that puts
                  it directly below the thing the PM just tapped. On a desktop
                  it lands in row 2 column 1, below the Generate button in the
                  right column, which is backwards; that is accepted, because
                  this is a tool people use on a phone at a jobsite.
                */}
                <div className="flex flex-col gap-4">
                  {/* Left: Dropzone */}
                  {/*
                  The file input is a sibling of both dropzone states rather
                  than a child. Inside the empty state it would be an input
                  nested in a button, which is invalid; keeping it outside means
                  one input serves both states and the ref never changes.
                */}
                  {/*
                  `accept` carries the explicit extensions as well as the
                  wildcard, and that is load-bearing rather than belt and
                  braces. The attribute does not ENFORCE anything, which the
                  comment on acceptVideoFile already says, but on Android it
                  HIDES: the picker filters by the OS's own type determination,
                  and that determination failing is the entire reason this file
                  gained an extension fallback. With `video/*` alone a PM whose
                  .mov carries no label cannot select it in the first place, so
                  relaxing the two gates would change nothing for them. Dropping
                  a file is desktop only; the picker is the path on a phone.
                */}
                  <input
                    type="file"
                    ref={fileInputRef}
                    onChange={handleFileSelect}
                    accept={VIDEO_ACCEPT_ATTRIBUTE}
                    className="hidden"
                  />

                  {file ? (
                    <div
                      ref={chosenStateRef}
                      // Programmatically focusable but not a tab stop: it is a
                      // landing place for focus that would otherwise be lost, not
                      // a control, so it must not add a stop to the tab order.
                      tabIndex={-1}
                      className={`${dropzoneClassName} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`}
                      data-dropzone="chosen"
                      {...dropHandlers}
                    >
                      <div className="flex flex-col items-center space-y-4 w-full">
                        <div className="w-16 h-16 bg-primary text-primary-foreground flex items-center justify-center">
                          <Video className="w-8 h-8" />
                        </div>
                        <div className="space-y-1 w-full px-4">
                          {/*
                            The name and the size are the leak, not the file.
                            It stays attached so its owner still has a working
                            Retry and so nothing here aborts a transfer that is
                            still running; what the next person gets is the one
                            fact they need, which is that the dropzone is not
                            empty and what is in it is not theirs. The block
                            beside Generate says what to do about it.
                          */}
                          {foreignFile ? (
                            <p
                              data-testid="foreign-video"
                              className="font-bold text-sm"
                            >
                              A video somebody else added.
                            </p>
                          ) : (
                            <>
                              <p
                                className="font-bold truncate text-sm"
                                title={file.name}
                              >
                                {file.name}
                              </p>
                              <p className="text-xs font-mono text-muted-foreground">
                                {(file.size / (1024 * 1024)).toFixed(2)} MB
                              </p>
                            </>
                          )}
                        </div>
                        {/*
                          NOT RENDERED during an upload, rather than rendered
                          switched off. It carried `disabled` before, which is
                          the focus-to-body defect the Generate button below
                          documents at length. Explaining a dead button was the
                          other candidate and is worse: the reason would be a
                          restriction that "Stop upload" lifts, three lines
                          away, which reads as an apology rather than an
                          affordance. Two 44px controls side by side, one
                          keeping the video and one discarding it, is the thing
                          this avoids.
                        */}
                        {!isUploading && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={clearSelectedFile}
                            className="font-mono text-xs uppercase"
                          >
                            <X className="w-3 h-3 mr-2" /> Remove File
                          </Button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <button
                      ref={dropzoneButtonRef}
                      type="button"
                      onClick={() => {
                        // Armed here rather than on drop: activating this button
                        // is what unmounts it, so this is the path where focus
                        // has nowhere to land when the picker returns.
                        restoreFocusRef.current = true;
                        fileInputRef.current?.click();
                      }}
                      className={`${dropzoneClassName} cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`}
                      data-dropzone="empty"
                      {...dropHandlers}
                    >
                      {/*
                      Spans, not divs and paragraphs. A button's content model
                      is phrasing content only, and flow content inside one is
                      invalid HTML. Browsers render it anyway, so the cost is
                      not visible, which is exactly why it survives review. The
                      display utilities make these render identically to the
                      block elements they replace.
                    */}
                      <span className="flex flex-col items-center space-y-4">
                        <span className="w-16 h-16 bg-secondary text-secondary-foreground flex items-center justify-center">
                          <UploadCloud className="w-8 h-8" />
                        </span>
                        <span className="block">
                          {/*
                          "Choose", not "Click". This is a phone-first tool, the
                          control is now reachable by keyboard as well, and the
                          visible text is the button's accessible name, so it
                          has to describe every way in rather than one of them.
                        */}
                          <span className="block font-bold text-lg">
                            Choose or drag a video here
                          </span>
                          {/*
                          The size derives from the constant the API enforces,
                          so the hint cannot outlive the ceiling. The two
                          container names stay hand-written: more are accepted,
                          and listing them all does not fit a phone, while
                          listing none is what the rejection toast does. A hint,
                          not the accepted set.

                          The How To page quotes this whole string, so the
                          template form is registered in that file's
                          RENDERED_FROM_TEMPLATE map. Reword here without
                          rewording there and it goes red.
                        */}
                          <span className="block text-sm font-mono text-muted-foreground mt-2">
                            {`MP4, MOV up to ${MAX_WALKTHROUGH_LABEL}`}
                          </span>
                        </span>
                      </span>
                    </button>
                  )}

                  {refusedForSize && !foreignRefusal && (
                    <div
                      // Keyed on the nonce so choosing the SAME oversized file
                      // twice remounts this and is announced again. Identical
                      // state would otherwise re-render to nothing and the
                      // second tap would look like a dead control.
                      key={refusedForSize.nonce}
                      ref={refusalPanelRef}
                      // `alert`, not a polite region: the PM has just tapped and
                      // is waiting for a verdict, and this one has to interrupt
                      // rather than queue.
                      role="alert"
                      data-testid="oversized-refusal"
                      className="border-2 border-destructive bg-destructive/10 p-4 flex items-start gap-3"
                    >
                      <AlertTriangle
                        className="w-5 h-5 mt-0.5 shrink-0 text-destructive"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 space-y-1">
                        {/*
                          The verdict and the filename are separate lines, and
                          that is the fix for a real defect rather than layout
                          taste. With both in one truncated line, a long
                          filename cuts off "is too large to upload" and the
                          `title` recovers only the name, so the PM is left
                          with a red box naming their file and not saying what
                          is wrong with it. The verdict cannot be truncated;
                          the name can.
                        */}
                        {/*
                          text-base, not text-sm, for the two lines that are
                          instructions. This is read outdoors in daylight, and
                          the copy deciding whether a walkthrough gets uploaded
                          should not be smaller than the copy explaining the
                          product two elements up. The filename and the size
                          stay small: they are reference, not instruction.
                        */}
                        <p className="font-bold text-base">
                          This video is too large to upload
                        </p>
                        <p
                          className="text-sm font-mono truncate"
                          title={refusedForSize.name}
                        >
                          {refusedForSize.name}
                        </p>
                        {/*
                        Two numbers, because one is not actionable. The ceiling
                        alone is the same sentence for a file 10 seconds too
                        long and one that is hopeless, and iOS Photos shows no
                        file size anywhere, so without the second number the
                        PM trims blind and re-picks until it works.

                        The separator is written HERE. The shared constant
                        carries no trailing period precisely so that this line
                        supplies it once.
                      */}
                        <p className="text-sm">
                          {OVERSIZED_WALKTHROUGH_MESSAGE}. This one is{" "}
                          {ceilMibLabel(refusedForSize.bytes)}.
                        </p>
                        {/*
                        The second sentence is not a nicety. Both this screen
                        and the How To page lead with "the report is built from
                        what you say", so trimming the tail deletes spoken
                        findings, and the report comes back short but looking
                        complete, which is the one failure the general
                        contractor cannot see. Recommending a trim without
                        saying that would be recommending data loss in the
                        product's own voice.
                      */}
                        <p
                          // Its own hook, because the browser gate measures the
                          // contrast of THIS sentence. Selecting it by position
                          // would silently move that measurement to a different
                          // line the day a fifth one is added, and still report
                          // a pass.
                          data-testid="oversized-refusal-recovery"
                          className="text-base"
                        >
                          Trim it in your camera roll and choose it again.
                          Whatever you trim is not in the report.
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {/* Right: Form */}
                <div className="flex flex-col justify-between">
                  <div className="space-y-6">
                    <ProjectPicker
                      // KEYED ON THE PERSON, which is what clears the half of
                      // this control the value cannot reach. In create mode the
                      // picker paints its own draft rather than the value it is
                      // given, so deriving the selection away from a newcomer
                      // left the jobsite name the previous person typed sitting
                      // in a field in front of them.
                      key={String(viewer)}
                      value={project}
                      onChange={chooseProject}
                      disabled={isUploading}
                    />

                    {/*
                      Hidden while an upload runs. It explains what the product
                      will do later; the upload's own state is what matters now,
                      and on a phone this box is pure height between the file
                      and the button. Operational status outranks product
                      explanation.
                    */}
                    <div
                      className="bg-secondary/50 p-4 border border-border"
                      hidden={isUploading}
                    >
                      <h4 className="font-bold uppercase text-xs tracking-wider mb-2 flex items-center gap-2">
                        <Activity className="w-3 h-3" /> Analysis Protocol
                      </h4>
                      <ul className="text-xs font-mono text-muted-foreground space-y-2">
                        <li>1. Visual extraction & frame sampling</li>
                        <li>2. AI equipment readiness detection</li>
                        <li>3. Trade issue classification</li>
                        <li>4. General Contractor action item generation</li>
                      </ul>
                    </div>
                  </div>

                  <div className="mt-8">
                    <Button
                      ref={generateButtonRef}
                      className={cn(
                        "w-full h-14 text-base font-bold tracking-widest uppercase rounded-none",
                        (blockedReason !== null || isUploading) &&
                          "pointer-events-none",
                        // Restores what `disabled:opacity-50` used to paint,
                        // for the blocked case only. The busy case keeps full
                        // contrast on purpose: the spinner and "Analyzing Site
                        // Data" carry that signal, and dimming is invisible on
                        // a sunlit jobsite phone.
                        blockedReason !== null && !isUploading && "opacity-50",
                      )}
                      onClick={() => {
                        // The guard that replaces `disabled`.
                        // pointer-events-none stops a second tap, but a
                        // keyboard Enter reaches this handler regardless.
                        if (blockedReason !== null || isUploading) {
                          return;
                        }
                        handleGenerate();
                      }}
                      // THE LONGEST WAIT IN THE PRODUCT, and therefore the most
                      // damaging place to carry `disabled`. A disabled element
                      // cannot hold focus, so the tap that starts a report used
                      // to hand focus back to <body> for the whole upload and
                      // Gemini analysis, which on jobsite cellular is minutes,
                      // not seconds. A PM on a phone or a screen reader spent
                      // all of it at the top of the document.
                      //
                      // This one was missed by the first pass of the sweep,
                      // which scanned `report-editors.tsx` alone. The scan in
                      // in-flight-focus.test.tsx now walks every component, for
                      // exactly that reason.
                      aria-disabled={blockedReason !== null || isUploading}
                      // Only the in-flight half is "busy". A Generate that is
                      // switched off because no video is attached is not
                      // working on anything.
                      aria-busy={isUploading}
                      aria-describedby={
                        blockedReason ? "generate-blocked-reason" : undefined
                      }
                    >
                      {isUploading ? (
                        <>
                          {/* motion-reduce and aria-hidden to match every other
                              spinner in this product. This one predates the
                              rule and was the only one without them: it spun
                              for a PM who asked the operating system to stop
                              animations, and it was announced as an image with
                              no name beside a label that already says what is
                              happening. */}
                          <Loader2
                            className="mr-2 h-5 w-5 animate-spin motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                          {/* A real ellipsis, matching Saving…, Checking… and
                              Adding… in the editors. */}
                          {upload.state.status === "finishing"
                            ? "Finishing…"
                            : "Uploading…"}
                        </>
                      ) : (
                        <>
                          Generate Report{" "}
                          <ArrowRight
                            className="ml-2 h-5 w-5"
                            aria-hidden="true"
                          />
                        </>
                      )}
                    </Button>
                    {blockedReason && !isUploading && (
                      <p
                        id="generate-blocked-reason"
                        className="text-center text-xs font-mono text-muted-foreground mt-3"
                      >
                        {blockedReason}
                      </p>
                    )}
                    {/*
                      THE WAY THROUGH THE RESEND WARNING, and without it the
                      warning is a dead end rather than friction.

                      A walkthrough whose answer was lost blocks Generate,
                      which is right: a report may already exist. On the LIVE
                      path the failure panel carries a two-tap confirm that
                      calls the same handler directly, so the project manager
                      can still decide to send. After a navigation there is no
                      panel, because the video the panel's controls need is
                      gone with the remount, so this half had no exit at all: a
                      red team found the PM could not send that walkthrough or
                      any other for the life of the mount, and the only escape
                      they would find is navigating away, which drops the
                      warning and hands them a one-tap Generate. The dead end
                      and the hole were the same bug.

                      Two taps, same words and same shape as the panel's, and
                      it bypasses `blockedReason` the way `onRetry` does.
                    */}
                    {detachedReceiptUnknown &&
                      // ONLY WHEN NO PANEL IS CARRYING IT. The doubt now lives
                      // in the store so it survives the navigation, which means
                      // it is also set while the failure panel that started it
                      // is still on screen. That panel already offers the same
                      // two taps, and rendering both puts two controls for one
                      // decision in front of the PM.
                      upload.state.status !== "failed" &&
                      !isUploading &&
                      file &&
                      project && (
                        <div className="mt-3 space-y-2">
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => {
                              if (!confirmingDetachedResend) {
                                setConfirmingDetachedResend(true);
                                return;
                              }
                              // DISARMED AS IT FIRES. This control is inline
                              // rather than inside a panel that unmounts on
                              // dispatch, so nothing else re-arms it: a resend
                              // the server then refuses re-renders the button
                              // already reading "Yes, Send It Again", and that
                              // same refusal has just spent the key fencing the
                              // first attempt. One tap would then queue the
                              // second report this control exists to prevent.
                              setConfirmingDetachedResend(false);
                              handleGenerate();
                            }}
                            aria-describedby="detached-resend-note"
                            className="w-full rounded-none font-mono text-xs uppercase"
                            data-testid="detached-resend"
                          >
                            {confirmingDetachedResend
                              ? "Yes, Send It Again"
                              : "Send It Again"}
                          </Button>
                          <p id="detached-resend-note" className="text-sm">
                            {confirmingDetachedResend
                              ? "Sends the whole video again from the beginning. If the first one did reach the server, this makes a second report."
                              : "Check Uploads below first. That walkthrough may already be building."}
                          </p>
                        </div>
                      )}
                    {/*
                      THE UPLOAD STATE LIVES HERE, directly under the control
                      that starts it, and that placement was reversed during
                      review. It was going to sit on the chosen-file card, which
                      reads better on a desktop and is wrong on a phone: the
                      columns stack left then right, so the file card is at the
                      top of the page and this button is at the bottom. A PM who
                      taps Generate is looking at the bottom, and a percentage
                      painted 400px above the fold reproduces the exact defect
                      this card exists to remove.

                      Text is 16px foreground and does not pulse. The old helper
                      line was 12px, muted, monospaced and animated, which made
                      the most important status on the screen the least readable
                      thing on it in daylight.
                    */}
                    {/*
                      Announced separately and sparingly. This block holds the
                      percentage, which changes up to a hundred times, so it
                      must NOT be a live region: inside one a screen reader
                      reads every change, and a project manager who uses
                      VoiceOver would get a hundred interruptions over a four
                      minute upload. The progressbar exposes aria-valuenow for
                      anyone who asks; the region below announces only the four
                      quarter marks and the phase changes.
                    */}
                    <p aria-live="polite" className="sr-only">
                      {settleAnnouncement ?? upload.announcement}
                    </p>
                    <div data-testid="upload-status" className="mt-4 space-y-2">
                      {uploadIsTheirs && upload.state.status === "starting" && (
                        <p className="text-base font-semibold">
                          Starting the upload…
                        </p>
                      )}

                      {uploadIsTheirs &&
                        upload.state.status === "sending" &&
                        (upload.state.percent === null ? (
                          /*
                            No bar at all when the total is unknown, rather than
                            a bar that cannot move. The vendored Progress with
                            no value paints translateX(-100%): present, empty
                            and motionless, which is the frozen-spinner failure
                            this card is fixing, with a box drawn round it.
                          */
                          <p className="text-base font-semibold">
                            Uploading… percentage unavailable.
                          </p>
                        ) : (
                          <>
                            <p className="text-base font-semibold tabular-nums">
                              Uploading… {upload.state.percent}%
                            </p>
                            <Progress
                              value={upload.state.percent}
                              aria-label="Upload progress"
                              /*
                                Square and thick, overriding the vendored
                                rounded-full h-2. Eight translucent pixels is
                                close to invisible on a phone in sunlight, and a
                                bar nobody can see reads as no bar rather than
                                as 0%. The border is what separates the empty
                                track from the card behind it.
                              */
                              className="h-4 rounded-none border-2 border-foreground bg-background [&>div]:bg-primary"
                            />
                          </>
                        ))}

                      {uploadIsTheirs &&
                        upload.state.status === "finishing" && (
                          /*
                          100% is not done. The last byte leaving the phone is
                          not the server having stored it, created the job and
                          answered, which on a 300MB walkthrough is real
                          seconds. A bar parked at 100% reads as frozen, so the
                          label stops being a percentage and says who is working
                          now. The stop control is gone here on purpose: once
                          the body is sent, nothing on this device can cancel
                          receipt, and a control that cannot do what it says is
                          worse than no control.
                        */
                          <p className="text-base font-semibold">
                            {upload.state.stopRefused
                              ? /*
                                SAYS WHAT HAPPENS NEXT, not just that the tap
                                did nothing. This is the only way a PM reaches
                                this state on purpose, and from here the picker,
                                the protocol box and the project picker are all
                                locked, Stop is gone and Generate is disabled.
                                Told only that they cannot stop, they are
                                looking at a frozen screen.

                                It says the video WAS SENT, never that the
                                server has it: the answer has not arrived and
                                can still be a refusal.
                              */
                                "Too late to stop. The whole video was sent, so this finishes on its own."
                              : "Upload sent. Confirming receipt…"}
                          </p>
                        )}

                      {/*
                        CLAIMED ONLY WHEN A SENTINEL IS ACTUALLY HELD, and the
                        flag is derived from the lock rather than from having
                        asked for one. Several browsers have no wake lock, the
                        request is refused on a low battery, and the system
                        takes it back on every page hide. A line promising the
                        screen will stay on while it will not is worse than no
                        line.

                        Quieter than the status above it on purpose: muted and
                        text-sm against the 16px foreground percentage. This is
                        reassurance, and the percentage is the status. It is
                        also deliberately kept out of `upload.announcement`,
                        because the announcement budget is four quarter marks
                        plus the phase changes and this is not worth one.
                      */}
                      {isUploading && wakeLockHeld && (
                        <p
                          data-testid="wake-lock-claim"
                          className="text-sm text-muted-foreground"
                        >
                          Your screen will stay on while this uploads.
                        </p>
                      )}

                      {(upload.state.status === "starting" ||
                        upload.state.status === "sending") && (
                        <Button
                          type="button"
                          variant="outline"
                          onClick={handleStop}
                          className="w-full rounded-none font-mono text-xs uppercase"
                        >
                          Stop upload
                        </Button>
                      )}

                      {upload.state.status === "stopped" && (
                        /*
                          Cancelling used to show nothing, on the reasoning that
                          the PM knows what they did. That is missing feedback,
                          not restraint: on a bad link a screen that simply
                          stops moving cannot be told apart from one that froze,
                          which is the ambiguity this whole card removes.
                        */
                        <p
                          data-testid="upload-stopped"
                          className="text-base font-semibold"
                        >
                          Upload stopped. The video is still attached.
                        </p>
                      )}

                      {/*
                        THREE OUTCOMES, NOT ONE, and the distinction is the
                        only thing the project manager ever sees of this fence.

                        A replay is rendered with the weight of the panel it
                        replaces, not as a quiet line under where the alarm
                        used to be. It IS the resolution of that alarm: the PM
                        was just told twice, in bold, that a second report might
                        reach the contractor. On a 390px screen a red panel
                        vanishing and a small sentence appearing elsewhere reads
                        as the screen resetting, not as "you are fine".

                        And a replay must never say "building" about a job that
                        finished: `JobStatusPanel` drops succeeded jobs and
                        renders nothing when its list is empty, so pointing
                        there sends the PM to look at a blank space for a report
                        that has been in Recent Inspections all along. A replay
                        minutes after the original is the LIKELIEST case, which
                        makes the finished job the likeliest thing to describe
                        wrongly.
                      */}
                      {lastAccepted &&
                        (lastAccepted.duplicate ? (
                          <div
                            data-testid="upload-duplicate"
                            className="border-2 border-foreground p-4 space-y-1"
                          >
                            {/*
                              NO role="status" here, deliberately. This screen
                              already has one live region, above, and the hook
                              announces the same outcome into it. Two polite
                              regions describing one event read the sentence
                              twice to a PM using VoiceOver.
                            */}
                            <p className="font-bold text-base text-balance">
                              Already received.
                            </p>
                            <p className="text-base text-pretty">
                              {/*
                                NAMES NO CONTROL, and that is the second
                                correction this sentence has taken. It first
                                said "use Try again" while the panel labelled
                                the control something else, then named the
                                control and pointed at one that is often
                                absent: Uploads drops failed rows after 24
                                hours, a row whose video the retention purge
                                reclaimed renders without a retry, and a
                                walkthrough the analysis provider refused now
                                renders without one too. A weekend between the
                                two attempts is ordinary on a jobsite. Naming
                                the exit from here cannot be right, because
                                this screen is told only that the earlier job
                                failed and never why: the 202 replay answers
                                the job's id and status and nothing else. THE
                                ROW KNOWS. It carries the failure sentence the
                                server wrote and, when a retry could work, the
                                control to press, so this sentence sends the PM
                                to the one place that is accurate per row.
                              */}
                              {acceptedState === "succeeded"
                                ? "That walkthrough is already done. The report is in Recent Inspections below."
                                : acceptedState === "failed"
                                  ? acceptedFailedRowListed
                                    ? "The earlier attempt failed. The row under Uploads below says what happened and what to do next."
                                    : // Remembered or answered by id, either of
                                      // which outlives the row, so this
                                      // sentence names no row.
                                      withRecovery(
                                        "The earlier attempt failed, so no report was made.",
                                        failureRecovery,
                                      )
                                  : "This is the same walkthrough, so there is no second report. It is building, see Uploads below."}
                            </p>
                          </div>
                        ) : (
                          /*
                            HANDED OVER, rather than reworded, once the job it
                            names has failed AND a row is there to take it: the
                            row carries the server's own sentence and the
                            control to press, so a second statement here would
                            only repeat it. With no row the handover has nobody
                            to hand to, and silence there is the upload screen
                            saying nothing at all about a walkthrough it took.
                          */
                          (acceptedState !== "failed" ||
                            !acceptedFailedRowListed) && (
                            <p
                              data-testid="upload-accepted"
                              className="text-base font-semibold text-balance"
                            >
                              {acceptedState === "failed"
                                ? // Only reached when no row will say it: the
                                  // failure aged out of the list, or the PM
                                  // dismissed it, or it came back by id alone.
                                  // Removing the sentence there leaves them
                                  // looking at the upload prompt, which reads
                                  // as the walkthrough never having been sent.
                                  withRecovery(
                                    "The report failed, so nothing was made.",
                                    failureRecovery,
                                  )
                                : acceptedState === "succeeded"
                                  ? // Uploads has already dropped this job, so
                                    // pointing there would be pointing at blank
                                    // space. Recent Inspections is where the
                                    // report actually is, and it has just been
                                    // refetched.
                                    "Your report is ready. It is in Recent Inspections below."
                                  : "Upload received. The report is building, see Uploads below."}
                            </p>
                          )
                        ))}
                    </div>

                    {upload.state.status === "failed" && (
                      <UploadFailurePanel
                        failure={upload.state.failure}
                        uncertain={receiptUncertain}
                        projectLabel={project ? project.name : null}
                        onRetry={handleGenerate}
                        onRemove={chooseAnotherVideo}
                        onCheckJobs={refreshJobs}
                      />
                    )}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </section>

        {/* Between the upload form and the history, because that is the reading
            order of the question a returning PM has: what happened to the one I
            sent? It renders nothing at all when there is nothing in flight. */}
        <JobStatusPanel />

        {/* History Section */}
        <section>
          {/* Wraps rather than sharing a row unconditionally: at 390px the
              heading and the Manage control do not fit side by side, and the
              control is the one that gives way. */}
          <div className="mb-6 border-b-2 border-primary pb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-bold tracking-tight uppercase">
              Recent Inspections
            </h2>
            {/* Here rather than beside the project picker. The picker is inside
                the upload card, which is one column on a phone, so a control
                next to it would sit between the jobsite a PM just chose and the
                Generate button. This is below that card, next to the filter bar
                that already renders the same names. */}
            <ManageProjectsSection
              // `filters` is derived from the URL on every render, so spreading
              // it is reading the current value rather than a stale closure.
              // setFilters takes a whole ReportFilters, not an updater.
              onShowProject={(projectId) =>
                setFilters({ ...filters, projectId })
              }
            />
          </div>

          <div className="mb-6">
            <ReportFiltersBar
              filters={filters}
              onChange={setFilters}
              onClear={clearFilters}
              resetSignal={filterResetSignal}
              matchCount={reports.length}
              totalCount={stats?.total_reports}
              isLoading={isLoadingReports}
              isError={isReportsError}
              isStale={isRowsStale}
            />
          </div>

          <ReportList
            reports={reports}
            isLoading={isLoadingReports}
            isError={isReportsError}
            isRefetching={isRowsStale}
            // The reports query's own in-flight flag, NOT a local one set
            // around a Promise.allSettled of the three refetches. That version
            // could strand: React Query PAUSES an observer refetch while the
            // browser reports itself offline, and a paused fetch never settles,
            // so the promise never resolved, the flag never cleared, and the
            // one recovery control on this screen sat disabled reading
            // "Retrying…" while nothing was being retried. Which is the dead
            // button defect this card removes, reintroduced by its own busy
            // state. Reading the query means a paused fetch shows "Try again",
            // which is the truth. Found by the performance specialist.
            //
            // NOT `isRowsStale`, which answers "are the rows on screen stale":
            // a different question, true at different times, and false here
            // because the failure panel has no rows.
            isRetrying={isFetchingReports}
            filtersActive={hasActiveFilters(filters)}
            onRetry={retryEverything}
            onClearFilters={clearFilters}
          />
        </section>
      </div>
    </Layout>
  );
}
