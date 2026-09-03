import { Fragment, useRef, useState } from "react";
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
 * chains that stack onto the event for a real Error. Measured, that export
 * costs 5,037 bytes of the main chunk uncompressed, against a hand written
 * class that passes the same typecheck: roughly two kilobytes over the wire,
 * for the stack on every crash this thing exists to catch.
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
 * RETRY BUMPS THE KEY AND CLEARS THE BOUNDARY, in that order, both inside the
 * one handler. The remount is the load bearing half: React memoises a REJECTED
 * lazy payload for the life of that payload, so clearing the boundary alone
 * would re-render the same rejection and the control would do nothing at all.
 * `lazy-route.tsx` rebuilds its payload per mount, which is what turns this
 * into a real second attempt. Doing both here rather than in the SDK's reset
 * callback keeps the ordering ours instead of the vendor's.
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
 * The consequence worth stating: the same fault recurring after a successful
 * recovery counts as the same incident and reaches the terminal state. That is
 * the right answer rather than a tolerated one, since a fault that has already
 * survived one retry will survive another.
 */
export function AppErrorBoundary({ children }: { children: ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  const [failures, setFailures] = useState(0);
  const lastError = useRef<string | null>(null);

  return (
    <Sentry.ErrorBoundary
      showDialog={false}
      onError={(error) => {
        // The comparison is made HERE and captured, never read from the ref
        // inside the updater. React may run an updater later than the handler
        // that scheduled it, by which point the ref has already been moved on
        // to this error and every fault would compare equal to itself. It
        // happens to behave today because React evaluates an updater eagerly
        // while the queue is empty, which is an optimisation rather than a
        // promise, and not something a recovery screen should rest on.
        const key = identify(error);
        const sameFault = key === lastError.current;
        lastError.current = key;
        setFailures((count) => (sameFault ? count + 1 : 1));
      }}
      fallback={({ resetError }) => (
        <CrashPanel
          failures={failures}
          onRetry={() => {
            setAttempt((value) => value + 1);
            resetError();
          }}
        />
      )}
    >
      <Fragment key={attempt}>{children}</Fragment>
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
