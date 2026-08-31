import { describe, it, expect, beforeEach } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Finding, Report } from "@workspace/api-client-react";
import { getGetReportQueryKey } from "@workspace/api-client-react";
import {
  renderSignedIn,
  stubFetch,
  jsonResponse,
  errorResponse,
  pendingForever,
} from "@/test/utils";
import { ReportDetail } from "./report-detail";

// Card 86bbeuwkm. What this file protects: a report already on screen SURVIVES
// a failed refresh of it.
//
// The app refetches this query on its own when the tab regains focus, which on
// a jobsite with two bars is exactly when the request fails. React Query keeps
// the last good `data` and sets `error` alongside it, so a guard written as
// `error || !report` is true with a perfectly good report in hand, and the
// whole page including any half-typed edit is replaced by "could not be found".
//
// A first load that fails behaves correctly already and would pass either way,
// so every test here refreshes a report that LOADED first. That distinction is
// the whole card.

const finding = (id: number, title: string): Finding => ({
  id,
  display_order: id,
  timestamp: "00:42",
  title,
  location: "East bay",
  description: "The slab edge is undercut by roughly two inches.",
  status: "NOT READY",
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

const REPORT: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [finding(12, "Slab undercut")],
  action_items_for_gc: ["Cure the slab"],
  created_at: "2026-01-01T00:00:00.000Z",
  pdf_url: "/api/reports/5/pdf",
  created_by: 3,
  created_by_name: "Garrett Harman",
  revision: 2,
  updated_at: "2026-02-01T00:00:00.000Z",
  updated_by: 3,
  updated_by_name: "Garrett Harman",
  abandoned_copies: [],
};

/**
 * A stub whose answer for the report can be swapped between calls.
 *
 * The swap is what makes this a REFRESH test rather than a load test: the first
 * call succeeds and puts a report on screen, and only then does the endpoint
 * start failing.
 */
function stubSwappableReport() {
  let answer: () => Response = () => jsonResponse(REPORT);
  const stub = stubFetch((url) => {
    if (url.startsWith("/api/reports/5")) return answer();
    if (url.includes("/auth/"))
      return jsonResponse({ user: null }, { status: 401 });
    return jsonResponse({ total_reports: 1 });
  });
  return {
    stub,
    fail: (status = 500) => {
      answer = () => errorResponse(status, "boom");
    },
    succeed: (body: Report = REPORT) => {
      answer = () => jsonResponse(body);
    },
    /** A request that never comes back, for asserting the in-flight state. */
    hang: () => {
      answer = () => pendingForever() as unknown as Response;
    },
    /**
     * The connection drops. NOT an HTTP status: fetch rejects, so the error
     * carries no `status` at all, which is the one thing `isSettledClientError`
     * keys on.
     *
     * This is the case the whole file is named after and it was not exercised.
     * Every other failure here goes through `errorResponse(...)`, which always
     * has a status, so a rule that treated a status-less error as fatal, and
     * wiped the report off the screen the moment a jobsite connection dropped,
     * passed all ten tests. Measured. Raised by the testing specialist.
     */
    drop: () => {
      answer = () => {
        throw new TypeError("Failed to fetch");
      };
    },
  };
}

beforeEach(() => {
  // wouter reads the real location, and ReportDetail parses the id out of it.
  // Without this the route does not match, reportId is 0, and the query never
  // runs, which fails as a timeout rather than as anything readable.
  window.history.pushState({}, "", "/reports/5");
});

async function renderLoadedReport() {
  const swap = stubSwappableReport();
  const rendered = renderSignedIn(<ReportDetail />);
  expect(await screen.findByText("Slab undercut")).toBeInTheDocument();

  /**
   * Ask for a refetch. This is NOT a synchronisation point, and treating it as
   * one is how every test in this file first passed against the unfixed page.
   *
   * `refetchQueries` resolves when the REQUEST settles. React Query then
   * delivers the new state to its observers through `notifyManager`, which
   * batches and schedules, so the re-render happens some ticks later. Wrapping
   * the call in `act` does not close that gap: `act` flushes React work that
   * has been queued, and at the moment it returns none has been.
   *
   * Measured, because both wrong answers looked right. With no delay before
   * the refetch, the notification happened to land in time and an assertion
   * placed straight after saw the error render. With a 500ms pause first, the
   * identical code saw NO re-render at all: the cache reported
   * `errorUpdateCount: 1` while the component was still showing the report it
   * had. So a test written this way reports the DEFECT as fixed or the FIX as
   * broken depending on how long the lines above it took to run.
   *
   * Every test here therefore waits on an observable consequence of the error
   * having been rendered, and only then asserts anything else.
   */
  const refetch = async () => {
    await act(async () => {
      await rendered.queryClient.refetchQueries({
        queryKey: getGetReportQueryKey(5),
      });
    });
  };

  return { ...rendered, ...swap, refetch };
}

describe("a refresh that fails, with a report already on screen", () => {
  it("leaves the report on screen", async () => {
    const { fail, refetch } = await renderLoadedReport();

    fail();
    await refetch();
    // The notice is the synchronisation point: it cannot be on screen until
    // the failure has been rendered. Only then is "the report is still here"
    // a statement about the fix rather than about a render that has not
    // happened yet.
    await screen.findByRole("status");

    // The report is still here. Asserted on the finding rather than on the
    // page heading because the heading is generic enough to appear in an error
    // panel too, and a test that cannot tell the two apart proves nothing.
    expect(screen.getByText("Slab undercut")).toBeInTheDocument();
    expect(
      screen.queryByText(/could not be found or an error occurred/i),
    ).not.toBeInTheDocument();
  });

  it("says the refresh did not work", async () => {
    const { fail, refetch } = await renderLoadedReport();

    fail();
    await refetch();

    // A stale view with no notice is the other half of the bug: the PM would be
    // reading data that quietly stopped updating.
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(/could not refresh this report/i);
    expect(notice).toHaveTextContent(/check your signal/i);
  });

  it("clears the notice once a later refresh succeeds", async () => {
    const { fail, succeed, refetch } = await renderLoadedReport();

    fail();
    await refetch();
    await screen.findByRole("status");

    succeed({ ...REPORT, summary: "Now cured." });
    await refetch();
    // Sync on the new data arriving, not on the notice going: waiting for
    // something to DISAPPEAR is satisfied by a render that never happened.
    await screen.findByText("Now cured.");

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("offers a Retry that says it is retrying, and recovers", async () => {
    const user = userEvent.setup();
    const { fail, succeed, hang, refetch } = await renderLoadedReport();

    fail();
    await refetch();
    await screen.findByRole("status");

    // A control that looks identical whether or not it is working reads as a
    // dead button and gets pressed again. That failure is real enough on this
    // product to have its own card (86bbemw93) for the same control on the
    // dashboard; this one is built with it rather than acquiring it later.
    hang();
    const retry = screen.getByRole("button", { name: /^retry$/i });
    await user.click(retry);
    const retrying = await screen.findByRole("button", { name: /retrying/i });

    // aria-disabled, NOT disabled. A `disabled` element cannot hold focus, so
    // disabling it under the finger that pressed it drops focus to <body> and a
    // keyboard user loses their place on the only control the notice offers.
    expect(retrying).toHaveAttribute("aria-disabled", "true");
    expect(retrying).toHaveAttribute("aria-busy", "true");
    expect(retrying).not.toHaveAttribute("disabled");
    expect(retrying).toHaveFocus();

    succeed({ ...REPORT, summary: "Now cured." });
    await refetch();
    await screen.findByText("Now cured.");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // THE NOTICE UNMOUNTS WITH THE FOCUSED BUTTON INSIDE IT. Without somewhere
    // to send focus it falls to <body> and the person who pressed Retry, having
    // succeeded, is dropped at the top of the document. Third instance of this
    // family on this branch. Raised by codex.
    expect(document.activeElement).not.toBe(document.body);
    expect(
      screen.getByRole("heading", { level: 1, name: /perry's - katy/i }),
    ).toHaveFocus();
    // and they are told it worked, rather than left to infer it from the
    // control having vanished.
    expect(screen.getByText(/report refreshed/i)).toBeInTheDocument();
  });

  // "The refresh failed" and "the report is gone" are different answers, and
  // only one of them is a signal problem. Raised by codex against the first
  // version of this fix, which kept a deleted report on screen, editable, under
  // a notice telling the PM to check their signal.
  it.each([
    [404, "another PM deleted it while this one had it open"],
    [403, "access to the jobsite was withdrawn"],
  ])(
    "shows the error box when a refresh comes back %i (%s)",
    async (status) => {
      const { fail, refetch } = await renderLoadedReport();

      fail(status);
      await refetch();

      expect(
        await screen.findByText(/could not be found or an error occurred/i),
      ).toBeInTheDocument();
      // Not the stale notice: nothing is wrong with the connection, and telling
      // the PM to check their signal would send them looking for a fault that is
      // not there.
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.queryByText("Slab undercut")).not.toBeInTheDocument();
    },
  );

  it.each([
    [408, "Request Timeout"],
    [429, "Too Many Requests"],
  ])(
    "treats %i (%s) as a refresh problem, not a missing report",
    async (status) => {
      // The two 4xx codes that mean "not now" rather than "no". Without them
      // the rule would be "any 4xx is fatal", and a rate limiter in front of
      // this API would start telling PMs their reports had been deleted.
      const { fail, refetch } = await renderLoadedReport();

      fail(status);
      await refetch();
      await screen.findByRole("status");

      expect(screen.getByText("Slab undercut")).toBeInTheDocument();
    },
  );

  it("keeps the report when the connection simply drops", async () => {
    const { drop, refetch } = await renderLoadedReport();

    drop();
    await refetch();
    await screen.findByRole("status");

    expect(screen.getByText("Slab undercut")).toBeInTheDocument();
    expect(
      screen.queryByText(/could not be found or an error occurred/i),
    ).not.toBeInTheDocument();
  });

  it("announces a SECOND recovery too", async () => {
    // A live region only speaks when its content changes. Setting the same
    // string twice is silence the second time, which is the recovery a PM on a
    // bad connection is most likely to reach. The finding-deleted region beside
    // it already solves this with a counter.
    const user = userEvent.setup();
    const { fail, succeed, refetch } = await renderLoadedReport();

    const recover = async (summary: string) => {
      fail();
      await refetch();
      await screen.findByRole("status");
      await user.click(screen.getByRole("button", { name: /^retry$/i }));
      succeed({ ...REPORT, summary });
      await refetch();
      await screen.findByText(summary);
    };

    await recover("Cured once.");
    const first = screen.getByText(/report refreshed/i).textContent;

    await recover("Cured twice.");
    const second = screen.getByText(/report refreshed/i).textContent;

    expect(second).not.toBe(first);
  });

  it("does not grab focus when the refresh recovers on its own", async () => {
    const user = userEvent.setup();
    const { fail, succeed, refetch } = await renderLoadedReport();

    fail();
    await refetch();
    await screen.findByRole("status");

    // The PM ignores the notice and carries on reading. Put focus somewhere
    // real so "focus did not move" is a statement about the page rather than
    // about a document that never had focus anywhere.
    const download = screen.getByRole("link", { name: /download pdf/i });
    await user.click(download);
    expect(download).toHaveFocus();

    // The next window-focus refetch succeeds. Nobody asked for it, so nothing
    // should take the PM's place or interrupt their screen reader.
    succeed({ ...REPORT, summary: "Now cured." });
    await refetch();
    await screen.findByText("Now cured.");

    expect(download).toHaveFocus();
    expect(screen.queryByText(/report refreshed/i)).not.toBeInTheDocument();
  });

  it("does not grab focus later because a Retry once failed", async () => {
    // The path the flag got wrong. Press Retry, have THAT fail too, then move
    // on; a later automatic refetch succeeding must still not take the PM's
    // place. Setting the flag at the press and only clearing it on success left
    // it armed across everything in between. Raised by codex.
    const user = userEvent.setup();
    const { fail, succeed, refetch } = await renderLoadedReport();

    fail();
    await refetch();
    await screen.findByRole("status");

    await user.click(screen.getByRole("button", { name: /^retry$/i }));
    // Still failing, so the notice is still here and the retry achieved
    // nothing.
    await screen.findByRole("status");

    const download = screen.getByRole("link", { name: /download pdf/i });
    await user.click(download);
    expect(download).toHaveFocus();

    succeed({ ...REPORT, summary: "Now cured." });
    await refetch();
    await screen.findByText("Now cured.");

    expect(download).toHaveFocus();
    expect(screen.queryByText(/report refreshed/i)).not.toBeInTheDocument();
  });

  it("still shows the error box when the FIRST load fails", async () => {
    // The half that already worked, pinned so the fix cannot take it away. A
    // report that never arrived has nothing to keep on screen.
    stubFetch((url) => {
      if (url.startsWith("/api/reports/5")) return errorResponse(404, "nope");
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });
    renderSignedIn(<ReportDetail />);

    expect(
      await screen.findByText(/could not be found or an error occurred/i),
    ).toBeInTheDocument();
  });

  it("keeps a half typed edit through the failure", async () => {
    const user = userEvent.setup();
    const { fail, refetch } = await renderLoadedReport();

    // The editor lives inside the part that was being replaced, so its state
    // went with it. Typing into the summary is the cheapest way to prove the
    // subtree survived rather than remounted.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const box = await screen.findByRole("textbox", {
      name: /executive summary/i,
    });
    await user.clear(box);
    await user.type(box, "Half typed");

    fail();
    await refetch();
    await screen.findByRole("status");

    // Still OPEN, with the words in it. sessionStorage already stashes a draft
    // on unmount (lib/draft-stash.ts), so the words were never destroyed even
    // before this fix; what was lost was the PM's place. They were dropped on a
    // full-page error with the editor closed, and had to find their way back
    // and reopen it. This asserts the editor itself survived.
    expect(
      screen.getByRole("textbox", { name: /executive summary/i }),
    ).toHaveValue("Half typed");
  });
});
