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

/** What each absence says, in the PM's terms rather than the system's. */
const REASON_COPY: Record<string, string> = {
  never_captured: "No other frames were captured for this finding",
  manual_photo: "This is a photo, so there is no video moment to change",
  extraction_failed: "No screenshot could be taken for this finding",
  expired: "The other frames were released after seven days",
  chosen: "You already replaced this picture",
};

/** `-4s`, `+2s`, or the moment itself. */
function offsetLabel(relativeMs: number): string {
  const seconds = Math.round(relativeMs / 1000);
  if (seconds === 0) return "the moment described";
  return seconds < 0 ? `${seconds}s` : `+${seconds}s`;
}

function shortOffsetLabel(relativeMs: number): string {
  const seconds = Math.round(relativeMs / 1000);
  if (seconds === 0) return "0s";
  return seconds < 0 ? `${seconds}s` : `+${seconds}s`;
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const [justChose, setJustChose] = useState(false);
  const railId = useId();
  const queryClient = useQueryClient();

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
      onSuccess: () => {
        queryClient.invalidateQueries({
          queryKey: getGetReportQueryKey(report.id),
        });
        queryClient.invalidateQueries({
          queryKey: getListFindingFramesQueryKey(report.id, finding.id),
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
        onError: () => {
          setConfirming(null);
          setFailed(
            "That did not go through, so nothing was changed. Try again.",
          );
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
          setJustChose(true);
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
    if (justChose) outcomeRef.current?.focus();
  }, [justChose, available]);

  if (!available) {
    return (
      <div className="mt-3">
        {justChose && (
          <p
            ref={outcomeRef}
            tabIndex={-1}
            role="status"
            className="text-xs font-medium mb-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            The picture for “{finding.title}” was replaced.
          </p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled
          // A disabled control ALWAYS says why. The reason is visible text
          // rather than a title attribute, because a title never appears on a
          // touch screen, which is the only device this product runs on.
          className="min-h-11 w-full justify-start text-left whitespace-normal"
        >
          <Images className="w-4 h-4 mr-2 flex-shrink-0" aria-hidden="true" />
          <span className="text-xs">
            {REASON_COPY[reason ?? ""] ?? "No other frames are available"}
          </span>
        </Button>
      </div>
    );
  }

  return (
    <div className="mt-3">
      <Button
        ref={triggerRef}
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
            : `Show ${finding.frames.count} other frames`}
        </span>
      </Button>

      {open && (
        <div id={railId} className="mt-3 space-y-3 border-2 border-border p-3">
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

                  `object-contain`, never `object-cover`: the card crops its
                  screenshot and the PDF does not, so judging a crop here would
                  mean picking a frame whose subject the delivered document then
                  cuts off. */}
              <div className="relative bg-black min-h-[220px] flex items-center justify-center">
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
                    width={1280}
                    height={720}
                    className="max-h-[45vh] w-full object-contain"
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

              {/* One tab stop, not eleven. Arrow keys move the selection, which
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
                      }}
                      className={`flex-shrink-0 min-h-11 min-w-11 w-[104px] touch-manipulation border-2 p-0 ${
                        isSelected ? "border-primary" : "border-transparent"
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
                        width={104}
                        height={59}
                        className="w-[104px] h-[59px] object-cover bg-black"
                      />
                      {/* SOLID BACKGROUND, and outside the image is not an
                          option here so it is opaque instead. There is no
                          contrast floor achievable against a jobsite
                          photograph, which could be bare concrete or a
                          floodlit wall. */}
                      <span className="block bg-black text-white font-mono text-[10px] py-0.5">
                        {shortOffsetLabel(f.relative_ms)}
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
              <Button
                type="button"
                variant={confirming !== null ? "destructive" : "default"}
                size="sm"
                className={`min-h-11 w-full ${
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
  const queryClient = useQueryClient();
  const restore = useChooseFindingFrame({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({
          queryKey: getGetReportQueryKey(report.id),
        });
      },
    },
  });

  if (
    finding.frames?.available !== false ||
    finding.frames.reason !== "chosen"
  ) {
    return null;
  }

  return (
    <div className="mt-2 space-y-2">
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
              onError: () => {
                setConfirming(null);
                setFailed("That did not go through, so nothing was changed.");
              },
              onSuccess: () => setConfirming(null),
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
