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
  /** Every byte is gone; the server has not answered. */
  | { status: "finishing" }
  | { status: "stopped" }
  | { status: "failed"; failure: UploadFailure };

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

export function useWalkthroughUpload(options: {
  onAccepted: (job: ReportJobAccepted) => void;
}) {
  const { onAccepted } = options;
  const [state, setState] = useState<UploadState>({ status: "idle" });
  // What assistive tech is told, separate from what is painted. The painted
  // percentage changes up to a hundred times and must not be in a live region.
  const [announcement, setAnnouncement] = useState("");
  const bandRef = useRef<number | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  // Fences EVERY async continuation, not just the transport's handlers: a
  // mutation callback, a progress event and a cleanup can all land after the
  // person has started a second attempt. A handler whose token is stale returns
  // without touching anything.
  const attemptRef = useRef(0);
  // Which attempt the mutation currently in flight belongs to. The token above
  // fenced the transport's own handlers; this fences REACT QUERY's, which land
  // separately and just as late. Without it a superseded attempt's onError can
  // paint a failure over the attempt started after it.
  const inFlightAttemptRef = useRef(-1);
  // The raw counts the classification reads. Deliberately NOT the rendered
  // percentage: that is floored and throttled, and a rounded 99.6% would read
  // as a completed body and warn about a duplicate that cannot exist.
  const bodyFullySentRef = useRef(false);

  const mutation = useMutation({
    ...walkthroughUploadMutationOptions,
    mutationFn: (input: WalkthroughUploadInput) => {
      const controller = new AbortController();
      controllerRef.current = controller;
      const attempt = attemptRef.current;
      inFlightAttemptRef.current = attempt;
      bodyFullySentRef.current = false;
      return uploadWalkthrough(input, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (attempt !== attemptRef.current) return;
          if (progress.phase === "finishing") {
            bodyFullySentRef.current = true;
            setState({ status: "finishing" });
            setAnnouncement("Upload sent. Confirming receipt.");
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
    onSuccess: (job, _input, _ctx) => {
      if (inFlightAttemptRef.current !== attemptRef.current) return;
      setState({ status: "idle" });
      // The ONLY thing a project manager using VoiceOver gets out of this. The
      // panel that appears is visual; without a sentence here the screen goes
      // from "Upload sent. Confirming receipt." straight to silence, and the
      // one fact worth hearing after a resend, that no second report was made,
      // is never spoken.
      setAnnouncement(
        job.duplicate
          ? "Already received. The same walkthrough, so there is no second report."
          : "Upload received. The report is building.",
      );
      onAccepted(job);
    },
    onError: (error) => {
      // A superseded attempt has nothing to say. `stop()` and `reset()` both
      // bump the token and both set the state they want, so dropping this
      // callback loses nothing.
      if (inFlightAttemptRef.current !== attemptRef.current) return;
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
        setState({ status: "stopped" });
        setAnnouncement("Upload stopped. Your video is still attached.");
        return;
      }
      setState({
        status: "failed",
        failure: classify(error, bodyFullySentRef.current),
      });
      // The panel itself carries role="alert", so this stays polite rather
      // than announcing the same thing twice with two different urgencies.
      setAnnouncement("The upload did not finish.");
    },
  });

  const start = useCallback(
    (input: WalkthroughUploadInput) => {
      attemptRef.current += 1;
      bandRef.current = null;
      setState({ status: "starting" });
      setAnnouncement("Upload starting.");
      mutation.mutate(input);
    },
    [mutation],
  );

  const stop = useCallback(() => {
    // The state is set HERE rather than left to the abort's own callback,
    // because bumping the token below deliberately silences that callback. The
    // ordering is the contract: say what happened, then stop listening, then
    // abort.
    setState({ status: "stopped" });
    setAnnouncement("Upload stopped. Your video is still attached.");
    attemptRef.current += 1;
    controllerRef.current?.abort();
  }, []);

  const reset = useCallback(() => {
    attemptRef.current += 1;
    bandRef.current = null;
    // ABORTS, rather than only forgetting. Picking a new file during an upload
    // reaches here, and clearing the state while leaving the controller alive
    // hides a request that is still running: Generate goes live again, a second
    // upload starts beside the first, and the first one's success still fires
    // and clears the form under the second. Raised by cross-model review.
    controllerRef.current?.abort();
    controllerRef.current = null;
    setState({ status: "idle" });
    setAnnouncement("");
  }, []);

  const isBusy =
    state.status === "starting" ||
    state.status === "sending" ||
    state.status === "finishing";

  return { state, announcement, start, stop, reset, isBusy };
}
