import { useEffect, useId, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";
import { format } from "date-fns";
import { deliveryIsStillComing } from "@/lib/dropbox-delivery-state";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { isConflict, isNotFound } from "@/lib/api-errors";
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
 * Its confirmation is out of the way, though only on a wide screen, and the
 * difference is worth stating because the first version of this comment claimed
 * the guarantee outright. The wrapping section is a three-column grid on md and
 * up, where this really is the last thing in the sidebar. On a phone the grid
 * collapses to one column in DOM order, so it sits between the metadata panel
 * and the Findings Log a PM opens the report to read, in the scroll path on
 * every visit. On that device the two-tap confirmation is what carries the
 * safety, not the placement. Raised by the frontend specialist.
 */
export function DeleteReportSection({ report }: { report: Report }) {
  const [confirming, setConfirming] = useState(false);
  const [, navigate] = useLocation();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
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
        // Announced BEFORE the navigation, and this is the one transition in
        // the component with no focus catch, because there is nothing left to
        // focus: the whole page unmounts. A sighted PM sees the dashboard
        // arrive; without this a screen reader user gets silence and a list one
        // item shorter, which is indistinguishable from a delete that failed.
        //
        // The Toaster is mounted in App.tsx OUTSIDE the router, so it survives
        // the route change and Radix's announcer speaks it. That is what makes
        // a toast the right instrument here rather than anything rendered by
        // this component, which is about to stop existing. The finding delete
        // does not need this: it stays mounted and announces through
        // report-detail.tsx, whose comment states the rule this would have
        // broken. Raised by the frontend specialist.
        // Same tense as the confirmation, and for the same reason. The sweep is
        // best effort and runs after the commit, so a 204 carries no
        // information about whether the files actually left. "went with it"
        // reads as a delivered fact and would keep saying so while a misfiring
        // containment guard filled the volume. Raised by the red team.
        toast({
          title: `Deleted the report for ${report.project_name}.`,
          description: "Its PDF and screenshots go with it.",
        });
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
  //
  // The in-flight skip is INERT on the installed React Query, and that is
  // measured rather than assumed. Review raised it as a live defect: reset()
  // during a pending mutation was said to detach the observer, flip isPending
  // to false, and take the spinner, the label and the disabled reason with it,
  // opening the double-tap guard. Removing the skip and re-running this
  // component's suite leaves all 20 green, including the test that asserts the
  // disabled reason is still on screen after the report object is replaced
  // mid-request. So reset() does not clear the pending state here.
  //
  // It stays for the same reason the redundant equality check in
  // report-artifacts.ts stays: it is one line, the hazard it describes is real
  // if that behaviour ever changes, and an effect about the report changing has
  // no business resetting a mutation it is not about. Labelled rather than
  // quietly kept, so nobody reads it as covered.
  //
  // The identity is tracked in a ref rather than left to the dependency array,
  // and that is a correction rather than a flourish. Adding `isPending` to the
  // deps makes the effect run again the moment the request SETTLES, so a failed
  // delete had its error wiped by `reset()` before it could be rendered and the
  // PM was told nothing at all. Caught by the failure tests in this component's
  // own suite. Comparing the report object is what keeps the effect about the
  // report changing, which is the only thing it was ever for.
  const lastReport = useRef(report);
  useEffect(() => {
    if (lastReport.current === report) return;
    // Deal with it once the request settles, not during. Leaving lastReport
    // unchanged here is what makes this effect run again when isPending drops.
    if (isPending) return;
    lastReport.current = report;
    setConfirming(false);
    reset();
  }, [report, reset, isPending]);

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
  // Never delivered, but on its way. `off`, `excluded` and `stuck` are all
  // states where nothing is going to arrive on its own, so they say nothing
  // extra; the rest are the ones a delete silently cancels. Keyed off the
  // same vocabulary dropbox-delivery.tsx renders, so the two panels sitting in
  // one column cannot tell a PM different things.
  //
  // THROUGH THE SHARED PREDICATE, not the `===` chain this used to be. The
  // rule above is the right rule and the chain still got it wrong the moment a
  // state was added: `failing` is a report the sweeper is actively still
  // trying, so by this comment's own test it belongs here, and a chain listing
  // two names silently left it out. The predicate makes the next addition a
  // compile error instead.
  const sync = report.dropbox_sync;
  // NOT gated on `deliveredAt`, and removing that gate is the fix. The two
  // facts are independent: a report can have an older revision sitting in the
  // contractor's folder AND a newer one still being delivered. Gating here,
  // plus a ternary below, meant the delivered sentence won and the PM was
  // never told the delete cancels the delivery in flight. Raised by three
  // reviewers independently.
  const queued = sync ? deliveryIsStillComing(sync.state) : false;

  // Outside the confirming branch, for the reason the finding delete gives:
  // `confirming` is cleared before the request goes out, so a failure notice
  // rendered inside that branch is unreachable.
  //
  // NONE of the three sentences claims "nothing was deleted", and that is the
  // correction rather than a hedge. This operation is not retry safe and the
  // client cannot tell a failure from a lost response: customFetch has no
  // timeout and no retry, so a PM on jobsite LTE whose response never arrives
  // gets a rejection with no status while the server has already committed.
  // Told "nothing was deleted" they tap again, the second request carries the
  // same revision against a row that no longer exists, and the 409 says it a
  // second time in different words. Two taps, both reported as failures, on a
  // delete that succeeded first time. Every branch now sends the PM to the list,
  // which is the only thing that answers the question. Raised by the red team.
  //
  // The 404 branch is for a different mismatch: the API rolled back to a build
  // without this route while the static site still carries the button. Without
  // it that fell through to "check your connection" and a retry loop against a
  // route that is never coming back.
  const failure = isError ? (
    <p role="alert" className="text-sm font-medium text-destructive">
      {isConflict(error)
        ? "This report may already be gone, or somebody else changed it. Go back to the dashboard to see the current list."
        : isNotFound(error)
          ? "This app is newer than the server it is talking to, so it cannot remove reports yet. Reload the page and try again."
          : "We did not get an answer, so we cannot say whether it was removed. Go back to the dashboard to check before trying again."}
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
        {/* break-words because project_name is free text a PM typed during an
            upload. Every other place this page prints it carries the same rule;
            without it an unbroken jobsite name pushes the single-column phone
            layout wide, and there is no overflow-hidden here to clip it. */}
        <p className="break-words">
          Delete the report for {report.project_name}
          {report.walkthrough_date ? ` from ${report.walkthrough_date}` : ""},
          with {report.findings.length}{" "}
          {report.findings.length === 1 ? "finding" : "findings"}? This cannot
          be undone.
        </p>
        {/* "go with it", not "are removed from the server". The sweep is best
            effort and runs after the commit: a refused or failed path is logged
            and the route still answers 204, so the stronger sentence is a
            guarantee the server does not make. There is no partial state a PM
            could act on either, which is why this softens rather than reports.
            Raised by the frontend specialist. */}
        <p>Its PDF and screenshots go with it.</p>
        {/* The Dropbox sentence, and it has THREE cases rather than two.
            Delivered is the obvious one. The one that was missing is a report
            still QUEUED: the delivery panel directly above this says "Queued to
            be sent to Dropbox", the delete silently cancels that queue because
            the tracking row cascades away, and the PM would have deleted
            believing the contractor was still going to receive it. Raised by
            the frontend specialist. */}
        {deliveredAt && (
          // Stated before the tap, not after. A PM who has already sent this to
          // a general contractor is entitled to know that our copy is the only
          // one going, and the honest thing to say is that we cannot take
          // theirs back rather than implying we might.
          <p>
            The copy delivered to Dropbox on {formatDelivery(deliveredAt)} stays
            where it is. Deleting here does not reach into the contractor&apos;s
            folder.
          </p>
        )}
        {/* SIBLING, not the other arm of a ternary. Both can be true at once,
            and that pairing is the case a PM most needs: the contractor holds
            last week's report and this week's is still being attempted. The
            opening clause changes because "still queued" would be false to
            somebody who just read that a copy was delivered. */}
        {queued && (
          <p>
            {deliveredAt
              ? "A newer version has not reached Dropbox yet. Deleting the report cancels that attempt, unless a delivery is already under way."
              : "This report is still queued for Dropbox. Deleting it cancels that, unless a delivery is already under way."}
          </p>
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
