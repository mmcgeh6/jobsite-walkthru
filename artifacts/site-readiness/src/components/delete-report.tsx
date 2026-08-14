import { useEffect, useId, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";
import { format } from "date-fns";
import { Button } from "@/components/ui/button";
import {
  useDeleteReport,
  getGetReportQueryKey,
  getListReportsQueryKey,
  getGetReportStatsQueryKey,
  getListProjectsQueryKey,
  type Report,
} from "@workspace/api-client-react";

/**
 * Remove a whole report, in two taps. Card 86bb9bxw2.
 *
 * Built on the same skeleton as DeleteFindingButton in report-editors.tsx,
 * deliberately: two confirmation patterns in one product is one for a PM to get
 * wrong on a jobsite. Read that component's comments for why the primed state
 * clears BEFORE the write and why each of the three focus catches exists.
 *
 * Four things are different here, and each follows from the report being the
 * thing that goes rather than a row inside it.
 *
 * It navigates away on success instead of updating a cache. The page it lives
 * on is about to describe something that no longer exists.
 *
 * It names the DELIVERY when there has been one. The general contractor's copy
 * is not removed and cannot be, so the confirmation says so before the tap
 * rather than leaving a PM to assume either way.
 *
 * It has no 404 branch. deleteReport never answers one: a report that is gone
 * and a revision that has moved are indistinguishable to the caller and both
 * answer 409.
 *
 * Its confirmation cannot be reached by a mis-tap on the way to something else,
 * because it is the last thing in the column with nothing below it.
 */
export function DeleteReportSection({ report }: { report: Report }) {
  const [confirming, setConfirming] = useState(false);
  const [, navigate] = useLocation();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const messageId = useId();

  const { mutate, isPending, isError, error, reset } = useDeleteReport({
    mutation: {
      onSuccess: () => {
        // Removed, not invalidated. This page is still mounted when onSuccess
        // runs, so invalidating would refetch the report that was just deleted,
        // get the 404 getReport answers for a missing id, and paint the "Error
        // Loading Report" panel over the top on the way out. Nothing should ask
        // the server about this id again.
        queryClient.removeQueries({
          queryKey: getGetReportQueryKey(report.id),
        });
        // The list, the dashboard counters and the project picker all counted
        // this report. None of the three is on screen right now, which is
        // exactly why they are easy to forget.
        queryClient.invalidateQueries({ queryKey: getListReportsQueryKey() });
        queryClient.invalidateQueries({
          queryKey: getGetReportStatsQueryKey(),
        });
        queryClient.invalidateQueries({ queryKey: getListProjectsQueryKey() });
        // Replace rather than push. The page behind this one is the report that
        // no longer exists, so leaving it in history puts a dead route one Back
        // gesture away, which on a phone is the most reachable control there
        // is.
        navigate("/", { replace: true });
      },
    },
  });

  // Drop a primed confirmation when the report changes underneath it. Every
  // save on this page replaces the report object, and a confirmation naming a
  // walkthrough date somebody has just corrected is asking the PM to confirm
  // something that is no longer on screen.
  useEffect(() => {
    setConfirming(false);
    reset();
  }, [report, reset]);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  useEffect(() => {
    if (isPending) deleteRef.current?.focus();
  }, [isPending]);

  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming && !isPending) {
      deleteRef.current?.focus();
    }
    wasConfirming.current = confirming;
  }, [confirming, isPending]);

  // Non-null exactly when the PDF has reached the client's Dropbox folder. The
  // report response already carries it, so saying this costs no request.
  const deliveredAt = report.dropbox_sync?.synced_at ?? null;

  // Outside the confirming branch, for the reason the finding delete gives:
  // `confirming` is cleared before the request goes out, so a failure notice
  // rendered inside that branch is unreachable.
  const failure = isError ? (
    <p role="alert" className="text-sm font-medium text-destructive">
      {isConflict(error)
        ? "Somebody else changed this report, or it is already gone. Nothing was deleted. Go back to the dashboard to see the current list."
        : "That did not go through. Nothing was deleted. Check your connection and try again."}
    </p>
  ) : null;

  if (!confirming) {
    return (
      <div className="space-y-2 border-t-2 border-border pt-4">
        {failure}
        <Button
          type="button"
          ref={deleteRef}
          variant="ghost"
          onClick={() => {
            // aria-disabled leaves this clickable, so the guard is what stops a
            // second tap during the request re-priming a confirmation for a
            // report that is already being removed.
            if (isPending) return;
            reset();
            setConfirming(true);
          }}
          aria-disabled={isPending}
          className={`w-full rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation text-destructive hover:text-destructive hover:bg-destructive/10 ${
            isPending ? "bg-destructive/10 pointer-events-none" : ""
          }`}
          // Named, because "Delete report" read out of context does not say
          // which one, and this control is reachable by tabbing from a list of
          // metadata that all looks alike.
          aria-label={
            isPending
              ? `Deleting the report for ${report.project_name}`
              : `Delete the report for ${report.project_name}`
          }
        >
          {isPending ? (
            <Loader2
              className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <Trash2 className="w-4 h-4 mr-2" aria-hidden="true" />
          )}
          {isPending ? "Deleting report" : "Delete report"}
        </Button>
        {/* A disabled control always says why. Nothing else on this page
            explains a Delete that has stopped responding. */}
        {isPending && (
          <p className="text-xs text-muted-foreground">
            Removing this report and its files.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2 border-t-2 border-border pt-4">
      {/* No role="alert": focus moves into the confirm button in the same
        commit and that button's aria-describedby points here, so an assertive
        region would either speak twice or be cancelled by the focus move. Same
        correction as the finding delete. */}
      <div
        id={messageId}
        className="text-sm font-medium border-2 border-destructive bg-destructive/10 p-3 space-y-2"
      >
        <p>
          Delete the report for {report.project_name}
          {report.walkthrough_date ? ` from ${report.walkthrough_date}` : ""},
          with {report.findings.length}{" "}
          {report.findings.length === 1 ? "finding" : "findings"}? This cannot
          be undone.
        </p>
        {deliveredAt ? (
          // Stated before the tap, not after. A PM who has already sent this to
          // a general contractor is entitled to know that our copy is the only
          // one going, and the honest thing to say is that we cannot take
          // theirs back rather than implying we might.
          <p>
            This report was delivered to Dropbox on{" "}
            {formatDelivery(deliveredAt)}. That copy stays where it is. Deleting
            here removes only our record of it.
          </p>
        ) : (
          <p>Its PDF and screenshots are removed from the server too.</p>
        )}
      </div>
      {failure}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setConfirming(false);
            reset();
          }}
          disabled={isPending}
          className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
        >
          Cancel
        </Button>
        <Button
          type="button"
          ref={confirmRef}
          variant="destructive"
          aria-describedby={messageId}
          onClick={() => {
            // Cleared BEFORE the write. A failure has to cost two taps again.
            setConfirming(false);
            mutate({
              reportId: report.id,
              data: { expected_revision: report.revision },
            });
          }}
          className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
        >
          Delete report
        </Button>
      </div>
    </div>
  );
}

/**
 * The delivery timestamp, in words, without letting a bad value break the
 * confirmation.
 *
 * `synced_at` is an ISO instant in the contract. If it is ever not one, the
 * sentence still has to render: this text is the last thing a PM reads before
 * an irreversible action, and "Invalid Date" in the middle of it is worse than
 * a vaguer sentence.
 */
function formatDelivery(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? "an earlier date" : format(at, "PPP");
}

/**
 * Did this fail because the report moved, or is already gone?
 *
 * Read structurally rather than through the client's ApiError, which the
 * package does not re-export. Duplicated from report-editors.tsx rather than
 * shared: hoisting it into a module both files import is the right cleanup and
 * it belongs to whichever card next touches both, not to this one.
 */
function isConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { status?: unknown }).status === 409
  );
}
