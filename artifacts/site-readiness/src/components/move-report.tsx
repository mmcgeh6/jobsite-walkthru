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
import { isNotFound } from "@/lib/api-errors";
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
 * WHAT GATES IT IS `synced_at`, NOT the shared unsettled predicate that the
 * neighbouring controls branch on. They answer a different question: a report
 * delivered and then edited is `pending` WITH `synced_at` set, so the shared
 * predicate would offer a move the server refuses. A report already in a
 * general contractor's folder cannot be re-filed until the copy left behind is
 * accounted for, which is card 86bbq7e0g.
 */
export function MoveReportSection({ report }: { report: Report }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  const [movedNote, setMovedNote] = useState<string | null>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const selectId = useId();
  const consequencesId = useId();
  const errorId = useId();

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

  const labelFor = (id: number, name: string) => {
    const extra = disambiguators.get(id);
    return extra ? `${name} (${extra})` : name;
  };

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
        const chosen = choices.find((p) => String(p.id) === target);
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

  const delivered = report.dropbox_sync?.synced_at ?? null;
  const state = report.dropbox_sync?.state ?? null;

  const chosen = choices.find((p) => String(p.id) === target) ?? null;

  const blocked = delivered
    ? "Dropbox already has this report, so it cannot be re-filed yet."
    : choices.length === 0 && !projectsPending && !projectsFailed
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
            disabled={Boolean(delivered)}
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
          {/* A disabled control always says why. */}
          {delivered && (
            <p className="text-xs text-muted-foreground">
              Dropbox already has this report, so it cannot be re-filed yet.
            </p>
          )}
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
          <div className="border-2 border-border bg-muted/40 p-3 space-y-2">
            <p className="text-xs font-mono">
              Could not load the jobsites. Check your signal.
            </p>
            <RetryButton
              // `variant` is passed because RetryButton requires it and
              // supplies no default: its header records the ghost variant
              // measuring 4.00:1 on a tinted surface like this one, below the
              // floor index.css pins. The picker's own failed-list panel takes
              // outline here for the same reason.
              variant="outline"
              size="sm"
              label="Try again"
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
          {state !== "excluded" && state !== "off" && (
            // No clock. The wait is the quiet period measured from the report's
            // last edit, which a move deliberately does not touch, so a freshly
            // generated report waits out the rest of its own. "In thirty
            // seconds" was in an earlier draft of this and was simply false.
            <p className="text-muted-foreground">
              Dropbox gets it under the new jobsite, a few minutes after your
              last edit. A delivery already under way still lands under the old
              one.
            </p>
          )}
        </div>

        {isError && (
          <p
            id={errorId}
            role="alert"
            className="text-xs font-mono text-destructive"
          >
            {isNotFound(error)
              ? "That jobsite or report is no longer there. Refresh to see the current list."
              : // NOT "try again". A move that committed and lost its answer
                // reaches the same-jobsite refusal on a second tap, so the
                // operation is not idempotent from the PM's side even though
                // its effect is.
                "We could not confirm whether the report moved. Refresh the report and check its jobsite before trying again."}
          </p>
        )}

        {blocked && <p className="text-xs text-muted-foreground">{blocked}</p>}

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
                  mutate({
                    reportId: report.id,
                    data: { project_id: chosen.id },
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
              size="sm"
              // aria-disabled rather than disabled, so the control keeps its
              // name and its reason for a screen reader, and so a tap on it
              // still reaches the handler that says why.
              aria-disabled={!chosen || Boolean(blocked)}
              onClick={() => {
                if (!chosen || blocked) return;
                setConfirming(true);
              }}
              className={`rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation ${
                !chosen || blocked ? "pointer-events-none" : ""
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
