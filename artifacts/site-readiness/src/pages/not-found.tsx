import { ErrorPanel } from "@/components/error-panel";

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
 * THE BOX AND ITS WAY BACK NOW LIVE IN `components/error-panel.tsx`, shared
 * with the report screen's error state. They were two copies that had already
 * drifted on the thing that mattered, the contrast of the way back under a
 * press; the reasoning is on the component.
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
      <div className="w-full max-w-md">
        {/* h1: this route renders outside Layout, so this is the document's
            only heading. */}
        <ErrorPanel heading="Page Not Found" headingLevel={1}>
          This link does not open anything in the site readiness tool. It was
          probably mistyped, or cut short when it was shared.
        </ErrorPanel>
      </div>
    </div>
  );
}
