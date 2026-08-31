import { useEffect, useId, useRef, useState } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  useListFindingFrames,
  useChooseFindingFrame,
  getGetReportQueryKey,
  getListFindingFramesQueryKey,
  type Finding,
  type FrameStripEntry,
  type Report,
} from "@workspace/api-client-react";
import { statusOf } from "@/lib/api-errors";
import { bodyOrNull, useCommitOwnWrite } from "@/lib/own-write";
import { Button } from "@/components/ui/button";
import { Images, Loader2, WifiOff } from "lucide-react";

/**
 * Let a project manager replace a finding's screenshot with another moment.
 *
 * WHY THIS IS AN INLINE DISCLOSURE AND NOT A MODAL. Nothing in this app uses a
 * Radix `Sheet`, `Drawer` or `Dialog` today, and a first one brings a focus
 * trap, a scroll lock, the iOS body-scroll bug and two more jsdom shims, for a
 * surface that fits perfectly well inside the card it belongs to. It also
 * forces the confirm step to be an overlay INSIDE an overlay, which is a focus
 * trap nested in a focus trap. The two-step inline button this file uses is the
 * pattern the finding editors already established, with its own written
 * reasoning about native dialogs on a phone.
 *
 * WHY THE TRIGGER IS ON THE READ-ONLY CARD rather than inside the editor.
 * Choosing bumps the report revision, and every open editor froze its own copy
 * of that revision when it opened. A trigger inside the editor would therefore
 * make the PM's own tap refuse their next save, with a banner about the report
 * having changed, for a change they made themselves. This product has already
 * paid once for a message that named a colleague for somebody's own edit.
 *
 * WHY IT RENDERS ON EVERY FINDING, including the ones with nothing to offer.
 * `frames` carries five distinct reasons and four of them are absences. Hiding
 * the control on those makes every one of those reasons unreachable, so a PM
 * never learns the feature exists and never finds out WHY a particular finding
 * has no strip. Most of the board answers `never_captured` for the first weeks,
 * and that has to read as a report that predates a feature rather than as
 * something broken.
 */

/**
 * What each absence says, in the PM's terms rather than the system's.
 *
 * KEYED ON THE GENERATED UNION, not on `string`. A sixth reason added to the
 * contract is then a compile error here rather than a silent fall-through to a
 * generic sentence, which is the outcome the availability enum argues hardest
 * against: every absence has to say WHICH one it is.
 *
 * "This picture was already replaced" names no actor, deliberately. Nothing
 * records WHO chose, so "you" is wrong for any second person on the account,
 * and this product has already paid once for a message that blamed a colleague
 * for somebody's own edit.
 */
type AbsenceReason = NonNullable<
  Extract<Finding["frames"], { available: false }>["reason"]
>;

const REASON_COPY: Record<AbsenceReason, string> = {
  never_captured: "No other frames were captured for this finding",
  manual_photo: "This is a photo, so there is no video moment to change",
  extraction_failed: "No screenshot could be taken for this finding",
  expired: "The other frames have been released",
  chosen: "This picture was already replaced",
};

/**
 * What to tell a PM when a choice or a restore does not go through.
 *
 * FOUR ANSWERS, because three of them make "try again" wrong advice. A 409
 * means the report moved or a frame was already picked, a 410 means the strip
 * is gone, and a 404 means the frame is not there any more: retrying any of
 * those fails identically for ever, and a single sentence sends somebody into a
 * loop on a jobsite. Only a transport failure or a 5xx is worth another tap.
 *
 * Every one of them says the same first thing, which is the part that matters
 * most on a destructive action: nothing was changed.
 */
function failureMessage(err: unknown): string {
  const status = statusOf(err);
  if (status === 409) {
    return "This report changed while you had it open, so nothing was changed. Reload the report to see it.";
  }
  if (status === 410 || status === 404) {
    return "Those frames are no longer available, so nothing was changed. Reload the report.";
  }
  return "That did not go through, so nothing was changed. Try again.";
}

/** `-4s`, `+2s`, or whatever the caller wants to call the moment itself. */
function offsetLabel(
  relativeMs: number,
  zero = "the moment described",
): string {
  const seconds = Math.round(relativeMs / 1000);
  if (seconds === 0) return zero;
  return seconds < 0 ? `${seconds}s` : `+${seconds}s`;
}

/**
 * The CSS turn that puts a RAW CANDIDATE frame at the angle the PM has already
 * chosen for this finding.
 *
 * ONLY A CANDIDATE, and getting this wrong is the trap. A finding's own
 * `screenshot_url` already serves bytes that were physically turned on disk at
 * save time, which is the whole premise of the rotation feature, so applying
 * this to it would turn the picture a SECOND time. The alternates are raw frames
 * straight off the strip and have never been turned at all. The two share one
 * image element in the preview below, which is exactly how a single unconditional
 * transform would have gone wrong for every finding a PM has ever turned.
 *
 * A quarter turn also gets a SQUARE ENVELOPE. A transform runs after layout and
 * does not exchange the element's width and height, so turning a box that was
 * fitted wide leaves it sticking out of a container that is not square. Bounding
 * both axes by the same value makes a quarter turn map the box onto itself. A
 * half turn changes no dimension and needs none of this.
 *
 * NOT MOTION, so it is deliberately exempt from a reduced-motion preference.
 * Nothing here animates and nothing transitions: this is the picture's
 * orientation, the same way its width is, and honouring a motion preference by
 * leaving it on its side would hand somebody a sideways photograph because they
 * asked for fewer animations.
 *
 * `transform-origin` is left at its default of centre, which is the correct one:
 * the image is centred in its box by its fit mode, so turning it about the
 * middle keeps it there. Anything else would swing it out of the container the
 * envelope above was sized for.
 */
function candidateTurn(
  rotation: number | undefined,
): React.CSSProperties | undefined {
  if (!rotation) return undefined;
  const style: React.CSSProperties = { transform: `rotate(${rotation}deg)` };
  if (rotation === 90 || rotation === 270) {
    // BOUNDED IN CONTAINER UNITS, never in per cent.
    //
    // `100%` looks like the obvious way to say "no wider than the box I am in",
    // and for `max-height` it silently means nothing at all: a percentage height
    // resolves against the parent's height, the preview box is sized by its
    // contents, so the whole `min()` computes to none and the cap disappears.
    // Measured in a browser on this exact markup: with a percentage the turned
    // picture painted 508px wide inside a 286px box, overflowing by 111px on
    // each side and being cropped there by the clip. With a container unit it
    // painted 286px. It shipped once in the percentage form.
    //
    // `cqw` is a share of the CONTAINER'S OWN WIDTH, which is a real length on
    // both axes, so bounding both by the same value makes a quarter turn map the
    // box onto itself. The parent declares the containment this depends on.
    style.maxWidth = "min(45vh, 100cqw)";
    style.maxHeight = "min(45vh, 100cqw)";
  }
  return style;
}

export function FramePicker({
  report,
  finding,
}: {
  report: Report;
  finding: Finding;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [showingCurrent, setShowingCurrent] = useState(false);
  // The revision the PM is CONFIRMING AGAINST, frozen when they arm the action.
  //
  // Not read at send time, and the difference is the whole point of a two-step
  // confirm on a destructive action. The report refetches on window focus and on
  // reconnect, so between the two taps a newer revision can arrive; sending that
  // one would mean the server accepts a change confirmed against a document the
  // PM never saw. Frozen, a report that moved underneath them is refused with a
  // conflict, which is the correct answer. This repository has the same lesson
  // written down twice already about the finding editors.
  const [confirming, setConfirming] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<
    "loading" | "ready" | "failed"
  >("loading");
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  // The revision the outcome message describes, or null for no message.
  //
  // KEYED RATHER THAN A BOOLEAN, because a boolean is never false again once
  // set: a PM who replaces a picture and then puts the original back was left
  // reading "The picture was replaced" above a control that had just undone it.
  const [choseAt, setChoseAt] = useState<number | null>(null);
  const railId = useId();
  const queryClient = useQueryClient();
  const commitOwnWrite = useCommitOwnWrite();

  // OPTIONAL CHAINING ON A REQUIRED FIELD, which normally would be papering
  // over a contract violation and here is proportionality. `frames` has been
  // required on Finding since 0.16.0 and the server always populates it, so an
  // absent block means something upstream is already broken. The question is
  // what a broken block should COST: reading it bare throws inside the findings
  // list, React unmounts the whole list, and a PM loses every finding in the
  // report because one control had nothing to render. The browser gate caught
  // exactly that against a fixture that had drifted from the contract.
  const available = finding.frames?.available === true;
  const reason = available ? null : finding.frames?.reason;

  // OPEN IS LOCAL STATE and is never derived from `frames.available`. On a
  // successful choose that flag flips to false, so a panel whose existence
  // depended on it would unmount ITSELF mid-success: the confirmation would
  // never render, and focus would land on `body` because the element it was
  // returning to had gone.
  const strip = useListFindingFrames(report.id, finding.id, {
    query: {
      queryKey: getListFindingFramesQueryKey(report.id, finding.id),
      enabled: open && available,
      // No retry override. The app-wide client already carries
      // `shouldRetryQuery`, which knows not to retry a 404 and cost a PM seven
      // seconds of loading bar on a dead link. A local `retry: 1` would replace
      // that considered policy with a worse one for no reason.
    },
  });

  const choose = useChooseFindingFrame({
    mutation: {
      onSuccess: async (updated, variables) => {
        // SEED, do not merely invalidate. The response IS the new report, which
        // is the whole reason this operation answers with one, and waiting for
        // a second GET on a jobsite connection leaves the PM looking at the old
        // picture with no confirmation after an irreversible tap. A 204 means
        // the write landed and could not be read back, so there is nothing to
        // seed and the refetch is the recovery. `commitOwnWrite` carries both
        // branches, and announces the write so that an editor open elsewhere on
        // this page does not refuse its next save over a revision the PM moved
        // themselves by choosing a frame.
        await commitOwnWrite(
          variables.reportId,
          variables.data.expected_revision,
          bodyOrNull(updated),
        );
        // REMOVED, not invalidated. Those rows were reclaimed in the same
        // commit, so a refetch can only 404, and an invalidate fires it while
        // the query is still mounted.
        queryClient.removeQueries({
          queryKey: getListFindingFramesQueryKey(report.id, finding.id),
        });
      },
      onError: () => {
        // A 409 means the report moved. Without this the stale revision is sent
        // again on every retry and the PM cannot ever succeed.
        queryClient.invalidateQueries({
          queryKey: getGetReportQueryKey(report.id),
        });
      },
    },
  });

  // Reset where the action STARTS rather than watching a flag fall. A save that
  // resolves quickly commits its pending and error states together, so an
  // effect watching `isError` go false never runs, and the stale message stays
  // on screen. The finding editors carry the same note for the same reason.
  const armedRevision = confirming;

  const beginChoose = () => {
    setFailed(null);
    if (!onlineManager.isOnline()) {
      setFailed(
        "You are offline, so nothing was changed. Try again on signal.",
      );
      setConfirming(null);
      return;
    }
    if (selected === null || armedRevision === null) return;
    choose.mutate(
      {
        reportId: report.id,
        findingId: finding.id,
        data: {
          frame_index: selected,
          expected_revision: armedRevision,
        },
      },
      {
        onError: (err) => {
          setConfirming(null);
          // BRANCHED ON THE STATUS, because "try again" is wrong advice for
          // three of the four ways this fails. A 409 or a 410 fails identically
          // on every retry, so a single message sends the PM into a loop
          // against a report that has moved or a strip that is gone.
          setFailed(failureMessage(err));
        },
        onSuccess: () => {
          setConfirming(null);
          setOpen(false);
          // NOT back to the trigger, and this is the one place where the
          // obvious move is wrong. A successful choice flips this finding's
          // frames to `chosen`, so the branch holding that trigger unmounts on
          // the very next render and `focus()` would land on `body`: the PM
          // loses their place on the page and a screen reader is left
          // announcing nothing. Focus goes to the outcome line instead, which
          // is rendered by the branch that REPLACES this one and is therefore
          // still there when the render settles.
          setChoseAt(report.revision);
        },
      },
    );
  };

  // A selection that stops existing (the strip refetched and the frame is gone)
  // must not leave a primed confirm behind pointing at nothing.
  const frames: FrameStripEntry[] = strip.data?.frames ?? [];
  useEffect(() => {
    if (selected !== null && !frames.some((f) => f.frame_index === selected)) {
      setSelected(null);
      setConfirming(null);
    }
  }, [frames, selected]);

  const current = frames.find((f) => f.frame_index === selected) ?? null;

  // Fired after the render that swapped the branches, which is why it is an
  // effect rather than a call inside `onSuccess`: at the moment the mutation
  // resolves, the element below does not exist yet.
  useEffect(() => {
    if (choseAt !== null) outcomeRef.current?.focus();
  }, [choseAt, available]);

  if (!available) {
    return (
      <div className="mt-3">
        {choseAt !== null && choseAt === report.revision - 1 && (
          <p
            ref={outcomeRef}
            tabIndex={-1}
            role="status"
            className="text-xs font-medium mb-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            The picture for “{finding.title}” was replaced.
          </p>
        )}
        {/* TEXT, not a disabled button. The reason is visible rather than in
            a title attribute, because a title never appears on a touch screen,
            and it is a paragraph rather than a dead control because the native
            `disabled` attribute takes an element out of the tab order: the one
            thing here whose whole purpose is to explain WHY would have been the
            one thing a keyboard or screen reader user could not reach. */}
        <p className="flex min-h-11 items-center gap-2 border border-border px-3 py-2 text-xs text-muted-foreground">
          <Images className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
          <span>
            {reason ? REASON_COPY[reason] : "No other frames are available"}
          </span>
        </p>
      </div>
    );
  }

  return (
    <div className="mt-3">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11 w-full justify-start"
        aria-expanded={open}
        aria-controls={open ? railId : undefined}
        onClick={() => {
          setOpen((o) => !o);
          setFailed(null);
          setConfirming(null);
        }}
      >
        <Images className="w-4 h-4 mr-2 flex-shrink-0" aria-hidden="true" />
        <span className="text-xs">
          {open
            ? "Close the other frames"
            : `Show ${finding.frames.count} other ${
                finding.frames.count === 1 ? "frame" : "frames"
              }`}
        </span>
      </Button>

      {open && (
        // `mb-6`, and it is not decoration. The card's Edit and Delete row
        // renders immediately below this, and its own comment says a
        // destructive control adjacent to the one a PM taps constantly is the
        // mis-tap the card's acceptance criteria rule out. With the confirm
        // armed there are then two red full-width controls stacked in the thumb
        // zone, so this panel owns the separation it creates.
        <div
          id={railId}
          className="mt-3 mb-6 space-y-3 border-2 border-border p-3"
        >
          {/* `fetchStatus`, not `isPending` alone. A query PAUSED because the
              browser is offline is also pending, so the two states would draw
              at once and the offline sentence would sit under a spinner
              contradicting it. */}
          {strip.isPending && strip.fetchStatus === "fetching" && (
            <p
              role="status"
              className="text-xs font-mono flex items-center gap-2"
            >
              <Loader2
                className="w-4 h-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              Loading frames…
            </p>
          )}

          {/* OFFLINE IS ITS OWN STATE, not a spinner. React Query PAUSES a query
              when the browser is offline: the query function is never called,
              so there is no error and no resolution, and a spinner would spin
              for ever. On a jobsite that is the normal condition, not an edge
              case. */}
          {strip.fetchStatus === "paused" && (
            <p
              role="status"
              className="text-xs font-mono flex items-center gap-2"
            >
              <WifiOff className="w-4 h-4" aria-hidden="true" />
              You are offline. The frames will load when you have signal.
            </p>
          )}

          {strip.isError && (
            <div role="alert" className="space-y-2">
              <p className="text-xs">Could not load the other frames.</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => strip.refetch()}
              >
                Try again
              </Button>
            </div>
          )}

          {strip.isSuccess && frames.length === 0 && (
            <p className="text-xs">
              The other frames were released while this was open.
            </p>
          )}

          {frames.length > 0 && (
            <>
              {/* THE PREVIEW IS THE INSTRUMENT, not the rail. At rail height a
                  thumbnail resolves "is this a wall" and not "is the crack in
                  this wall visible", which is the exact discrimination this
                  feature exists to enable.

                  Fitted, never cropped: the card crops its screenshot and the
                  PDF does not, so judging a crop here would mean picking a
                  frame whose subject the delivered document then cuts off.
                  (Both fit modes are described rather than named here, because
                  Tailwind v4 scans comments and a name becomes a real rule.) */}
              {/* The preview is the instrument the decision is made from, and
                  it is a full-size JPEG over a jobsite connection. Without
                  these two states the PM watches an unexplained black box. */}
              {/* CLIPPED, belt and braces. The turn below is bounded so it
                  cannot reach past this box, and if that arithmetic is ever
                  broken the picture stops at the edge instead of crossing the
                  controls underneath it. */}
              <div
                className="relative bg-black min-h-[220px] flex items-center justify-center overflow-hidden"
                // THE CONTAINMENT THE TURN'S ENVELOPE MEASURES AGAINST. Without
                // it `cqw` falls back to the nearest ancestor that does declare
                // one, or to the viewport, and a quarter turn stops being bounded
                // by the box it has to fit inside.
                style={{ containerType: "inline-size" }}
              >
                {previewState === "loading" && current && !showingCurrent && (
                  <p
                    role="status"
                    className="absolute inset-0 flex items-center justify-center gap-2 text-xs text-white"
                  >
                    <Loader2
                      className="w-4 h-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                    Loading this frame…
                  </p>
                )}
                {previewState === "failed" && current && !showingCurrent && (
                  <p
                    role="alert"
                    className="text-xs text-white p-6 text-center"
                  >
                    This frame could not be loaded. Pick another, or reload the
                    report.
                  </p>
                )}
                {/* NEVER `src=""`. A browser resolves an empty src to the
                    current document, fetches the HTML a second time, fails to
                    decode it and paints a broken image, while the alt text goes
                    on claiming a picture is there. A finding whose extraction
                    failed has no screenshot at all, and that is a real state
                    with its own reason in the availability enum. */}
                {showingCurrent && !finding.screenshot_url ? (
                  <p className="text-xs text-white p-6 text-center">
                    This finding has no picture yet.
                  </p>
                ) : (
                  <img
                    src={
                      showingCurrent || !current
                        ? (finding.screenshot_url as string)
                        : current.full_url
                    }
                    alt={
                      showingCurrent || !current
                        ? "The picture this finding shows now"
                        : `Frame at ${offsetLabel(current.relative_ms)}`
                    }
                    onLoad={() => setPreviewState("ready")}
                    onError={() => setPreviewState("failed")}
                    // NO hardcoded 1280x720. Declaring a landscape box makes
                    // the panel jump from wide to tall under the thumb when a
                    // portrait frame lands. The container reserves the height
                    // instead, so either orientation settles into one box.
                    className="max-h-[45vh] w-full object-contain"
                    // THE CANDIDATE ONLY. `showingCurrent || !current` is the
                    // same condition that picks the source two lines up, and it
                    // has to be the same one: the finding's own picture is
                    // already turned in its bytes, so a turn applied here would
                    // be the second.
                    style={
                      showingCurrent || !current
                        ? undefined
                        : candidateTurn(finding.screenshot_rotation)
                    }
                  />
                )}
                <span className="absolute top-2 left-2 bg-black/80 text-white font-mono text-[10px] uppercase px-2 py-1">
                  {showingCurrent || !current ? "Now" : "Selected"}
                </span>
              </div>

              {/* A/B IN THE SAME RECTANGLE. Side by side at 390px gives each
                  image 187px and defeats the point. Tap to toggle, never
                  press-and-hold (which collides with the iOS long-press image
                  menu) and never hover (which does not exist on a phone).

                  There is no crossfade, under any motion preference: a fade
                  makes two frames look more alike than they are, which is the
                  opposite of what a comparison needs. */}
              {selected === null && (
                <p className="text-xs">
                  Pick a frame below to see it at full size and compare it with
                  the picture this finding shows now.
                </p>
              )}

              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`min-h-11 w-full ${
                  !current ? "pointer-events-none opacity-50" : ""
                }`}
                aria-pressed={showingCurrent}
                aria-disabled={!current}
                onClick={() => {
                  // The refusal in the handler, matching this app's convention:
                  // `pointer-events-none` stops a tap and this stops the
                  // keyboard, because `aria-disabled` is advice to assistive
                  // technology and blocks nothing on its own.
                  if (!current) return;
                  setShowingCurrent((s) => !s);
                }}
              >
                {/* A STABLE LABEL. A toggle whose text changes with its own
                    state is announced as a different control each time it is
                    pressed, and `aria-pressed` already carries the state. Which
                    image is showing is said by the chip on the picture, where
                    somebody looking at it will actually read it. */}
                Compare with the picture it shows now
              </Button>

              {/* One tab stop, not one per frame. Arrow keys move the selection, which
                  also moves the preview, so the keyboard path is the same act
                  as the touch path rather than a parallel one. */}
              <div
                role="radiogroup"
                aria-label="Other frames from around this moment"
                className="flex gap-2 overflow-x-auto overscroll-x-contain pb-2"
                onKeyDown={(e) => {
                  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
                  if (!keys.includes(e.key)) return;
                  e.preventDefault();

                  // FROM THE FOCUSED TILE, not from `selected`. They are the
                  // same once a PM has chosen one and they are NOT the same
                  // before that: with nothing selected, computing from
                  // `selected` gives -1, and an arrow press then lands back on
                  // the tile that already had focus. The rail looks frozen on
                  // the first keystroke, which is the one that decides whether
                  // somebody keeps using the keyboard.
                  const tiles = Array.from(
                    e.currentTarget.querySelectorAll<HTMLButtonElement>(
                      '[role="radio"]',
                    ),
                  );
                  const at = Math.max(
                    0,
                    tiles.indexOf(document.activeElement as HTMLButtonElement),
                  );
                  const to =
                    e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? frames.length - 1
                        : e.key === "ArrowRight"
                          ? Math.min(frames.length - 1, at + 1)
                          : Math.max(0, at - 1);

                  const target = frames[to];
                  if (!target) return;
                  setSelected(target.frame_index);
                  setShowingCurrent(false);
                  setConfirming(null);
                  setPreviewState("loading");
                  // Focus MOVES WITH the selection. Without this the tile that
                  // had focus keeps it while its `tabIndex` flips to -1, so the
                  // next Tab leaves the rail from a node that is no longer part
                  // of it and the next arrow press computes from the wrong
                  // place.
                  tiles[to]?.focus();
                }}
              >
                {frames.map((f) => {
                  const isSelected = f.frame_index === selected;
                  return (
                    <button
                      key={f.frame_index}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      tabIndex={
                        isSelected || (selected === null && f === frames[0])
                          ? 0
                          : -1
                      }
                      onClick={() => {
                        setSelected(f.frame_index);
                        setShowingCurrent(false);
                        setConfirming(null);
                        setPreviewState("loading");
                      }}
                      // The selection cue is drawn OUTSIDE the picture and is
                      // not carried by colour alone. A 2px border on a
                      // photograph is a dark line on unpredictable dark content
                      // in sunlight, and this theme's primary is near-black in
                      // the light theme. `box-content` keeps the image from
                      // painting over the border it sits inside.
                      //
                      // FOCUS IS DRAWN ON THE OUTLINE, and the selection on the
                      // ring, so the two compose instead of replacing each
                      // other. Every other focusable node in this file uses the
                      // ring for focus; a tile cannot, because the ring is
                      // already carrying "this is the chosen frame" and a
                      // focused-and-selected tile would have lost one of the
                      // two cues. It matters most in the state that is easy to
                      // miss: before anything is chosen the FIRST tile is the
                      // tab stop and is NOT selected, so without this, tabbing
                      // into the rail landed on a tile wearing no app cue at
                      // all.
                      className={`flex-shrink-0 min-h-11 min-w-11 box-content touch-manipulation rounded-none border-2 p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                        isSelected
                          ? "border-foreground ring-2 ring-foreground ring-offset-1"
                          : "border-transparent"
                      }`}
                      aria-label={`Frame ${f.frame_index}, ${offsetLabel(
                        f.relative_ms,
                      )}`}
                    >
                      <img
                        src={f.thumb_url}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        width={100}
                        height={100}
                        // CONTAIN, not cover. The capture pass caps the
                        // frame's LONGER EDGE, so a portrait and a landscape
                        // frame both arrive fitted to the same square, and
                        // cropping to a wide band would throw away the top and
                        // bottom of every vertical one. This box holds either
                        // orientation uncropped, which is the whole reason the
                        // server caps an edge rather than a named axis.
                        className="w-[100px] h-[100px] object-contain bg-black"
                        // ALWAYS a raw candidate here, so this needs none of the
                        // preview's condition. The box is a fixed square, so a
                        // quarter turn has an identical footprint and no
                        // envelope is needed either.
                        style={candidateTurn(finding.screenshot_rotation)}
                        // The empty alt above is deliberate, so the suite has no
                        // accessible name to find this by. A test id is the
                        // honest way to reach a node that is correctly
                        // invisible to assistive technology.
                        data-testid={`rail-thumb-${f.frame_index}`}
                      />
                      {/* SOLID BACKGROUND, and outside the image is not an
                          option here so it is opaque instead. There is no
                          contrast floor achievable against a jobsite
                          photograph, which could be bare concrete or a
                          floodlit wall. */}
                      <span
                        className={`block font-mono text-xs py-0.5 ${
                          isSelected
                            ? "bg-foreground text-background font-bold"
                            : "bg-black text-white"
                        }`}
                      >
                        {isSelected ? "\u2713 " : ""}
                        {offsetLabel(f.relative_ms, "0s")}
                      </span>
                    </button>
                  );
                })}
              </div>

              {failed && (
                <p role="alert" className="text-xs font-medium">
                  {failed}
                </p>
              )}

              {/* THE CONSEQUENCE, in the PM's terms and naming BOTH facts. The
                  second one is the surprise: the PM's mental model of this
                  button is "fix my picture", and its actual effect is "fix my
                  picture and send the contractor a new copy of the report". */}
              {selected !== null && (
                <p className="text-xs">
                  This replaces the picture in the report and in the PDF the
                  contractor receives, and releases the other frames. You can
                  put the original back afterwards.
                </p>
              )}

              {/* `aria-disabled` and NOT `disabled`, which is this app's
                  convention and is enforced by a source scan. A native
                  `disabled` on a control that is showing a spinner takes focus
                  off it the instant the write starts, and focus then lands on
                  `body`: the PM's place on the page is gone and a screen reader
                  is announcing nothing. The three things that make
                  `aria-disabled` actually refuse are all required and all
                  checked: the class stops a tap, the guard below stops the
                  keyboard, and the attribute tells assistive technology. */}
              {/* ARMED, THE CONFIRM IS NOT ON THE PIXEL THAT ARMED IT. A
                  single full-width button that changes label in place commits
                  on a double tap, a glove bounce or a slip with a dirty hand,
                  and what it commits deletes the alternates for ever. Cancel
                  takes the left half, so the confirm moves, and there is a way
                  out that is not the destructive control itself. */}
              <div className="flex gap-2">
                {confirming !== null && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 flex-1"
                    onClick={() => setConfirming(null)}
                  >
                    Cancel
                  </Button>
                )}
                <Button
                  type="button"
                  variant={confirming !== null ? "destructive" : "default"}
                  size="sm"
                  className={`min-h-11 flex-1 ${
                    selected === null || choose.isPending
                      ? "pointer-events-none opacity-50"
                      : ""
                  }`}
                  aria-disabled={selected === null || choose.isPending}
                  onClick={() => {
                    if (selected === null || choose.isPending) return;
                    if (confirming === null) {
                      setConfirming(report.revision);
                      return;
                    }
                    beginChoose();
                  }}
                >
                  {choose.isPending ? (
                    <>
                      <Loader2
                        className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                      Replacing…
                    </>
                  ) : confirming !== null ? (
                    "Tap again to replace the picture"
                  ) : (
                    "Use this frame"
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Put the frame the pipeline picked back.
 *
 * Rendered on a finding whose frames report `chosen`, which is the one state
 * that otherwise has a sentence and no action. The alternates are gone by
 * instruction and this does not reopen them: it moves the pointer back to the
 * incumbent, which the adopt path never overwrote.
 */
export function RestoreOriginalFrame({
  report,
  finding,
}: {
  report: Report;
  finding: Finding;
}) {
  // Frozen on the first tap, for the reason the picker's own copy of this state
  // gives: the report can refetch between the two taps.
  const [confirming, setConfirming] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // The revision the outcome describes, keyed for the same reason the picker's
  // is: a boolean is never false again, so the line would outlive its own
  // change.
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const commitOwnWrite = useCommitOwnWrite();
  const restore = useChooseFindingFrame({
    mutation: {
      // THE SAME PATH AS THE OTHER TWO PICTURE CONTROLS, and it has to be.
      // Putting the original back bumps the report's revision exactly as
      // choosing a frame or turning one does, so an editor the PM left open
      // elsewhere on the page was refused for a change they had just made
      // themselves. With the picker and the rotate control both announcing and
      // this one not, a PM would learn that their own edits no longer block
      // their save and then meet the one control where that was still false.
      // One-in-three is worse than uniform.
      //
      // It also gains the cancel it never had: a GET that read the report
      // before this write committed could otherwise land afterwards and put the
      // cache back a revision.
      //
      // The outcome line below is unaffected, and this was checked rather than
      // assumed. It renders while `report.revision <= restoredAt + 1`, and
      // `restoredAt` is the revision BEFORE the write, so seeding lands the
      // report exactly on that bound: the line appears sooner than it did
      // waiting on a refetch, and still appears.
      onSuccess: async (updated, variables) => {
        await commitOwnWrite(
          variables.reportId,
          variables.data.expected_revision,
          bodyOrNull(updated),
        );
      },
    },
  });

  // Fired after the render that removed the control, which is why it is an
  // effect: at the moment the mutation resolves the line below does not exist.
  useEffect(() => {
    if (restoredAt !== null) outcomeRef.current?.focus();
  }, [restoredAt, finding.frames]);

  // Rendered even once the control is gone, which is the point: it is the only
  // thing left to announce the outcome and the only thing left to hold focus.
  // COMPARED, not merely recorded. An earlier version stored the revision and
  // then gated on `restoredAt !== null`, which is exactly the boolean the
  // comment above says is wrong: the line stayed on screen through every later
  // edit to the report. The picker's own line carries the same comparison.
  // Shown from the moment the write resolves until the report moves past it.
  // `>=` rather than `===` because the props lag the mutation: at the instant
  // `restoredAt` is set the component still holds the OLD revision, and an
  // equality on `revision - 1` would hide the line for exactly the render where
  // it is the only thing announcing the outcome.
  const outcome = restoredAt !== null && report.revision <= restoredAt + 1 && (
    <p
      ref={outcomeRef}
      tabIndex={-1}
      role="status"
      className="mt-2 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      The original picture is back for “{finding.title}”.
    </p>
  );

  if (
    finding.frames?.available !== false ||
    // GATED ON `can_restore`, not on the reason. The reason stays `chosen`
    // after a restore, because the choice really happened and the alternates
    // really are gone, so gating on it left the control on screen after the one
    // thing it does had already been done. It is also false on a finding that
    // never had a screenshot, where a restore has nothing to go back to and
    // every tap would 404.
    !finding.frames.can_restore
  ) {
    return outcome || null;
  }

  return (
    <div className="mt-2 space-y-2">
      {/* RENDERED IN BOTH BRANCHES, and an earlier version put it only in the
          one the control disappears into. At the moment the write resolves the
          props have not changed yet, so this branch is still the one on screen:
          the line was computed and discarded, `outcomeRef.current` was null, and
          the focus call was a silent no-op. The announcement then depended
          entirely on the refetch landing, so offline, a 5xx on the GET, or a
          response still carrying the old block all ended with the restore done
          and nothing said. */}
      {outcome}
      {failed && (
        <p role="alert" className="text-xs font-medium">
          {failed}
        </p>
      )}
      <Button
        type="button"
        variant={confirming !== null ? "destructive" : "outline"}
        size="sm"
        className={`min-h-11 w-full ${
          restore.isPending ? "pointer-events-none opacity-50" : ""
        }`}
        aria-disabled={restore.isPending}
        onClick={() => {
          if (restore.isPending) return;
          if (confirming === null) {
            setConfirming(report.revision);
            return;
          }
          setFailed(null);
          if (!onlineManager.isOnline()) {
            setFailed("You are offline, so nothing was changed.");
            setConfirming(null);
            return;
          }
          restore.mutate(
            {
              reportId: report.id,
              findingId: finding.id,
              data: {
                restore_original: true,
                expected_revision: confirming,
              },
            },
            {
              onError: (err) => {
                setConfirming(null);
                setFailed(failureMessage(err));
              },
              onSuccess: () => {
                setConfirming(null);
                // NOT a focus() call here. A successful restore clears
                // `original_screenshot_path`, so `can_restore` goes false and
                // this component returns null on the very next render: the
                // button holding focus unmounts and focus lands on `body`, with
                // nothing announced. The effect below focuses the line that
                // REPLACES it, once that line exists.
                setRestoredAt(report.revision);
              },
            },
          );
        }}
      >
        <span className="text-xs">
          {restore.isPending
            ? "Putting it back…"
            : confirming !== null
              ? "Tap again to put the original back"
              : "Put the original picture back"}
        </span>
      </Button>
    </div>
  );
}
