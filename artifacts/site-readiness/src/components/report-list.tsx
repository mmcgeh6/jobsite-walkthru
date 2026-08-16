import { Link } from "wouter";
import { FileVideo, Loader2, User, AlertCircle, SearchX } from "lucide-react";
import { format } from "date-fns";
import type { ReportSummary } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RetryButton } from "@/components/retry-button";
import { StatusBadge } from "@/components/status-badge";

export interface ReportListProps {
  reports: ReportSummary[];
  isLoading: boolean;
  isError: boolean;
  /** True while a filter change is in flight and stale rows are still shown. */
  isRefetching: boolean;
  /**
   * True while the Try again below is running.
   *
   * DELIBERATELY NOT `isRefetching`, which answers a different question. That
   * one means "a filter change is in flight, dim the rows"; this one means "the
   * button you just pressed is working". They are true at different times, and
   * this surface's retry fires three refetches rather than one, so only the
   * page above can say when it is finished.
   */
  isRetrying: boolean;
  /** True when the empty result is the filters' doing, not an empty database. */
  filtersActive: boolean;
  onRetry: () => void;
  onClearFilters: () => void;
}

/**
 * The reports grid and every state it can be in.
 *
 * Split out of home.tsx as part of card 86bb0vk3r. The extraction is not
 * tidying: home.tsx also owns the upload form and the dropzone, so the list
 * could not be rendered in a test without dragging all of that in, and the list
 * had no test at all. It also had no error branch, which is the gap this file
 * closes: the page destructured only `data` and `isLoading`, so a failed fetch
 * rendered the "No Reports Yet" empty state and told the PM their reports were
 * gone.
 */
export function ReportList({
  reports,
  isLoading,
  isError,
  isRefetching,
  isRetrying,
  filtersActive,
  onRetry,
  onClearFilters,
}: ReportListProps) {
  if (isLoading) {
    return (
      <div
        className="flex justify-center p-12 text-muted-foreground"
        role="status"
      >
        <Loader2
          className="w-8 h-8 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span className="sr-only">Loading reports…</span>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="text-center p-12 border-2 border-dashed border-destructive/40 bg-card">
        <AlertCircle
          className="w-12 h-12 mx-auto text-destructive mb-4"
          aria-hidden="true"
        />
        <h3 className="font-bold uppercase tracking-wider">
          Could not load reports
        </h3>
        <p className="text-sm font-mono text-muted-foreground mt-2">
          Check your signal and try again. Nothing has been lost.
        </p>
        <RetryButton
          variant="outline"
          isRetrying={isRetrying}
          label="Try again"
          onRetry={onRetry}
          className="mt-6 min-h-11 font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
        />
      </div>
    );
  }

  if (reports.length === 0) {
    // An empty result that is still being replaced is not a result yet.
    //
    // keepPreviousData holds the PREVIOUS query's rows while the next request
    // is in flight, and when those rows were an empty set this branch is
    // reached with `filtersActive` already reading the NEW url. Clearing
    // filters from a zero-match screen therefore rendered "No Reports Yet /
    // Upload a video above" to a PM with a full database, for the whole round
    // trip. That is exactly the data-loss impression the two-state split below
    // exists to prevent, so neither state may be asserted until the answer is
    // current.
    if (isRefetching) {
      return (
        <div
          className="flex justify-center p-12 text-muted-foreground"
          role="status"
        >
          <Loader2
            className="w-8 h-8 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span className="sr-only">Updating results…</span>
        </div>
      );
    }

    // Two empty states, not one. "Nothing matched" and "nothing exists" look
    // identical in the data and mean opposite things to the PM: one is a filter
    // to clear, the other is a video to upload. Showing the upload prompt to
    // someone whose search simply missed is how a tool teaches people that it
    // loses their work.
    return filtersActive ? (
      <div className="text-center p-12 border-2 border-dashed border-border bg-card">
        <SearchX
          className="w-12 h-12 mx-auto text-muted-foreground mb-4"
          aria-hidden="true"
        />
        <h3 className="font-bold uppercase tracking-wider">
          No reports match these filters
        </h3>
        <p className="text-sm font-mono text-muted-foreground mt-2">
          Every report is still here. The filters above are hiding them.
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={onClearFilters}
          className="mt-6 min-h-11 font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
        >
          Clear filters
        </Button>
      </div>
    ) : (
      <div className="text-center p-12 border-2 border-dashed border-border bg-card">
        <FileVideo
          className="w-12 h-12 mx-auto text-muted-foreground mb-4"
          aria-hidden="true"
        />
        <h3 className="font-bold uppercase tracking-wider">No Reports Yet</h3>
        <p className="text-sm font-mono text-muted-foreground mt-2">
          Upload a video above to generate your first site readiness report.
        </p>
      </div>
    );
  }

  return (
    <div
      // Dimmed while a filter change is in flight. The rows on screen are the
      // PREVIOUS filter's results, kept deliberately so the list never blanks
      // to a spinner mid-typing, and without this the PM cannot tell a stale
      // answer from a fresh one on a slow connection.
      className={
        isRefetching ? "opacity-60 transition-opacity" : "transition-opacity"
      }
      aria-busy={isRefetching}
    >
      {/* Opacity alone is not a signal. It is invisible to anyone reading this
          on a phone in direct sun, which is the actual usage, and it is not
          perceivable at all through a screen reader. The row below says the
          same thing in words, and aria-live announces it. */}
      {isRefetching && (
        <p
          className="mb-3 flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-muted-foreground"
          role="status"
        >
          <Loader2
            className="h-3 w-3 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          Updating results…
        </p>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {reports.map((report) => (
          <Link key={report.id} href={`/reports/${report.id}`}>
            <Card className="rounded-none border-2 hover:border-primary transition-colors cursor-pointer group shadow-none">
              <CardHeader className="p-4 pb-2">
                <div className="flex justify-between items-start mb-2">
                  <span className="text-xs font-mono text-muted-foreground">
                    ID: {String(report.id).padStart(5, "0")}
                  </span>
                  <StatusBadge
                    status={report.overall_status}
                    className="flex-shrink-0"
                  />
                </div>
                <CardTitle
                  className="text-lg font-bold group-hover:text-primary transition-colors truncate"
                  title={report.project_name}
                >
                  {report.project_name}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4 pt-0">
                <div className="text-xs font-mono text-muted-foreground mt-2 flex items-center justify-between gap-2">
                  <span>
                    {format(new Date(report.created_at), "MMM d, yyyy")}
                  </span>
                  <span className="font-bold text-foreground whitespace-nowrap">
                    {report.findings_count} FINDINGS
                  </span>
                </div>
                {/* Owner. Null is a permanent state, not a loading one: reports
                    generated before ownership existed have no creator, so it
                    gets its own wording rather than a skeleton or a blank that
                    reads as "still fetching". */}
                <div className="text-xs font-mono text-muted-foreground mt-1.5 flex items-center gap-1.5">
                  <User className="w-3 h-3 shrink-0" aria-hidden="true" />
                  {/* min-w-0 is what makes truncate work here. A flex child
                      defaults to min-width:auto, so it refuses to shrink below
                      its text and the name pushes the card wide instead of
                      ellipsing. Real names hit this. */}
                  <span
                    className="truncate min-w-0"
                    title={report.created_by_name ?? "No owner recorded"}
                  >
                    {report.created_by_name ?? "No owner recorded"}
                  </span>
                </div>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  );
}
