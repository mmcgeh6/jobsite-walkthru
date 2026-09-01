import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  useGetReport,
  getGetReportQueryKey,
  type Finding,
  type Report,
} from "@workspace/api-client-react";
import { ActionItemsEditor, SummaryEditor } from "./report-editors";
import {
  errorResponse,
  jsonResponse,
  renderSignedIn,
  stubFetch,
} from "@/test/utils";
import { OwnWriteProvider } from "@/lib/own-write";
import type { ReactElement } from "react";

/**
 * WHAT THIS FILE IS FOR, and why it is not a block inside
 * report-editors.test.tsx: every test here needs TWO editors on one page
 * sharing one report query, which is the only shape in which the shared reload
 * can be interfered with. The other file's harness renders one editor at a
 * time, deliberately, because a second instance breaks its accessible labels.
 *
 * The report page's own-write broadcast is LOCAL to this file for the reason
 * CLAUDE.md gives: `useCommitOwnWrite` throws without a provider so a tree that
 * forgot one fails loudly, and putting the provider in the shared render helper
 * would make every component test pass without it. Signed-in rather than bare,
 * because these editors keep a draft stash keyed on the signed-in person and a
 * bare render leaves the stash inert, which turns every absence assertion
 * green for the wrong reason.
 */
const renderInPage = (ui: ReactElement) =>
  renderSignedIn(<OwnWriteProvider>{ui}</OwnWriteProvider>);

const baseFinding: Finding = {
  id: 91,
  display_order: 1,
  timestamp: "00:42",
  title: "Slab edge undercut",
  location: "East bay",
  description: "The slab edge is undercut by roughly two inches.",
  status: "NOT READY",
  trade: "Concrete",
  screenshot_url: null,
  added_on: "2026-08-07",
  screenshot_rotation: 0 as const,
  frames: {
    available: false as const,
    count: 0 as const,
    reason: "never_captured" as const,
  },
};

const baseReport: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [baseFinding],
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

/** Two section editors on one page, both reading the query the page reads. */
function LivePage() {
  const { data } = useGetReport(baseReport.id, {
    query: {
      queryKey: getGetReportQueryKey(baseReport.id),
      initialData: baseReport,
    },
  });
  const report = data ?? baseReport;
  return (
    <>
      <SummaryEditor report={report} />
      <ActionItemsEditor report={report} />
    </>
  );
}

/** A response the test releases, so a reload can be held open across a save. */
const deferred = () => {
  let release!: (value: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const saveActionItems = async (
  user: ReturnType<typeof userEvent.setup>,
  text: string,
) => {
  await user.click(
    screen.getByRole("button", { name: /edit the action items/i }),
  );
  await user.click(screen.getByRole("button", { name: /add action item/i }));
  const boxes = screen.getAllByRole("textbox");
  await user.type(boxes[boxes.length - 1], text);
  await user.click(screen.getByRole("button", { name: /save action items/i }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: /edit the action items/i }),
    ).toBeInTheDocument(),
  );
};

describe("a reload held open while another section saves", () => {
  /**
   * THE DEFECT. Two things cancel the report query: the reload's own give-up
   * path in `refetchReport`, and `useCommitOwnWrite`, which cancels before it
   * seeds so an in-flight fetch cannot land on top of the value it just wrote.
   * The second one is not scoped to anything: it cancels whatever is in flight
   * for that key, including a reload another editor is still waiting on.
   *
   * A cancelled refetch RESOLVES rather than rejects, so the waiting editor
   * sees its update count unmoved, concludes nothing arrived, and reports
   * "Could not load the latest version" while the page's copy of the report is
   * in fact fresher than it was at the tap.
   *
   * The sequence is an ordinary one on a jobsite: a PM correcting several
   * sections, one of them refused because another already moved the revision,
   * taps reload, and finishes the next section while the reload is still going
   * out over LTE.
   */
  it("does not report a failure for a reload a sibling's save cancelled", async () => {
    const user = userEvent.setup();
    const held = deferred();
    let patches = 0;
    let reloads = 0;

    stubFetch((_url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        patches += 1;
        // The action-item saves land. The summary's save is refused, which is
        // what puts a reload button on the page at all.
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          summary?: string;
        };
        if (body.summary !== undefined) {
          return errorResponse(409, "This report changed");
        }
        return jsonResponse({
          ...baseReport,
          revision: 2 + patches,
          action_items_for_gc: ["Cure the slab", "Chase the electrician"],
        });
      }
      reloads += 1;
      if (reloads === 1) return jsonResponse(baseReport);
      // The reload the sibling's save cancels, held open so the save lands
      // while it is in flight.
      if (reloads === 2) return held.promise;
      // What the second attempt gets: the report as it stands after the save.
      return jsonResponse({
        ...baseReport,
        revision: 4,
        action_items_for_gc: [
          "Cure the slab",
          "Chase the electrician",
          "Book the crane",
        ],
      });
    });

    renderInPage(<LivePage />);

    // Somebody else's edit lands first, which is what freezes the summary's
    // revision and gets its save refused.
    await saveActionItems(user, "Chase the electrician");

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const summaryBox = screen.getAllByRole("textbox")[0];
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    // The reload goes out and stays out.
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(reloads).toBe(2));

    // And now the next section saves, successfully, while it is still in
    // flight. This is the cancel that is not scoped.
    await saveActionItems(user, "Book the crane");

    // The page's report has moved on: the save seeded it. So the reload has
    // nothing left to report as a failure.
    await waitFor(() =>
      expect(screen.getByText(/chase the electrician/i)).toBeInTheDocument(),
    );
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();

    held.release(jsonResponse({ ...baseReport, revision: 9 }));
  });

  /**
   * THE BOUND. One more attempt, not a loop.
   *
   * A page that keeps cancelling would otherwise leave a reload spinning with
   * nothing to show for it, which is worse for the PM than being told. Two
   * cancels in a row is the smallest shape that tells a bound from a loop: with
   * no retry at all the first test in this file goes red, and with an unbounded
   * one this test never reaches its assertion.
   */
  it("gives up after one more attempt when the cancelling does not stop", async () => {
    const user = userEvent.setup();
    const first = deferred();
    const second = deferred();
    let patches = 0;
    let reloads = 0;

    stubFetch((_url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        patches += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          summary?: string;
        };
        if (body.summary !== undefined) {
          return errorResponse(409, "This report changed");
        }
        return jsonResponse({
          ...baseReport,
          revision: 2 + patches,
          action_items_for_gc: ["Cure the slab", "Chase the electrician"],
        });
      }
      reloads += 1;
      if (reloads === 1) return jsonResponse(baseReport);
      if (reloads === 2) return first.promise;
      return second.promise;
    });

    renderInPage(<LivePage />);
    await saveActionItems(user, "Chase the electrician");

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const summaryBox = screen.getAllByRole("textbox")[0];
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(reloads).toBe(2));
    // Cancels the first attempt, which is what triggers the retry.
    await saveActionItems(user, "Book the crane");
    await waitFor(() => expect(reloads).toBe(3));
    // And cancels the retry as well.
    await saveActionItems(user, "Confirm the inspector");

    // THE COUNT IS THE ASSERTION, and the message is deliberately not.
    //
    // Every cancel here comes from a save, and a save is announced on the
    // own-write broadcast, which advances an open editor and dismisses its
    // conflict panel. So in this scenario the terminal message has nowhere left
    // to appear, by construction rather than by accident, and asserting its
    // absence would pass against a broken bound too.
    //
    // Two attempts for the one tap and no third is what separates a bound from
    // a loop: with no retry this is 2, and with an unbounded one the third
    // cancel produces a fourth.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /load the latest version/i }),
      ).not.toBeInTheDocument(),
    );
    expect(reloads).toBe(3);

    first.release(jsonResponse({ ...baseReport, revision: 9 }));
    second.release(jsonResponse({ ...baseReport, revision: 9 }));
  });

  /**
   * THE OTHER HALF, and the one this file must not trade away. A server that
   * answered badly is this reload's own failure: it is reported at once, and it
   * is NOT retried, because a second request on a metered jobsite connection
   * that has just failed a save buys nothing.
   */
  it("reports a server failure without asking twice", async () => {
    const user = userEvent.setup();
    let reloads = 0;

    stubFetch((_url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        return errorResponse(409, "This report changed");
      }
      reloads += 1;
      if (reloads === 1) return jsonResponse(baseReport);
      return errorResponse(503, "upstream is down");
    });

    renderInPage(<LivePage />);
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const summaryBox = screen.getAllByRole("textbox")[0];
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );

    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/try again in a moment/i)).toBeInTheDocument();
    expect(reloads).toBe(2);
    // Their draft is still in front of them, which is the whole reason the
    // failure is reported rather than swallowed.
    expect(screen.getAllByRole("textbox")[0]).toHaveValue("My version.");
  });
});
