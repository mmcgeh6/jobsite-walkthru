import { useEffect, useRef } from "react";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * The screen a project manager gets when a render threw and the app would
 * otherwise be blank.
 *
 * NOT `error-panel.tsx`, and this is the decision the rest of the file hangs
 * off. That component's way out is a client-side link, which is the right verb
 * when the app is healthy and a URL was simply wrong. Here the app is NOT
 * healthy: a client-side navigation keeps every byte of the state that produced
 * the crash, and on the dashboard it navigates to the location the reader is
 * already on, so the only control on screen does nothing at all. `lib/auth.tsx`
 * made the same call for the same reason and its docblock says so; that file
 * is the precedent for this one, not an argument for reuse.
 *
 * THE WAY OUT IS A REAL DOCUMENT LOAD. A fresh document discards the module
 * state, the query cache and the render tree that crashed, which is the only
 * recovery that holds for every failure class below.
 *
 * IT READS THE BASE, NOT A SLASH. The router is mounted on the Vite base and
 * this app supports being served from a sub-path, so a hardcoded slash would
 * leave the application entirely on any deployment that is not at the root.
 * That is invisible in production today, and invisible to the obvious test as
 * well, because the base under test defaults to the root. The test stubs a
 * sub-path for exactly that reason.
 *
 * TWO STATES, because a control that has provably failed twice is a lie. A
 * deterministic crash (a poisoned draft in session storage after a rollback is
 * the one this repository has actually written down, in `lib/draft-stash.ts`)
 * throws again inside the same tick, so the first Retry changes nothing a
 * reader can see. `components/retry-button.tsx` exists because four of seven
 * Retry controls behaved that way and readers concluded the button was dead.
 * So the second consecutive failure REMOVES the control rather than disabling
 * it, promotes the way out, and changes the sentence.
 *
 * IT IS A PLAIN BUTTON, NOT `RetryButton`, and that is deliberate rather than
 * an oversight. Every one of that component's call sites passes a live
 * in-flight flag, because its whole subject is reporting a request in flight.
 * Resetting a boundary is synchronous, so this surface has no in-flight moment
 * to report, and adopting the shared control here would mean shipping it with
 * its only feature switched off. Consistency of appearance is not consistency
 * of meaning.
 *
 * BOTH CONTROLS CARRY THEIR OWN SURFACE. `error-panel.tsx` measured an outline
 * control on this tinted ground at 4.00:1 under a press, below the floor
 * `index.css` pins, and a text link would land in the same place. So the way
 * out is a filled secondary rather than a link, and neither control borrows
 * the tint at rest or under a press.
 *
 * FOCUS MOVES TO THE HEADING, and it is keyed to the failure count rather than
 * to mount. The announcement has to happen on EVERY failure, and whether React
 * rebuilds this panel or updates it in place between two of them is a
 * reconciliation detail nothing here should rest on. Measured today it
 * rebuilds, since resetting the boundary renders the children before they
 * throw again; the test pins that with an `isConnected` assertion so a change
 * in either direction is loud. Keying on the count is correct under both.
 *
 * Focus rather than a live region, for the reason `error-panel.tsx` and
 * `lib/auth.tsx` both already argue: a region that is already populated when
 * it is inserted is announced inconsistently, and iOS VoiceOver is the known
 * silent case on the platform this tool runs on.
 *
 * KNOWN GAP, stated rather than promised: focus after a retry that SUCCEEDS.
 * The panel unmounts and the restored screen owns its own structure, which
 * this component cannot know and cannot wait for, since that screen may
 * suspend. Focus lands where a browser puts it after any client navigation.
 * Claiming a third focus moment here would be a promise the code cannot keep.
 *
 * NOTE ON COMMENTS IN THIS FILE: Tailwind v4 scans source files as plain text,
 * comments included, so a class name written inside one becomes a real rule in
 * the shipped stylesheet. Classes are described in prose here, never quoted.
 */
export function CrashPanel({
  failures,
  onRetry,
}: {
  /**
   * Consecutive failures in THIS incident, reset once the subtree renders.
   * One means the first crash; two or more means the retry did not help.
   */
  failures: number;
  onRetry: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const exhausted = failures >= 2;

  useEffect(() => {
    headingRef.current?.focus();
  }, [failures]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4 py-10">
      <div
        data-crash-panel="box"
        className="w-full max-w-sm bg-destructive/10 text-destructive border-2 border-destructive p-6 text-center"
      >
        <div className="flex justify-center mb-4">
          <AlertCircle className="h-8 w-8" aria-hidden="true" />
        </div>
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-xl font-bold uppercase tracking-wider text-balance break-words mb-2"
        >
          This screen stopped working
        </h1>
        <p className="font-mono text-sm break-words">
          {exhausted
            ? "Trying again did not fix it. Go back to the dashboard, or close this tab and open the tool again."
            : "Your saved work is safe. Try again, or go back to the dashboard."}
        </p>
        {!exhausted && (
          <Button
            type="button"
            onClick={onRetry}
            data-crash-panel="retry"
            className="mt-6 w-full min-h-11 rounded-none font-bold uppercase"
          >
            Try again
          </Button>
        )}
        <Button
          asChild
          variant={exhausted ? "default" : "secondary"}
          className="mt-3 w-full min-h-11 rounded-none font-bold uppercase"
        >
          {/*
            A real anchor, so the browser performs a document load. The base
            comes from Vite rather than a literal root path; see the docblock.
          */}
          <a href={import.meta.env.BASE_URL} data-crash-panel="back">
            Back to dashboard
          </a>
        </Button>
      </div>
    </div>
  );
}
