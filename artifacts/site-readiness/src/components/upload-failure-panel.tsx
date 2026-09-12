import { useEffect, useId, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { UploadFailure } from "@/lib/use-walkthrough-upload";

/**
 * What the project manager sees when an upload did not get through.
 *
 * A PANEL, NOT A TOAST, and the reason is the same one that put the oversized
 * refusal on a panel: the recovery takes minutes and may take the PM out of the
 * app. `Toaster` passes no `duration`, so Radix closes a toast after 5000ms and
 * `TOAST_LIMIT` is 1. An upload that fails four minutes after the tap fails to
 * a pocketed phone, and by the time anyone looks the toast is gone and the
 * screen shows no record that anything happened. The test for this renders the
 * page with NO `Toaster` mounted at all.
 *
 * EVERY BRANCH ANSWERS THREE QUESTIONS IN THIS ORDER: what happened, whether
 * the video is safe, and what to press. Never a status code, never "server",
 * never "queued".
 */
export function UploadFailurePanel({
  failure,
  projectLabel,
  onRetry,
  onRemove,
  onCheckJobs,
  uncertain: uncertainProp,
}: {
  failure: UploadFailure;
  projectLabel: string | null;
  /**
   * Doubt this attempt cannot see on its own.
   *
   * A receipt-unknown leaves a report possibly building on the server. If the
   * NEXT attempt is refused, `failure.kind` is `refused` and the panel used to
   * downgrade itself to a one-tap "Try Again" with no duplicate warning, while
   * the refusal had just spent the key that was fencing the first attempt. The
   * caller holds the only value that spans attempts.
   */
  uncertain?: boolean;
  onRetry: () => void;
  onRemove: () => void;
  onCheckJobs: () => void;
}) {
  const uncertain = uncertainProp ?? failure.kind === "receipt-unknown";
  const noteId = useId();
  // A CONFIRM STEP ON THIS BRANCH ONLY. It used to be the only fence there was;
  // the server now refuses to queue a second report for a key it has already
  // accepted, so an identical resend is safe by construction rather than by
  // warning.
  //
  // IT STAYS ANYWAY, and not out of caution. The key is minted per submission,
  // so it changes when the JOBSITE changes, and that is deliberate: a PM who
  // notices the wrong site after a failure and corrects it must get the site
  // they can see. So a resend after a correction really does create a second
  // job, correctly, and no server can tell that apart from a mistaken thumb.
  // The second tap is where the person does. It is also what covers the case
  // where the key has been freed: retrying the failed job or deleting its
  // report remove the row the fence lives on, and dismissing it nulls the key
  // while keeping the row, so that retention can still see which walkthrough
  // the row names. All three free the pair the fence is built on.
  //
  // What changed is what the two taps SAY. Copy written honestly when there was
  // no fence became false the moment there was one, and false in the expensive
  // direction: it taught the PM that the recovery button was dangerous, so they
  // would stand on a jobsite not pressing the one control that helps.
  const [confirming, setConfirming] = useState(false);

  // DISARMED WHEN THE JOBSITE CHANGES, and this is a real defect rather than
  // tidiness. The project picker stays interactive while this panel is up, and
  // the confirming note points at the jobsite by name, which is exactly what
  // sends a PM's eye to the picker. Arming on "send to A", then changing to B,
  // then tapping again spends A's confirmation on B: the second decision gets
  // one tap and a sentence that was written about the first. The panel is
  // rendered without a `key`, so nothing else resets this.
  useEffect(() => {
    setConfirming(false);
  }, [projectLabel]);

  // The uncertain branch tells the PM to check Uploads, so the list
  // it points at is refreshed as this mounts. The panel below only polls while
  // something is active and renders nothing when the list is empty, so without
  // this the sentence can point at a stale list, or at nothing at all.
  useEffect(() => {
    if (!uncertain) return;
    // BOUNDED RE-CHECK, not one refresh. The connection can die after the body
    // has landed but while the server is still validating it and inserting the
    // job row, so an immediate look can come back empty. `JobStatusPanel` does
    // not poll while its list is empty, so nothing would ever look again, and
    // the panel would be telling the PM to check a list that will fill up after
    // they have stopped looking. Four looks over fifteen seconds, then stop:
    // this is a recovery hint, not a subscription.
    const delays = [0, 3000, 8000, 15000];
    const timers = delays.map((delay) => setTimeout(onCheckJobs, delay));
    return () => timers.forEach(clearTimeout);
  }, [uncertain, onCheckJobs]);

  return (
    <div
      data-testid="upload-failure"
      className="mt-4 border-2 border-destructive bg-destructive/10 p-4 flex items-start gap-3"
    >
      <AlertTriangle
        className="w-5 h-5 mt-0.5 shrink-0 text-destructive"
        aria-hidden="true"
      />
      <div className="min-w-0 space-y-2 w-full">
        {/*
          role="alert" covers the MESSAGE only, not the buttons below it. An
          alert is atomic, so wrapping the controls too makes every announcement
          recite "Try again, sending again starts from the beginning" after the
          sentence that matters.
        */}
        <div role="alert" className="space-y-2">
          {failure.kind === "incomplete" && (
            <>
              <p className="font-bold text-base">
                {failure.percent === null
                  ? "The upload stopped before it finished."
                  : `The upload stopped at ${failure.percent}%.`}
              </p>
              <p className="text-base">
                Your video is still attached. Check your signal and send it
                again.
              </p>
            </>
          )}

          {failure.kind === "receipt-unknown" && (
            <>
              {/*
              The dangerous branch. Every byte left the phone, so the server may
              already have stored the walkthrough and queued the report, and
              nothing in this app can delete a queued job: the API accepts a
              dismiss only for a FAILED one. A second upload therefore means a
              second analysis and a second report into the general contractor's
              Dropbox.

              It says "may" rather than naming a job, deliberately. Matching a
              job to this upload is not possible today: a job carries only a
              project NAME, names are not unique, and its timestamp is a naive
              server clock being compared against a phone. An honest maybe beats
              a confident wrong answer about the client's own deliverable.
            */}
              <p className="font-bold text-base">
                The whole video was sent, but we did not hear back.
              </p>
              <p className="text-base">
                It may already have been received. Check Uploads below. Sending
                the same walkthrough to the same jobsite again will not create a
                second report.
              </p>
            </>
          )}

          {failure.kind === "refused" && (
            <>
              <p className="font-bold text-base">
                The upload was not accepted.
              </p>
              <p className="text-base break-words">{failure.message}</p>
            </>
          )}

          {failure.kind === "jobsite-conflict" && (
            <>
              {/*
                NO Try Again on this branch, which is the whole reason it is a
                branch. The refusal is a function of the request, so repeating
                the request repeats the refusal, after sending the entire video
                again to find out. The server's sentence names the jobsite this
                walkthrough is already filed against and says to choose the
                video again, which is the one action that resolves it.
              */}
              <p className="font-bold text-base">
                This walkthrough is already filed somewhere else.
              </p>
              <p className="text-base break-words">{failure.message}</p>
            </>
          )}

          {failure.kind === "unauthorized" && (
            <>
              {/*
              No retry offered. The session is gone, so sending 300MB again
              earns another 401 and costs the PM the whole transfer to find out.
            */}
              <p className="font-bold text-base">You were signed out.</p>
              <p className="text-base">
                Sign in again, then send the walkthrough. Your video is still
                attached.
              </p>
            </>
          )}

          {failure.kind === "file-unavailable" && (
            <>
              <p className="font-bold text-base">
                This video could not be read from the phone.
              </p>
              <p className="text-base">
                Choose it from the camera roll again. This can happen when the
                phone is locked during a long upload.
              </p>
            </>
          )}
        </div>

        {failure.kind !== "unauthorized" &&
          failure.kind !== "file-unavailable" &&
          failure.kind !== "jobsite-conflict" && (
            <>
              {projectLabel && (
                <p className="text-sm font-mono break-words">
                  Sending to: {projectLabel}
                </p>
              )}
              <div className="flex flex-col gap-2 pt-1">
                <Button
                  type="button"
                  variant={uncertain ? "outline" : "default"}
                  onClick={() => {
                    if (uncertain && !confirming) {
                      setConfirming(true);
                      return;
                    }
                    onRetry();
                  }}
                  aria-describedby={noteId}
                  className="w-full rounded-none font-mono text-xs uppercase"
                >
                  {uncertain
                    ? confirming
                      ? "Yes, Send It Again"
                      : "Send It Again"
                    : "Try Again"}
                </Button>
                {/*
                  Said out loud because the panel above it names a percentage,
                  and "Try again" directly under "stopped at 62%" reads as
                  "resume from 62%". It does not resume. Discovering that on a
                  300MB file over a jobsite link is the worst moment in this
                  flow, and it is a moment the copy would have created.
                */}
                <p id={noteId} className="text-sm">
                  {/*
                    BOTH FACTS, because the second tap is the moment the PM
                    commits to the minutes. The confirming branch used to
                    replace "starts from the beginning" with the duplicate
                    warning, so the one time the cost was certain was the one
                    time it went unsaid.
                  */}
                  {uncertain && confirming
                    ? "Sends the whole video again from the beginning. No second report, unless you already pressed Retry or Dismiss on this upload below."
                    : "Sending again starts from the beginning."}
                </p>
              </div>
            </>
          )}

        {/*
          The same control for both, because both are resolved by the same act
          and by no other: the phone could not read this file, or the server has
          this walkthrough filed against another jobsite. Picking the video
          again re-reads it AND mints a new key.
        */}
        {(failure.kind === "file-unavailable" ||
          failure.kind === "jobsite-conflict") && (
          <Button
            type="button"
            variant="default"
            onClick={onRemove}
            className="w-full rounded-none font-mono text-xs uppercase mt-1"
          >
            Choose Video Again
          </Button>
        )}
      </div>
    </div>
  );
}
