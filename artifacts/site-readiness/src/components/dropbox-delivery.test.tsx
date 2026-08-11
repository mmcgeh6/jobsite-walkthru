import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DropboxSync, Report } from "@workspace/api-client-react";
import { useGetReport } from "@workspace/api-client-react";
import { DropboxDelivery } from "./dropbox-delivery";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  errorResponse,
  pendingForever,
} from "@/test/utils";

// What this file protects: that the panel never tells a PM the general
// contractor has a document they do not have, and that the one control here
// either works or explains itself.
//
// The states are asserted through the RENDERED WORDS rather than through a
// class name or a test id. Which colour a state uses is taste; what it claims
// about the client's deliverable is not, and a PM reads the sentence.

const report = (sync: Partial<DropboxSync> | null): Report =>
  ({
    id: 7,
    project_id: 3,
    project_name: "Perry's - Katy",
    walkthrough_date: null,
    summary: "s",
    overall_status: "NOT READY",
    findings: [],
    action_items_for_gc: [],
    created_at: "2026-08-10T09:00:00.000Z",
    pdf_url: "/api/reports/7/pdf",
    created_by: 1,
    created_by_name: "Garrett",
    revision: 4,
    updated_at: "2026-08-11T09:00:00.000Z",
    updated_by: null,
    updated_by_name: null,
    dropbox_sync: sync
      ? ({
          state: "pending",
          synced_at: null,
          has_stale_copy: false,
          next_attempt_at: null,
          can_push: false,
          push_unavailable_reason: null,
          ...sync,
        } as DropboxSync)
      : undefined,
  }) as Report;

/**
 * The panel with a LIVE report query mounted beside it.
 *
 * Needed for exactly one assertion, and it is the assertion that would
 * otherwise be worthless. The component invalidates the report query after a
 * successful push, and invalidating a key that nothing is observing refetches
 * nothing: the test would watch for a request that React Query is correct not
 * to make, and could only ever be satisfied by an observer existing. So the
 * observer is part of the fixture rather than the thing under test.
 */
function WithLiveReportQuery({ report }: { report: Report }) {
  const query = useGetReport(report.id);
  return <DropboxDelivery report={query.data ?? report} />;
}

describe("DropboxDelivery, what it claims", () => {
  it("says delivery is off rather than implying something is coming", () => {
    // The state production is in today. "Queued" here would be a promise
    // nothing is keeping.
    stubFetch(() => jsonResponse({}));
    renderWithClient(<DropboxDelivery report={report({ state: "off" })} />);

    expect(screen.getByText("Not sending")).toBeInTheDocument();
    expect(screen.getByText(/switched off/i)).toBeInTheDocument();
  });

  it("says delivered only when Dropbox holds this version", () => {
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "synced",
          synced_at: "2026-08-11T10:00:00.000Z",
        })}
      />,
    );
    expect(screen.getByText("Delivered")).toBeInTheDocument();
  });

  it("distinguishes a stale copy from nothing at all", () => {
    // Both are queued, and they are different problems for the person reading:
    // the contractor holding last week's report against holding none. A panel
    // that said "queued" for both would hide the one that matters.
    stubFetch(() => jsonResponse({}));
    const { rerenderWithClient } = renderWithClient(
      <DropboxDelivery
        report={report({ state: "pending", has_stale_copy: true })}
      />,
    );
    expect(screen.getByText(/still has the previous version/i)).toBeVisible();

    rerenderWithClient(
      <DropboxDelivery
        report={report({ state: "pending", has_stale_copy: false })}
      />,
    );
    expect(screen.queryByText(/still has the previous version/i)).toBeNull();
  });

  it("tells a pre-cutoff report it will not be sent, and how to change that", () => {
    // The wording has to be actionable. Editing the report moves it past the
    // cutoff and back into the queue; pressing a button would not, because the
    // sweeper's own query still would not list it.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery report={report({ state: "excluded" })} />,
    );

    expect(screen.getByText("Not sent")).toBeInTheDocument();
    expect(screen.getByText(/editing it/i)).toBeInTheDocument();
    // Not worded as a queue. That is the whole point of the state.
    expect(screen.queryByText(/^queued/i)).toBeNull();
  });

  it("names a stuck report as not delivered, not as failed", () => {
    // "Failed" describes our machinery. "Not delivered" describes what the PM
    // has to act on, which is that the contractor does not have it.
    stubFetch(() => jsonResponse({}));
    renderWithClient(<DropboxDelivery report={report({ state: "stuck" })} />);

    expect(screen.getByText("Not delivered")).toBeInTheDocument();
    expect(screen.getByText(/no longer being retried/i)).toBeInTheDocument();
  });

  it("renders nothing at all when the server sent no delivery field", () => {
    // An older server rather than a meaningful state. A panel that renders an
    // empty shell reads as a broken feature.
    stubFetch(() => jsonResponse({}));
    const { container } = renderWithClient(
      <DropboxDelivery report={report(null)} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("does not leak a Dropbox error message into the page", () => {
    // The API never sends one, and this asserts the component does not invent a
    // place to show one. What Dropbox says is a third party's prose about the
    // client's own account.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({ state: "stuck", has_stale_copy: true })}
      />,
    );
    expect(
      screen.queryByText(/dropbox api|error_summary|409|http/i),
    ).toBeNull();
  });
});

describe("DropboxDelivery, the control", () => {
  it("is disabled with a visible reason when a push would do nothing", async () => {
    // A disabled control with no reason is the failure this repo's UI rules
    // name outright. The reason comes from the server, so the button and the
    // endpoint cannot disagree about why.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "pending",
          can_push: false,
          push_unavailable_reason: "This report is already queued to be sent.",
        })}
      />,
    );

    expect(screen.getByRole("button", { name: /send again/i })).toBeDisabled();
    expect(screen.getByText(/already queued to be sent/i)).toBeVisible();
  });

  it("ties the reason to the control, not merely near it", async () => {
    // Adjacency is a sighted reader's association. Without aria-describedby the
    // sentence explaining why the button is unavailable is a separate paragraph
    // that assistive technology has no reason to connect to it.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "synced",
          can_push: false,
          push_unavailable_reason: "Dropbox already has this version.",
        })}
      />,
    );

    const button = screen.getByRole("button", { name: /send again/i });
    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      "Dropbox already has this version.",
    );
  });

  it("survives a state this bundle has never heard of", async () => {
    // A deployed bundle outlives the server it talks to, and enum values are
    // additive everywhere else in this spec. Indexing straight into the
    // presentation table and destructuring would throw on the next state
    // anyone adds, and this panel renders inside the report page, so the throw
    // takes the whole report with it.
    stubFetch(() => jsonResponse({}));
    const { container } = renderWithClient(
      <DropboxDelivery
        report={report({ state: "quarantined" as DropboxSync["state"] })}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("sends a real POST for a stuck report and then refetches it", async () => {
    // Against a stubbed fetch rather than a mocked hook, so "it refetched" is a
    // second request that actually arrived rather than a spy being called.
    const fetchStub = stubFetch((url, init) =>
      (init?.method ?? "GET") === "POST"
        ? jsonResponse(
            {
              state: "pending",
              synced_at: null,
              has_stale_copy: false,
              next_attempt_at: null,
              can_push: false,
              push_unavailable_reason: "This report is already queued.",
            },
            { status: 202 },
          )
        : // The refetch has to answer with a report the button is still
          // reachable on, or the second half of this test measures a control
          // that the first half disabled.
          jsonResponse(report({ state: "stuck", can_push: true })),
    );

    renderWithClient(
      <WithLiveReportQuery
        report={report({ state: "stuck", can_push: true })}
      />,
    );
    // The mount's own fetch, so the count below is only what the push caused.
    await waitFor(() =>
      expect(fetchStub.callsTo("/api/reports/7").length).toBe(1),
    );

    await userEvent.click(screen.getByRole("button", { name: /send again/i }));

    await waitFor(() =>
      expect(
        fetchStub.calls.filter(
          (c) => c.method === "POST" && c.url.endsWith("/dropbox-sync"),
        ),
      ).toHaveLength(1),
    );

    const call = fetchStub.calls.find((c) => c.method === "POST")!;
    expect(call.url).toBe("/api/reports/7/dropbox-sync");
    // No body. The destination is the server's to decide, and a body here would
    // be the beginning of a client that names a path.
    expect(call.body).toBeUndefined();

    // And the REFETCH, which the name of this test promises and an earlier
    // version did not check. Without it the panel keeps rendering the state it
    // was mounted with, so a PM presses the button and watches nothing change.
    await waitFor(() =>
      expect(
        fetchStub.calls.filter(
          (c) => c.method === "GET" && c.url === "/api/reports/7",
        ).length,
      ).toBe(2),
    );
  });

  it("announces what the server reported, not a fixed sentence", async () => {
    // The sweeper can deliver the report between the press and the write. The
    // endpoint answers with the row as it then stands, so a hardcoded "queued"
    // here would be this panel's own version of the failure it exists to
    // prevent: a claim about the client's deliverable that reads nothing.
    stubFetch((_url, init) =>
      (init?.method ?? "GET") === "POST"
        ? jsonResponse(
            { state: "synced", can_push: false, has_stale_copy: false },
            { status: 202 },
          )
        : jsonResponse({}),
    );
    renderWithClient(
      <DropboxDelivery report={report({ state: "stuck", can_push: true })} />,
    );

    await userEvent.click(screen.getByRole("button", { name: /send again/i }));

    expect(await screen.findByText(/already delivered/i)).toBeInTheDocument();
    expect(screen.queryByText(/next pass/i)).toBeNull();
  });

  it("tells everyone the request was accepted, not that it was delivered", async () => {
    // 202 means queued. Wording it as delivered is how a PM tells a contractor
    // to go and look at a folder that does not have the file yet.
    stubFetch((_url, init) =>
      (init?.method ?? "GET") === "POST"
        ? jsonResponse({ state: "pending", can_push: false }, { status: 202 })
        : jsonResponse({}),
    );
    renderWithClient(
      <DropboxDelivery report={report({ state: "stuck", can_push: true })} />,
    );

    await userEvent.click(screen.getByRole("button", { name: /send again/i }));

    // Asserted INSIDE the live region, not merely present on the page.
    // Without that, dropping aria-live leaves this green while a screen
    // reader user gets a button that goes quiet and no way to tell whether
    // it worked.
    const live = await screen.findByText(/queued/i);
    expect(live.closest('[aria-live="polite"]')).not.toBeNull();
    expect(
      screen.queryByText(/delivered\.|sent to the contractor/i),
    ).toBeNull();
  });

  it("says nothing was sent when the request fails, and stays usable", async () => {
    // The failure has to be recoverable in place. A PM on a jobsite cannot
    // reload a page they got to over LTE and expect it to be quick.
    stubFetch((_url, init) =>
      (init?.method ?? "GET") === "POST"
        ? errorResponse(500)
        : jsonResponse({}),
    );
    renderWithClient(
      <DropboxDelivery report={report({ state: "stuck", can_push: true })} />,
    );

    const button = screen.getByRole("button", { name: /send again/i });
    await userEvent.click(button);

    const failure = await screen.findByText(/did not go through/i);
    expect(failure.closest('[aria-live="polite"]')).not.toBeNull();
    expect(screen.getByText(/nothing was sent/i)).toBeInTheDocument();
    await waitFor(() => expect(button).toBeEnabled());
  });

  it("shows the request in flight and refuses a second press", async () => {
    // Without this the button is silent for as long as the request takes, and
    // the reflex on a slow connection is to press it again.
    stubFetch((_url, init) =>
      (init?.method ?? "GET") === "POST" ? pendingForever() : jsonResponse({}),
    );
    renderWithClient(
      <DropboxDelivery report={report({ state: "stuck", can_push: true })} />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /sending|send again/i }),
    );

    const button = await screen.findByRole("button", { name: /sending/i });
    expect(button).toBeDisabled();
  });
});
