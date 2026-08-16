import { useEffect, useRef } from "react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";

/**
 * The red box a project manager sees when a screen cannot show what they asked
 * for, with the one way out of it.
 *
 * WHY THIS IS ONE COMPONENT AND NOT TWO COPIES. Both screens that use it were
 * written separately and drifted in the way that matters: the way back. In the
 * copies, the button asked for the outline variant, which paints no background,
 * so its label inherited the box's destructive text colour and sat directly on
 * the tinted surface. Measured in a real browser, that red on the composited
 * box is 5.05:1 at rest, but the press overlay is the current colour at 0.15
 * opacity, which moves the surface to rgb(230,195,195) and the label to 4.00:1,
 * under the 4.50 floor `index.css` pins for exactly this. Three independent
 * derivations agreed on that number.
 *
 * PR #77 fixed it on the not-found screen alone, measured at 11.14, and
 * deliberately left the report-detail copy: fixing one of two identical copies
 * while leaving the other is a mistake this project has already made twice, and
 * the honest repair was one shared component with both re-measured. This is it.
 *
 * A FILLED BUTTON IS THE FIX, not a darker red. A filled button carries its own
 * surface and its own label colour, so the tint behind it stops participating
 * at all, at rest and under a press. Do not restore the outline variant here
 * without re-running the browser gate, which measures both screens under a
 * synthetic press and fails below the floor.
 *
 * FOCUS MOVES HERE ON MOUNT, and that is the announcement mechanism rather than
 * a live region. An earlier version used an assertive live region, and a review
 * pointed out that the guarantee it claimed is not the one this markup gives:
 * React mounts the box with its heading, message and button already inside it,
 * and a live region inserted ALREADY POPULATED is announced inconsistently. iOS
 * VoiceOver is the well known case that often stays silent, and iOS is a
 * platform this field tool actually runs on. Moving focus is deterministic, and
 * it fixes the keyboard path at the same time: on the report screen this box
 * replaces the page content inside `Layout`, so without it a keyboard user has
 * to tab through the header to reach the only control on screen.
 *
 * THE HEADING IS ALWAYS AN H1, and an earlier version of this got it wrong in
 * a way worth recording. It took the level as a prop and the report screen
 * passed h2, reasoning that the box sits inside `Layout` and is therefore a
 * section of a page. It is not a section: it REPLACES the page's content, and
 * the content it replaces includes that screen's own h1, the report title. So
 * the h2 left the document with no h1 at all, which is worse than either
 * choice the prop was offering. `Layout` contributes no heading of its own.
 *
 * Both screens use this box the same way, to stand in for a whole page, so
 * there is nothing left for the prop to vary and it is gone. Raised by a review
 * bot, and confirmed by finding the h1 it replaces.
 *
 * The icon is decorative and hidden from assistive technology: the heading
 * already says what happened, and an announced "alert circle" before it is
 * noise.
 *
 * Both the heading and the message can break a long word. Today's callers pass
 * short static strings, but they are a public surface, and the obvious next
 * message on the report screen is one naming a report id or a URL, which at
 * 390px inside this padding has about 294px to live in.
 *
 * The data attribute on the way back is how the browser gate finds that
 * control, and it is load-bearing rather than decoration. The obvious selector,
 * an anchor whose href is the dashboard, is AMBIGUOUS on the report screen:
 * that one renders inside `Layout`, whose header logo is also a link home, so
 * the gate matched two elements and died. The not-found screen renders outside
 * `Layout` and matches one, which is exactly the kind of difference that makes
 * a check work on the screen it was written against and break on the second.
 *
 * NOTE ON COMMENTS IN THIS FILE: Tailwind v4 scans source files as plain text,
 * comments included, so a class name written inside one becomes a real rule in
 * the shipped stylesheet. Describe classes in prose here rather than quoting
 * them, including ones this file does not use. An earlier version of this
 * comment claimed that and then quoted one two paragraphs above.
 */
export function ErrorPanel({
  heading,
  children,
}: {
  heading: string;
  children: React.ReactNode;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div
      // A handle for scripts/mobile-gate.mjs, which measures this panel's body
      // text against the pixels actually painted. The way-back button inside it
      // was already measured; the PANEL was not, and it carries
      // `text-destructive` on a `bg-destructive/10` ground, which is the exact
      // pairing rejected on the add-finding box in this same branch. Measuring
      // it is how we find out whether that rejection applies here too.
      data-error-panel="box"
      className="bg-destructive/10 text-destructive border-2 border-destructive p-8 text-center"
    >
      <div className="flex justify-center mb-4">
        <AlertCircle className="h-8 w-8" aria-hidden="true" />
      </div>
      <h1
        ref={headingRef}
        // Focusable only programmatically: a destination for the focus move
        // above, never a stop in the tab order.
        tabIndex={-1}
        className="text-2xl font-bold uppercase tracking-wider text-balance break-words mb-2"
      >
        {heading}
      </h1>
      <p className="font-mono text-sm break-words">{children}</p>
      <Button
        asChild
        className="mt-6 min-h-11 min-w-11 rounded-none font-bold uppercase"
      >
        <Link href="/" data-error-panel="back">
          Return to Dashboard
        </Link>
      </Button>
    </div>
  );
}
