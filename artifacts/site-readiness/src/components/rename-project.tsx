import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2, Pencil } from "lucide-react";
import { deliveryIsUnsettled } from "@/lib/dropbox-delivery-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isNotFound } from "@/lib/api-errors";
import {
  useRenameProject,
  useListProjects,
  getGetReportQueryKey,
  getListReportsQueryKey,
  getGetReportStatsQueryKey,
  getListProjectsQueryKey,
  getListReportJobsQueryKey,
  type Report,
} from "@workspace/api-client-react";

/** Matches the server's cap. The server is the authority; this is the hint. */
const MAX_NAME = 120;

/**
 * Correct the jobsite name, from the report where a PM notices it is wrong.
 * Card 86bb4p7af.
 *
 * Here rather than on the heading, and rather than on a page of its own. The
 * `h1` sits inside the dark `bg-primary` hero and this app has no light-on-dark
 * `Input` treatment anywhere, so an editor there would be the first. The
 * sidebar is where every other editor on this page already lives.
 *
 * ONE step, not the two taps the delete controls use, and that is a deliberate
 * difference rather than an oversight. Removing a report cannot be undone;
 * renaming a jobsite can be undone by renaming it back. What a rename needs is
 * not a second tap but the CONSEQUENCES on screen before the first one, because
 * they reach further than this page: every other report filed under the same
 * jobsite, and the client's Dropbox.
 */
export function RenameProjectSection({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(report.project_name);
  /**
   * What to say after a rename lands, for a screen reader.
   *
   * The success moves focus back to the Rename control, which announces that
   * BUTTON rather than what happened. Without this a screen reader user hears
   * "Rename, button" and has no way to tell a save that landed from one that
   * silently did not.
   */
  const [renamedNote, setRenamedNote] = useState<string | null>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastProjectName = useRef(report.project_name);
  const queryClient = useQueryClient();
  const inputId = useId();
  const consequencesId = useId();
  const errorId = useId();
  const blockedId = useId();
  // The refusal has to ANSWER a tap, and focus is what answers it. See the
  // comment on the Save button for why a press tint cannot.
  const blockedRef = useRef<HTMLParagraphElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  // The reason is conditionally rendered, so focusing it creates a focus-LOSS
  // path that did not exist before: if the block clears while the PM is standing
  // on it, the element unmounts and focus falls to the document body. That is
  // not hypothetical here, the query client refetches on window focus with no
  // staleTime, so switching apps and back is enough. Proven by review with a
  // test that flips the fixture underneath. Same class as PR #68.
  const focusOnReason = useRef(false);

  // The blast radius comes from the project list, which is already the source
  // for the picker and is cached. Report does not carry the count and should
  // not: it is a property of the jobsite, not of this report.
  //
  // FAILS SOFT, and that is the point of the shape rather than defensiveness.
  // This is a SECOND request on a page that used to need one, so a projects
  // call that errors, or that a test stubs with something other than a list,
  // must not take the report page down with it. The count only sharpens a
  // sentence; without it the sentence is still true, just less specific. An
  // earlier version read `projects?.find(...)` and threw on any non-array,
  // which blanked the whole page and was caught by the finding-delete suite.
  const { data: projects } = useListProjects();
  const project = Array.isArray(projects)
    ? projects.find((p) => p.id === report.project_id)
    : undefined;
  const reportCount = project?.report_count ?? null;

  const { mutate, isPending, isError, error, reset } = useRenameProject({
    mutation: {
      onSuccess: () => {
        // Every one of these renders the jobsite name, and only the first is on
        // screen. The report list and the job panel both denormalise it, and
        // the filter bar's option list holds it behind a five minute staleTime
        // whose own comment says these keys only change when something is
        // CREATED. That sentence stopped being true with this feature, and it
        // is corrected in report-filters.tsx in the same commit.
        //
        // Invalidated, never setQueryData: the response here is a Project, and
        // a Report is not derivable from it.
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
        setEditing(false);
        setRenamedNote(`Project renamed to ${trimmed}.`);
        // Back to the control that opened this, which React is about to
        // re-render in place of the form. Without it focus lands on <body>.
        requestAnimationFrame(() => editRef.current?.focus());
      },
    },
  });

  // Reset the draft when the page moves to a different jobsite, never on every
  // render of the same one: the identity is tracked in a ref rather than left
  // to the dependency array, because a dep on `report` would wipe what the PM
  // is typing every time an unrelated save replaced the report object. Same
  // correction as delete-report.tsx.
  useEffect(() => {
    if (lastProjectName.current === report.project_name) return;
    lastProjectName.current = report.project_name;
    setDraft(report.project_name);
  }, [report.project_name]);

  const trimmed = draft.trim();
  const unchanged = trimmed === report.project_name;
  const blocked =
    trimmed.length === 0
      ? "Enter a name."
      : trimmed.length > MAX_NAME
        ? `${MAX_NAME} characters or fewer.`
        : unchanged
          ? "The name has not changed."
          : null;

  // Hand focus back when the reason disappears from under it. Without this the
  // PM is left on <body>, which on a phone means the next swipe scrolls the
  // page instead of moving through the form.
  const reasonShowing = Boolean(blocked) && !isPending;
  useEffect(() => {
    if (reasonShowing) return;
    if (!focusOnReason.current) return;
    focusOnReason.current = false;
    saveRef.current?.focus();
  }, [reasonShowing]);

  /**
   * Mounted ALWAYS, and its text changes later. Not rendered on success.
   *
   * report-detail.tsx documents this repo having shipped the other way once: a
   * live region that appears WITH its content is frequently missed, because the
   * announcement depends on the region already being observed when the text
   * arrives. It also has to sit outside the branch below, because the two
   * branches render different element types and React would remount it.
   */
  const announcement = (
    <p data-live="project-renamed" aria-live="polite" className="sr-only">
      {renamedNote ?? ""}
    </p>
  );

  if (!editing) {
    return (
      <>
        {announcement}
        <div className="space-y-1">
          <div className="flex items-start justify-between gap-2">
            <Label className="font-bold uppercase text-xs tracking-wider text-muted-foreground">
              Project
            </Label>
            <Button
              type="button"
              ref={editRef}
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(report.project_name);
                reset();
                setEditing(true);
              }}
              className="rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation shrink-0"
            >
              <Pencil className="w-3 h-3 mr-2" aria-hidden="true" />
              Rename
            </Button>
          </div>
          {/* break-words because this is free text a PM typed on a phone, and the
            sidebar is one narrow column at 390px. */}
          <p className="text-sm font-medium break-words">
            {report.project_name}
          </p>
        </div>
      </>
    );
  }

  const delivered = report.dropbox_sync?.synced_at ?? null;
  // Through the shared predicate rather than an `===` chain, because a chain
  // answers FALSE for any state added later and nothing goes red. That is not
  // hypothetical: it is what this line did when `failing` was added.
  const sync = report.dropbox_sync;
  const queued = sync ? deliveryIsUnsettled(sync.state) : false;

  return (
    <>
      {announcement}
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (isPending) return;
          if (blocked) {
            // Do not just return. A refused submit that changes nothing on
            // screen is the PM tapping a 44px control and getting silence,
            // which reads as a broken app rather than a refusal. Focus puts a
            // visible ring on the reason AND announces it, in one move.
            blockedRef.current?.focus();
            return;
          }
          mutate({ projectId: report.project_id, data: { name: trimmed } });
        }}
      >
        <Label
          htmlFor={inputId}
          className="font-bold uppercase text-xs tracking-wider"
        >
          Project Name
        </Label>
        <Input
          id={inputId}
          ref={inputRef}
          // Focused on the TRANSITION into edit mode, which is what autoFocus
          // does correctly here: the PM asked for this field by tapping Rename.
          // The picker refuses autoFocus for the opposite case, where the
          // keyboard would cover the video on mount.
          autoFocus
          autoComplete="off"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-describedby={`${consequencesId}${isError ? ` ${errorId}` : ""}`}
          disabled={isPending}
          className="font-mono bg-background border-2 focus-visible:ring-0 focus-visible:border-primary rounded-none min-w-0 touch-manipulation"
        />

        {/* Everything a rename reaches, before the tap rather than after it. */}
        <div
          id={consequencesId}
          className="text-xs font-mono border-2 border-border bg-muted/40 p-3 space-y-2"
        >
          <p className="break-words">
            {reportCount === null
              ? "Renames this project everywhere it appears, for everyone."
              : reportCount === 1
                ? "Renames this project on this report, for everyone."
                : `Renames this project on all ${reportCount} of its reports, for everyone.`}
          </p>
          {/* The escape hatch for the two cases a rename does NOT fix, and which
            the picker's own duplicate warning says are expected: filing under
            the wrong jobsite, and creating a near-duplicate of one that already
            existed. Renaming in either case silently relabels somebody else's
            reports. Only shown when there is somebody else to affect.

            A BACKUP POINTER, not the route to Move. This line is gated twice,
            on this form being open and on the jobsite holding more than one
            report, so a PM on a single-report jobsite never sees it and
            everybody else only sees it after reaching for the wrong tool. Move
            is a control of its own, directly below, for that reason. */}
          {reportCount !== null && reportCount > 1 && (
            <p className="text-muted-foreground">
              Filed under the wrong jobsite? Use Move to another jobsite, below.
            </p>
          )}
          {/* Dropbox, branched on what this report's delivery actually is. A
            caveat about a delivery that is not happening is noise on a phone,
            so the `off` and `excluded` states get nothing.

            The undelivered line says "unless a delivery is already under way"
            because that is a real race rather than a hedge: the sweeper reads
            the jobsite name when it picks a report up and freezes the Dropbox
            folder from that value after it claims, so a rename landing in
            between files under the OLD name anyway. A flat "it will file under
            the new name" is false in exactly that window, and it is the same
            window deleteReport's own copy already declines to pretend away.
            Raised by cross-model review. */}
          {delivered && (
            <p className="text-muted-foreground">
              Dropbox keeps the copy it already has, under the old name.
            </p>
          )}
          {/* SIBLING, not the other arm of a ternary. A report can have an
              older revision delivered AND a newer one still in flight, and
              that second fact went unsaid because the first won the ternary. */}
          {queued && (
            <p className="text-muted-foreground">
              {delivered
                ? "A newer version has not been sent yet. The new name reaches that one unless a delivery is already under way."
                : "Not sent to Dropbox yet. The new name reaches it unless a delivery is already under way."}
            </p>
          )}
        </div>

        {isError && (
          <p
            id={errorId}
            role="alert"
            className="text-xs font-mono text-destructive flex items-start gap-1.5"
          >
            <AlertCircle
              className="w-3 h-3 mt-0.5 shrink-0"
              aria-hidden="true"
            />
            {isNotFound(error)
              ? "This project no longer exists. Refresh to see the current list."
              : // Renaming is idempotent, so "try again" is safe advice here in a
                // way it is not on a delete. Said explicitly because the fetch
                // wrapper has no timeout and no retry, so a lost answer is
                // indistinguishable from a refusal.
                "Could not rename this project. Check your signal and try again."}
          </p>
        )}

        {blocked && !isPending && (
          <p
            id={blockedId}
            ref={blockedRef}
            onFocus={() => {
              focusOnReason.current = true;
            }}
            onBlur={() => {
              focusOnReason.current = false;
            }}
            // tabIndex -1 so a refused submit can move focus here without
            // adding a stop to the tab order. focus: rather than
            // focus-visible:, because programmatic focus does not always
            // satisfy focus-visible and the ring is the whole point.
            tabIndex={-1}
            className="text-xs font-mono text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary"
          >
            {blocked}
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            ref={saveRef}
            // aria-disabled rather than disabled, so the control keeps its
            // accessible name and its reason while a request is in flight.
            aria-disabled={Boolean(blocked) || isPending}
            // The reason, wired. This was declared and never used: the comment
            // above claimed the control "keeps its reason" while nothing
            // linked them, so a screen reader reached a refusing button with no
            // explanation. manage-projects.tsx got this right on the same day;
            // this file did not, and no test could see the difference.
            aria-describedby={blocked && !isPending ? blockedId : undefined}
            // The utility that disables pointer events is deliberately NOT in
            // this list (named in prose because Tailwind scans comments as
            // source and would emit the rule), so the tap reaches the handler.
            //
            // AND THAT ALONE BUYS NOTHING, which an earlier version of this
            // comment got wrong. Both elevate utilities in index.css exclude
            // [aria-disabled="true"], and this control sets that on the same
            // condition as the dimming, so no press tint can ever fire here.
            // Delivering the tap only matters because the handler now ANSWERS
            // it by focusing the reason. Raised by review after the first
            // version shipped a comment promising feedback the stylesheet
            // forbids.
            className={
              "rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation" +
              (blocked || isPending ? " opacity-50" : "") +
              // Pointer events are disabled ONLY while the write is in flight,
              // where there is no reason paragraph to focus and the handler
              // therefore has nothing to answer with. A tap there is a
              // double-submit to swallow, and this button already shows a
              // spinner and reads "Saving" while it happens. When the control
              // is blocked the tap IS delivered, because then the answer
              // exists. Raised by review: gating delivery on the whole disabled
              // condition made the in-flight tap reach a handler that could
              // only no-op.
              (isPending ? " pointer-events-none" : "")
            }
          >
            {isPending && (
              <Loader2
                className="w-3 h-3 mr-2 animate-spin"
                aria-hidden="true"
              />
            )}
            {isPending ? "Saving\u2026" : "Save"}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setEditing(false);
              setDraft(report.project_name);
              reset();
              requestAnimationFrame(() => editRef.current?.focus());
            }}
            className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
          >
            Cancel
          </Button>
        </div>
      </form>
    </>
  );
}
