import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import type { Finding, Report } from "@workspace/api-client-react";
import { getGetReportQueryKey } from "@workspace/api-client-react";
import { renderWithClient, stubFetch, jsonResponse } from "@/test/utils";
import { ReportDetail } from "./report-detail";

// What this file protects: that the page renders the findings the server sent,
// in the order the server sent them.
//
// Card 86bb8wwwz put the readiness ordering in ONE place on the server, so the
// app and the downloaded PDF read from a single definition. That only holds
// while this page renders the array as given. A `.sort()` added here would look
// like a tidy-up, would pass every server test, and would put the app and the
// client's PDF back into disagreement with nothing anywhere to notice it.
//
// Following the harness rule in CLAUDE.md: global fetch is stubbed and
// everything above it runs for real, so the page reaches its loading and
// success states rather than being handed them.

const finding = (
  id: number,
  display_order: number,
  status: Finding["status"],
  title: string,
): Finding => ({
  id,
  display_order,
  timestamp: "00:42",
  title,
  location: "East bay",
  description: "The slab edge is undercut by roughly two inches.",
  status,
  trade: "Concrete",
  screenshot_url: null,
});

const report = (findings: Finding[]): Report => ({
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings,
  action_items_for_gc: ["Cure the slab"],
  created_at: "2026-01-01T00:00:00.000Z",
  pdf_url: "/api/reports/5/pdf",
  created_by: 3,
  created_by_name: "Garrett Harman",
  revision: 2,
  updated_at: "2026-02-01T00:00:00.000Z",
  updated_by: 3,
  updated_by_name: "Garrett Harman",
});

/**
 * The server's order: grouped by readiness, walkthrough sequence inside a group.
 */
const GROUPED = [
  finding(12, 1, "NOT READY", "Slab undercut"),
  finding(13, 2, "PARTIALLY READY", "Trim part-fitted"),
  finding(11, 3, "COMPLETE", "Hood cleared"),
];

function stubReport(body: Report) {
  return stubFetch((url) => {
    if (url.startsWith("/api/reports/5")) return jsonResponse(body);
    // Layout probes both of these on every page. They are not what this file is
    // about, so they answer just enough to let it render.
    if (url.includes("/auth/"))
      return jsonResponse({ user: null }, { status: 401 });
    return jsonResponse({ total_reports: 1 });
  });
}

/**
 * The finding titles in document order.
 *
 * The finding title is the only `<h3>` on this page, which is what makes the
 * role query exact rather than a guess. If a second h3 ever appears, this
 * returns more than it should and these tests fail loudly rather than silently
 * asserting the wrong thing.
 */
async function renderedTitles(): Promise<string[]> {
  const headings = await screen.findAllByRole("heading", { level: 3 });
  return headings.map((node) => node.textContent?.trim() ?? "");
}

beforeEach(() => {
  // useRoute("/reports/:id") reads the real location, and wouter routes in
  // process, so setting the URL is all the routing this needs.
  window.history.pushState({}, "", "/reports/5");
});

describe("ReportDetail findings order", () => {
  it("renders the findings in the order the server sent them", async () => {
    stubReport(report(GROUPED));

    renderWithClient(<ReportDetail />);

    expect(await renderedTitles()).toEqual([
      "Slab undercut",
      "Trim part-fitted",
      "Hood cleared",
    ]);
  });

  it("does not re-sort by display_order, id, or status on its own", async () => {
    // Scrambled against all three keys deliberately. Sorting by display_order
    // would give second, third, first; by id, second, third, first; by status
    // rank, second, third, first. Only "leave it alone" produces the array as
    // sent, so no accidental sort can coincidentally pass.
    stubReport(
      report([
        finding(99, 3, "COMPLETE", "Third by number, first in the array"),
        finding(11, 1, "NOT READY", "First by number, second in the array"),
        finding(
          55,
          2,
          "PARTIALLY READY",
          "Second by number, last in the array",
        ),
      ]),
    );

    renderWithClient(<ReportDetail />);

    expect(await renderedTitles()).toEqual([
      "Third by number, first in the array",
      "First by number, second in the array",
      "Second by number, last in the array",
    ]);
  });

  it("reorders without a reload when the cache is replaced after an edit", async () => {
    // AC3. A status edit reaches this page as a cache write: every mutation in
    // report-editors.tsx calls setQueryData with the server's whole reordered
    // response. This drives that write directly rather than through the edit
    // dialog, because the dialog is report-editors.test.tsx's subject and what
    // is under test here is only that the page follows the cache it is given.
    stubReport(report(GROUPED));

    const { queryClient } = renderWithClient(<ReportDetail />);
    expect(await renderedTitles()).toEqual([
      "Slab undercut",
      "Trim part-fitted",
      "Hood cleared",
    ]);

    // "Slab undercut" marked COMPLETE: the server sends it back last, renumbered.
    queryClient.setQueryData(
      getGetReportQueryKey(5),
      report([
        finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
        finding(11, 2, "COMPLETE", "Hood cleared"),
        finding(12, 3, "COMPLETE", "Slab undercut"),
      ]),
    );

    await waitFor(async () => {
      expect(await renderedTitles()).toEqual([
        "Trim part-fitted",
        "Hood cleared",
        "Slab undercut",
      ]);
    });
  });
});
