import { useState } from "react";
import type { ReactNode } from "react";
import * as Sentry from "@sentry/react";
import { CrashPanel } from "@/components/crash-panel";

/**
 * The one thing standing between a thrown render and a blank phone.
 *
 * WHAT IT ACTUALLY COVERS, stated narrowly because the wider claim is false
 * and was in an earlier draft of this work: render errors thrown inside the
 * routed subtree. NOT errors in event handlers, NOT rejected promises, NOT the
 * providers mounted above it, and NOT a module that throws while it is being
 * imported, since that happens before this ever mounts. React error boundaries
 * catch one thing and it is worth naming which.
 *
 * IT USES THE SDK'S BOUNDARY RATHER THAN A HAND WRITTEN CLASS, and the reason
 * is diagnostic rather than convenience. A bare capture inside a hand rolled
 * `componentDidCatch` sends the event WITHOUT React's component stack, which
 * is the single most useful field on a crash report. The installed boundary
 * chains that stack onto the event for a real Error.
 *
 * What that costs, measured 2026-09-03 against `@sentry/react` 10.69.0 by
 * building this branch three ways and diffing the main chunk. The branch adds
 * 19,361 bytes raw, 6,046 gzipped. These components are 3.04 kB raw and 0.78
 * gzipped of it; reaching `captureException` at all is 11.58 and 3.55; this
 * component ON TOP of a hand written class that still reports is 4.67 and
 * 1.65. So the reporting is most of the bill and is not optional, and the
 * optional part is 1.65 kB over the wire.
 *
 * Treat those as DATED rather than current. The dependency is ranged, so a
 * bump moves them and nothing here will notice; re-measure the same way before
 * leaning on them. The trade, if that 1.65 kB is ever worth reclaiming, is
 * real rather than free: a hand written class gives up the SDK's mechanism
 * metadata and its cause chaining, and has to pass the component stack
 * explicitly to get the stack back at all.
 *
 * ADDING A BOUNDARY REDUCES OBSERVABILITY UNLESS IT REPORTS. An uncaught error
 * reaches Sentry through the global handler on its own; a CAUGHT one does not.
 * So a boundary with no capture would convert crashes somebody sees today into
 * crashes nobody sees, which is the opposite of the point.
 *
 * THE FEEDBACK DIALOG IS OFF, and it is passed explicitly rather than left to
 * a default. The component can render the vendor's own branded modal, and this
 * is a client's field tool.
 *
 * RETRY IS JUST `resetError()`, AND THAT IS A MEASURED CLAIM RATHER THAN AN
 * OBVIOUS ONE. React memoises a REJECTED lazy payload for the life of that
 * payload, so a boundary that re-rendered its children in place would show the
 * same rejection and the control would do nothing at all. This one does not:
 * it unmounts the children to render the fallback, so clearing the error
 * mounts them fresh and `lazy-route.tsx` builds a new payload.
 *
 * The invariant that follows: if this boundary ever starts restoring children
 * in place, the retry silently stops working. The test asserting a second
 * request goes out is what fails when it does.
 *
 * WHAT A REMOUNT CANNOT FIX, and this is not a defect to file: a chunk whose
 * asset a deploy has replaced. Re-importing requests the same hashed URL,
 * which is gone. The way out of the panel is a document load precisely because
 * it is the recovery that survives that case.
 *
 * AN INCIDENT IS IDENTIFIED BY ITS ERROR, NOT BY A SUCCESSFUL RENDER, and that
 * is the second design this file has had. The first watched for a committed
 * render and cleared the count when one arrived, which is wrong in exactly the
 * case that matters most: retrying a failed chunk commits the waiting state
 * while the second request is still in flight, so the count cleared before the
 * retry had failed, and a chunk replaced by a deploy would offer Retry for
 * ever without once telling the reader to go back or close the tab. Comparing
 * the error instead needs no beacon, no commit detection and no coupling to
 * whether anything below is suspended.
 *
 * WHAT THE COUNT DOES NOT KNOW, and an earlier version of this paragraph
 * argued its way around instead of admitting: whether a retry was pressed
 * between two faults, or whether one worked. A fault that crashes, is fixed by
 * Retry, and returns later advances the count exactly like one that never
 * recovered. That is why the panel's second sentence says the fault keeps
 * happening rather than that retrying failed. Knowing the difference would
 * need a signal for a successful render, which is the design the paragraph
 * above records as already tried and broken.
 *
 * THE EVENTS SHIP AS UNHANDLED ON PURPOSE. The SDK derives that flag from
 * whether a fallback was passed, so simply catching these would reclassify
 * every render crash the day this merges: they reached the pipeline as
 * unhandled before, and any alert or saved search keyed on that would have
 * quietly stopped matching while the crashes carried on. The screen is still
 * gone from the reader's point of view, so unhandled is also the honest
 * description.
 *
 * ONE EXPOSURE WORTH NAMING, because `lib/observability.ts` promises the
 * opposite: it states that monitoring must never block the render and
 * degrades to unmonitored rather than a white screen. That holds for start
 * up, not here. The capture runs inside this boundary's own catch, before it
 * sets fallback state, so if the SDK ever threw there the error would pass
 * the only boundary in the tree and take the whole app down instead of one
 * screen. The scrub steps are each defended and the odds are low; the fix, if
 * it ever fires, is a plain class wrapping this one whose only job is to
 * render the panel when the SDK cannot.
 */
export function AppErrorBoundary({ children }: { children: ReactNode }) {
  const [incident, setIncident] = useState({ key: "", count: 0 });

  return (
    <Sentry.ErrorBoundary
      showDialog={false}
      handled={false}
      onError={(error) => {
        // THE PREVIOUS FAULT IS READ FROM `prev`, INSIDE THE UPDATER, and that
        // placement is the whole guard. Holding it outside state means
        // comparing against a value the handler has already moved on to,
        // whenever React runs the updater later than the handler that
        // scheduled it, and then every fault compares equal to itself and a
        // first crash paints the second state. Reading `prev` cannot be wrong
        // about the order, because the order is what `prev` means.
        const key = identify(error);
        setIncident((prev) =>
          prev.key === key ? { key, count: prev.count + 1 } : { key, count: 1 },
        );
      }}
      fallback={({ resetError }) => (
        <CrashPanel failures={incident.count} onRetry={resetError} />
      )}
    >
      {children}
    </Sentry.ErrorBoundary>
  );
}

/**
 * A stable name for one fault, tolerant of what React actually hands over.
 *
 * The message rather than the instance, because the same fault throws a NEW
 * Error object every time it happens and comparing references would make
 * every failure look unrelated.
 *
 * NOT THE STACK, and that was measured rather than assumed. Including it
 * looked stricter and quietly broke the case this identity exists for: two
 * rejections of the same failed import carry different stacks, so a chunk
 * that a deploy had replaced read as two unrelated incidents and never
 * reached the terminal state. The stack is the more precise field and the
 * wrong one.
 *
 * The cost of the looser key is that two genuinely unrelated faults sharing a
 * message are treated as one incident. That is worth taking: the only effect
 * is reaching "go back, or close this tab" one step sooner, which is sound
 * advice for either of them.
 *
 * Anything that is not an Error still has to produce a key, since a thrown
 * string is legal and reaches here.
 */
function identify(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}
