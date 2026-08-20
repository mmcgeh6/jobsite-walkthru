import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient } from "@tanstack/react-query";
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
  createTestQueryClient,
} from "@/test/utils";
import type { FetchStub } from "@/test/utils";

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

/**
 * The folder link: the row that tells a PM where the report actually is.
 *
 * Every fixture here sets `synced_at`, because that is the gate. The route
 * refuses on anything else, and the panel does not ask.
 */
describe("DropboxDelivery, the folder link", () => {
  const delivered = (over: Partial<DropboxSync> = {}) =>
    report({
      state: "synced",
      synced_at: "2026-08-11T10:00:00.000Z",
      ...over,
    });

  const LINK = "https://www.dropbox.com/scl/fo/abc?rlkey=xyz&dl=0";

  /**
   * The folder-link requests the component actually made.
   *
   * `callsTo` compares the whole URL for equality, so a path fragment matches
   * nothing and every assertion built on it would read as "no requests" whatever
   * the component did. Filtered here instead, which is also what makes the
   * two absence assertions below falsifiable.
   */
  const linkCalls = (stub: FetchStub) =>
    stub.calls.filter((c) => c.url.includes("dropbox-folder-link"));

  it("renders a real link to the folder once the report has been delivered", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: LINK })
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const link = await screen.findByRole("link", {
      name: /open the jobsite folder/i,
    });
    expect(link).toHaveAttribute("href", LINK);
    // A new tab, and `noopener` with it: this is a link into a third party from
    // a page holding a session.
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  /**
   * A HAND-WRITTEN ANCHOR WOULD PASS EVERY OTHER TEST IN THIS FILE.
   *
   * `buttonVariants()` carries the press tint, the focus ring,
   * `touch-manipulation` and the icon sizing in its base string, and none of it
   * reaches an anchor that does not go through `Button asChild`. Losing
   * `active-elevate-2` is the one that costs a PM something real: `:hover` never
   * fires on a phone, so the press tint is the only confirmation a tap
   * registered, on the one control here that leaves the page over bad cellular.
   *
   * Nothing else in the repo would catch it. `interaction-feedback.test.ts` and
   * the browser gate both measure a synthetic harness of `button` elements, and
   * the gate's Dropbox block queries `role="button"`, so an anchor is outside
   * all three.
   */
  it("renders the link through the shared Button, not as a bare anchor", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: LINK })
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const link = await screen.findByRole("link", {
      name: /open the jobsite folder/i,
    });
    // Read off what the primitive emits rather than hardcoded here, so this
    // cannot drift from the component it is protecting.
    for (const cls of [
      "hover-elevate",
      "active-elevate-2",
      "touch-manipulation",
    ]) {
      expect(link.className).toContain(cls);
    }
  });

  it("asks for nothing when the report has never been delivered", async () => {
    const fetchStub = stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({ state: "pending", synced_at: null })}
      />,
    );

    expect(await screen.findByText("Queued")).toBeInTheDocument();
    // A REAL absence, which is only falsifiable because the stub records every
    // call. There is no folder, so asking would spend a Dropbox round trip on an
    // answer nobody can use.
    expect(linkCalls(fetchStub)).toHaveLength(0);
    expect(
      screen.queryByRole("link", { name: /jobsite folder/i }),
    ).not.toBeInTheDocument();
  });

  it("asks for nothing when delivery is switched off, even for a delivered report", async () => {
    const fetchStub = stubFetch(() => jsonResponse({}));
    // A REAL state, not one invented for the test: deriveDropboxSyncStatus
    // checks `enabled` first and preserves `synced_at`, so a report delivered in
    // July on a server where delivery has since been switched off looks exactly
    // like this. The folder exists; the route would answer `delivery_off`.
    renderWithClient(<DropboxDelivery report={delivered({ state: "off" })} />);

    expect(await screen.findByText("Not sending")).toBeInTheDocument();
    expect(linkCalls(fetchStub)).toHaveLength(0);
  });

  it("does not deny a delivery it can see when the folder cannot be named", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? // NOT errorResponse(), which wraps its argument in `{ detail }`.
          // The component reads `reason` off the top level of the body, the way
          // the API sends it, so a wrapped fixture would exercise the fallback
          // sentence while looking like it exercised this one.
          jsonResponse(
            {
              error: "The folder for this report cannot be worked out.",
              reason: "folder_unknown",
            },
            { status: 409 },
          )
        : jsonResponse({}),
    );
    renderWithClient(
      <DropboxDelivery report={delivered({ state: "pending" })} />,
    );

    expect(
      await screen.findByText(/folder link is not available/i),
    ).toBeInTheDocument();
    // THE CONTRADICTION THIS AVOIDS. `Last delivered` is on screen, so copy
    // saying nothing has reached Dropbox would deny a delivery the same panel is
    // reporting two rows above.
    expect(screen.getByText(/^Last delivered/)).toBeInTheDocument();
    expect(screen.queryByText(/nothing has reached dropbox/i)).toBeNull();
  });

  it("says nothing has reached Dropbox yet when the reason says so", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(
            {
              error: "This report has not reached Dropbox yet.",
              reason: "no_folder_yet",
            },
            { status: 409 },
          )
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    // The OTHER half of the pair. `folderLinkMessage` has a dedicated sentence
    // per reason precisely so these two cannot be collapsed, and deleting this
    // arm left every other test green.
    expect(
      await screen.findByText(/nothing has reached dropbox/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/folder link is not available/i)).toBeNull();
  });

  it("names the signal when the browser itself reports being offline", async () => {
    // `onlineManager` is React Query's flag and does NOT set `navigator.onLine`,
    // which jsdom reports as online for ever. So the copy branch that reads the
    // browser flag was unreachable from the suite, and deleting it left all
    // thirty tests green.
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? jsonResponse({ error: "nope" }, { status: 502 })
          : jsonResponse({}),
      );
      renderWithClient(<DropboxDelivery report={delivered()} />);
      expect(await screen.findByText(/check your signal/i)).toBeInTheDocument();
    } finally {
      onLine.mockRestore();
    }
  });

  it("refuses a 200 whose url is not a Dropbox address", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: "https://dropbox.evil.example/scl/fo/x" })
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    // The server already parses and host-checks. This is the second half of the
    // pair, and it matters because the value lands in an href on the one control
    // here that leaves the page.
    expect(
      await screen.findByRole("button", { name: /retry/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /jobsite folder/i })).toBeNull();
  });

  it("offers no Retry for a failure that can never clear", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(
            {
              error: "The folder for this report cannot be worked out.",
              reason: "folder_unknown",
            },
            { status: 409 },
          )
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    expect(
      await screen.findByText(/folder link is not available/i),
    ).toBeInTheDocument();
    // The server raises this one as permanent because no retry helps, so a
    // Retry button here is a control whose only effect is another identical
    // failure, and it is the one a PM would press hardest.
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("offers Retry when the lookup fails, without blaming delivery", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(
            { error: "Could not get a link to the folder just now." },
            { status: 502 },
          )
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    expect(
      await screen.findByText(/could not get a link to the folder/i),
    ).toBeInTheDocument();
    // Says nothing about delivery. Anything about Dropbox having or not having
    // the report would contradict the "Delivered" line above it.
    expect(screen.getByText("Delivered")).toBeInTheDocument();

    const before = linkCalls(fetchStub).length;
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    // A REAL second request has to reach the stub. Against a mocked hook this
    // assertion would only prove a stub was called.
    await waitFor(() =>
      expect(linkCalls(fetchStub).length).toBeGreaterThan(before),
    );
  });

  /**
   * THE ROW MUST SURVIVE ITS OWN RETRY, and `isError` alone does not deliver
   * that.
   *
   * This query holds no data when it fails, and refetching a data-less query
   * resets it to `pending` with `error` cleared. So a row rendered on `isError`
   * unmounts the instant Retry is pressed, taking the pressed button with it and
   * dropping keyboard focus to `body`. That is the recorded five-surface bug on
   * this codebase, and the guard is `errorUpdateCount`.
   */
  it("keeps the failure row and the focus while its own Retry is in flight", async () => {
    let calls = 0;
    stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      calls += 1;
      // First attempt fails; the retry never settles, which is the window the
      // bug lives in.
      return calls === 1
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : pendingForever();
    });
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const retry = await screen.findByRole("button", { name: /retry/i });
    retry.focus();
    await userEvent.click(retry);

    // Still there, and still holding focus. A row keyed on `isError` is gone by
    // now and `document.activeElement` is the body.
    await waitFor(() => expect(retry).toBeInTheDocument());
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(document.activeElement).toBe(retry);
  });

  /**
   * OFFLINE, DRIVEN THROUGH THE REAL LEVER.
   *
   * A first version of this test threw a TypeError from the fetch stub and
   * asserted the Retry appeared. That passes with or without
   * `networkMode: "always"`, because the query function is still CALLED: jsdom
   * reports the browser online for ever, so the paused path is unreachable that
   * way and deleting the option left the whole file green.
   *
   * `onlineManager` is what React Query actually consults. With it turned off
   * and no `networkMode`, the query function is never invoked at all: no
   * request, so no error, so no Retry, and `isPending` stays true. That is a
   * spinner that never stops, in a lift or a metal building, on the panel whose
   * whole reason for existing is not lying about delivery.
   */
  it("still asks, and can still fail, when the browser reports itself offline", async () => {
    const fetchStub = stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      return jsonResponse({ error: "no route to host" }, { status: 502 });
    });
    onlineManager.setOnline(false);
    try {
      renderWithClient(<DropboxDelivery report={delivered()} />);

      // The request happens despite the browser saying otherwise, which is the
      // whole point of the option.
      await waitFor(() => expect(linkCalls(fetchStub)).toHaveLength(1));
      expect(
        await screen.findByRole("button", { name: /retry/i }),
      ).toBeInTheDocument();
      // And it is NOT sitting on the resolving copy for ever.
      expect(screen.queryByText(/looking up the folder/i)).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  /**
   * LEAVING THE REPORT CANCELS THE LOOKUP.
   *
   * React Query hands its query function an `AbortSignal` and aborts it when the
   * query is cancelled. Forwarding it is what makes leaving the page stop the
   * request, and it is also what fires the route's own `close` handler, so the
   * server stops waiting on Dropbox at the same moment the PM stops caring.
   *
   * The signal is captured from the request rather than read off the stub's
   * recorded call, because `stubFetch` records url, method and body and not the
   * signal. Without this test, dropping the argument is invisible: the component
   * renders identically and every other assertion here passes.
   */
  /**
   * THE QUERY OPTIONS, measured rather than asserted on the options object.
   *
   * Three of the four were unmeasured. `retry: false` was masked by the harness,
   * because `createTestQueryClient` already sets a global `retry: false`, so the
   * documented cost of the app default (four Dropbox calls per mount against the
   * account whose rate limit the sweeper spends) could not be observed at all.
   * This builds a client with the APP's retrying policy so the option under test
   * is the one doing the work.
   */
  it("does not retry a failed lookup, even under a retrying client", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse({}),
    );
    const retrying = new QueryClient({
      defaultOptions: {
        queries: { retry: 3, gcTime: 0 },
        mutations: { retry: false },
      },
    });
    renderWithClient(<DropboxDelivery report={delivered()} />, retrying);

    await screen.findByRole("button", { name: /retry/i });
    // Exactly one. A retry storm here competes with delivery of the client's
    // documents, which is a worse outcome than a PM pressing Retry once.
    expect(linkCalls(fetchStub)).toHaveLength(1);
  });

  it("does not ask again when the panel is remounted inside the cache window", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: LINK })
        : jsonResponse({}),
    );
    // `gcTime` has to outlive the unmount or the entry is collected and
    // `staleTime` has nothing to protect. That is the harness default fighting
    // the thing under test, same shape as the retry case above.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 5 * 60_000 } },
    });
    const { unmount } = renderWithClient(
      <DropboxDelivery report={delivered()} />,
      client,
    );
    await screen.findByRole("link", { name: /open the jobsite folder/i });
    expect(linkCalls(fetchStub)).toHaveLength(1);

    unmount();
    renderWithClient(<DropboxDelivery report={delivered()} />, client);
    await screen.findByRole("link", { name: /open the jobsite folder/i });
    // Still one. Without `staleTime` this is two, and every return to a report
    // costs a Dropbox call.
    expect(linkCalls(fetchStub)).toHaveLength(1);
  });

  /**
   * LEAVING THE REPORT CANCELS THE LOOKUP.
   *
   * React Query hands its query function an `AbortSignal` and aborts it when the
   * query is cancelled. Forwarding it is what makes leaving the page stop the
   * request, and it is also what fires the route's own `close` handler, so the
   * server stops waiting on Dropbox at the same moment the PM stops caring.
   *
   * The signal is captured from the request rather than read off the stub's
   * recorded call, because `stubFetch` records url, method and body and not the
   * signal. Without this test, dropping the argument is invisible: the component
   * renders identically and every other assertion here passes.
   */
  /**
   * THE QUERY OPTIONS, measured rather than asserted on the options object.
   *
   * Three of the four were unmeasured. `retry: false` was masked by the harness,
   * because `createTestQueryClient` already sets a global `retry: false`, so the
   * documented cost of the app default (four Dropbox calls per mount against the
   * account whose rate limit the sweeper spends) could not be observed at all.
   * This builds a client with the APP's retrying policy so the option under test
   * is the one doing the work.
   */
  it("does not retry a failed lookup, even under a retrying client", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse({}),
    );
    const retrying = new QueryClient({
      defaultOptions: {
        queries: { retry: 3, gcTime: 0 },
        mutations: { retry: false },
      },
    });
    renderWithClient(<DropboxDelivery report={delivered()} />, retrying);

    await screen.findByRole("button", { name: /retry/i });
    // Exactly one. A retry storm here competes with delivery of the client's
    // documents, which is a worse outcome than a PM pressing Retry once.
    expect(linkCalls(fetchStub)).toHaveLength(1);
  });

  it("does not ask again when the panel is remounted inside the cache window", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: LINK })
        : jsonResponse({}),
    );
    // `gcTime` has to outlive the unmount or the entry is collected and
    // `staleTime` has nothing to protect. That is the harness default fighting
    // the thing under test, same shape as the retry case above.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 5 * 60_000 } },
    });
    const { unmount } = renderWithClient(
      <DropboxDelivery report={delivered()} />,
      client,
    );
    await screen.findByRole("link", { name: /open the jobsite folder/i });
    expect(linkCalls(fetchStub)).toHaveLength(1);

    unmount();
    renderWithClient(<DropboxDelivery report={delivered()} />, client);
    await screen.findByRole("link", { name: /open the jobsite folder/i });
    // Still one. Without `staleTime` this is two, and every return to a report
    // costs a Dropbox call.
    expect(linkCalls(fetchStub)).toHaveLength(1);
  });

  it("aborts the lookup when the report is left", async () => {
    let captured: AbortSignal | null | undefined;
    stubFetch((url, init) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      captured = init?.signal;
      return pendingForever();
    });

    const { unmount } = renderWithClient(
      <DropboxDelivery report={delivered()} />,
    );
    await screen.findByText(/looking up the folder/i);
    expect(captured).toBeInstanceOf(AbortSignal);
    expect(captured!.aborted).toBe(false);

    unmount();
    await waitFor(() => expect(captured!.aborted).toBe(true));
  });

  it("reserves the row's height before the answer arrives", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link") ? pendingForever() : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const resolving = await screen.findByText(/looking up the folder/i);
    // jsdom has no layout, so the real geometry is the browser gate's job. What
    // is falsifiable here is that the reservation CLASS is on the wrapper: a
    // row that changes height when it resolves moves the Send again button
    // under a thumb already travelling toward it.
    expect(resolving.parentElement?.className).toContain("min-h-11");
  });

  /**
   * A 200 THAT CARRIES NOTHING USABLE IS A FAILURE, not a success.
   *
   * The generated types validate nothing at runtime, so a body of `{}`, `[]` or
   * `{ url: null }` reaches the component as a successful query with
   * `data.url` undefined. React omits an `href` whose value is undefined, so the
   * control still renders, still reads as the feature working, and is neither a
   * link nor reachable by keyboard. The browser gate caught exactly this shape
   * once, from a misplaced fixture arm answering with an empty array.
   */
  it.each([
    ["an empty object", {}],
    ["an empty array", []],
    ["a null url", { url: null }],
    ["an empty url", { url: "" }],
  ])("treats a 200 carrying %s as a failure, not a link", async (_l, body) => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(body)
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    expect(
      await screen.findByRole("button", { name: /retry/i }),
    ).toBeInTheDocument();
    // And emphatically NOT a link with no address.
    expect(screen.queryByRole("link", { name: /jobsite folder/i })).toBeNull();
    expect(document.querySelector("a:not([href])")).toBeNull();
  });

  /**
   * TWO REPORTS UNDER ONE CLIENT, because one report proves nothing.
   *
   * A first version of this test rendered report 7 alone and read the request
   * URL. That passes with the key `["dropboxFolderLink"]` and no id in it, which
   * is precisely the bug: codegen emits no query-key helper for a POST, and the
   * mutation key it does emit carries no id, so the second report would be
   * served the first one's cached folder.
   */
  it("keys the lookup by report, so one jobsite's folder is not shown for another", async () => {
    const fetchStub = stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      // A different address per report, so a shared cache entry is visible in
      // the rendered href rather than only in the request count.
      return jsonResponse({
        url: url.includes("/reports/7/") ? LINK : `${LINK}&other=8`,
      });
    });

    const client = createTestQueryClient();
    const { rerenderWithClient } = renderWithClient(
      <DropboxDelivery report={delivered()} />,
      client,
    );
    const first = await screen.findByRole("link", {
      name: /open the jobsite folder/i,
    });
    expect(first).toHaveAttribute("href", LINK);
    expect(linkCalls(fetchStub)).toHaveLength(1);
    expect(linkCalls(fetchStub)[0].method).toBe("POST");

    const eight: Report = { ...delivered(), id: 8 };
    rerenderWithClient(<DropboxDelivery report={eight} />);

    await waitFor(() => expect(linkCalls(fetchStub)).toHaveLength(2));
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: /open the jobsite folder/i }),
      ).toHaveAttribute("href", `${LINK}&other=8`),
    );
  });
});
