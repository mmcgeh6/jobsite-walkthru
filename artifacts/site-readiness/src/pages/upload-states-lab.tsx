import { useCallback, useState } from "react";
import { Layout } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { UploadFailurePanel } from "@/components/upload-failure-panel";
import type { UploadFailure } from "@/lib/use-walkthrough-upload";

/**
 * Every visual state a walkthrough upload can reach, on one page, driven by
 * local state rather than by a request.
 *
 * WHY THIS PAGE EXISTS, and it is a measurement problem rather than a
 * convenience. The browser gate stubs the API with Playwright route
 * interception, and an intercepted route produces NO upload progress events at
 * all. Measured before this page was written: an 8MB POST through a fulfilled
 * route fired zero `xhr.upload` progress events, against one on a real
 * connection. So the gate cannot reach a determinate progress bar by driving
 * the real screen, and a gate check that waited for one would sit on an element
 * that never rendered and report a clean pass over a state it never saw. That
 * is the "a skipped gate reads as a pass" failure this repository has already
 * recorded twice.
 *
 * What the gate measures here is what only a real browser can answer: painted
 * contrast of the bar against its track and the track against the card, the
 * computed size of the status text, the touch target of the stop control, and
 * that none of it overflows at 320px. The behaviour, which states follow which,
 * is owned by the component tests, where bytes can actually be emitted.
 *
 * Unlinked, and lazy, for the same reason as its two neighbours: nobody
 * navigates here on a jobsite, so it does not belong in the bundle everybody
 * downloads.
 */

const FAILURES: { key: string; label: string; failure: UploadFailure }[] = [
  {
    key: "incomplete",
    label: "Link died mid transfer",
    failure: { kind: "incomplete", percent: 62 },
  },
  {
    key: "receipt-unknown",
    label: "Sent, no answer",
    failure: { kind: "receipt-unknown" },
  },
  {
    key: "refused",
    label: "Server refused",
    failure: {
      kind: "refused",
      message: "Video exceeds the 500MB upload limit",
    },
  },
  {
    key: "unauthorized",
    label: "Signed out",
    failure: { kind: "unauthorized" },
  },
  {
    key: "file-unavailable",
    label: "File unreadable",
    failure: { kind: "file-unavailable" },
  },
];

export default function UploadStatesLab() {
  const [percent, setPercent] = useState(62);
  // Stable, so the panel's bounded re-check timers are not torn down and
  // restarted on every render of this page.
  const noop = useCallback(() => {}, []);

  return (
    <Layout>
      <div className="p-4 space-y-8 max-w-xl mx-auto">
        <h1 className="text-2xl font-bold uppercase tracking-tight text-balance">
          Upload states
        </h1>

        <section data-lab="progress" className="space-y-2">
          <p className="text-base font-semibold tabular-nums">
            Uploading… {percent}%
          </p>
          <Progress
            value={percent}
            aria-label="Upload progress"
            className="h-4 rounded-none border-2 border-foreground bg-background [&>div]:bg-primary"
          />
          <Button
            type="button"
            variant="outline"
            className="w-full rounded-none font-mono text-xs uppercase"
          >
            Stop upload
          </Button>
          <div className="flex gap-2 pt-2">
            {[0, 1, 62, 99, 100].map((value) => (
              <Button
                key={value}
                type="button"
                variant="secondary"
                className="rounded-none font-mono text-xs"
                aria-label={`Set progress to ${value} percent`}
                onClick={() => setPercent(value)}
              >
                {value}%
              </Button>
            ))}
          </div>
        </section>

        <section data-lab="starting">
          <p className="text-base font-semibold">Starting the upload…</p>
        </section>

        <section data-lab="indeterminate">
          <p className="text-base font-semibold">
            Uploading… percentage unavailable.
          </p>
        </section>

        <section data-lab="finishing">
          <p className="text-base font-semibold">
            Upload sent. Confirming receipt…
          </p>
        </section>

        <section data-lab="stopped">
          <p className="text-base font-semibold">
            Upload stopped. Your video is still attached.
          </p>
        </section>

        <section data-lab="accepted">
          <p className="text-base font-semibold">
            Upload received. The report is building, see Recent Inspections
            below.
          </p>
        </section>

        {FAILURES.map(({ key, label, failure }) => (
          <section key={key} data-lab={`failure-${key}`} className="space-y-2">
            <h2 className="text-xs font-mono uppercase text-muted-foreground">
              {label}
            </h2>
            <UploadFailurePanel
              failure={failure}
              projectLabel="Perry’s - Cypress Wood"
              onRetry={noop}
              onRemove={noop}
              onCheckJobs={noop}
            />
          </section>
        ))}
      </div>
    </Layout>
  );
}
