import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getGetReportQueryKey, type Report } from "@workspace/api-client-react";
import { DeleteReportSection } from "./delete-report";
import { Toaster } from "@/components/ui/toaster";
import {
  errorResponse,
  jsonResponse,
  renderWithClient,
  stubFetch,
} from "@/test/utils";
import { useGetReport } from "@workspace/api-client-react";

/**
 * The delete control with something SUBSCRIBED to the report, the way the
 * detail page has it.
 *
 * ENABLED, which is the part that took two attempts to get right. The obvious
 * shape is `enabled: false` with `initialData`, copied from
 * report-editors.test.tsx: it subscribes without fetching, so any GET must have
 * been caused by the delete. It is also inert. `enabled: false` switches
 * refetching off outright, so an invalidation cannot produce a request and the
 * assertion below passes against either call. The page uses
 * `enabled: !!reportId`, which is true, so the observer has to be live to
 * measure what the page would do.
 *
 * The cost is a fetch on mount, which the test accounts for by counting GETs
 * from the moment the delete goes out rather than over the whole run.
 */
function ObservedDelete({ report }: { report: Report }) {
  useGetReport(report.id, {
    query: { queryKey: getGetReportQueryKey(report.id) },
  });
  return <DeleteReportSection report={report} />;
}

/**
 * The 204 deleteReport answers.
 *
 * Built here rather than through jsonResponse, which always writes a body: the
 * Response constructor throws on a body with a null-body status, so a helper
 * that serialises `{}` cannot express this response at all. Using a 200 with an
 * empty object instead would test a contract the server does not implement.
 */
const noContent = () => new Response(null, { status: 204 });

// What this file protects: the last thing a PM reads before the only
// irreversible action in the product, and what the app does afterwards.
//
// Following the harness rule in CLAUDE.md, global fetch is stubbed and
// everything above it runs for real, so isPending and isError are states this
// component genuinely reaches. Navigation is real too: wouter routes in process
// against window.location, so "went back to the dashboard" is read off the URL
// rather than off a spy that would pass no matter what the component did.

const baseReport: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [
    {
      id: 91,
      display_order: 1,
      timestamp: "00:42",
      title: "Slab edge undercut",
      location: "East bay",
      description: "Undercut by roughly two inches.",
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
    },
  ],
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

/** Queued for Dropbox, never delivered. What a delete silently cancels. */
const queuedForDropbox: Report = {
  ...baseReport,
  dropbox_sync: {
    state: "pending",
    synced_at: null,
    has_stale_copy: false,
    next_attempt_at: null,
    can_push: false,
    push_unavailable_reason: "Already queued.",
  },
};

const delivered: Report = {
  ...baseReport,
  dropbox_sync: {
    state: "synced",
    // Chosen so UTC and Houston disagree on the DAY: 02:30Z on the 13th is
    // 21:30 on the 12th in America/Chicago, which vitest.config.ts pins. A
    // timestamp inside the working day would render identically either way and
    // the assertion below would not notice a component printing the server's
    // date instead of the PM's.
    synced_at: "2026-08-13T02:30:00.000Z",
    has_stale_copy: false,
    next_attempt_at: null,
    can_push: false,
    push_unavailable_reason: "Already delivered.",
  },
};

beforeEach(() => {
  window.history.pushState({}, "", "/reports/5");
});

const prime = () => screen.getByRole("button", { name: /^Delete the report/ });
const confirm = () => screen.getByRole("button", { name: "Delete report" });

describe("removing a report takes two taps", () => {
  it("sends nothing on the first tap", async () => {
    const fetchStub = stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());

    expect(confirm()).toBeInTheDocument();
    expect(fetchStub.calls).toHaveLength(0);
  });

  it("sends the delete with the revision it was looking at on the second", async () => {
    const fetchStub = stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());

    await waitFor(() => expect(fetchStub.calls).toHaveLength(1));
    const [call] = fetchStub.callsTo("/api/reports/5");
    expect(call.method).toBe("DELETE");
    // The body, not just the URL and method. Without the revision the server
    // has no guard at all, and a request that omitted it would reach a route
    // that 400s, which is a failure a PM sees rather than one a test catches.
    expect(JSON.parse(call.body ?? "null")).toEqual({ expected_revision: 2 });
  });

  it("sends nothing when the confirmation is cancelled", async () => {
    const fetchStub = stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(prime()).toBeInTheDocument();
    expect(fetchStub.calls).toHaveLength(0);
  });
});

describe("what the confirmation says", () => {
  it("names the report, the walkthrough date and how much goes with it", async () => {
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());

    const message = screen.getByText(/This cannot be undone/);
    expect(message).toHaveTextContent("Perry's - Katy");
    expect(message).toHaveTextContent("January 15, 2026");
    expect(message).toHaveTextContent("1 finding");
    expect(message).not.toHaveTextContent("1 findings");
  });

  it("says the PDF and screenshots go too, in every case", async () => {
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());

    expect(
      screen.getByText(/PDF and screenshots go with it/),
    ).toBeInTheDocument();
  });

  it("says the general contractor's copy stays, when there was a delivery", async () => {
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={delivered} />);

    await user.click(prime());

    // The acceptance criterion in the card: a report that was already
    // delivered cannot be silently destroyed, and the chosen behaviour is
    // stated BEFORE it happens. The date is named so the PM can tell which
    // version the general contractor is holding.
    const notice = screen.getByText(/delivered to Dropbox/);
    expect(notice).toHaveTextContent("August 12th, 2026");
    expect(notice).toHaveTextContent(/stays where it is/);
    // The file sentence is NOT replaced by the delivery one. The PM who has
    // already sent the report to a contractor was the one being told least
    // about what is destroyed.
    expect(
      screen.getByText(/PDF and screenshots go with it/),
    ).toBeInTheDocument();
  });

  it("warns that a queued delivery is cancelled, which is not the same as delivered", async () => {
    // The case the first version missed entirely. The delivery panel directly
    // above this one says "Queued to be sent to Dropbox"; deleting cancels that
    // silently, because the tracking row cascades away with the report. A PM
    // reading only "its files go with it" would delete believing the contractor
    // was still going to receive it.
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={queuedForDropbox} />);

    await user.click(prime());

    const notice = screen.getByText(/still queued for Dropbox/);
    // "unless a delivery is already under way", not a flat cancellation. The
    // sweeper claims a report and then uploads outside any transaction, so a
    // delete landing mid-upload does not interrupt it.
    expect(notice).toHaveTextContent(/unless a delivery is already under way/);
    // And it must not claim a delivery that never happened.
    expect(screen.queryByText(/delivered to Dropbox/)).toBeNull();
  });

  it("still warns for a report whose delivery has stopped recovering", async () => {
    // The regression that motivated the shared predicate. This warning used to
    // be a hand-written `pending || retrying` chain, which answers FALSE for
    // any state added afterwards without anything going red. A failing report
    // is one the sweeper is ACTIVELY still trying, so by this file's own rule,
    // "states where nothing is going to arrive on its own say nothing extra",
    // it belongs here, and a PM deleting one really does cancel a delivery.
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(
      <DeleteReportSection
        report={{
          ...queuedForDropbox,
          dropbox_sync: {
            ...queuedForDropbox.dropbox_sync!,
            state: "failing",
          },
        }}
      />,
    );

    await user.click(prime());

    expect(screen.getByText(/still queued for Dropbox/)).toBeInTheDocument();
  });

  it("warns about BOTH the delivered copy and the delivery still being attempted", async () => {
    // The case a PM most needs and the one the ternary hid: the contractor
    // holds an older revision AND a newer one is still being tried. Before
    // this, the delivered sentence won and the delete cancelled the in-flight
    // delivery in silence.
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(
      <DeleteReportSection
        report={{
          ...delivered,
          dropbox_sync: {
            ...delivered.dropbox_sync!,
            state: "failing",
            has_stale_copy: true,
          },
        }}
      />,
    );

    await user.click(prime());

    expect(screen.getByText(/stays\s+where it is/)).toBeInTheDocument();
    expect(
      screen.getByText(/A newer version has not reached Dropbox yet/),
    ).toBeInTheDocument();
  });

  it("says nothing extra when nothing was or is going to be delivered", async () => {
    // off, excluded and stuck are all states where no delivery is coming on its
    // own, so there is nothing for a delete to cancel and nothing to say. The
    // control for the two tests above: without it, a component that printed the
    // queued warning unconditionally would pass both.
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());

    expect(screen.queryByText(/still queued for Dropbox/)).toBeNull();
    expect(screen.queryByText(/delivered to Dropbox/)).toBeNull();
    expect(
      screen.getByText(/PDF and screenshots go with it/),
    ).toBeInTheDocument();
  });

  it("does not print Invalid Date when the delivery timestamp is unusable", async () => {
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(
      <DeleteReportSection
        report={{
          ...delivered,
          dropbox_sync: { ...delivered.dropbox_sync!, synced_at: "not a date" },
        }}
      />,
    );

    await user.click(prime());

    const notice = screen.getByText(/delivered to Dropbox/);
    expect(notice).not.toHaveTextContent("Invalid Date");
    expect(notice).toHaveTextContent("an earlier date");
  });
});

describe("after a successful delete", () => {
  it("goes back to the dashboard", async () => {
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());

    // Read off the real location. wouter routes in process, so this is the
    // navigation actually happening rather than a mock recording an intent.
    await waitFor(() => expect(window.location.pathname).toBe("/"));
  });

  it("announces the delete, because the page that did it unmounts", async () => {
    // The one transition with no focus catch, because there is nothing left to
    // focus. A sighted PM sees the dashboard arrive; without an announcement a
    // screen reader user gets silence and a list one item shorter, which is
    // indistinguishable from a delete that failed.
    //
    // The Toaster is rendered here because App.tsx mounts it OUTSIDE the
    // router, which is exactly what makes it survive the navigation.
    stubFetch(() => noContent());
    const user = userEvent.setup();
    renderWithClient(
      <>
        <DeleteReportSection report={baseReport} />
        <Toaster />
      </>,
    );

    await user.click(prime());
    await user.click(confirm());

    const announcement = await screen.findByText(
      /Deleted the report for Perry's - Katy/,
    );
    expect(announcement).toBeInTheDocument();
    await waitFor(() => expect(window.location.pathname).toBe("/"));
  });

  it("does not refetch the report it just deleted", async () => {
    // Refetching is the reflex, and here it asks the server for a report that
    // has just been deleted. getReport answers 404 for a missing id, and the
    // page renders "Error Loading Report" on a 404, so the PM's last sight of a
    // successful delete would be an error panel.
    //
    // An OBSERVER is what makes this measurable, and its absence is what made
    // the first version of this test hollow. That version wrote the report into
    // the cache, deleted, and asserted the entry was gone; it passed against
    // `invalidateQueries` too, because the test client sets gcTime to 0 and an
    // unobserved query is collected the moment it is invalidated. The two calls
    // only differ when something is subscribed, which on the real page is the
    // report detail view sitting one component up. So subscribe, and assert on
    // the wire: with invalidate, a second GET arrives.
    const fetchStub = stubFetch((url, init) =>
      (init?.method ?? "GET").toUpperCase() === "DELETE"
        ? noContent()
        : jsonResponse(baseReport),
    );
    const user = userEvent.setup();
    renderWithClient(<ObservedDelete report={baseReport} />);

    // The observer's own load, which has to be excluded rather than prevented.
    // A matcher, not a bare expression: `expect(n)` with no assertion never
    // throws, so waitFor returned on the first tick and the baseline below was
    // captured at an arbitrary moment. Found by the testing specialist.
    await waitFor(() =>
      expect(
        fetchStub.calls.filter((c) => c.method === "GET").length,
      ).toBeGreaterThan(0),
    );
    await user.click(prime());
    const getsBefore = fetchStub.calls.filter((c) => c.method === "GET").length;
    await user.click(confirm());

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "DELETE")).toHaveLength(
        1,
      ),
    );
    // Give a refetch every chance to land before declaring it absent.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchStub.calls.filter((c) => c.method === "GET").length).toBe(
      getsBefore,
    );
  });
});

describe("while the delete is in flight", () => {
  /**
   * A fetch that does not settle until the test says so. The in-flight state
   * and all three focus catches were unreachable without it, and every one of
   * them was untested: the testing specialist deleted the double-submit guard,
   * aria-disabled, the spinner label, the disabled reason and all three focus
   * effects in one edit and this file stayed green.
   */
  function heldFetch() {
    let release!: (r: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const stub = stubFetch(() => held);
    return { stub, release: () => release(noContent()) };
  }

  it("says what it is doing rather than going quiet", async () => {
    const { stub, release } = heldFetch();
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());

    const busy = await screen.findByRole("button", { name: /^Deleting the/ });
    expect(busy).toHaveTextContent("Deleting report");
    // The repo rule: a control that stops responding states why.
    expect(
      screen.getByText("Removing this report and its files."),
    ).toBeInTheDocument();
    // aria-disabled, never disabled. A disabled button cannot take focus, so
    // the focus catch below would silently do nothing.
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).not.toBeDisabled();
    expect(stub.calls).toHaveLength(1);
    release();
  });

  it("ignores a second tap, so one delete cannot become two requests", async () => {
    const { stub, release } = heldFetch();
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());
    await screen.findByRole("button", { name: /^Deleting the/ });

    // aria-disabled leaves the control clickable on purpose, so the guard in
    // the handler is the only thing stopping this.
    await user.click(screen.getByRole("button", { name: /^Deleting the/ }));

    expect(stub.calls).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Delete report" })).toBeNull();
    release();
  });

  it("keeps focus on a real control at every step", async () => {
    const { release } = heldFetch();
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    // Priming destroys the button that was tapped. Without the catch, focus
    // falls to <body> and a keyboard user is stranded at the top of the page.
    await user.click(prime());
    expect(document.activeElement).toBe(confirm());

    // Cancelling destroys the confirm button the same way, and neither of the
    // other two catches fires on that transition.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(prime());

    // And starting the request destroys the confirm button again, this time
    // with `confirming` already false.
    await user.click(prime());
    await user.click(confirm());
    const busy = await screen.findByRole("button", { name: /^Deleting the/ });
    expect(document.activeElement).toBe(busy);
    release();
  });

  it("does not lose the in-flight state when the report object changes", async () => {
    // The effect that drops a primed confirmation runs on every new report
    // object. Resetting the mutation there would flip isPending to false
    // mid-request: the spinner and the reason vanish and the double-tap guard
    // opens. Reachable by a window-focus refetch that picks up a dropbox_sync
    // change.
    const { release } = heldFetch();
    const user = userEvent.setup();
    const { rerenderWithClient } = renderWithClient(
      <DeleteReportSection report={baseReport} />,
    );

    await user.click(prime());
    await user.click(confirm());
    await screen.findByRole("button", { name: /^Deleting the/ });

    rerenderWithClient(<DeleteReportSection report={{ ...baseReport }} />);

    expect(
      screen.getByText("Removing this report and its files."),
    ).toBeInTheDocument();
    release();
  });
});

describe("after a failed delete", () => {
  it("says the report moved, and nothing was deleted", async () => {
    stubFetch(() => errorResponse(409, "This report changed"));
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/may already be gone/);
    expect(alert).toHaveTextContent(/dashboard/);
    // Deliberately does NOT say nothing was deleted. On a 409 the client cannot
    // know: the row may be gone because this very PM's earlier request
    // committed and its response was lost.
    expect(alert).not.toHaveTextContent(/Nothing was deleted/);
  });

  it("costs two taps again, so the retry is not an unconfirmed delete", async () => {
    // This is the assertion that proves the primed state is cleared BEFORE the
    // write rather than in onSuccess. With it cleared afterwards, the confirm
    // button survives the failure and the PM's next tap deletes without a
    // second confirmation. Measured on card 86bb0vkb3 in the finding delete.
    const fetchStub = stubFetch(() =>
      errorResponse(409, "This report changed"),
    );
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());
    await screen.findByRole("alert");

    expect(screen.queryByRole("button", { name: "Delete report" })).toBeNull();
    expect(prime()).toBeInTheDocument();

    // And the retry really does have to go through the confirmation again.
    await user.click(prime());
    expect(fetchStub.calls).toHaveLength(1);
    await user.click(confirm());
    await waitFor(() => expect(fetchStub.calls).toHaveLength(2));
  });

  it("tells a stale bundle to reload, rather than to check its connection", async () => {
    // The API rolled back to a build without this route while the static site
    // still carries the button. Without a 404 branch this fell through to the
    // generic message and a retry loop against a route that is never coming
    // back. Raised by the red team.
    stubFetch(() => errorResponse(404, "Cannot DELETE /api/reports/5"));
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/newer than the server/);
    expect(alert).toHaveTextContent(/Reload/);
  });

  it("stays on the report", async () => {
    stubFetch(() => errorResponse(500, "boom"));
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());
    await screen.findByRole("alert");

    expect(window.location.pathname).toBe("/reports/5");
  });

  it("admits it cannot say what happened, rather than promising nothing did", async () => {
    stubFetch(() => errorResponse(500, "boom"));
    const user = userEvent.setup();
    renderWithClient(<DeleteReportSection report={baseReport} />);

    await user.click(prime());
    await user.click(confirm());

    const alert = await screen.findByRole("alert");
    // The operation is not retry safe. customFetch has no timeout and no
    // retry, so a lost response is indistinguishable from a failure, and the
    // server may already have committed. Claiming nothing was deleted sends the
    // PM into a second tap that answers 409 and says it again.
    expect(alert).toHaveTextContent(/cannot say whether it was removed/);
    expect(alert).not.toHaveTextContent(/Nothing was deleted/);
    expect(alert).not.toHaveTextContent(/already gone/);
  });
});
