import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FolderInput, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RetryButton } from "@/components/retry-button";
import { disambiguatorsFor } from "@/lib/duplicate-project-names";
import { reasonOf } from "@/lib/api-errors";
import {
  useMoveReportToProject,
  useListProjects,
  getGetReportQueryKey,
  getListReportsQueryKey,
  getGetReportStatsQueryKey,
  getListProjectsQueryKey,
  getListReportJobsQueryKey,
  type Report,
} from "@workspace/api-client-react";

/**
 * What to say about a refusal, keyed off the server's own reason.
 *
 * Every one of these responses is a DECISION, not a lost answer: the
 * transaction rolled back and the server said which rule stopped it. Rendering
 * "we could not confirm whether the report moved" for all of them is worse than
 * vague, it is false, and it is most wrong on the likeliest one: a delivery
 * holding the report is a wait of about a minute, and the generic sentence
 * tells the PM to go and check whether their move landed.
 *
 * The fallback stays for a reason nothing here recognises. A bundle outlives
 * the server it talks to in this product, so an unknown value must degrade to
 * the honest uncertainty rather than to silence.
 */
export const REFUSAL_COPY: Record<string, string> = {
  report_gone: "This report is no longer there. Go back to the dashboard.",
  project_gone:
    "That jobsite no longer exists. Refresh to see the current list, then pick again.",
  same_project: "This report is already filed under that jobsite.",
  // KEPT, though this build's server never sends it. The API dropped the value
  // in 0.24.0, and during the changeover an OLD server is still answering a NEW
  // bundle. Without an entry the reason falls through to UNKNOWN_REFUSAL, which
  // says "we could not confirm whether the report moved" for a refusal that
  // moved nothing and confirmed exactly that. The generic sentence is the right
  // answer for a reason nobody has heard of; it is the wrong one for a reason
  // this bundle is old enough to remember.
  already_delivered:
    "Dropbox already has this report, and this version of the app cannot re-file it. Nothing changed. Reload the page and try again.",
  delivery_backing_off:
    "This report's last delivery failed and it is waiting to try again. " +
    "Nothing changed. Re-file it once the delivery has settled.",
  delivery_in_progress:
    "This report's delivery is busy or waiting to retry. Nothing changed. Try again in a few minutes.",
  moved_meanwhile:
    "Somebody else re-filed this report while you were looking at it. Refresh to see where it is now.",
};

/**
 * The delivery states this bundle knows will actually send something.
 *
 * A SET rather than a negation of the two that do not, because the negation
 * answers "yes" for a state this bundle has never heard of and for a report
 * carrying no delivery record at all. The API's own docs say this vocabulary is
 * appended to and never narrowed, so a consumer has to tolerate a value it does
 * not know rather than assume the set is closed.
 */
/**
 * What a PM has to know BEFORE the tap, when Dropbox already holds a copy.
 *
 * Said unconditionally on the confirm step rather than only when `synced_at` is
 * set, and that is not caution for its own sake. The delivery state on the
 * report in hand is a snapshot: the sweeper ticks every thirty seconds, so a
 * report that rendered this panel as undelivered can finish delivering before
 * the confirm button is pressed. Branching the sentence on the fetched value
 * would drop it in exactly the window where it turns out to have been needed.
 *
 * It names who CAN remove the file. An earlier wording said the copy "cannot be
 * removed", which reads as a property of the world and is false: it is a
 * property of this app's Dropbox access, and the people reading the panel are
 * the ones who own that Dropbox.
 */
const DELIVERED_COPY_STAYS =
  "If Dropbox already has a copy, it stays in the old jobsite's folder. " +
  "This app cannot remove it; you can, from Dropbox.";

const DELIVERS = new Set(["pending", "retrying", "synced", "stuck", "failing"]);

const UNKNOWN_REFUSAL =
  "We could not confirm whether the report moved. Refresh the report and check its jobsite before trying again.";

/**
 * Re-file a report under a different jobsite, from the report itself.
 * Card 86bb0vkvw.
 *
 * A PEER of Rename rather than a line inside it, and that is a correction
 * rather than a preference. The sentence this control replaces
 * ("Filed under the wrong project? That cannot be changed yet") renders only
 * inside the rename FORM and only when the jobsite holds more than one report,
 * so the single-report case never saw it and everyone else only saw it after
 * reaching for the wrong tool.
 *
 * TWO STEPS, ALWAYS, and never one. A conditional number of taps keyed on a
 * delivery state the PM cannot see from the collapsed control is the thing
 * delete-report.tsx refuses out loud: "two confirmation patterns in one product
 * is one for a PM to get wrong on a jobsite". The second panel is also the only
 * place both jobsites are named together, which is the whole safety of an
 * operation whose most likely mistake is picking the wrong one of two
 * identically named rows.
 *
 * NOTHING GATES IT ON DELIVERY ANY MORE. This used to branch on `synced_at`,
 * because the server refused a report Dropbox already held. Since API 0.24.0 it
 * does not: the copy left behind is recorded and named on the delivery panel,
 * so the operation is available for every report and the confirm step carries
 * what it costs.
 *
 * `delivered` and `state` are still read, but only to describe what happens
 * NEXT, never to switch the control off. The distinction matters because the
 * neighbouring controls branch on a shared unsettled predicate that answers a
 * different question: a report delivered and then edited is `pending` WITH
 * `synced_at` set.
 */
export function MoveReportSection({ report }: { report: Report }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  const [movedNote, setMovedNote] = useState<string | null>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const reviewRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const selectId = useId();
  const consequencesId = useId();
  const errorId = useId();
  const reasonId = useId();

  const {
    data: projects,
    isPending: projectsPending,
    isError: projectsFailed,
    refetch: refetchProjects,
    isFetching: projectsFetching,
  } = useListProjects();

  const all = Array.isArray(projects) ? projects : [];

  // COMPUTED OVER THE WHOLE LIST, BEFORE the current jobsite is excluded, and
  // the order is the entire point. Excluding first removes the current jobsite
  // from its own collision group, so moving from one "Perry's" to the only
  // other "Perry's" would leave the destination reading as unique and drop the
  // detail that tells them apart, at the step that cannot be undone.
  const disambiguators = useMemo(() => disambiguatorsFor(all), [all]);
  const choices = all.filter((p) => p.id !== report.project_id);

  // "added" is not decoration. Without it the confirmation reads
  // "Perry's (Aug 3, 2026)" with nothing saying what the date IS, at the step
  // this file calls the one that cannot be undone. manage-projects.tsx already
  // writes it that way.
  const labelFor = (id: number, name: string) => {
    const extra = disambiguators.get(id);
    return extra ? `${name} (added ${extra})` : name;
  };

  const chosen = choices.find((p) => String(p.id) === target) ?? null;

  const { mutate, isPending, isError, error, reset } = useMoveReportToProject({
    mutation: {
      onSuccess: () => {
        // The same five keys the rename section invalidates, and for the same
        // reason: the jobsite name is denormalised into the report list, the
        // stats, the job panel and the filter bar's option list.
        queryClient.invalidateQueries({
          queryKey: getGetReportQueryKey(report.id),
        });
        queryClient.invalidateQueries({ queryKey: getListReportsQueryKey() });
        queryClient.invalidateQueries({
          queryKey: getGetReportStatsQueryKey(),
        });
        queryClient.invalidateQueries({ queryKey: getListProjectsQueryKey() });
        queryClient.invalidateQueries({
          queryKey: getListReportJobsQueryKey(),
        });
        setMovedNote(
          chosen
            ? `Report moved to ${labelFor(chosen.id, chosen.name)}.`
            : "Report moved.",
        );
        setConfirming(false);
        setOpen(false);
        requestAnimationFrame(() => openRef.current?.focus());
      },
    },
  });

  // Changing the destination clears a primed confirmation. Without this the
  // confirm panel keeps naming the jobsite it was opened for while the select
  // underneath it says something else.
  useEffect(() => {
    setConfirming(false);
  }, [target]);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  // Leaving the confirm step destroys the button under the finger, and without
  // this focus falls to <body>. delete-report.tsx carries the same effect for
  // the same transition; rename-project.tsx states the cost in this product's
  // terms, that on a phone the next swipe scrolls the page instead of moving
  // through the form.
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming && !isPending) {
      reviewRef.current?.focus();
    }
    wasConfirming.current = confirming;
  }, [confirming, isPending]);

  const delivered = report.dropbox_sync?.synced_at ?? null;
  const state = report.dropbox_sync?.state ?? null;

  // NO LONGER GATED ON DELIVERY. A report Dropbox already holds can be re-filed
  // since API 0.24.0; what it leaves behind is recorded and named on the
  // delivery panel. The only thing that still blocks the control is having
  // nowhere to move to.
  const blocked =
    choices.length === 0 && !projectsPending && !projectsFailed
      ? "No other jobsite to move this to. A jobsite is created with its first walkthrough."
      : null;

  /**
   * Mounted ALWAYS, and its text arrives later.
   *
   * report-detail.tsx records this page having shipped the other way once: a
   * live region rendered WITH its content is frequently missed, because the
   * announcement depends on the region already being observed when the text
   * lands. Named, because a bare `[aria-live]` selector matches several
   * elements on this page and throws in the browser gate, which reads as "not
   * measured" rather than as a failure.
   */
  const announcement = (
    <p data-live="report-moved" aria-live="polite" className="sr-only">
      {movedNote ?? ""}
    </p>
  );

  if (!open) {
    return (
      <>
        {announcement}
        <div className="space-y-1">
          <Button
            type="button"
            ref={openRef}
            variant="ghost"
            size="sm"
            onClick={() => {
              setTarget("");
              reset();
              setOpen(true);
            }}
            // A DIFFERENT icon from Rename's pencil, and full width rather than
            // a second chip beside it. Two ghost, small, uppercase mono controls
            // in one narrow row differing only by the word inside them is the
            // defect card 86bbhdt30 shipped a fix for, and these two answer the
            // same question with opposite blast radii: a rename relabels every
            // other PM's reports under this jobsite, a move touches one report.
            className="w-full justify-start rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation"
            aria-label={`Move the report for ${report.project_name} to another jobsite`}
          >
            <FolderInput className="w-3 h-3 mr-2" aria-hidden="true" />
            Move to another jobsite
          </Button>
          {/* The control is no longer disabled for a delivered report, so
              there is nothing to explain here. What the copy in the old folder
              costs is said on the confirm step, which is the last screen before
              the operation runs and the only one where it can change a mind. */}
        </div>
      </>
    );
  }

  return (
    <>
      {announcement}
      <div className="space-y-2">
        <Label
          htmlFor={selectId}
          className="font-bold uppercase text-xs tracking-wider"
        >
          Move to jobsite
        </Label>

        {projectsFailed ? (
          // The picker's treatment, NOT the rename section's. That component
          // fails soft because the list only sharpens a sentence; here the list
          // IS the operation, so a failed load is a dead end rather than a
          // degraded view.
          <div className="border-2 border-destructive/50 bg-destructive/5 p-3 space-y-2">
            <p className="text-xs font-mono text-destructive">
              Could not load the jobsites. Check your signal.
            </p>
            <RetryButton
              // The picker's failed-list panel, copied whole rather than
              // approximated: same border, same tint, same text colour, same
              // variant. RetryButton requires `variant` and supplies no
              // default, deliberately, so that a call site cannot silently
              // land on a pairing nobody measured.
              //
              // An earlier version of this comment cited the 4.00:1 figure in
              // error-panel.tsx as the reason. That measurement is of the
              // OUTLINE variant on the DESTRUCTIVE box, rgb(230,195,195) under
              // a press, and this control was on `bg-muted/40` at the time, so
              // the citation named the wrong variant and a surface it was not
              // taken on. Matching the picker means this pairing is the one
              // already on screen next door rather than a third invention.
              variant="outline"
              size="sm"
              label="Retry"
              // `isFetching`, not a pending flag: a list that had data once
              // never returns to pending, and this surface is exactly the one a
              // PM is most likely looking at when the retry does nothing
              // visible.
              isRetrying={projectsFetching}
              onRetry={() => void refetchProjects()}
            />
          </div>
        ) : projectsPending ? (
          <p className="text-xs font-mono text-muted-foreground">
            Loading jobsites…
          </p>
        ) : (
          <Select
            value={target}
            onValueChange={setTarget}
            disabled={isPending || choices.length === 0}
          >
            <SelectTrigger
              id={selectId}
              aria-describedby={`${consequencesId}${isError ? ` ${errorId}` : ""}`}
              className="w-full rounded-none font-mono min-h-11 touch-manipulation"
            >
              {/* No autoFocus, deliberately, and it is the opposite of the
                  rename field's correct choice. That one is a text input the PM
                  asked for by tapping Rename; opening this section must not
                  summon a keyboard that covers half a 390px screen. */}
              <SelectValue placeholder="Choose a jobsite" />
            </SelectTrigger>
            <SelectContent>
              {choices.map((p) => (
                <SelectItem
                  key={p.id}
                  value={String(p.id)}
                  className="min-h-11 touch-manipulation"
                >
                  {labelFor(p.id, p.name)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        <div
          id={consequencesId}
          className="text-xs font-mono border-2 border-border bg-muted/40 p-3 space-y-2"
        >
          <p className="break-words">
            Moves this report only. The other reports under{" "}
            {report.project_name} stay where they are.
          </p>
          {/* SIBLINGS, not the arms of a ternary. A report can be out of
              delivery scope AND have a delivery on the way, and the second fact
              went unsaid when this was one branch. */}
          {state === "excluded" && (
            <p className="text-muted-foreground">
              This report is older than the delivery cutoff, so moving it does
              not send it anywhere.
            </p>
          )}
          {state === "off" && (
            <p className="text-muted-foreground">
              Delivery to Dropbox is switched off here, so moving it does not
              send it anywhere.
            </p>
          )}
          {DELIVERS.has(state ?? "") && (
            // POSITIVE membership, never a negation of the two states above.
            // `state` is null for a report whose sync record is absent, and a
            // negation lets that fall through to a promise this bundle cannot
            // make. The same negation would silently swallow any state a newer
            // server adds, and the delivery vocabulary is documented as
            // appended to rather than closed.
            //
            // No clock in the copy. The wait is the quiet period measured from
            // the report's last edit, which a move deliberately does not touch,
            // so a freshly generated report waits out the rest of its own. "In
            // thirty seconds" was in an earlier draft and was simply false.
            <p className="text-muted-foreground">
              Dropbox gets it under the new jobsite, a few minutes after your
              last edit.
            </p>
          )}
        </div>

        {isError && (
          <p
            id={errorId}
            role="alert"
            className="text-xs font-mono text-destructive"
          >
            {REFUSAL_COPY[reasonOf(error) ?? ""] ?? UNKNOWN_REFUSAL}
          </p>
        )}

        {/* A switched-off control always says why, and this one is rendered
            rather than revealed by a tap: the button carries
            pointer-events-none, so a press cannot be answered by focusing a
            reason the way the rename form's Save does. */}
        {(blocked || !chosen) && (
          <p id={reasonId} className="text-xs text-muted-foreground">
            {blocked ?? "Choose a jobsite first."}
          </p>
        )}

        {confirming && chosen ? (
          <div className="space-y-2 border-t-2 border-border pt-3">
            {/* Both jobsites named, each with its disambiguator, because the
                mistake this operation exists to fix is picking the wrong one of
                two rows that read identically. */}
            <p className="text-xs font-mono break-words">
              Move this report from{" "}
              <strong>
                {labelFor(report.project_id, report.project_name)}
              </strong>{" "}
              to <strong>{labelFor(chosen.id, chosen.name)}</strong>?
            </p>
            {/* UNCONDITIONAL, not `{delivered && ...}`. See
                DELIVERED_COPY_STAYS: the delivery can complete between this
                panel rendering and the tap, which is precisely the case where
                the sentence was needed and a conditional would have hidden it.
                The cost of saying it when no copy exists is one line a PM
                reads and ignores. */}
            <p className="text-xs text-muted-foreground break-words">
              {DELIVERED_COPY_STAYS}
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <Button
                type="button"
                ref={confirmRef}
                size="sm"
                // NOT `disabled`, and the rule is dropbox-delivery.tsx's: a
                // control unavailable BEFORE the user arrives takes `disabled`
                // because there is no focus to lose, and one that becomes
                // unavailable WHILE IT HOLDS FOCUS takes aria-disabled plus a
                // press guard. This is the second kind by construction: the PM
                // has just pressed it, so focus is on it at the moment it goes
                // busy, and `disabled` would drop that focus to the body. On a
                // phone that means the next swipe scrolls the page instead of
                // moving through the form.
                aria-disabled={isPending}
                aria-busy={isPending}
                onClick={() => {
                  // The half aria-disabled cannot do on its own: it is advice
                  // to assistive technology and stops no press.
                  if (isPending) return;
                  // `blocked` is read from the report, which refetches on window
                  // focus with no staleTime. A PM who primes this, switches
                  // apps and comes back can return to a report that has since
                  // been delivered, so the second step has to re-check the
                  // condition the first step checked.
                  if (blocked) return;
                  mutate({
                    reportId: report.id,
                    data: {
                      project_id: chosen.id,
                      // The jobsite this panel NAMED one line above. The server
                      // refuses if the report has left it since, because the
                      // sentence the PM confirmed would otherwise have been a
                      // lie by the time it was honoured.
                      expected_project_id: report.project_id,
                    },
                  });
                }}
                className={`rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation ${
                  isPending ? "pointer-events-none" : ""
                }`}
                aria-label={`Move the report for ${report.project_name} to ${labelFor(chosen.id, chosen.name)}`}
              >
                {isPending && (
                  <Loader2
                    className="w-3 h-3 mr-2 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {isPending ? "Moving" : "Move report"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-disabled={isPending}
                onClick={() => {
                  if (isPending) return;
                  setConfirming(false);
                }}
                className={`rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation ${
                  isPending ? "pointer-events-none" : ""
                }`}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row gap-2">
            <Button
              type="button"
              ref={reviewRef}
              size="sm"
              // aria-disabled rather than disabled, so the control keeps its
              // name and its reason for a screen reader.
              aria-disabled={!chosen || Boolean(blocked)}
              // ALWAYS pointed at the reason, which is always rendered while
              // this is switched off. An earlier version dimmed nothing and
              // said nothing in the state every PM starts in, with no jobsite
              // chosen: a full-contrast 44px control that answers a tap with
              // absolute silence. `index.css` excludes aria-disabled from both
              // press utilities, so there is not even a tint to go on.
              aria-describedby={!chosen || blocked ? reasonId : undefined}
              onClick={() => {
                if (!chosen || blocked) return;
                setConfirming(true);
              }}
              className={`rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation ${
                !chosen || blocked ? "pointer-events-none opacity-50" : ""
              }`}
            >
              Review move
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setOpen(false);
                requestAnimationFrame(() => openRef.current?.focus());
              }}
              className="rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation"
            >
              Cancel
            </Button>
          </div>
        )}
      </div>
    </>
  );
}
