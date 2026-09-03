import { Fragment, useCallback, useEffect, useState } from "react";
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
 * THE COUNTER IS PER INCIDENT, NOT PER SESSION. `RenderedOk` sits after the
 * children inside the keyed subtree and clears the count from an effect. An
 * effect runs only after a commit, and a subtree that throws while rendering
 * never commits, so a successful render is the only thing that can reset it.
 * Without that, the SECOND crash a project manager ever hit would open in the
 * exhausted state, offering no retry for a failure that had never been
 * retried.
 */
export function AppErrorBoundary({ children }: { children: ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  const [failures, setFailures] = useState(0);

  const noteFailure = useCallback(() => {
    setFailures((count) => count + 1);
  }, []);

  const noteRendered = useCallback(() => {
    setFailures((count) => (count === 0 ? count : 0));
  }, []);

  return (
    <Sentry.ErrorBoundary
      showDialog={false}
      onError={noteFailure}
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
      <Fragment key={attempt}>
        {children}
        <RenderedOk onRendered={noteRendered} />
      </Fragment>
    </Sentry.ErrorBoundary>
  );
}

/**
 * Paints nothing and reports that its siblings got as far as a commit.
 *
 * Deliberately rendered AFTER `children`: React abandons the whole render when
 * a sibling throws, so this mounting at all is the proof that nothing did.
 */
function RenderedOk({ onRendered }: { onRendered: () => void }) {
  useEffect(() => {
    onRendered();
  }, [onRendered]);
  return null;
}
