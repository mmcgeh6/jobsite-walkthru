import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportSummary } from "@workspace/api-client-react";
import { ReportList, type ReportListProps } from "./report-list";

// This component takes plain props and issues no requests, so it needs neither
// the query client nor the fetch stub. What it needs is every state asserted,
// because before this card the list had exactly two (loading and "no reports
// yet") and a failed fetch rendered the empty state, telling a PM their reports
// were gone when the network had merely dropped.

const REPORT: ReportSummary = {
  id: 12,
  project_id: 1,
  project_name: "Perry's - Cypress Wood",
  overall_status: "PARTIALLY READY",
  findings_count: 4,
  created_at: "2026-07-14T09:30:00Z",
  // Non-null since 0.5.0: a PDF is derived from the rows on download rather
  // than a stored file that may be missing, so the URL always exists.
  pdf_url: "/api/reports/12/pdf",
  created_by: 8,
  created_by_name: "Ryan Williamson",
};

function renderList(over: Partial<ReportListProps> = {}) {
  const props: ReportListProps = {
    reports: [REPORT],
    isLoading: false,
    isError: false,
    isRefetching: false,
    isRetrying: false,
    filtersActive: false,
    onRetry: vi.fn(),
    onClearFilters: vi.fn(),
    ...over,
  };
  return { ...render(<ReportList {...props} />), props };
}

describe("the states the list can be in", () => {
  it("announces loading rather than rendering an empty grid", () => {
    renderList({ isLoading: true, reports: [] });

    expect(screen.getByRole("status")).toBeInTheDocument();
    // Specifically NOT the empty state: a spinner and "no reports yet" mean
    // opposite things and were indistinguishable before this split.
    expect(screen.queryByText(/no reports yet/i)).toBeNull();
  });

  it("says the request failed instead of claiming there are no reports", () => {
    renderList({ isError: true, reports: [] });

    expect(screen.getByText(/could not load reports/i)).toBeInTheDocument();
    expect(screen.getByText(/nothing has been lost/i)).toBeInTheDocument();
    expect(screen.queryByText(/no reports yet/i)).toBeNull();
  });

  it("offers a retry that actually calls back", async () => {
    const user = userEvent.setup();
    const { props } = renderList({ isError: true, reports: [] });

    await user.click(screen.getByRole("button", { name: /try again/i }));

    expect(props.onRetry).toHaveBeenCalledTimes(1);
  });

  it("asserts NEITHER empty state while the empty result is still being replaced", () => {
    // keepPreviousData holds the previous query's rows, and when those rows were
    // an empty set this branch is reached with the NEW filters already in the
    // URL. Clearing filters from a zero-match screen therefore rendered "No
    // Reports Yet / Upload a video above" to a PM with a full database for the
    // whole round trip, which is exactly the data-loss impression the two-state
    // split exists to prevent. The mirror case is just as wrong: typing a
    // search on an empty database briefly claimed every report was still there.
    renderList({ reports: [], isRefetching: true, filtersActive: false });

    expect(screen.queryByText(/no reports yet/i)).toBeNull();
    expect(screen.queryByText(/no reports match these filters/i)).toBeNull();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("says neither empty state while a filtered empty result is being replaced", () => {
    renderList({ reports: [], isRefetching: true, filtersActive: true });

    expect(screen.queryByText(/no reports match these filters/i)).toBeNull();
    expect(screen.queryByText(/every report is still here/i)).toBeNull();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("distinguishes an empty database from an empty filter result", () => {
    renderList({ reports: [], filtersActive: false });

    expect(screen.getByText(/no reports yet/i)).toBeInTheDocument();
    // The exit from this state is an upload, so a Clear button here would be
    // an offer to clear filters that are not applied.
    expect(screen.queryByRole("button", { name: /clear filters/i })).toBeNull();
  });

  it("tells the PM their reports still exist when filters hid them all", () => {
    renderList({ reports: [], filtersActive: true });

    expect(
      screen.getByText(/no reports match these filters/i),
    ).toBeInTheDocument();
    // The reassurance is the point of the second state. "No reports yet" shown
    // to someone whose search simply missed reads as data loss.
    expect(screen.getByText(/every report is still here/i)).toBeInTheDocument();
    expect(screen.queryByText(/no reports yet/i)).toBeNull();
  });

  it("offers a working way out of the filtered-empty state", async () => {
    const user = userEvent.setup();
    const { props } = renderList({ reports: [], filtersActive: true });

    await user.click(screen.getByRole("button", { name: /clear filters/i }));

    expect(props.onClearFilters).toHaveBeenCalledTimes(1);
  });

  it("says in words that the rows on screen are being replaced, not only by dimming them", () => {
    // opacity-60 is not a signal. It is invisible on a phone held in direct
    // sun, which is where this tool is actually used, and it reaches a screen
    // reader not at all. The words are the accessible half of that state.
    renderList({ isRefetching: true });

    expect(screen.getByText(/updating results/i)).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("says nothing about updating when the rows are current", () => {
    renderList({ isRefetching: false });

    expect(screen.queryByText(/updating results/i)).toBeNull();
  });

  it("marks the grid busy while showing the PREVIOUS filter's rows", () => {
    // keepPreviousData holds stale rows on screen so the list never blanks
    // mid-typing. Without a visible signal those stale rows are
    // indistinguishable from fresh ones on a slow connection, which is worse
    // than the flicker it replaced.
    const { container } = renderList({ isRefetching: true });

    const grid = container.querySelector('[aria-busy="true"]');
    expect(grid).not.toBeNull();
    // Still showing the rows, not a spinner. That is the whole trade.
    expect(screen.getByText("Perry's - Cypress Wood")).toBeInTheDocument();
  });

  it("does not mark the grid busy when the data on screen is current", () => {
    const { container } = renderList({ isRefetching: false });

    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe("what a report card shows", () => {
  it("renders the project, findings count and owner", () => {
    renderList();

    expect(screen.getByText("Perry's - Cypress Wood")).toBeInTheDocument();
    expect(screen.getByText("4 FINDINGS")).toBeInTheDocument();
    expect(screen.getByText("Ryan Williamson")).toBeInTheDocument();
  });

  it("says an unowned report has no owner rather than leaving a blank", () => {
    // created_by is permanently nullable: reports predating ownership have no
    // creator, and 5 of the 6 in production are in that state. A blank there
    // reads as "still loading" forever.
    renderList({
      reports: [{ ...REPORT, created_by: null, created_by_name: null }],
    });

    expect(screen.getByText(/no owner recorded/i)).toBeInTheDocument();
  });

  it("links each card to its report", () => {
    renderList();

    expect(screen.getByRole("link")).toHaveAttribute("href", "/reports/12");
  });
});
