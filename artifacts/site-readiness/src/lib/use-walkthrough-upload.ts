import { useCallback, useRef, useState } from "react";
import { useMutation, type UseMutationOptions } from "@tanstack/react-query";
import { ApiError, type ReportJobAccepted } from "@workspace/api-client-react";
import {
  uploadWalkthrough,
  percentOf,
  UploadFileUnavailableError,
  UploadTransportError,
  type WalkthroughUploadInput,
} from "./upload-walkthrough";
import { reportUploadOutcome, type UploadOutcome } from "./observability";
import {
  clearHeldKeyIfMatches,
  keySurvivesFailure,
} from "./walkthrough-idempotency";
import {
  beginUpload,
  clearReceiptDoubt,
  nextUploadId,
  settleUpload,
  type SettledOutcome,
} from "./upload-activity";
import { confirmedTabUser } from "./auth";

/**
 * The upload's whole state machine, out of `home.tsx` on purpose.
 *
 * That component is already 900 lines and renders the picker, the dropzone, the
 * protocol box and several queries. Nine states, an abort controller, an
 * attempt token, a raw byte ref and a throttled percentage scattered through it
 * as loose `useState` calls is how the interactions between them stop being
 * reviewable. Here they are one object with one set of transitions, and the
 * states can be driven in a test without mounting the page.
 */

export type UploadFailure =
  /** Bytes were still unsent, so no job can exist. Retrying is provably safe. */
  | { kind: "incomplete"; percent: number | null }
  /**
   * The body was fully sent and the answer was lost. A job may exist, and
   * nothing in the app can delete a queued one, so this can never be presented
   * as safe.
   */
  | { kind: "receipt-unknown" }
  /** The server answered and refused, with its own sentence. */
  | { kind: "refused"; message: string }
  /**
   * This walkthrough was already sent, to a DIFFERENT jobsite than the one now
   * selected.
   *
   * Its own kind rather than a `refused` with a different sentence, because the
   * two need opposite controls. `refused` offers Try again, and trying again
   * here re-sends the whole body to earn the same refusal: the request is
   * identical, so the answer is. The only thing that resolves it is choosing
   * the video again, which mints a new key.
   */
  | { kind: "jobsite-conflict"; message: string }
  /** The session is gone. Retrying the same 300MB earns another 401. */
  | { kind: "unauthorized" }
  /** The browser could not read the file, or the request could not start. */
  | { kind: "file-unavailable" };

export type UploadState =
  | { status: "idle" }
  /** Sent, but the transport has reported nothing yet. */
  | { status: "starting" }
  | { status: "sending"; percent: number | null; totalBytes: number | null }
  /**
   * Every byte is gone; the server has not answered.
   *
   * `stopRefused` marks the one way a project manager reaches this state
   * deliberately: pressing Stop after the last byte left. The screen has to say
   * something different there, because a control was pressed and nothing it
   * promised happened.
   */
  | { status: "finishing"; stopRefused: boolean }
  | { status: "stopped" }
  | { status: "failed"; failure: UploadFailure };

/** One object, so a fenced render does not hand out a new one every time. */
const IDLE: UploadState = { status: "idle" };

const GENERIC_REFUSAL = "The upload could not be queued.";

/**
 * Exported so a test can read it, the way `login.tsx` exports its own.
 *
 * `networkMode: "always"` is the load bearing part and NO component test can
 * observe it, because jsdom reports `navigator.onLine` as true for ever. Under
 * the default `"online"` React Query PAUSES a mutation while the browser
 * believes itself offline: the screen shows an upload in progress, no XHR
 * exists, so Stop aborts a controller nothing is listening to, and reconnecting
 * fires the upload later, on its own. On a jobsite that is the normal case, not
 * the edge one.
 */
export const walkthroughUploadMutationOptions: Pick<
  UseMutationOptions,
  "networkMode" | "retry"
> = {
  networkMode: "always",
  // A 300MB body is not something to send again on the client's behalf without
  // being asked. Retrying is a control on the screen, deliberately.
  retry: false,
};

function classify(error: unknown, bodyFullySent: boolean): UploadFailure {
  if (error instanceof UploadFileUnavailableError) {
    return { kind: "file-unavailable" };
  }
  if (error instanceof ApiError) {
    if (error.status === 401) return { kind: "unauthorized" };
    const data = error.data as { error?: string } | string | null;
    const message =
      data && typeof data === "object" && typeof data.error === "string"
        ? data.error
        : GENERIC_REFUSAL;
    // 409 is the one refusal from this route that repeating cannot fix, so it
    // is separated here rather than at the panel: the panel picks controls off
    // the kind, and giving this one Try again would loop a 500MB transfer.
    if (error.status === 409) return { kind: "jobsite-conflict", message };
    return { kind: "refused", message };
  }
  if (error instanceof UploadTransportError) {
    return error.bodyFullySent
      ? { kind: "receipt-unknown" }
      : {
          kind: "incomplete",
          percent: percentOf(error.bytesSent, error.bytesTotal),
        };
  }
  // FAILS CLOSED. An error shape nothing recognised, after a body that was
  // fully sent, is exactly the case that may have created a job. Only a known
  // incomplete transfer is ever called safe.
  return bodyFullySent
    ? { kind: "receipt-unknown" }
    : { kind: "incomplete", percent: null };
}

/**
 * How a failure reads to somebody who was not watching the screen.
 *
 * THREE OUTCOMES, NOT TWO, and each collapse below is deliberate while each
 * split is load bearing.
 *
 * `receipt-unknown` splits because the body was fully sent and a report may
 * already exist: calling that "not sent" invites a second transfer and a second
 * report at the general contractor.
 *
 * A refusal splits because the server ANSWERED. Repeating the request earns the
 * same answer after another full transfer, which is the reason `classify`
 * separates the 409 for the live panel, and `keySurvivesFailure` has already
 * spent the key, so a resend mints a fresh one and can queue a real duplicate.
 *
 * Everything else collapses, because none of it reached the server intact and
 * sending it again is the right advice.
 */
export function detachedOutcomeFor(failure: UploadFailure): SettledOutcome {
  if (failure.kind === "receipt-unknown") return { kind: "receipt-unknown" };
  if (failure.kind === "refused" || failure.kind === "jobsite-conflict") {
    return { kind: "refused" };
  }
  return { kind: "failed" };
}

/**
 * Which announcement band a percentage falls in, or null when there is nothing
 * to announce.
 *
 * QUARTERS, not every percent and not every tenth. A screen reader inside a
 * live region reads every change, so the percentage itself must never sit in
 * one: on a long upload that is a hundred interruptions. Ten was the other
 * candidate and is wrong at the short end, because the only upload ever
 * measured end to end took 24 seconds, and ten announcements in 24 seconds is
 * the same problem in a smaller box. Four plus the phase changes is defensible
 * at both ends of the only evidence there is.
 */
export function announcementBand(percent: number | null): number | null {
  if (percent === null) return null;
  const band = Math.floor(percent / 25);
  return band <= 0 ? null : Math.min(band, 4);
}

/**
 * What one attempt measured about itself.
 *
 * MUTABLE, AND OWNED BY THAT ATTEMPT ALONE. It used to be a set of refs on the
 * hook, which is one slot written by whichever attempt ran most recently, so a
 * late callback read the numbers of a different upload: an attempt that failed
 * at 62% followed by one refused instantly would report the first attempt's
 * 6200 bytes for a request that sent nothing. React Query hands the original
 * variables back to `onSuccess` and `onError`, so hanging the numbers there
 * makes every callback read the attempt that actually settled.
 */
export type UploadMetrics = {
  startedAt: number;
  bytesSent: number | null;
  bytesTotal: number | null;
  percent: number | null;
  bodySentMs: number | null;
  bodyFullySent: boolean;
  /**
   * One attempt, one event. React Query treats a THROW from `onSuccess` as a
   * mutation failure and then runs `onError`, so an `onAccepted` that raised
   * would book the same upload as both a success and a failure, which is worse
   * for a counter than either result alone. Raised by cross-model review.
   */
  reported: boolean;
};

type UploadAttempt = {
  input: WalkthroughUploadInput;
  attempt: number;
  metrics: UploadMetrics;
  /**
   * Who started it and what they were sending, CAPTURED HERE rather than read
   * live in a callback.
   *
   * Same rule, and the same reason, as `UploadMetrics` above. `RequireAuth` has
   * no identity boundary, so a session that changes person re-renders the same
   * mounted tree; `useDraftStash` documents that trap at length. A callback
   * reading the current user would spend one person's idempotency key under
   * another's name, and a 401 is exactly the outcome that co-occurs with a
   * phone changing hands.
   */
  owner: UploadOwner;
  /**
   * The store's id for this attempt, allocated at `start()`.
   *
   * Separate from `attempt` above, which is the hook's own UI fence and is a
   * ref initialised to zero per instance. Only a module-scoped id can tell two
   * hook instances' first attempts apart.
   */
  uploadId: number;
};

/**
 * Who the answer belongs to, and whether they are still the one looking.
 *
 * `disowned` travels with the answer rather than being asked again by the page,
 * because the page would have to ask a DIFFERENT question to find out: it knows
 * who is signed in now, and only this hook knows who started the upload.
 */
export type AcceptedBy = { userId: number; disowned: boolean };

export type UploadOwner = {
  userId: number;
  fileName: string;
  projectLabel: string;
};

/**
 * Monotonic, never the wall clock: a device correcting its time mid-upload
 * would otherwise be able to report a negative duration.
 */
function now(): number {
  return performance.now();
}

export function freshMetrics(): UploadMetrics {
  return {
    startedAt: now(),
    bytesSent: null,
    bytesTotal: null,
    percent: null,
    bodySentMs: null,
    bodyFullySent: false,
    reported: false,
  };
}

/**
 * Exported so a test can drive it directly, the way `percentOf` and
 * `announcementBand` are.
 */
export function reportOnce(
  metrics: UploadMetrics,
  outcome: UploadOutcome,
): void {
  if (metrics.reported) return;
  metrics.reported = true;
  reportUploadOutcome(outcome);
}

/**
 * The measured half of an outcome. `startedAt` is the one field that does not
 * cross over: it is an origin on this device's clock, and what the instrument
 * wants is the duration.
 */
function measured(metrics: UploadMetrics) {
  return {
    bytesSent: metrics.bytesSent,
    bytesTotal: metrics.bytesTotal,
    percent: metrics.percent,
    elapsedMs: now() - metrics.startedAt,
    bodySentMs: metrics.bodySentMs,
    bodyFullySent: metrics.bodyFullySent,
  };
}

/**
 * The tab changed hands while this attempt was on the wire.
 *
 * A SECOND FENCE BESIDE THE ATTEMPT ONE, and it answers a different question.
 * The attempt fence asks whether this hook still cares; this asks whether the
 * person in front of the phone is the one who started the upload. Only one path
 * reaches it: a second tab signs in, the cookie is shared and session storage is
 * not, so this tab's background probe answers 200 as somebody else and React
 * re-renders the same mounted tree under a new person. A 4xx and a timed out
 * login both unmount the screen instead.
 *
 * `confirmed !== null` is load-bearing and a bare inequality is wrong. A 401
 * sets the tab's person to null before the next one signs in, which is the
 * sign out window, and firing there would silence the outcome of an upload the
 * person who started it is still watching. `noteSessionEnded` in `auth.tsx` is
 * where that null is written.
 */
function handedOver(owner: UploadOwner): boolean {
  const confirmed = confirmedTabUser();
  return confirmed !== null && confirmed !== owner.userId;
}

export function useWalkthroughUpload(options: {
  onAccepted: (job: ReportJobAccepted, acceptedBy: AcceptedBy) => void;
}) {
  const { onAccepted } = options;
  const [state, setState] = useState<UploadState>({ status: "idle" });
  // What assistive tech is told, separate from what is painted. The painted
  // percentage changes up to a hundred times and must not be in a live region.
  const [announcement, setAnnouncement] = useState("");
  const bandRef = useRef<number | null>(null);

  // PER HOOK, where `metrics.bodyFullySent` is per attempt. `stop()` has no
  // attempt to read, and reading the wrong one is how a fresh upload inherits
  // the previous attempt's answer.
  const bodyFullySentRef = useRef(false);

  const controllerRef = useRef<AbortController | null>(null);
  // Fences EVERY async continuation, not just the transport's handlers: a
  // mutation callback, a progress event and a cleanup can all land after the
  // person has started a second attempt. A handler whose token is stale returns
  // without touching anything.
  const attemptRef = useRef(0);
  // Who the state below is ABOUT, which is not the same question as who is
  // looking at it. Carried as a ref rather than in the state itself so a
  // settled outcome can be fenced without rewriting every place that sets it.
  const ownerRef = useRef<UploadOwner | null>(null);
  // Who pressed Stop, which is a second audience for the same outcome. The
  // press belongs to whoever is holding the phone and it really does abort the
  // transfer, so blanking the answer would leave a control that acts in silence.
  // It never replaces the owner: the upload that stopped was still theirs, and
  // that is the one thing they need to find when they come back.
  const stoppedByRef = useRef<number | null>(null);

  const mutation = useMutation({
    ...walkthroughUploadMutationOptions,
    mutationFn: ({ input, attempt, metrics }: UploadAttempt) => {
      const controller = new AbortController();
      controllerRef.current = controller;
      // Re-stamped here rather than trusted from `freshMetrics`, which had to
      // supply the field back at `start()`. This is the authoritative one:
      // React Query awaits `onMutate` before it runs a mutationFn, and that
      // queueing delay is not time the jobsite link spent doing anything.
      metrics.startedAt = now();
      return uploadWalkthrough(input, {
        signal: controller.signal,
        onProgress: (progress) => {
          // RECORDED BEFORE THE FENCE AND BEFORE THE PHASE BRANCH, both
          // deliberately. Before the fence, because a superseded attempt still
          // reports its own outcome and its numbers have to be right. Before
          // the branch, because the transport's `finishing` sample is the one
          // that carries the FINAL byte count: a browser is not obliged to
          // deliver a last progress sample at loaded === total, so returning
          // early here used to leave a fully sent body reported as a short one.
          metrics.bytesTotal = progress.total;
          metrics.percent = progress.percent;
          if (progress.phase === "finishing") {
            metrics.bodyFullySent = true;
            // FIRST finishing sample only. `onUploadProgress` derives the phase
            // from the body-sent latch, so every sample the transport delivers
            // after the body is gone also reports `finishing`; reassigning here
            // would walk the body clock forward until it collapsed into
            // `elapsedMs`, and the whole point of the second clock is to tell
            // a slow link from a slow server.
            metrics.bodySentMs ??= now() - metrics.startedAt;
            // The finishing sample carries `bytesTotal ?? bytesSent`, so with a
            // total it is the authoritative final count. With NEITHER a total
            // nor a prior sample it carries a zero that means "nothing was ever
            // reported", and writing that down as a measurement would put a
            // hard 0 on a fully sent body and drag every average with it.
            if (progress.total !== null) metrics.bytesSent = progress.total;
          } else {
            metrics.bytesSent = progress.loaded;
          }
          if (attempt !== attemptRef.current) return;
          if (progress.phase === "finishing") {
            // FIRST finishing sample only, gated on the latch this branch is
            // about to set. Every later sample reports `finishing` too, and
            // `stop()` writes its refusal into this same state and this same
            // live region, so a later sample must neither replace the state
            // object nor read a second sentence over the one just heard.
            if (!bodyFullySentRef.current) {
              bodyFullySentRef.current = true;
              setAnnouncement("Upload sent. Confirming receipt.");
            }
            setState((previous) =>
              previous.status === "finishing"
                ? previous
                : { status: "finishing", stopRefused: false },
            );
            return;
          }
          const band = announcementBand(progress.percent);
          if (band !== null && band !== bandRef.current) {
            bandRef.current = band;
            setAnnouncement(`Upload ${band * 25} percent complete.`);
          }
          setState((previous) => {
            // Throttled to whole percent: `onprogress` fires many times a
            // second and this re-renders a large page. The upper bound over an
            // entire upload is 100 renders instead of thousands.
            if (
              previous.status === "sending" &&
              previous.percent === progress.percent
            ) {
              return previous;
            }
            return {
              status: "sending",
              percent: progress.percent,
              totalBytes: progress.total,
            };
          });
        },
      });
    },
    onSuccess: (job, { attempt, metrics, owner, input, uploadId }) => {
      // BEFORE THE FENCE, like `reportOnce` below and for the same reason: an
      // attempt that settles after the person moved on still has to record what
      // it did. The store fences on the attempt token itself.
      // A 2xx with an empty body parses to null, and the transport casts that
      // to this type, so `job` can be null however the signature reads. An
      // earlier version guarded only one read of it, which was worth nothing:
      // the others still threw, the throw became an `onError`, and a genuinely
      // accepted upload was recorded as a failure.
      const accepted = job as ReportJobAccepted | null;
      // THE JOB TRAVELS WITH THE OUTCOME. A 202 is answered before the analysis
      // starts, so a screen that mounts later needs a job to ask about rather
      // than a sentence frozen at the moment the body landed.
      settleUpload(uploadId, {
        kind: "accepted",
        duplicate: accepted?.duplicate === true,
        jobId: accepted?.job_id ?? null,
        status: accepted?.status ?? "queued",
      });
      // SPENT HERE, not in a component effect, and not inside `onAccepted`.
      // `home.tsx` used to do this and it stopped happening the moment that
      // page unmounted; `onAccepted` only runs for a non-empty body, so a 2xx
      // with no body never spent the key at all. The server has answered
      // either way, so the question the key exists to answer is settled.
      if (input.idempotencyKey) {
        clearHeldKeyIfMatches(owner.userId, input.idempotencyKey);
      }
      // BESIDE THE KEY SPEND, for the reason written directly above it. The
      // doubt answers the same question the key does, so it has to be retired
      // wherever the server answers, including the 2xx with no body that never
      // reaches `onAccepted`. Left in the page it stayed set for the rest of
      // the session and blocked every later walkthrough behind two taps.
      clearReceiptDoubt(owner.userId);
      // OUTSIDE the fence, on purpose, and it is the only thing here that is.
      // The fence stops a stale attempt painting the screen; this paints
      // nothing. A success that lands after the person picked a different video
      // still created a real report, and dropping it would leave the failure
      // count divided by a denominator that is missing exactly the successes
      // nobody watched.
      // Whatever else is true, the server accepted it.
      reportOnce(metrics, {
        ...measured(metrics),
        outcome: "succeeded",
        duplicate: accepted?.duplicate,
      });
      if (attempt !== attemptRef.current) return;
      setState({ status: "idle" });
      const disownedNow = handedOver(owner);
      // SETTLED FIRST, AND NOTHING ELSE RETURNS EARLY HERE. A handover withholds
      // what is SAID about this answer, never the fact of it. The key spend, the
      // outcome report and the page's own tidying up after a finished
      // submission all belong to the upload rather than to whoever is looking at
      // it, and an early return here spent the key while leaving the video and
      // the jobsite attached: Generate then filed the same walkthrough a second
      // time under a fresh key, from the newcomer's screen or from the original
      // person's when they came back to it.
      //
      // The ONLY thing a project manager using VoiceOver gets out of this. The
      // panel that appears is visual; without a sentence here the screen goes
      // from "Upload sent. Confirming receipt." straight to silence, and the
      // one fact worth hearing after a resend, that no second report was made,
      // is never spoken.
      //
      // SET EVEN WHEN THE TAB HAS CHANGED HANDS, because the fence that matters
      // for this one is at the render below, where it also covers the sentence
      // left over from the flight. Withholding it here as well would leave the
      // person who sent the walkthrough hearing "Confirming receipt" when they
      // come back to their own screen, which is the one thing that is no longer
      // true.
      setAnnouncement(
        accepted?.duplicate
          ? "Already received. The same walkthrough, so there is no second report."
          : "Upload received. The report is building.",
      );
      // Nothing to hand on without a body: there is no job id to open. The
      // upload is booked and announced, and the report list picks it up on its
      // next fetch.
      if (accepted) {
        onAccepted(accepted, { userId: owner.userId, disowned: disownedNow });
      }
    },
    onError: (error, { attempt, metrics, owner, input, uploadId }) => {
      // An AbortError is an ORDINARY mutation failure here: React Query does not
      // treat a rejected promise as a cancellation whatever it rejects with. So
      // the stop path is mapped explicitly rather than hoped for, and it must
      // never paint the failure panel.
      // Checked by NAME alone, never `instanceof Error`. A cancellation
      // rejects with a `DOMException`, and `DOMException` is not an instance of
      // `Error` in jsdom while it IS one in a browser. An `instanceof` guard
      // therefore passes in production and fails in the suite, or the reverse
      // on another runtime, and what it does when it fails is paint the failure
      // panel for an upload the person stopped on purpose. Measured, not
      // assumed: jsdom 30 reports `instanceof Error` false for
      // `new DOMException("Aborted", "AbortError")`.
      if ((error as { name?: string })?.name === "AbortError") {
        // RETIRED BEFORE THE FENCE RETURNS. `stop()` and `reset()` both bump
        // the token and then abort, so this callback arrives holding the OLD
        // token and the fence below sends it home. Leaving the store's record
        // behind here would latch "still uploading" for the life of the tab:
        // a permanent line on the dashboard and an unload prompt on every
        // navigation, with no unmount to clear either.
        settleUpload(uploadId, { kind: "stopped" });
        // The ONE settled attempt that reports nothing. A deliberate Stop, and
        // a `reset()` from picking a different video, are not failures, and
        // counting them would make the failure count a measure of how often
        // somebody changed their mind. It is why the count is a floor.
        if (attempt !== attemptRef.current) return;
        setState({ status: "stopped" });
        setAnnouncement("Upload stopped. The video is still attached.");
        return;
      }
      const failure = classify(error, metrics.bodyFullySent);
      // THE ONE DISTINCTION THAT CROSSES INTO THE STORE. A fully sent body with
      // no answer may already have queued a report, so a returning reader must
      // not be told the walkthrough was not sent: that sentence invites a second
      // transfer and a second report to the general contractor. Every other kind
      // collapses, because none of them can have queued anything.
      settleUpload(uploadId, detachedOutcomeFor(failure));
      // Only a refusal the SERVER gave spends the key, which is the rule
      // `keySurvivesFailure` already encodes. A transport failure leaves "did
      // they receive it" open, and that is the whole case the key exists for.
      // NOT FROM A SUPERSEDED ATTEMPT. A resend of the SAME video carries the
      // SAME key, so a late refusal from attempt 1 compares equal to the key
      // attempt 2 is relying on and spends it out from under a request still on
      // the wire. Attempt 2 will spend it itself when its own answer arrives.
      if (
        attempt === attemptRef.current &&
        !keySurvivesFailure(failure.kind) &&
        input.idempotencyKey
      ) {
        clearHeldKeyIfMatches(owner.userId, input.idempotencyKey);
      }
      reportOnce(metrics, {
        ...measured(metrics),
        outcome: "failed",
        failure: failure.kind,
        ...(error instanceof ApiError ? { status: error.status } : {}),
      });
      // A superseded attempt has nothing to SAY. `stop()` and `reset()` both
      // bump the token and both set the state they want, so dropping the paint
      // loses nothing. The measurement above is not dropped with it.
      if (attempt !== attemptRef.current) return;
      // RECORDED WHOEVER IS LOOKING, and hidden at the render below rather than
      // dropped here. The panel carries the CURRENT jobsite label, so painting
      // it for the newcomer tells them their own walkthrough failed and blocks
      // their Generate over somebody else's receipt. Dropping it was the first
      // fix and it was worse: a body that was fully sent with the answer lost
      // is the one outcome whose warning and two-tap resend are all that stand
      // between the person who sent it and a second report at the general
      // contractor, and they came back to a one-tap Generate over the same
      // video with nothing said about it.
      setState({ status: "failed", failure });
      // The panel itself carries role="alert", so this stays polite rather
      // than announcing the same thing twice with two different urgencies.
      setAnnouncement("The upload did not finish.");
    },
  });

  const start = useCallback(
    (input: WalkthroughUploadInput, owner: UploadOwner) => {
      attemptRef.current += 1;
      ownerRef.current = owner;
      stoppedByRef.current = null;
      bandRef.current = null;
      bodyFullySentRef.current = false;
      setState({ status: "starting" });
      setAnnouncement("Upload starting.");
      // Announced to the store BEFORE the mutation, so a screen mounting during
      // the request already sees an upload in flight, and so the unload guard
      // above the router is armed for the whole of it.
      const uploadId = nextUploadId();
      beginUpload({
        uploadId,
        ownerId: owner.userId,
        fileName: owner.fileName,
        projectLabel: owner.projectLabel,
        startedAt: Date.now(),
      });
      mutation.mutate({
        input,
        attempt: attemptRef.current,
        metrics: freshMetrics(),
        owner,
        uploadId,
      });
    },
    [mutation],
  );

  const stop = useCallback(() => {
    stoppedByRef.current = confirmedTabUser();
    // NOTHING LEFT TO STOP. Once the last byte has gone the server may already
    // have queued the report, and no request from this device can un-send a
    // body or cancel a job. Aborting here would only throw away the answer,
    // leaving a report building that nobody is waiting for and a screen that
    // says the upload was stopped. So the control tells the truth instead, and
    // the attempt is left alone to finish: no abort, and no token bump, or the
    // answer would arrive fenced out.
    //
    // Reachable as a race rather than as a mistake: this button renders only
    // while the state is `starting` or `sending`, and the latch is set inside
    // the same progress sample that schedules the render which removes it.
    if (bodyFullySentRef.current) {
      setState({ status: "finishing", stopRefused: true });
      setAnnouncement(
        "Too late to stop. The whole video was sent, so this finishes on its own.",
      );
      return;
    }
    // The state is set HERE rather than left to the abort's own callback,
    // because bumping the token below deliberately silences that callback. The
    // ordering is the contract: say what happened, then stop listening, then
    // abort.
    setState({ status: "stopped" });
    // NOT "your video". Stop is offered to whoever is holding the phone, so a
    // handover reaches this sentence with the video belonging to the person
    // before them, and the dropzone is telling them so at the same moment.
    setAnnouncement("Upload stopped. The video is still attached.");
    attemptRef.current += 1;
    controllerRef.current?.abort();
  }, []);

  const reset = useCallback(() => {
    attemptRef.current += 1;
    bandRef.current = null;
    bodyFullySentRef.current = false;
    // ABORTS, rather than only forgetting. Picking a new file during an upload
    // reaches here, and clearing the state while leaving the controller alive
    // hides a request that is still running: Generate goes live again, a second
    // upload starts beside the first, and the first one's success still fires
    // and clears the form under the second. Raised by cross-model review.
    controllerRef.current?.abort();
    controllerRef.current = null;
    // The submission is being replaced, so nothing here is about the previous
    // owner any more. Left set, `disowned` would keep the page's block up over
    // the video the newcomer just chose.
    ownerRef.current = null;
    stoppedByRef.current = null;
    setState({ status: "idle" });
    setAnnouncement("");
  }, []);

  const isBusy =
    state.status === "starting" ||
    state.status === "sending" ||
    state.status === "finishing";

  /**
   * THE SAME FENCE, ASKED AT RENDER RATHER THAN AT THE ANSWER.
   *
   * A fence in the callbacks governs only an outcome that ARRIVES after the
   * tab changed hands. An outcome that was already on screen when it changed
   * is state nothing revisits: the tree does not unmount, no effect clears it,
   * and the only things that call `reset` are gestures. So the previous
   * person's failure panel stands there for the newcomer with `onRetry` wired
   * to THEIR Generate, and one tap re-sends a walkthrough under an account
   * whose key slot is empty, which mints a fresh key and files a second report
   * with the general contractor.
   *
   * ONLY THE SETTLED STATES, which is a narrower rule than it reads as. This
   * set and the one `isBusy` above is built from are disjoint, so nothing
   * written here can change whether a transfer still in flight blocks Generate;
   * an earlier version of this line claimed it could. What it decides is what
   * is left standing once the transfer is over.
   */
  const outcomeOwner = ownerRef.current;
  // A Stop press is addressed to whoever made it, so the fence lets that one
  // answer through even when the attempt belongs to somebody else.
  const pressedStop =
    stoppedByRef.current !== null &&
    stoppedByRef.current === confirmedTabUser();
  // THE PRESS EARNS ITS OWN ANSWER AND NOTHING AFTER IT. Refusing a stop once
  // the body has gone costs no abort and no token bump, so the attempt is
  // still running and the outcome it settles on is still the owner's. Exempting
  // every state instead handed the newcomer the previous person's failure
  // panel, with Retry wired to their Generate. Found by review.
  const answersPress =
    pressedStop &&
    (state.status === "stopped" ||
      (state.status === "finishing" && state.stopRefused));
  const disowned =
    outcomeOwner !== null && handedOver(outcomeOwner) && !answersPress;
  const settledOutcome =
    state.status === "failed" || state.status === "stopped";

  return {
    /**
     * THIS ATTEMPT IS NO LONGER THIS PERSON'S, which the screen needs while it
     * is still running as well as once it has settled.
     *
     * `state` below is fenced only for the settled statements, because those
     * are the ones with controls on them. A transfer still on the wire is a
     * different problem: the percentage, the bar and the Stop button are all
     * true and all about somebody else's walkthrough. Returning the fence lets
     * the screen answer that without a new `UploadState` status every consumer
     * would have to learn.
     */
    disowned,
    state: disowned && settledOutcome ? IDLE : state,
    // Not narrowed to the settled sentence, because the residue is whatever
    // was said last and none of it was addressed to this person. Emptying a
    // live region is silent; only new text speaks.
    announcement: disowned ? "" : announcement,
    start,
    stop,
    reset,
    isBusy,
  };
}
