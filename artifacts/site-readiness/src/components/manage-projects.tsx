import { useEffect, useId, useRef, useState, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2, Settings2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RetryButton } from "@/components/retry-button";
import { isConflict, isNotFound } from "@/lib/api-errors";
import { isRetryingAfterFailure } from "@/lib/query-retry";
import { disambiguatorsFor } from "@/lib/duplicate-project-names";
import {
  useListProjects,
  useDeleteProject,
  getListProjectsQueryKey,
  getListReportsQueryKey,
  getListReportJobsQueryKey,
  type Project,
} from "@workspace/api-client-react";

/**
 * Rename and removal for the jobsite list, inline on the dashboard.
 * Card 86bb4p7af.
 *
 * NOT A MODAL, and that is a repo decision rather than a preference. There are
 * no call sites for `ui/dialog`, `ui/alert-dialog`, `ui/sheet` or `ui/drawer`
 * anywhere outside `components/ui/`, and `report-editors.tsx` refuses one in
 * writing for the finding delete: "a dialog on a phone is heavier, easier to
 * dismiss by reflex, and untestable in jsdom... introducing one here would
 * leave two confirmation patterns for a PM to learn." This is the third
 * destructive control in the product and it uses the same two-tap shape as the
 * other two.
 *
 * On Recent Inspections rather than beside the picker. The picker lives inside
 * the upload card, which collapses to one column at 390px, so a control next to
 * it would sit between the jobsite a PM just chose and the Generate button they
 * are reaching for. This section sits below that card, next to the filter bar
 * that already renders the same names.
 *
 * REMOVE IS THE NARROW HALF. A jobsite is created inside its first report's own
 * transaction, so one only becomes empty after every report on it was deleted.
 * The far more common repair, a mistyped name, is a rename, and that lives on
 * the report itself where a PM notices it. The disabled reason below is what
 * connects the two: it offers to show the reports that are in the way, which is
 * where the rename control is.
 */
export function ManageProjectsSection({
  onShowProject,
}: {
  onShowProject: (projectId: number) => void;
}) {
  const [open, setOpen] = useState(false);
  /**
   * What was just removed, for a screen reader.
   *
   * The row and the button inside it unmount together, so the component that
   * did the work cannot announce it and focus has nowhere to land but the
   * heading. A sighted PM sees the row go; without this a screen reader user
   * gets silence and a list one item shorter, which is indistinguishable from a
   * removal that failed. Same rule as report-detail.tsx: the region is mounted
   * with the panel and its TEXT changes later, never rendered on success.
   */
  const [removedNote, setRemovedNote] = useState<string | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const panelId = useId();

  const projectsQuery = useListProjects();
  const { data: projects, isError, isFetching, refetch } = projectsQuery;
  // `isError` alone unmounts this panel the instant its own Retry is pressed.
  // See `isRetryingAfterFailure`.
  const failed = isError || isRetryingAfterFailure(projectsQuery);
  const isLoading = projectsQuery.isLoading && !failed;
  /**
   * Which rows carry a name another jobsite also uses (card 86bbetbae). Over
   * the whole loaded list, so the mark does not depend on what is on screen.
   */
  const disambiguators = useMemo(
    () => disambiguatorsFor(projects ?? []),
    [projects],
  );

  if (!open) {
    return (
      <Button
        type="button"
        ref={toggleRef}
        variant="outline"
        size="sm"
        aria-expanded={false}
        aria-controls={panelId}
        onClick={() => setOpen(true)}
        className="rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation shrink-0"
      >
        <Settings2 className="w-3 h-3 mr-2" aria-hidden="true" />
        Manage Projects
      </Button>
    );
  }

  return (
    <div id={panelId} className="w-full border-2 border-border bg-card p-4">
      <p aria-live="polite" className="sr-only">
        {removedNote ?? ""}
      </p>
      <div className="flex items-center justify-between gap-2 mb-3">
        <h3
          ref={headingRef}
          tabIndex={-1}
          className="text-sm font-bold uppercase tracking-wider outline-none"
        >
          Manage Projects
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded
          aria-controls={panelId}
          onClick={() => {
            setOpen(false);
            requestAnimationFrame(() => toggleRef.current?.focus());
          }}
          className="rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation"
        >
          Done
        </Button>
      </div>

      {isLoading && (
        <p className="text-xs font-mono text-muted-foreground flex items-center gap-2">
          <Loader2
            className="w-3 h-3 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          Loading projects…
        </p>
      )}

      {/* The picker's error shape, because the failure here is the same one:
          jobsite cellular. A Retry, and a sentence naming the likely cause. */}
      {failed && (
        <div className="border-2 border-destructive bg-destructive/10 p-3 space-y-2">
          <p className="text-xs font-mono text-destructive flex items-start gap-1.5">
            <AlertCircle
              className="w-3 h-3 mt-0.5 shrink-0"
              aria-hidden="true"
            />
            Could not load projects. Check your signal.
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
            // working a minute ago. Swapping to the helper here to save
            // re-renders was a correctness regression, caught by the review
            // bot and pinned by "says so even when the list had already
            // loaded once".
            isRetrying={isFetching}
            label="Retry"
            onRetry={() => void refetch()}
            className="rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation"
          />
        </div>
      )}

      {!isLoading && !failed && projects?.length === 0 && (
        <p className="text-xs font-mono text-muted-foreground">
          No projects yet. One is created with your first walkthrough.
        </p>
      )}

      {/* 8px of separation between rows, on the container and targeted at a row
          that FOLLOWS a row. Height alone does not stop an adjacent mis-tap,
          and the adjacent action here removes a different jobsite. */}
      <ul className="[&>li+li]:mt-2">
        {projects?.map((project) => (
          <li key={project.id}>
            <ProjectRow
              project={project}
              addedLabel={disambiguators.get(project.id) ?? null}
              onShowProject={onShowProject}
              onRemoved={(name) => {
                setRemovedNote(`Removed ${name}.`);
                // To the heading, never to a neighbouring Remove control: the
                // row that was focused is gone, and landing focus on another
                // destructive button straight after a destructive action is how
                // the second one happens by reflex.
                requestAnimationFrame(() => headingRef.current?.focus());
              }}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProjectRow({
  project,
  addedLabel,
  onShowProject,
  onRemoved,
}: {
  addedLabel: string | null;
  project: Project;
  onShowProject: (projectId: number) => void;
  onRemoved: (name: string) => void;
}) {
  // Holds the failed-upload count the confirmation was WRITTEN from, not a
  // boolean, and `null` rather than 0 is what means "not confirming": a jobsite
  // with nothing failed under it confirms at zero, and a falsy sentinel would
  // close the panel the moment it opened.
  //
  // Frozen at the tap that opens it, not read at the tap that confirms. The
  // list refetches on window focus with no staleTime, so an upload failing
  // while the PM is in another app can change this number underneath an open
  // question. Freezing keeps the sentence and the number sent identical to the
  // one that was read, and lets the server refuse rather than this component
  // quietly widening what was agreed to.
  const [confirming, setConfirming] = useState<number | null>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  /**
   * Where focus goes when the confirmation appears.
   *
   * This was the last of the product's three destructive confirmations without
   * it. The other two, the report delete and the finding delete, already move
   * focus into their confirm button and point its `aria-describedby` at the
   * question, which is what announces it; both carry a note saying an assertive
   * region on top of that would either speak twice or be cancelled by the focus
   * move. This one is now the same.
   *
   * It is not only an announcement. The Remove trigger UNMOUNTS when the
   * confirmation replaces it, so without somewhere to send focus it falls to
   * <body> and a keyboard user is dropped at the top of the page, on the one
   * action in this panel that cannot be undone. Measured before the fix: the
   * active element was the document body.
   */
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming !== null) confirmRef.current?.focus();
  }, [confirming]);

  /**
   * The detail that tells this jobsite from another of the same name, computed
   * once and used everywhere the name is spoken.
   *
   * IT HAS TO REACH THE DESTRUCTIVE MOMENT, not just the row. Raised by review:
   * the row carried the date while the Remove button's accessible name stayed
   * "Remove" for both, the confirmation read the same sentence for both, and so
   * did the announcement afterwards. A keyboard or screen-reader user moving
   * button to button, or anyone reading only the question, still got an
   * identical sentence at the one step that cannot be undone, which is exactly
   * the risk this card was opened for.
   */
  const named = addedLabel
    ? `${project.name} (added ${addedLabel})`
    : project.name;
  const reasonId = useId();
  // The CONFIRMATION's own id, separate from the two blocked reasons above.
  // All three used to share `reasonId`, and the confirmation is not mutually
  // exclusive with either of the others: the list refetches with no staleTime,
  // so a report landing while the question is open puts two elements with the
  // same id in the document. `aria-describedby` resolves to the FIRST, which
  // is the blocked reason, so the control that cannot be undone would be
  // described as "3 reports." and the sentence naming what the removal
  // destroys would never be read out.
  const confirmId = useId();
  // The refusal has to ANSWER a tap. Focus is what answers it: no press tint
  // can fire on this control, because both elevate utilities in index.css
  // exclude [aria-disabled="true"] and that is set on the same condition.
  const reasonRef = useRef<HTMLParagraphElement>(null);
  // The reason is conditionally rendered, so focusing it creates a focus-LOSS
  // path: if the block clears while the PM stands on it, the element unmounts
  // and focus falls to <body>. The query client refetches on window focus with
  // no staleTime, so an upload finishing while the PM is in another app is
  // enough to trigger it. Proven by review. Same class as PR #68.
  const focusOnReason = useRef(false);
  const queryClient = useQueryClient();

  const { mutate, isPending, isError, error, reset } = useDeleteProject({
    mutation: {
      onError: (err) => {
        // Both refusals are the server telling us the world moved, so both have
        // to refetch. A 404 means somebody already removed it, and leaving the
        // row on screen with a live Remove button while saying "already
        // removed" is worse than saying nothing. A 409 means something was
        // filed under it since this list was fetched, so the counts on screen
        // are stale and the control would stay enabled on a jobsite that will
        // refuse again. The 409 half was
        if (isNotFound(err) || isConflict(err)) {
          queryClient.invalidateQueries({
            queryKey: getListProjectsQueryKey(),
          });
        }
      },
      onSuccess: () => {
        // The picker and the filter bar both offer this name, and neither is
        // this component. The filter bar in particular holds its options behind
        // a five minute staleTime, so without this it keeps offering a jobsite
        // that no longer exists.
        queryClient.invalidateQueries({ queryKey: getListProjectsQueryKey() });
        queryClient.invalidateQueries({ queryKey: getListReportsQueryKey() });
        // The removal also sweeps this project's FAILED uploads, server side.
        // Without this the upload panel keeps offering a row the server has
        // already deleted, and dismissing it answers 404. Easy to miss because
        // that panel is a different component and usually off screen.
        queryClient.invalidateQueries({
          queryKey: getListReportJobsQueryKey(),
        });
        onRemoved(named);
      },
    },
  });

  /**
   * Where focus goes when the confirmation is ANSWERED.
   *
   * The confirm handler clears `confirming` before it calls `mutate`, so the
   * button being pressed unmounts in the same commit the request starts and
   * focus falls to <body>. The effect above cannot catch it: `confirming` is
   * already null by then. Both sibling destructive controls carry this same
   * third effect for the same reason.
   *
   * The row's own Remove control is mounted at that point, and
   * `pointer-events-none` does not block programmatic focus, so it is a real
   * target. It also puts the keyboard back beside the refusal sentence on the
   * path where nothing happened, which is the one that has something to read.
   */
  useEffect(() => {
    if (isPending) removeRef.current?.focus();
  }, [isPending]);

  // Both blockers, not just reports. `report_jobs.project_id` is RESTRICT too,
  // so deciding on the report count alone would show an ENABLED Remove on a
  // jobsite whose only blocker is an upload still running, and the server would
  // then refuse it. The reason and the refusal have to be computed from the
  // same set.
  const blockedReason =
    project.report_count > 0
      ? null // handled below, because this one carries a link
      : project.active_upload_count > 0
        ? "An upload for this project is still processing."
        : null;
  const blockedByReports = project.report_count > 0;
  const disabled = blockedByReports || blockedReason !== null || isPending;
  // A reason EXISTS only for the two blocked cases. In flight there is nothing
  // to focus, so a delivered tap could only no-op.
  const hasReason = blockedByReports || blockedReason !== null;

  useEffect(() => {
    if (hasReason) return;
    if (!focusOnReason.current) return;
    focusOnReason.current = false;
    removeRef.current?.focus();
  }, [hasReason]);

  return (
    <div className="border-2 border-border p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        {/* min-w-0 and break-words: an unbroken jobsite name a PM typed would
            otherwise push this row wider than a 390px screen, and there is no
            overflow-hidden here to clip it. */}
        <div className="min-w-0">
          <p className="text-sm font-medium break-words">{project.name}</p>
          {addedLabel && (
            /* Only when another jobsite carries this name. The report count
               below already differs sometimes, but two sites with the same name
               and the same count are exactly the pair this is for. */
            <p className="text-xs font-mono text-muted-foreground">
              Added {addedLabel}
            </p>
          )}
        </div>
        {confirming === null && (
          <Button
            type="button"
            ref={removeRef}
            variant="ghost"
            size="sm"
            aria-disabled={disabled}
            // Gated on a reason EXISTING, not on `disabled`. `disabled` also
            // covers the in-flight case, and no reason paragraph renders then,
            // so the old spelling pointed at an id that was not in the document
            // and a screen reader read no reason at all. Raised by review.
            aria-describedby={
              blockedByReports || blockedReason ? reasonId : undefined
            }
            // Two colliding rows would otherwise present one accessible name to
            // a screen reader moving button to button.
            aria-label={addedLabel ? `Remove ${named}` : undefined}
            onClick={() => {
              if (disabled) {
                // Not a bare return. A refused tap that changes nothing on
                // screen is indistinguishable from a broken control on a
                // phone. Focus rings the reason and announces it at once.
                reasonRef.current?.focus();
                return;
              }
              reset();
              setConfirming(project.failed_upload_count);
            }}
            // The utility that disables pointer events is deliberately absent
            // (named in prose because Tailwind scans comments as source and
            // would emit the rule), so the tap reaches the handler and the
            // handler answers it by focusing the reason. Delivering the tap on
            // its own would buy nothing: both elevate utilities exclude
            // [aria-disabled="true"], which is set here on the same condition,
            // so no press tint can fire on this control at all.
            //
            // NOT swept to every dimmed control in the app, and that is a
            // decision rather than an oversight. The in-flight controls (the
            // confirm button below, delete-report, the report editors) keep the
            // utility: a second tap DURING a write is a double-submit to
            // prevent, not a refusal to explain, and those already answer with
            // a spinner and a changed label. This applies only where the
            // control refuses and has a reason to give.
            className={
              "rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation shrink-0" +
              (disabled ? " opacity-50" : "") +
              // Delivered only when there is a reason to answer with. While the
              // write is in flight there is none, so the tap is swallowed the
              // way a double-submit should be. Raised by review: gating this on
              // the whole disabled condition sent the in-flight tap to a
              // handler whose focus call was a silent no-op.
              (disabled && !hasReason ? " pointer-events-none" : "")
            }
          >
            <Trash2 className="w-3 h-3 mr-2" aria-hidden="true" />
            Remove
          </Button>
        )}
      </div>

      {/* Why the control is unavailable, always visible, never a tooltip. The
          reports case carries a way out: applying the filter is how a PM gets
          from "I cannot remove this" to the reports, which is also where the
          rename control lives. */}
      {blockedByReports && (
        <div className="space-y-1">
          <p
            id={reasonId}
            ref={reasonRef}
            tabIndex={-1}
            onFocus={() => {
              focusOnReason.current = true;
            }}
            onBlur={() => {
              focusOnReason.current = false;
            }}
            className="text-xs font-mono text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary"
          >
            {project.report_count}{" "}
            {project.report_count === 1 ? "report" : "reports"}.
          </p>
          {/* Its own control on its own line rather than a link inside the
              sentence. Inline it could not carry the 44px floor without
              wrecking the line box, and this is a real touch target on a phone:
              it is the whole path from "I cannot remove this" to the reports,
              which is where the rename control lives. */}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onShowProject(project.id)}
            className="rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation -ml-2"
          >
            Show These Reports
          </Button>
        </div>
      )}
      {blockedReason && (
        <p
          id={reasonId}
          ref={reasonRef}
          tabIndex={-1}
          onFocus={() => {
            focusOnReason.current = true;
          }}
          onBlur={() => {
            focusOnReason.current = false;
          }}
          className="text-xs font-mono text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary"
        >
          {blockedReason}
        </p>
      )}

      {confirming !== null && (
        <div className="space-y-2">
          <p
            id={confirmId}
            className="text-sm font-medium border-2 border-destructive bg-destructive/10 p-3 break-words"
          >
            {confirming === 0
              ? `Remove ${named}? Nothing is filed under it. This cannot be undone.`
              : // Says what goes, and stops short of promising the footage is
                // there. The count is of ROWS: a failed upload's walkthrough
                // is held for a bounded time and a bounded number of bytes, so
                // some of these may already have been reclaimed. "any
                // walkthrough still stored" is true either way, where "its
                // walkthrough" would be a claim this component cannot check.
                //
                // The zero branch is unchanged, deliberately. It is correct
                // when it is reached, and this card is about it being reached
                // when something IS filed.
                `Remove ${named}? Its ${confirming} failed upload${
                  confirming === 1 ? "" : "s"
                } and any walkthrough${
                  confirming === 1 ? "" : "s"
                } still stored go with it. This cannot be undone.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setConfirming(null);
                reset();
                requestAnimationFrame(() => removeRef.current?.focus());
              }}
              className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
            >
              Cancel
            </Button>
            <Button
              type="button"
              ref={confirmRef}
              variant="destructive"
              aria-describedby={confirmId}
              aria-disabled={isPending}
              onClick={() => {
                if (isPending) return;
                // Cleared BEFORE the write, never in onSuccess. A primed button
                // surviving a failure turns the retry tap into a removal the PM
                // never confirmed. Same ordering as the other two destructive
                // controls, and it was measured on card 86bb0vkb3.
                setConfirming(null);
                mutate({
                  projectId: project.id,
                  // The number the sentence above was written from, so the
                  // server can refuse if more have arrived since. Reading it
                  // fresh here would agree with the server by construction and
                  // fence nothing.
                  params: { failed_uploads_seen: confirming },
                });
              }}
              className={
                "rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation" +
                (isPending ? " opacity-50 pointer-events-none" : "")
              }
            >
              {isPending && (
                <Loader2
                  className="w-3 h-3 mr-2 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {isPending ? "Removing\u2026" : "Remove"}
            </Button>
          </div>
        </div>
      )}

      {isError && (
        <p
          role="alert"
          className="text-xs font-mono text-destructive flex items-start gap-1.5"
        >
          <AlertCircle className="w-3 h-3 mt-0.5 shrink-0" aria-hidden="true" />
          {isConflict(error)
            ? // The server counted at the moment it refused, which is later
              // than the count this row is showing. Say what it said rather
              // than repeating a number that has just been proven stale.
              //
              // "Refresh to see it" was true while every 409 meant a report or
              // an active upload, because the row then renders both and
              // disables Remove, so the refetch this error already triggers
              // shows the PM something new. The stale-count refusal changes
              // nothing the row displays: the count lives in the confirmation,
              // so the only way to see what moved is to open the question
              // again. One sentence has to be true for all three, and the
              // refresh has already happened by the time this is read.
              "Something was filed under this project while you were looking. Check the jobsite again before removing it."
            : isNotFound(error)
              ? "This project was already removed."
              : // Deleting is not idempotent, so this cannot say "try again"
                // the way the rename can: the request may have landed.
                "Could not remove this project. Refresh to see whether it went."}
        </p>
      )}
    </div>
  );
}
