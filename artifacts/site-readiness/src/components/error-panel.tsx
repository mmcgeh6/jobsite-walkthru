import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";

/**
 * The red box a project manager sees when a screen cannot show what they asked
 * for, with the one way out of it.
 *
 * WHY THIS IS ONE COMPONENT AND NOT TWO COPIES. Both screens that use it were
 * written separately and drifted in the way that matters: the way back. In the
 * copies, the button carried `variant="outline"`, which paints no surface, so
 * its label inherited `text-destructive` and sat directly on the tinted box.
 * Measured in a real browser, red on the composited box is 5.05:1 at rest, but
 * the press overlay is `currentColor` at `--elevate-2` (0.15), which moves the
 * surface to rgb(230,195,195) and the label to 4.00:1, under the 4.50 floor
 * `index.css` pins for exactly this. Three independent derivations agreed on
 * that number.
 *
 * PR #77 fixed it on the not-found screen alone, measured at 11.14, and
 * deliberately left the report-detail copy: fixing one of two identical copies
 * while leaving the other is a mistake this project has already made twice, and
 * the honest repair was one shared component with both re-measured. This is it.
 *
 * A FILLED BUTTON IS THE FIX, not a darker red. A filled button carries its own
 * surface and its own label colour, so the tint behind it stops participating
 * at all, at rest and under a press. Do not restore `variant="outline"` here
 * without re-running the browser gate, which measures both screens under a
 * synthetic press and fails below the floor.
 *
 * THE TOUCH FLOOR IS SPELLED OUT at this call site even though `Button` already
 * carries it. `components/ui` is a vendored shadcn fork, so a re-vendor resets
 * it; this line is what holds the floor that day. That is the same reason
 * roughly 35 other call sites carry a redundant one, and they are deliberate.
 *
 * The heading LEVEL is a prop rather than a fixed tag. The not-found route
 * renders outside `Layout` and carries no other heading, so its box holds the
 * document's only h1; the report screen sits inside `Layout` and is a section
 * of a page, so it takes h2. Hard-coding either would put a wrong level on the
 * other screen, and a heading level is how a screen reader user navigates.
 *
 * The icon is decorative and `aria-hidden`: the heading already says what
 * happened, and an announced "alert circle" before it is noise.
 *
 * IT ANNOUNCES ITSELF. On the report screen this box REPLACES a loading
 * state, so without a live region a screen reader user hears the loading
 * message, then silence, and is left on a page that has quietly changed under
 * them. The alert role carries an assertive live region, which is the right
 * strength here: this is not a background update, it is the answer to the thing
 * they asked for.
 *
 * The heading is balanced rather than left to break where it runs out of room.
 * On a 390px screen an uppercase three-word heading with wide tracking wraps,
 * and the default break leaves one word alone on the second line. Class names
 * are described rather than quoted anywhere in this file's comments: Tailwind
 * v4 scans source files as plain text, comments included, so a class name
 * written inside one becomes a real rule in the shipped stylesheet.
 *
 * `data-error-panel="back"` is how the browser gate finds this control, and it
 * is load-bearing rather than decoration. The obvious selector, `a[href="/"]`,
 * is AMBIGUOUS on the report screen: that one renders inside `Layout`, whose
 * header logo is also a link to the dashboard, so the gate matched two elements
 * and died. The not-found screen renders outside `Layout` and matches one,
 * which is exactly the kind of difference that makes a check work on the screen
 * it was written against and break on the second one.
 */
export function ErrorPanel({
  heading,
  headingLevel = 2,
  children,
}: {
  heading: string;
  headingLevel?: 1 | 2;
  children: React.ReactNode;
}) {
  const Heading = headingLevel === 1 ? "h1" : "h2";

  return (
    <div
      role="alert"
      className="bg-destructive/10 text-destructive border-2 border-destructive p-8 text-center"
    >
      <div className="flex justify-center mb-4">
        <AlertCircle className="h-8 w-8" aria-hidden="true" />
      </div>
      <Heading className="text-2xl font-bold uppercase tracking-wider text-balance mb-2">
        {heading}
      </Heading>
      <p className="font-mono text-sm">{children}</p>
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
