import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";

/**
 * The screen for a URL this app does not serve.
 *
 * IT IS REACHED BY REAL USERS, not only by a developer with a typo. A link
 * shared into a text message and truncated, or a QR code photographed at an
 * angle, lands here, on a phone, on a job site. Until 2026-08-15 this page was
 * the Replit scaffold's: it asked the reader "Did you forget to add the page to
 * the router?" and gave them no way out except the browser's back button.
 *
 * NOT reached by a deleted report. `/reports/:id` matches its own route
 * whatever the id, so a bookmark to a report that no longer exists renders
 * report-detail's own "Error Loading Report" instead. An earlier draft of this
 * page offered that as a likely cause, which would have sent a project manager
 * looking for a deletion that never happened. Measured against a running
 * server: `/reports/99999` never reaches this component.
 *
 * Three things follow from who actually reads it:
 *
 * - THE COPY ADDRESSES A PROJECT MANAGER, not the person who wrote the router.
 * - THERE IS A WAY BACK, in one tap, at the 44px floor. This route renders
 *   outside `Layout`, so it carries no header and no navigation of its own,
 *   which makes a page with no link a dead end rather than an inconvenience.
 *   (`login.tsx` renders outside `Layout` too, so this is not the only such
 *   screen, but it is the only one where a user arrived by accident.)
 * - THE COLOURS COME FROM TOKENS. The scaffold hard-coded a grey palette that
 *   is not this product's, so on the one occasion a user sees this page it
 *   looked like a different application.
 *
 * THE WAY BACK IS A FILLED BUTTON, not the outline one the report-detail error
 * box uses, and that is a contrast decision rather than a style preference.
 * Inside this tinted box an outline button paints no surface, so its label
 * inherits `text-destructive` and sits on the box itself. Measured: red on the
 * composited box is 5.05:1 at rest, but the press overlay is `currentColor` at
 * `--elevate-2` (0.15), which moves the surface to rgb(230,195,195) and the
 * label to 4.00:1, under the 4.50 floor `index.css` pins for exactly this. A
 * filled button carries its own surface and its own label colour, so the box
 * behind it stops mattering. `report-detail.tsx`'s error box has the same
 * outline-on-tint shape and the same measured problem; it is tracked
 * separately rather than fixed here, because fixing it properly means hoisting
 * one shared component and re-measuring both.
 *
 * Deliberately NOT wrapped in `Layout`: `Layout` calls `useGetReportStats()`
 * unconditionally, and that endpoint is auth-required, so wrapping this route
 * would fire an authenticated query from a page that is reachable while signed
 * out. Its account controls are already gated on a user, so they are not the
 * reason.
 */
export default function NotFound() {
  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-background px-4">
      <div className="w-full max-w-md bg-destructive/10 text-destructive border-2 border-destructive p-8 text-center">
        <div className="flex justify-center mb-4">
          <AlertCircle className="h-8 w-8" aria-hidden="true" />
        </div>
        <h1 className="text-2xl font-bold uppercase tracking-wider mb-2">
          Page Not Found
        </h1>
        <p className="font-mono text-sm">
          This link does not open anything in the site readiness tool. It was
          probably mistyped, or cut short when it was shared.
        </p>
        <Button
          asChild
          className="mt-6 min-h-11 min-w-11 rounded-none font-bold uppercase"
        >
          <Link href="/">Return to Dashboard</Link>
        </Button>
      </div>
    </div>
  );
}
