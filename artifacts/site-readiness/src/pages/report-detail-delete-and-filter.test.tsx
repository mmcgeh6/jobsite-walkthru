import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Finding, Report } from "@workspace/api-client-react";
import { renderSignedIn, stubFetch, jsonResponse } from "@/test/utils";
import { ReportDetail } from "./report-detail";

// What this file protects: cards 86bb8wx7f (delete a finding) and 86bb8wx19
// (filter the list by readiness), which ship together because they land on the
// same page and interact in one state neither card's criteria mention.
//
// The delete half is a DESTRUCTIVE write on a client jobsite record with no
// undo anywhere in the product, so the things pinned here are mostly about what
// must NOT happen:
//
//  - One tap must never delete. The confirmation exists because Delete sits on
//    a card a PM taps constantly on a 390px screen.
//  - A failed delete must not leave the button primed. A primed button that
//    survives a failure turns the retry tap into a delete nobody confirmed,
//    which is the exact shape of the defect found on card 86bb0vkb3.
//  - A confirmation must not outlive the finding it names.
//
// The filter half is view state and never reaches the server, so the assertion
// that matters most is a negative one: no request goes out when it changes, and
// the PDF link is untouched.
//
// Harness rule from CLAUDE.md: global fetch is stubbed and everything above it
// runs for real, so these drive the real mutation through the real generated
// hook. Nothing here seeds the query cache by hand; a test that writes the
// cache itself cannot fail when the code that was supposed to write it is
// deleted, which was measured on card 86bb8wwwz.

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
  added_on: "2026-08-07",
  screenshot_rotation: 0 as const,
  // The state every report generated before alternate frames existed is in,
  // permanently: its walkthrough video was deleted within an hour, so the
  // frames can never be captured. Chosen as the fixture default deliberately,
  // because it is what most of the board holds and a fixture that quietly
  // assumed frames were available would test the rarer case.
  frames: {
    available: false as const,
    count: 0 as const,
    reason: "never_captured" as const,
  },
});

const report = (findings: Finding[]): Report => ({
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings,
  abandoned_copies: [],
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

const THREE = [
  finding(12, 1, "NOT READY", "Slab undercut"),
  finding(13, 2, "PARTIALLY READY", "Trim part-fitted"),
  finding(11, 3, "COMPLETE", "Hood cleared"),
];

/**
 * Answers the report on GET and `afterDelete` on DELETE.
 *
 * `afterDelete` is what the SERVER would send back, which is the whole report
 * without the removed finding and with the rest renumbered. Returning the
 * unchanged report instead would let a component that ignores the response
 * body pass.
 */
function stubReportWithDelete(body: Report, afterDelete?: Report) {
  return stubFetch((url, init) => {
    if (url.includes("/auth/"))
      return jsonResponse({ user: null }, { status: 401 });
    if (url.startsWith("/api/reports/5/findings/")) {
      if (init?.method === "DELETE") {
        return jsonResponse(afterDelete ?? body);
      }
    }
    if (url.startsWith("/api/reports/5")) return jsonResponse(body);
    return jsonResponse({ total_reports: 1 });
  });
}

async function renderedTitles(): Promise<string[]> {
  const headings = await screen.findAllByRole("heading", { level: 3 });
  return headings.map((node) => node.textContent?.trim() ?? "");
}

/** The Delete button on the card whose title is `title`. */
function deleteButtonFor(title: string) {
  return screen.getByRole("button", {
    name: new RegExp(`^Delete finding \\d+, ${title}$`),
  });
}

beforeEach(() => {
  window.history.pushState({}, "", "/reports/5");
  // jsdom keeps sessionStorage for the whole FILE and the draft stash lives
  // there, so a draft left by an earlier test renders an extra role="status"
  // and turns single-match queries into ambiguity failures.
  window.sessionStorage.clear();
});

describe("deleting a finding", () => {
  it("does not delete on the first tap", async () => {
    const user = userEvent.setup();
    const fetchStub = stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));

    // The confirmation is up, and nothing has been sent. This is the whole
    // reason the control has two steps: Delete lives on a card a PM taps to
    // edit constantly, on a screen 390px wide.
    expect(
      screen.getByText(
        /Delete finding #1, Slab undercut\? This cannot be undone\./,
      ),
    ).toBeInTheDocument();
    expect(fetchStub.callsTo("/api/reports/5/findings/12")).toHaveLength(0);
  });

  it("sends the delete on the second tap, with the revision it was looking at", async () => {
    const user = userEvent.setup();
    const remaining = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
    ]);
    const fetchStub = stubReportWithDelete(report(THREE), remaining);
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    await waitFor(() => {
      expect(fetchStub.callsTo("/api/reports/5/findings/12")).toHaveLength(1);
    });
    const call = fetchStub.callsTo("/api/reports/5/findings/12")[0];
    expect(call.method).toBe("DELETE");
    // The guard, carrying the revision the PM's screen was showing. Without it
    // the server cannot refuse a delete aimed at a report somebody else moved.
    expect(JSON.parse(call.body ?? "{}")).toEqual({ expected_revision: 2 });
  });

  it("renders the report the server sent back, renumbered", async () => {
    const user = userEvent.setup();
    const remaining = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
    ]);
    stubReportWithDelete(report(THREE), remaining);
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    await waitFor(async () => {
      expect(await renderedTitles()).toEqual([
        "Trim part-fitted",
        "Hood cleared",
      ]);
    });
    // The positions came from the response, not from the client renumbering.
    // The server is the only place display_order is computed, and a client that
    // recomputed it would be a second implementation of the readiness ordering.
    expect(
      screen.getByRole("button", {
        name: /^Delete finding 1, Trim part-fitted$/,
      }),
    ).toBeInTheDocument();
  });

  it("announces the removal, because the card it happened on is gone", async () => {
    const user = userEvent.setup();
    const remaining = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
    ]);
    stubReportWithDelete(report(THREE), remaining);
    const { container } = renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    // A sighted PM sees the card go. Without this a screen reader user gets
    // silence and a list that is one shorter than it was.
    await waitFor(() => {
      // Named, not positional. The sidebar's rename control adds a second
      // polite region to this page, and the first-match query this used to be
      // read that one instead and asserted against an empty string.
      const live = container.querySelector('[data-live="finding-deleted"]');
      // The trailing count makes each announcement a distinct string. Two
      // deletions can otherwise produce identical text, which React leaves as
      // the same text node, so the live region observes no change and the
      // second one is silent.
      expect(live?.textContent).toBe("Deleted finding 1, Slab undercut. (1)");
    });
  });

  it("says it is deleting while the request is in flight, and keeps focus", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const remaining = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
    ]);
    stubFetch(async (url, init) => {
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      if (
        url.startsWith("/api/reports/5/findings/") &&
        init?.method === "DELETE"
      ) {
        // Hold the response open so the in-flight state is observable. Real
        // timers, no fake ones: fake timers freeze the promise the generated
        // hook's fetch depends on and the component never re-renders.
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return jsonResponse(remaining);
      }
      if (url.startsWith("/api/reports/5")) return jsonResponse(report(THREE));
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    // The in-flight state lives in the UNPRIMED branch, because the primed one
    // is cleared before the write. An earlier version put the spinner in the
    // primed branch, where it was unreachable, and cross-model review found it.
    const pending = await screen.findByRole("button", {
      name: /^Deleting finding 1, Slab undercut$/,
    });
    // aria-disabled rather than disabled: a `disabled` button cannot take
    // focus, so the focus catch below would silently do nothing.
    expect(pending).toHaveAttribute("aria-disabled", "true");
    // And focus is on it rather than on <body>. The button the tap landed on
    // unmounted in the same commit that started the request, so without a
    // second focus catch a keyboard or screen reader user is stranded at the
    // top of the document.
    expect(pending).toHaveFocus();

    release?.();
    await waitFor(async () => {
      expect(await renderedTitles()).toEqual([
        "Trim part-fitted",
        "Hood cleared",
      ]);
    });
  });

  it("refuses a keyboard activation while the delete is in flight", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const fetchStub = stubFetch(async (url, init) => {
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      if (
        url.startsWith("/api/reports/5/findings/") &&
        init?.method === "DELETE"
      ) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return jsonResponse(report(THREE));
      }
      if (url.startsWith("/api/reports/5")) return jsonResponse(report(THREE));
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));
    const pending = await screen.findByRole("button", {
      name: /^Deleting finding 1, Slab undercut$/,
    });

    // The button is aria-disabled rather than disabled, precisely so it can
    // hold focus, and pointer-events: none does nothing to the keyboard. So the
    // in-flight guard is reachable: without it, Enter here re-primes a
    // confirmation for a finding that is already being removed.
    await user.type(pending, "{Enter}");

    expect(
      screen.queryByText(/Delete finding #1, Slab undercut\?/),
    ).not.toBeInTheDocument();
    expect(fetchStub.callsTo("/api/reports/5/findings/12")).toHaveLength(1);

    // Settle before the test ends. Otherwise the mutation resolves after the
    // body returns, so onSuccess runs setQueryData and invalidateQueries
    // outside act and possibly during the next test's setup. The stub answers
    // with the UNCHANGED report here, so the list is not a settle signal; the
    // button returning to its unprimed name is.
    release?.();
    await waitFor(() => {
      expect(deleteButtonFor("Slab undercut")).toBeInTheDocument();
    });
  });

  it("returns focus to the Delete button when the confirmation is cancelled", async () => {
    const user = userEvent.setup();
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    // Cancel destroys the button focus was on. Neither the priming effect nor
    // the in-flight effect covers that transition, so without a third catch
    // focus falls to <body> and a keyboard user is dropped at the top of the
    // document.
    expect(deleteButtonFor("Slab undercut")).toHaveFocus();
  });

  it("moves focus to a surviving element when the card is deleted out from under it", async () => {
    const user = userEvent.setup();
    const remaining = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
    ]);
    stubReportWithDelete(report(THREE), remaining);
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    await waitFor(async () => {
      expect(await renderedTitles()).toEqual([
        "Trim part-fitted",
        "Hood cleared",
      ]);
    });
    // The card unmounted with the focused button inside it. Landing on <body>
    // strands a keyboard or screen reader user at the top of the document,
    // right after the one action the product cannot undo.
    expect(document.activeElement).not.toBe(document.body);
    expect(
      screen.getByRole("heading", { name: /Inspection Log & Findings/i }),
    ).toHaveFocus();
  });

  it("does not blame the connection for a 404", async () => {
    const user = userEvent.setup();
    stubFetch((url, init) => {
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      if (
        url.startsWith("/api/reports/5/findings/") &&
        init?.method === "DELETE"
      )
        return jsonResponse({ error: "Finding not found" }, { status: 404 });
      if (url.startsWith("/api/reports/5")) return jsonResponse(report(THREE));
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    // A 404 means the finding is already gone, or this bundle is newer than the
    // API it reached. Neither is a connection problem, and telling a PM on good
    // signal to check their signal is the wrong instruction.
    expect(
      await screen.findByText(
        /That finding is already gone\. Reload the report to see the current version\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Check your connection/)).not.toBeInTheDocument();
  });

  it("uses generic wording for a failure that is neither a conflict nor a 404", async () => {
    const user = userEvent.setup();
    stubFetch((url, init) => {
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      if (
        url.startsWith("/api/reports/5/findings/") &&
        init?.method === "DELETE"
      )
        return jsonResponse(
          { error: "Failed to delete finding" },
          { status: 500 },
        );
      if (url.startsWith("/api/reports/5")) return jsonResponse(report(THREE));
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    // The branch a jobsite connection actually reaches, and the one no test
    // covered until review pointed it out. A mutant that renders the conflict
    // sentence for every failure used to survive.
    expect(
      await screen.findByText(
        /That did not save\. Nothing was deleted\. Check your connection and try again\./,
      ),
    ).toBeInTheDocument();
  });

  it("cancels back to a single Delete button without sending anything", async () => {
    const user = userEvent.setup();
    const fetchStub = stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(deleteButtonFor("Slab undercut")).toBeInTheDocument();
    expect(fetchStub.callsTo("/api/reports/5/findings/12")).toHaveLength(0);
  });

  it("clears the primed confirmation when the delete fails, so a retry costs two taps again", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch((url, init) => {
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      if (
        url.startsWith("/api/reports/5/findings/") &&
        init?.method === "DELETE"
      )
        return jsonResponse({ error: "This report changed" }, { status: 409 });
      if (url.startsWith("/api/reports/5")) return jsonResponse(report(THREE));
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    // The 409 is explained in words a PM can act on, not as a raw status.
    expect(
      await screen.findByText(
        /Somebody else edited this report while you had it open, so nothing was deleted\./,
      ),
    ).toBeInTheDocument();

    // And the button is back to unprimed. This is the assertion that matters:
    // a primed button surviving a failure means the next tap deletes without a
    // confirmation the PM ever saw. Measured as a real defect on card
    // 86bb0vkb3, where state consumed into a write was cleared in onSuccess
    // rather than before the write.
    await waitFor(() => {
      expect(deleteButtonFor("Slab undercut")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "Delete finding" }),
    ).not.toBeInTheDocument();

    // One request, not two. A second would mean the failure path re-fired.
    expect(fetchStub.callsTo("/api/reports/5/findings/12")).toHaveLength(1);
  });

  it("drops a primed confirmation when a save renumbers the finding it names", async () => {
    const user = userEvent.setup();
    // The delete is primed on "Trim part-fitted", which the confirmation calls
    // #2. Then the NOT READY finding above it is marked Complete, so since card
    // 86bb8wwwz the server regroups and "Trim part-fitted" becomes #1.
    //
    // This is the case that matters, and it is narrower than "any save". React
    // Query's structural sharing reuses the object for any row that did not
    // change, so a neighbour's title edit leaves this finding identical and
    // there is correctly nothing to clear. A renumber does change it.
    const afterStatusChange = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(12, 2, "COMPLETE", "Slab undercut cured"),
      finding(11, 3, "COMPLETE", "Hood cleared"),
    ]);
    stubFetch((url, init) => {
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      if (
        url.startsWith("/api/reports/5/findings/12") &&
        init?.method === "PATCH"
      )
        return jsonResponse(afterStatusChange);
      if (url.startsWith("/api/reports/5")) return jsonResponse(report(THREE));
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(deleteButtonFor("Trim part-fitted"));
    expect(
      screen.getByText(/Delete finding #2, Trim part-fitted\?/),
    ).toBeInTheDocument();

    // Mark the finding above it Complete, which regroups the report.
    await user.click(
      screen.getByRole("button", { name: /^Edit finding 1, Slab undercut$/ }),
    );
    const title = screen.getByLabelText(/^Title$/i);
    await user.clear(title);
    await user.type(title, "Slab undercut cured");
    await user.click(screen.getByRole("button", { name: /^Save finding$/ }));

    // The confirmation is gone rather than left saying "#2" about a finding
    // that is now #1. A stale number in a destructive confirmation is worse
    // than no number: it points at a finding the PM is not about to delete.
    await waitFor(() => {
      expect(
        screen.queryByText(/Delete finding #2, Trim part-fitted\?/),
      ).not.toBeInTheDocument();
    });
    expect(deleteButtonFor("Trim part-fitted")).toBeInTheDocument();
  });

  it("names the finding in the button, so the list does not read as eleven identical Deletes", async () => {
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    // Each card's control carries its own accessible name. A bare "Delete"
    // repeated down the list tells a screen reader user nothing about which
    // finding they are about to remove.
    expect(deleteButtonFor("Slab undercut")).toBeInTheDocument();
    expect(deleteButtonFor("Trim part-fitted")).toBeInTheDocument();
    expect(deleteButtonFor("Hood cleared")).toBeInTheDocument();
  });
});

describe("filtering findings by readiness", () => {
  it("groups the filter controls so a screen reader knows what they are", async () => {
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    // The positive half of the query the empty-report test uses negatively.
    // Without this, deleting role="group" or renaming its label leaves that
    // test green while the filter loses its only grouping.
    expect(
      screen.getByRole("group", { name: "Filter findings by readiness" }),
    ).toBeInTheDocument();
  });

  it("narrows the list to the chosen status", async () => {
    const user = userEvent.setup();
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(screen.getByRole("button", { name: "Not Ready" }));

    expect(await renderedTitles()).toEqual(["Slab undercut"]);
  });

  it("says how many findings the filter is hiding", async () => {
    const user = userEvent.setup();
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(screen.getByRole("button", { name: "Not Ready" }));

    // Visible text, not sr-only. A PM who filtered and then scrolled has no
    // other way to tell a short report from a filtered one.
    expect(
      screen.getByText(/Showing 1 of 3\. 2 hidden by this filter\./),
    ).toBeInTheDocument();
  });

  it("says nothing about hidden findings when nothing is hidden", async () => {
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    expect(screen.queryByText(/hidden by this filter/)).not.toBeInTheDocument();
  });

  it("marks the active filter as pressed, since the visual answer announces nothing", async () => {
    const user = userEvent.setup();
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(screen.getByRole("button", { name: "Complete" }));

    expect(screen.getByRole("button", { name: "Complete" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("sends no request when the filter changes", async () => {
    const user = userEvent.setup();
    const fetchStub = stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();
    const before = fetchStub.callsTo("/api/reports/5").length;

    await user.click(screen.getByRole("button", { name: "Not Ready" }));
    await user.click(screen.getByRole("button", { name: "Complete" }));

    // Client-side view state over findings that already arrived in one payload.
    // A filter that refetched would make a jobsite PM wait on LTE to hide three
    // rows.
    expect(fetchStub.callsTo("/api/reports/5")).toHaveLength(before);
  });

  it("leaves the PDF link alone, so a filtered view never becomes a filtered deliverable", async () => {
    const user = userEvent.setup();
    stubReportWithDelete(report(THREE));
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(screen.getByRole("button", { name: "Complete" }));

    // The PDF is rendered from the rows on the server. This asserts the client
    // does not smuggle the filter into the download, which is the one way a
    // view control could reach a general contractor's document.
    const download = screen.getByRole("link", { name: /download/i });
    expect(download).toHaveAttribute("href", "/api/reports/5/pdf");
  });

  it("explains an empty list as filtered rather than as empty, and offers the way back", async () => {
    const user = userEvent.setup();
    // No COMPLETE findings exist, so filtering to Complete empties the list.
    stubReportWithDelete(
      report([
        finding(12, 1, "NOT READY", "Slab undercut"),
        finding(13, 2, "PARTIALLY READY", "Trim part-fitted"),
      ]),
    );
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(screen.getByRole("button", { name: "Complete" }));

    // NOT "No specific findings documented", which is what this page says when
    // the report genuinely has none. Reusing that sentence here reads as data
    // loss, and it is the state a PM lands in by deleting the last finding
    // matching an active filter.
    expect(
      screen.getByText(/No findings match the Complete filter\./),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/No specific findings documented/),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Show all 2 findings" }),
    );
    expect(await renderedTitles()).toEqual([
      "Slab undercut",
      "Trim part-fitted",
    ]);
  });

  it("shows no filter control at all when the report has no findings", async () => {
    stubReportWithDelete(report([]));
    renderSignedIn(<ReportDetail />);

    expect(
      await screen.findByText(/No specific findings documented/),
    ).toBeInTheDocument();
    // Four buttons that can only ever produce the same empty list is clutter on
    // the screen where the PM is most likely to be adding the first finding.
    expect(
      screen.queryByRole("group", { name: "Filter findings by readiness" }),
    ).not.toBeInTheDocument();
  });
});

describe("delete and filter together", () => {
  it("lands on the filtered-empty state when the last matching finding is deleted", async () => {
    const user = userEvent.setup();
    // One NOT READY finding among three. Filter to it, delete it, and the list
    // the PM is looking at empties for a reason that is not "this report has no
    // findings". Neither card's acceptance criteria mention this state, because
    // it only exists when both are present.
    const remaining = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
    ]);
    stubReportWithDelete(report(THREE), remaining);
    renderSignedIn(<ReportDetail />);
    await renderedTitles();

    await user.click(screen.getByRole("button", { name: "Not Ready" }));
    expect(await renderedTitles()).toEqual(["Slab undercut"]);

    await user.click(deleteButtonFor("Slab undercut"));
    await user.click(screen.getByRole("button", { name: "Delete finding" }));

    await waitFor(() => {
      // Phrased around the filter, not the predicate: "No findings are not
      // ready" is a double negative on the most-used filter of the three.
      expect(
        screen.getByText(/No findings match the Not Ready filter\./),
      ).toBeInTheDocument();
    });
    // The two remaining findings are still there, and the PM is told so rather
    // than left with a blank list after a destructive action.
    expect(
      screen.getByRole("button", { name: "Show all 2 findings" }),
    ).toBeInTheDocument();
  });
});
