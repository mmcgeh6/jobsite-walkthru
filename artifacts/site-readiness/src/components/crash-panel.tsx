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
 * IT IS A NEAR TWIN OF THAT PANEL, and saying so is the point rather than an
 * admission. The tinted box, the hidden icon, the focused heading and the mono
 * message are the same, because they are this product's shape for "a whole
 * screen could not be shown". What differs is everything a shared component
 * would have to take as a prop: which failure the count is over, what the
 * controls are, and whether the way out is a navigation or a document load.
 * Extracting the shell those two agree on is a real option and a separate
 * card, the way `error-panel.tsx` itself was extracted from two drifted
 * copies. What is NOT an option is quietly assuming they will stay in step.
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
 * THE SECOND SENTENCE SAYS "THIS KEEPS HAPPENING", NOT "TRYING AGAIN DID NOT
 * WORK", and the difference is the difference between a true sentence and a
 * false one. The count behind it advances on the same fault happening twice.
 * It does NOT know whether a retry was pressed in between, or whether one
 * worked: a fault that crashes, is recovered by Retry, and comes back later
 * reaches this state too, and there the stronger sentence would be a flat lie
 * about something the reader had just watched succeed. The browser gate walks
 * exactly that path, so the claim was disprovable by this repository's own
 * checks.
 *
 * Removing the control on that path is still the right action, because the
 * common faults here are deterministic (a poisoned draft, a chunk a deploy
 * replaced) and for those the retry cannot work. Saying only what the count
 * actually knows is what makes it honest.
 *
 * THE REMOVED CONTROL LEAVES ITS SPACE BEHIND, which looks like a bug and is
 * the opposite. Collapsing it would slide the way out up into the pixels the
 * reader's finger has just pressed, and `retry-button.tsx` documents that
 * these readers press again when nothing appears to change. The second press
 * of that double tap would then land on a full page load nobody asked for.
 * The reserved slot is what keeps the two controls from trading places under
 * a thumb.
 *
 * THE SECOND SENTENCE NAMES WHAT ITS OWN ADVICE COSTS. Closing the tab is the
 * only recovery for a poisoned draft, because session storage survives a
 * reload and dies with the tab. That is also precisely what it discards, so a
 * screen that says "your saved work is safe" and then says "close this tab"
 * without connecting the two has told a reader to destroy the thing it just
 * reassured them about.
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
 * THE HEADING DESCRIBES ITSELF WITH THE PARAGRAPH, and without that the
 * announcement would be worthless in the state that needs it most. The heading
 * is deliberately the same words in both states, so a reader who is listening
 * rather than looking would hear the identical three words a second time and
 * learn nothing, while every part that changed (the retry is gone, the advice
 * is now to leave) sits in the paragraph a focus move does not read.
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
   * Consecutive failures of the SAME fault. One means the first crash; two or
   * more means retrying did not help.
   *
   * A successful render does NOT reset this, and an earlier version of this
   * line said it did. That was the first design, and `app-error-boundary.tsx`
   * documents at length why it was replaced: the count is cleared by a
   * DIFFERENT fault arriving, never by anything rendering. The consequence a
   * reader needs is that the same fault recurring after a recovery lands
   * straight in the second state.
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
          aria-describedby="crash-panel-message"
          className="text-xl font-bold uppercase tracking-wider text-balance break-words mb-2"
        >
          This screen stopped working
        </h1>
        <p id="crash-panel-message" className="font-mono text-sm break-words">
          {exhausted
            ? "This keeps happening. Go back to the dashboard. If the tool still will not work, close this tab and open it again, which discards any notes you have not saved."
            : "Your saved work is safe. Try again, or go back to the dashboard."}
        </p>
        {exhausted ? (
          // The retry's slot, kept rather than collapsed, so the way out does
          // not move up under a finger that has just pressed here. See the
          // docblock.
          <div aria-hidden="true" className="mt-6 min-h-11" />
        ) : (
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
            The label matches `error-panel.tsx` word for word: the mechanism
            differs from that screen's on purpose, the words have no reason to.
          */}
          <a href={import.meta.env.BASE_URL} data-crash-panel="back">
            Return to Dashboard
          </a>
        </Button>
      </div>
    </div>
  );
}
