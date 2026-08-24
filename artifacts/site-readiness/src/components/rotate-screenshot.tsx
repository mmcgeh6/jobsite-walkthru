import { useState } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  useRotateFindingScreenshot,
  getGetReportQueryKey,
} from "@workspace/api-client-react";
import type { Report, Finding } from "@workspace/api-client-react";
import { statusOf } from "@/lib/api-errors";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Loader2, RotateCw } from "lucide-react";

/**
 * Turning a sideways screenshot the right way up, from the report screen.
 *
 * A project manager who turns the phone sideways part way through a walkthrough
 * gets sideways screenshots, and the extraction is faithful when it happens: the
 * video really is sideways there. The general contractor receives the picture
 * lying down.
 *
 * TAPS ARE LOCAL, ONE SAVE IS NOT. The obvious build sends a request per tap,
 * and on this product that is expensive in a way that is invisible from the
 * component: every write bumps the report's revision, and a moved revision
 * rebuilds the PDF and re-uploads it into the CLIENT'S OWN Dropbox folder. A PM
 * who turns a picture the wrong way and corrects it would push three or four
 * rebuilt documents at the contractor. So the preview is a CSS transform costing
 * nothing, and one request carries the angle they settled on.
 *
 * That is not the rejected "rotate in CSS and let the PDF disagree" design. This
 * transform persists nothing and is gone the moment the save lands; the saved
 * picture is turned in its bytes on the server, so the app and the document can
 * never disagree.
 *
 * It also removes two problems rather than solving them. There is no in-flight
 * gap to fill on every tap, and no second tap refused by a revision that the
 * first tap moved.
 */

const QUARTER_TURNS = [0, 90, 180, 270] as const;
type Quarter = (typeof QUARTER_TURNS)[number];

function nextQuarter(current: Quarter): Quarter {
  return QUARTER_TURNS[(QUARTER_TURNS.indexOf(current) + 1) % 4] as Quarter;
}

/**
 * BRANCHED ON THE STATUS, because "try again" is wrong advice for most of the
 * ways this fails, and a single sentence sends a PM into a loop on a jobsite.
 * Every one says the same first thing: nothing was changed.
 */
function failureMessage(err: unknown): string {
  const status = statusOf(err);
  if (status === 409) {
    return "This report changed while you had it open, so nothing was changed. Reload the report to see it.";
  }
  if (status === 410 || status === 404) {
    return "That picture is no longer available, so nothing was changed. Reload the report.";
  }
  return "That did not go through, so nothing was changed. Try again.";
}

export function rotationLabel(angle: Quarter): string {
  return angle === 0 ? "not turned" : `turned ${angle} degrees`;
}

export function RotateScreenshot({
  report,
  finding,
}: {
  report: Report;
  finding: Finding;
}) {
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState<string | null>(null);
  const [pending, setPending] = useState<Quarter | null>(null);

  const saved = (finding.screenshot_rotation ?? 0) as Quarter;
  const preview = pending ?? saved;
  const dirty = preview !== saved;

  // The turn STILL TO BE APPLIED, not the absolute angle. The picture behind
  // `screenshot_url` already carries `saved` in its bytes, so previewing the
  // absolute angle would turn an already-turned picture twice. Writing it as a
  // delta also makes the preview correct the instant a save lands, with nothing
  // to reset: `pending` and `saved` agree, so the delta is zero.
  const delta = (((preview - saved) % 360) + 360) % 360;

  const rotate = useRotateFindingScreenshot({
    mutation: {
      // ON THE HOOK, never on the call. React Query drops per-call callbacks
      // when the observing component unmounts, and this card unmounts on its
      // own success: the response is the new report, seeding it re-renders the
      // list, and a finding whose picture changed can take a different branch.
      // A per-call `onSuccess` would then never clear the preview and the card
      // would keep showing a transform on top of an already-turned picture.
      onSuccess: async (updated) => {
        const queryKey = getGetReportQueryKey(report.id);
        // CANCEL BEFORE SEEDING, or an older read wins the race. The session
        // probe refetches this report on window focus and on reconnect, both of
        // which happen constantly on a jobsite, so a GET can be in flight that
        // READ the report before this write committed. Seeding without
        // cancelling leaves that older response free to land afterwards and
        // overwrite the cache with the previous revision: the picture appears
        // to snap back to sideways with nothing pending, while the database and
        // the delivered PDF are turned, and the PM's next edit is refused for a
        // revision they never saw move. A paused fetch is parked rather than
        // dropped, so this covers the offline case too.
        await queryClient.cancelQueries({ queryKey });
        // SEED, do not merely invalidate. The response IS the new report, and
        // waiting for a second GET on a jobsite connection leaves the PM
        // looking at the old picture with no confirmation. A 204 means the
        // write landed and could not be read back, so there is nothing to seed
        // and the refetch is the recovery.
        if (updated && typeof updated === "object" && "revision" in updated) {
          queryClient.setQueryData(queryKey, updated);
        } else {
          queryClient.invalidateQueries({ queryKey });
        }
      },
    },
  });

  const save = () => {
    setFailed(null);
    // Every other write in this app guards on this. Without it React Query
    // pauses the mutation and nothing ever resolves, and a jobsite is where
    // that is the ordinary condition rather than the edge case.
    if (!onlineManager.isOnline()) {
      setFailed(
        "You are offline, so nothing was changed. Try again on signal.",
      );
      return;
    }
    rotate.mutate(
      {
        reportId: report.id,
        findingId: finding.id,
        data: { rotation: preview, expected_revision: report.revision },
      },
      {
        onError: (err) => setFailed(failureMessage(err)),
        // Clearing the pending angle belongs here rather than in the hook's
        // `onSuccess`, because it only paints the control it lives in. The
        // cache seed is what has to survive an unmount and that is on the hook.
        onSuccess: () => setPending(null),
      },
    );
  };

  if (!finding.screenshot_url) return null;

  return (
    // The extra bottom room is only there while something is pending, and it is
    // not decoration: three controls, one of them a filled primary, would
    // otherwise sit directly above the card's Delete with nothing but the
    // column's own padding between them. The picker below does the same for the
    // same adjacency.
    <div className={cn("mt-3", dirty && "mb-6")}>
      {dirty && (
        // SQUARE, deliberately, and that is what makes this need no arithmetic.
        // A quarter turn of anything contained in a square still fits the
        // square, so the preview never needs a scale computed from the
        // picture's own proportions and never clips the defect the finding is
        // about. The card's own image block is a wide box, where the same
        // transform would push a turned landscape picture out of frame.
        <div className="mb-2 w-32 h-32 bg-black flex items-center justify-center overflow-hidden">
          <img
            src={finding.screenshot_url}
            alt={`Preview: ${finding.title}, ${rotationLabel(preview)}`}
            width={128}
            height={128}
            loading="lazy"
            className="max-w-full max-h-full object-contain motion-safe:transition-transform motion-reduce:transition-none"
            style={{ transform: `rotate(${delta}deg)` }}
          />
        </div>
      )}
      {/* ARIA-DISABLED, NEVER `disabled`, on all three. The native attribute
          takes an element out of the tab order, so a control that switches
          itself off while it is the focused element hands focus to the document
          body: a keyboard or screen reader user loses their place mid-save, on
          a page of fifteen findings. The guard inside each handler is what
          actually stops a second tap; `aria-disabled` alone is advice to
          assistive technology and nothing else. A source sweep in
          `in-flight-focus.test.tsx` refuses any button that pairs a spinner
          with the native attribute, and it caught this component. */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn("min-h-11", rotate.isPending && "pointer-events-none")}
          aria-disabled={rotate.isPending}
          onClick={() => {
            if (rotate.isPending) return;
            setFailed(null);
            setPending(nextQuarter(preview));
          }}
        >
          <RotateCw className="w-4 h-4 mr-2" aria-hidden="true" />
          Turn right
        </Button>
        {dirty && (
          <>
            <Button
              type="button"
              size="sm"
              className={cn(
                "min-h-11",
                rotate.isPending && "pointer-events-none",
              )}
              aria-disabled={rotate.isPending}
              aria-busy={rotate.isPending}
              onClick={() => {
                if (rotate.isPending) return;
                save();
              }}
            >
              {rotate.isPending && (
                <Loader2
                  className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {rotate.isPending ? "Saving…" : "Save this way up"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn(
                "min-h-11",
                rotate.isPending && "pointer-events-none",
              )}
              aria-disabled={rotate.isPending}
              onClick={() => {
                if (rotate.isPending) return;
                setFailed(null);
                setPending(null);
              }}
            >
              Cancel
            </Button>
          </>
        )}
      </div>
      {/* THE REGION IS ALWAYS MOUNTED AND USUALLY EMPTY, which is two decisions
          rather than one. Mounted, because a live region that appears at the
          same moment as its first message is often not announced at all. Empty
          until there is news, because `sr-only` text is in the reading order
          like anything else: a sentence rendered on every finding would add
          fifteen hidden lines to a fifteen finding report, most of them saying
          that nothing has happened. The browser gate caught that as a duplicate
          of the finding's own title.

          The angle is IN the sentence rather than a bare "rotated", so a second
          announcement differs from the first and is not swallowed as a repeat. */}
      <p role="status" className="sr-only">
        {dirty
          ? `The picture for ${finding.title} is ${rotationLabel(preview)}, not saved yet.`
          : ""}
      </p>
      {failed && (
        // TEXT, no icon. An earlier version paired every one of these with a
        // no-signal glyph, so a revision conflict or a missing file read as a
        // connection problem and the answer it suggested was to go and find
        // bars. The sentence already branches; the picture did not. Every
        // sibling failure line in this app is text only.
        <p role="alert" className="mt-2 text-xs font-medium text-destructive">
          {failed}
        </p>
      )}
    </div>
  );
}
