import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";

/**
 * The screen for a URL this app does not serve.
 *
 * IT IS REACHED BY REAL USERS, not only by a developer with a typo. A link
 * shared into a text message and truncated, a bookmark to a report that was
 * deleted, a QR code photographed at an angle: each lands here, on a phone, on
 * a job site. Until 2026-08-15 this page was the Replit scaffold's, and it
 * asked the reader "Did you forget to add the page to the router?" and gave
 * them no way out except the browser's own back button.
 *
 * Three things follow from who actually reads it, and all three are load
 * bearing rather than styling:
 *
 * - THE COPY ADDRESSES A PROJECT MANAGER, not the person who wrote the router.
 * - THERE IS A WAY BACK. A single destination, reachable in one tap, at the
 *   44px floor every other control in this product carries. This is the one
 *   screen in the app with no header and no navigation, so a page without a
 *   link is a dead end rather than an inconvenience.
 * - THE COLOURS ARE TOKENS. The scaffold hard-coded a grey palette that is not
 *   this product's, so the page looked like a different application on the one
 *   occasion a user sees it. `mobile-gate.mjs` visits an unknown path and
 *   asserts all three, because nothing else in the suite renders this route.
 *
 * Deliberately NOT wrapped in `Layout`: this route is reachable while signed
 * out, and the header renders account controls. A lost user does not need to
 * be told about a session they may not have.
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
          This link does not open anything in the site readiness tool. It may
          have been mistyped, or the report it pointed at may have been deleted.
        </p>
        <Button
          asChild
          className="mt-6 min-h-11 rounded-none font-bold uppercase"
          variant="outline"
        >
          <Link href="/">Return to Dashboard</Link>
        </Button>
      </div>
    </div>
  );
}
