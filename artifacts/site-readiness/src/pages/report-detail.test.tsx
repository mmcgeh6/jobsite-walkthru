import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Finding, Report } from "@workspace/api-client-react";
import { getGetReportQueryKey } from "@workspace/api-client-react";
import {
  renderSignedIn,
  stubFetch,
  jsonResponse,
  errorResponse,
} from "@/test/utils";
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
  // Same reason report-editors.test.tsx and add-finding.test.tsx do it: jsdom
  // keeps sessionStorage for the whole FILE, and the draft stash lives there.
  // A draft left by an earlier test renders a second role="status" ("Unsaved
  // changes"), which turns the single-match findByRole queries below into an
  // ambiguity failure that has nothing to do with what they test. Raised by
  // the CodeRabbit CLI.
  window.sessionStorage.clear();
});

describe("ReportDetail findings order", () => {
  it("renders the findings in the order the server sent them", async () => {
    stubReport(report(GROUPED));

    renderSignedIn(<ReportDetail />);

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

    renderSignedIn(<ReportDetail />);

    expect(await renderedTitles()).toEqual([
      "Third by number, first in the array",
      "First by number, second in the array",
      "Second by number, last in the array",
    ]);
  });

  it("follows the cache when it is replaced with a differently ordered report", async () => {
    // The narrow half: given a new report object, the page re-renders in ITS
    // order. Necessary but not sufficient, which is why the test below exists:
    // this one writes the cache itself, so it cannot prove anything about the
    // code that is supposed to do that writing.
    stubReport(report(GROUPED));

    const { queryClient } = renderSignedIn(<ReportDetail />);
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

  it("moves a finding to its new group when a PM marks it COMPLETE, with no reload", async () => {
    // AC3, driven the way a PM drives it.
    //
    // The version above sets the cache itself, and a review mutation proved
    // that is not enough: deleting the setQueryData out of FindingEditor's
    // onSuccess entirely left the whole frontend suite green, because nothing
    // asserted that the EDITOR is what puts the server's reordered response
    // into the cache. That is the half that actually delivers the reorder, and
    // this test is the one that fails when it goes missing.
    //
    // The PATCH response is deliberately ordered differently from the request
    // that produced it, so a component that merged findings in place, or
    // refreshed each one's contents without taking the server's sequence, still
    // fails here.
    const user = userEvent.setup();
    const reordered = report([
      finding(13, 1, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 2, "COMPLETE", "Hood cleared"),
      finding(12, 3, "COMPLETE", "Slab undercut"),
    ]);
    const fetchStub = stubFetch((url, init) => {
      if (init?.method === "PATCH") return jsonResponse(reordered);
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(report(GROUPED));
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await renderedTitles()).toEqual([
      "Slab undercut",
      "Trim part-fitted",
      "Hood cleared",
    ]);

    await user.click(
      await screen.findByRole("button", { name: /edit finding 1, Slab/i }),
    );
    await user.click(screen.getByLabelText(/^status$/i));
    await user.click(await screen.findByRole("option", { name: "COMPLETE" }));
    await user.click(screen.getByRole("button", { name: /save finding/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );

    // No refetch of the report is required for this to pass, and none should
    // happen: the reorder has to come from the PATCH response itself.
    await waitFor(async () => {
      expect(await renderedTitles()).toEqual([
        "Trim part-fitted",
        "Hood cleared",
        "Slab undercut",
      ]);
    });

    // The move is announced, not just performed. The card left its group, took
    // a new number, and the focus returning to the Edit button scrolls a phone
    // to wherever it landed; "Saved" on its own leaves the PM to work out what
    // happened to the thing they were looking at.
    expect(await screen.findByRole("status")).toHaveTextContent(
      /moved to COMPLETE, now #3/i,
    );
  });

  it("still says just Saved when an edit does not move the finding", async () => {
    // The other half, and the reason the announcement is conditional. A title
    // fix must not claim a move, or the message becomes noise that a PM learns
    // to ignore before the one time it matters.
    const user = userEvent.setup();
    const renamed = report([
      finding(12, 1, "NOT READY", "Slab undercut at grid C4"),
      finding(13, 2, "PARTIALLY READY", "Trim part-fitted"),
      finding(11, 3, "COMPLETE", "Hood cleared"),
    ]);
    stubFetch((url, init) => {
      if (init?.method === "PATCH") return jsonResponse(renamed);
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(report(GROUPED));
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    await user.click(
      await screen.findByRole("button", { name: /edit finding 1, Slab/i }),
    );
    const title = screen.getByLabelText(/^title$/i);
    await user.clear(title);
    await user.type(title, "Slab undercut at grid C4");
    await user.click(screen.getByRole("button", { name: /save finding/i }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(/^saved$/i);
    expect(status).not.toHaveTextContent(/moved/i);
  });
});

// Card 86bb8wxbu. The chip is the only user-visible output of that card, and it
// shipped with no test at all: deleting the whole JSX block left 256 of 256
// frontend tests passing. `formatCalendarDay` was unit tested and the WIRING
// was not, so the chip could be dropped, mislabelled, or fed the wrong field
// and the suite stayed green. Found by the testing specialist, by deletion.
describe("ReportDetail finding added date", () => {
  it("shows the day the finding was added, labelled", async () => {
    stubReport(report([finding(11, 1, "NOT READY", "Slab undercut")]));

    renderSignedIn(<ReportDetail />);

    // Asserted through the <time> element rather than as one string, because
    // the label and the date are deliberately separate nodes: the date is
    // machine-readable and carries its raw value in dateTime.
    const when = await screen.findByText("August 7, 2026");
    expect(when.tagName).toBe("TIME");
    expect(when).toHaveAttribute("dateTime", "2026-08-07");

    // The label is load bearing, not decoration. This card already shows
    // "00:42", a position in the video, and two unlabelled numbers on one card
    // is how a GC reads a timestamp as a time of day. Asserted on the chip's
    // whole text so a dropped label fails here.
    expect(when.parentElement?.textContent?.replace(/\u00a0/g, " ")).toContain(
      "Added August 7, 2026",
    );
  });

  it("renders the formatted day, never the raw stored value", async () => {
    stubReport(report([finding(11, 1, "NOT READY", "Slab undercut")]));

    renderSignedIn(<ReportDetail />);

    await screen.findByText("August 7, 2026");
    // The raw day is allowed in the dateTime ATTRIBUTE, and must not be the
    // visible text: a GC reads this page.
    expect(screen.queryByText("2026-08-07")).not.toBeInTheDocument();
  });

  it("omits the chip rather than printing a day that does not exist", async () => {
    // The API contract says added_on is required and well formed, so this is
    // the contract-broke branch. It must cost the PM one chip, not the page.
    stubReport(
      report([
        {
          ...finding(11, 1, "NOT READY", "Slab undercut"),
          added_on: "2026-02-31",
          screenshot_rotation: 0 as const,
        },
      ]),
    );

    renderSignedIn(<ReportDetail />);

    // The card still renders.
    expect(await screen.findByText(/Slab undercut/i)).toBeInTheDocument();
    // The chip does not.
    expect(screen.queryByText(/February 31/)).not.toBeInTheDocument();
    expect(document.querySelector("time")).toBeNull();
  });
});

/**
 * HOW A TURNED PICTURE IS SHOWN ON THE CARD.
 *
 * The image block is roughly 1.75 times as wide as it is tall, so a landscape
 * frame fills it with almost nothing lost. A picture a PM turned a quarter is
 * portrait, and filling the same box crops it to about its middle third, which
 * is where the thing they turned it to see usually is not.
 *
 * Pinned here because nothing else can see it. The branch is a rendering
 * decision on this page, and switching it off leaves every page test green
 * while quietly cropping the pictures the whole rotation feature exists to make
 * legible.
 */
describe("a turned picture on the finding card", () => {
  const withRotation = (rotation: 0 | 90 | 180 | 270) => ({
    ...finding(11, 1, "NOT READY", "Slab undercut"),
    screenshot_url: "/api/reports/5/screenshots/frame_1.jpg",
    screenshot_rotation: rotation,
  });

  const classesOfPicture = () =>
    document
      .querySelector<HTMLImageElement>('img[alt="Slab undercut"]')
      ?.getAttribute("class") ?? "";

  it("FITS a quarter-turned picture rather than cropping it", async () => {
    for (const rotation of [90, 270] as const) {
      stubReport(report([withRotation(rotation)]));
      const { unmount } = renderSignedIn(<ReportDetail />);
      await waitFor(() =>
        expect(
          document.querySelector('img[alt="Slab undercut"]'),
        ).not.toBeNull(),
      );
      expect({
        rotation,
        fitted: classesOfPicture().includes("object-contain"),
      }).toEqual({ rotation, fitted: true });
      unmount();
    }
  });

  it("still fills the box for the two angles that do not change its shape", async () => {
    for (const rotation of [0, 180] as const) {
      stubReport(report([withRotation(rotation)]));
      const { unmount } = renderSignedIn(<ReportDetail />);
      await waitFor(() =>
        expect(
          document.querySelector('img[alt="Slab undercut"]'),
        ).not.toBeNull(),
      );
      const classes = classesOfPicture();
      expect({
        rotation,
        filled: classes.includes("object-cover"),
        fitted: classes.includes("object-contain"),
      }).toEqual({ rotation, filled: true, fitted: false });
      unmount();
    }
  });
});

/**
 * THE OTHER HALF OF THE HOIST IN CARD 86bbetba6, and the reason it is here
 * rather than only beside the component.
 *
 * This screen is the one that was left broken. PR #77 fixed the not-found
 * screen's way back, measured its contrast, and deliberately did not touch this
 * copy. Without an assertion on THIS page, reverting it to a private copy of
 * the red box passes every test in the package, and only the browser gate,
 * which is not in CI, would notice. That is precisely the state the card was
 * opened to end, so a test that lives only next to the shared component cannot
 * be the guard.
 */
describe("the report screen's error state", () => {
  it("renders the shared error panel rather than a copy of its own", async () => {
    stubFetch((url) => {
      if (url.startsWith("/api/reports/5")) return errorResponse(404, "gone");
      return jsonResponse({});
    });

    renderSignedIn(<ReportDetail />);

    // h1, and this assertion is what caught the level being wrong. The loaded
    // report renders the page's only h1, the report title; this branch replaces
    // it, so an h2 here leaves the document with no h1 at all.
    const errorHeading = await screen.findByRole("heading", {
      level: 1,
      name: /error loading report/i,
    });
    expect(errorHeading).toBeInTheDocument();

    // The three properties that make it the shared panel and not a lookalike.
    // Asserted POSITIVELY on what the filled variant paints: the copy this
    // replaced used the outline variant, which paints no surface and measured
    // 4.00 against a 4.50 floor while pressed.
    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back).toHaveAttribute("data-error-panel", "back");
    expect(back.className).toMatch(/\bbg-primary\b/);
    expect(back.className).toMatch(/\bmin-h-11\b/);
  });

  it("moves focus to the error heading when it replaces the loading state", async () => {
    stubFetch((url) => {
      if (url.startsWith("/api/reports/5")) return errorResponse(404, "gone");
      return jsonResponse({});
    });

    renderSignedIn(<ReportDetail />);

    const errorHeading = await screen.findByRole("heading", {
      level: 1,
      name: /error loading report/i,
    });
    // Without this a reader who was waiting on "Loading Report Data" is left
    // with silence, and a keyboard user has to tab through Layout's header to
    // reach the only control on the screen.
    await waitFor(() => expect(errorHeading).toHaveFocus());
  });
});
