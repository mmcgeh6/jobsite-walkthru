import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import type { DropboxSync, Report } from "@workspace/api-client-react";
import { useGetReport } from "@workspace/api-client-react";
import { DropboxDelivery, folderFailureToExplain } from "./dropbox-delivery";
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

/**
 * WHICH copy of the reason a lookup means, and why every one of them has to say.
 *
 * The failure sentence is deliberately on screen twice: once in the visible
 * paragraph the Retry describes itself with, and once inside the permanently
 * mounted announcement region, which is what actually reaches a screen reader.
 * Testing Library's default matcher reads direct text-node children, so both
 * paragraphs match and an unscoped `getByText` throws "Found multiple
 * elements".
 *
 * The fix is NOT to relax those lookups to "some element carries these words".
 * Seven of them assert things about the VISIBLE half specifically: that it sits
 * below the control, that it is the `aria-describedby` target, that it holds
 * its words while a retry is in flight. Scoping them keeps the sentence itself
 * asserted, which a switch to a bare handle would have thrown away.
 */
const VISIBLE_REASON = { selector: "[data-folder-reason]" } as const;

/**
 * The announcement region, which is the half a screen reader hears.
 *
 * `toHaveTextContent("")` on it is deliberate and it does discriminate, which
 * is worth recording because a reviewer read it as vacuous and asked for
 * `toBeEmptyDOMElement()` instead. Probed against the installed jest-dom v7:
 * the matcher PASSES on an empty element and FAILS on a non-empty one. It is
 * not a matcher that accepts anything, so the emptiness assertions here are
 * real. Left as it is rather than changed on a premise that measured false.
 */
const announcement = () =>
  document.querySelector<HTMLElement>('[data-live="dropbox-folder-link"]');

type AbandonedCopy = Report["abandoned_copies"][number];

const report = (
  sync: Partial<DropboxSync> | null,
  abandonedCopies: AbandonedCopy[] = [],
): Report =>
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
    abandoned_copies: abandonedCopies,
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

  it("stops calling it a wait once it has stopped recovering", async () => {
    // The defect this state exists for. Before it, a report failing on a cause
    // that never clears sat here saying the last attempt "did not go through"
    // and naming the next one, in muted grey, for ever. The words are what a
    // PM reads, so the words are what is asserted.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "failing",
          next_attempt_at: "2026-08-28T13:00:00.000Z",
          can_push: false,
          push_unavailable_reason:
            "Sending again would fail the same way. The Dropbox connection itself needs checking.",
        })}
      />,
    );
    expect(await screen.findByText("Keeps failing")).toBeInTheDocument();
    expect(
      screen.getByText(/is not recovering on its own/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/check the Dropbox connection/i),
    ).toBeInTheDocument();
  });

  it("does not name a next attempt, even when the server sent one", async () => {
    // `retrying` earns its countdown because waiting IS the right action
    // there. Printing one here re-tells the reassurance this state was added
    // to stop, so the field being present on the wire must not reach the page.
    // Asserted against the rendered relative phrasing the other states use.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "failing",
          next_attempt_at: "2026-08-28T13:00:00.000Z",
          can_push: false,
          push_unavailable_reason: "Sending again would fail the same way.",
        })}
      />,
    );
    await screen.findByText("Keeps failing");
    expect(screen.queryByText(/next try/i)).not.toBeInTheDocument();
  });

  it("says whether the contractor is holding an older copy or nothing at all", async () => {
    // Two different problems and two different urgencies: a GC missing today's
    // walkthrough is a phone call, a GC holding last week's is a message in
    // the morning. Every other behind-state here branches on this and a flat
    // sentence would be wrong in one of the two cases.
    stubFetch(() => jsonResponse({}));
    const { unmount } = renderWithClient(
      <DropboxDelivery
        report={report({ state: "failing", has_stale_copy: false })}
      />,
    );
    expect(
      await screen.findByText(/has not received this report/i),
    ).toBeInTheDocument();
    unmount();

    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "failing",
          has_stale_copy: true,
          synced_at: "2026-08-20T09:00:00.000Z",
        })}
      />,
    );
    expect(
      await screen.findByText(/still has the previous version/i),
    ).toBeInTheDocument();
  });

  it("offers no working control, and says what to have looked at instead", async () => {
    // A push here would zero the failure counter while leaving a wait up to
    // half an hour out, flipping the panel to "goes to Dropbox a few minutes
    // after your last edit" for a report that is parked. So the control stays
    // shut and the sentence has to buy the PM something: a thing to name to
    // whoever administers the connection.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "failing",
          can_push: false,
          push_unavailable_reason:
            "Sending again would fail the same way. The Dropbox connection itself needs checking.",
        })}
      />,
    );
    const button = await screen.findByRole("button", { name: /send again/i });
    expect(button).toBeDisabled();
    expect(
      screen.getByText(/The Dropbox connection itself needs checking/i),
    ).toBeInTheDocument();
  });

  it("does not look identical to a report that was given up on", async () => {
    // NOT taste, which is why it is asserted in a file that otherwise refuses
    // to assert on classes. Both states carry the destructive tone, and this
    // panel's own contract is that colour is never the only carrier of
    // meaning. If the icons matched too, the wording would be alone in
    // separating them for every reader, and nothing would separate them for a
    // reader who cannot separate red.
    stubFetch(() => jsonResponse({}));
    const failing = renderWithClient(
      <DropboxDelivery report={report({ state: "failing" })} />,
    );
    await screen.findByText("Keeps failing");
    const failingIcon =
      failing.container.querySelector("svg")?.getAttribute("class") ?? "";
    failing.unmount();

    stubFetch(() => jsonResponse({}));
    const stuck = renderWithClient(
      <DropboxDelivery report={report({ state: "stuck" })} />,
    );
    await screen.findByText("Not delivered");
    const stuckIcon =
      stuck.container.querySelector("svg")?.getAttribute("class") ?? "";

    expect(failingIcon).not.toBe("");
    expect(stuckIcon).not.toBe("");
    expect(failingIcon).not.toBe(stuckIcon);
  });

  it("is drawn as a problem rather than as a wait", async () => {
    // THE HALF OF THE DEFECT THAT WAS ASSERTED NOWHERE. The card's own words
    // are that a failing report sat there "in muted grey", and every other
    // test here passes just as happily with `tone` reverted to
    // `text-muted-foreground`: the icon test above proves the icon differs
    // from `stuck` and never touches the colour it names. So the tone is
    // pinned here, against the muted class specifically rather than for a
    // particular red, because which red is taste and "reads as a wait" is not.
    stubFetch(() => jsonResponse({}));
    renderWithClient(<DropboxDelivery report={report({ state: "failing" })} />);
    const label = await screen.findByText("Keeps failing");
    expect(label.className).toContain("text-destructive");
    expect(label.className).not.toContain("text-muted-foreground");

    // The control, so this cannot pass by everything being destructive.
    expect((await screen.findByText("Keeps failing")).className).not.toBe("");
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
    // And it reads as unfinished. Eleven in-flight labels in this package end
    // with an ellipsis and three did not; this was one of the three, sitting one
    // screen below the resolving line the same rule was applied to. Fixing one
    // and leaving its sibling in the same file is a failure this project has
    // recorded by name.
    expect(button).toHaveAccessibleName("Sending\u2026");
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
      await screen.findByText(/folder link is not available/i, VISIBLE_REASON),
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
      await screen.findByText(/nothing has reached dropbox/i, VISIBLE_REASON),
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
      expect(
        await screen.findByText(/check your signal/i, VISIBLE_REASON),
      ).toBeInTheDocument();
    } finally {
      onLine.mockRestore();
    }
  });

  /**
   * A FAILURE KEEPS THE WORDS IT FAILED WITH.
   *
   * `folderLinkMessage` reads `navigator.onLine`, a mutable global. The held
   * failure freezes the ERROR so this row cannot start explaining a different
   * one; the sentence needs the same treatment, and did not have it. A lookup
   * that failed while offline said "check your signal", and the moment signal
   * returned any unrelated re-render swapped it for the generic sentence, on a
   * query that deliberately does not refetch on reconnect.
   *
   * That was invisible while the text was only read at focus. It is audible now
   * that the same string feeds a live region, where it becomes an announcement
   * about a lookup nobody repeated. Deleting the memo, or keying it on
   * connectivity, turns this red.
   */
  it("keeps the sentence it failed with when the signal comes back", async () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? jsonResponse({ error: "nope" }, { status: 502 })
          : jsonResponse({}),
      );
      const { rerenderWithClient } = renderWithClient(
        <DropboxDelivery report={delivered()} />,
      );
      await screen.findByText(/check your signal/i, VISIBLE_REASON);
      expect(announcement()).toHaveTextContent(/check your signal/i);

      // Signal returns, and something unrelated re-renders the panel. No new
      // request is made, so nothing has learned anything about the folder link.
      onLine.mockReturnValue(true);
      rerenderWithClient(<DropboxDelivery report={delivered()} />);

      expect(
        screen.getByText(/check your signal/i, VISIBLE_REASON),
      ).toBeInTheDocument();
      expect(announcement()).toHaveTextContent(/check your signal/i);
      expect(
        screen.queryByText(/could not get a link to the folder/i),
      ).toBeNull();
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
      await screen.findByText(/folder link is not available/i, VISIBLE_REASON),
    ).toBeInTheDocument();
    // The server raises this one as permanent because no retry helps, so a
    // Retry button here is a control whose only effect is another identical
    // failure, and it is the one a PM would press hardest.
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("says the jobsite folder is gone, with no Retry, when Dropbox no longer has it", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(
            {
              error: "This report's folder is no longer in Dropbox.",
              reason: "folder_missing",
            },
            { status: 409 },
          )
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    expect(
      await screen.findByText(
        /this jobsite's folder was moved, renamed or deleted in dropbox/i,
        VISIBLE_REASON,
      ),
    ).toBeInTheDocument();
    // NO RETRY. Somebody has to put the folder back in Dropbox; a second
    // lookup answers the same thing for as long as it is gone, and this panel
    // already refuses a control that cannot change its own answer.
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    // AND NEITHER SIBLING SENTENCE. Both are reachable from this same arm and
    // both would be wrong here: one says the path cannot be read, which is
    // exactly what this one proves it can, and the other denies a delivery the
    // panel is reporting two rows above.
    expect(screen.queryByText(/folder link is not available/i)).toBeNull();
    expect(screen.queryByText(/nothing has reached dropbox/i)).toBeNull();
    expect(screen.getByText("Delivered")).toBeInTheDocument();
  });

  /**
   * THE DEFAULT FOR A REASON THIS BUNDLE HAS NEVER HEARD OF, which is a real
   * state rather than a hypothetical one: the API deploys before the static
   * site, so for one deploy window a newer server's vocabulary meets an older
   * bundle, and this product's own deploy order guarantees that ordering.
   *
   * Every other test reaching the generic sentence gets there through a 502
   * carrying NO reason at all, so the branch that decides what an unrecognised
   * reason does was never driven. Flipping the `?? true` in
   * `folderLinkRetryable` to `?? false` measured green before this existed,
   * and what it would ship is a refusal silently losing its Retry.
   *
   * The Retry is asserted POSITIVELY. An absence assertion here would pass on
   * the pending state, before the arm is on screen at all.
   */
  it("still offers Retry for a refusal reason this bundle has never heard of", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(
            { error: "the folder is frozen", reason: "folder_frozen" },
            { status: 409 },
          )
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    expect(
      await screen.findByText(
        /could not get a link to the folder/i,
        VISIBLE_REASON,
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: /retry/i }),
    ).toBeInTheDocument();
    // AND NOT THE SERVER'S OWN PROSE. An unknown reason must not become a
    // licence to render whatever sentence the body happened to carry.
    expect(screen.queryByText(/the folder is frozen/i)).toBeNull();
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
      await screen.findByText(
        /could not get a link to the folder/i,
        VISIBLE_REASON,
      ),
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
   * WHERE THE RETRY SITS INSIDE THE FAILURE ARM, which is a thumb question
   * rather than a reading-order one.
   *
   * The failure arm is the only one taller than the row, so it moves Send again
   * down. Measured on the deployed build at 390x844: Send again from y=1703 to
   * y=1727, with Retry occupying 1671 to 1715. The bottom of the arm is
   * therefore across the box Send again just vacated, and a PM whose thumb was
   * already travelling toward Send again pressed Retry instead.
   *
   * Holding Send again still is the fix that cannot be made to hold, so the
   * invariant is the other one: nothing that RESPONDS to a press may sit at the
   * bottom of this arm. jsdom has no layout, so the geometry is the browser
   * gate's job; what is falsifiable here is the document order that produces it,
   * and the description that keeps the reason attached once the visual order
   * stops carrying it.
   */
  it("puts the only control at the top of the failure arm, with its reason below", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse(
            { error: "Could not get a link to the folder just now." },
            { status: 502 },
          )
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const retry = await screen.findByRole("button", { name: /retry/i });
    const reason = screen.getByText(
      /could not get a link to the folder/i,
      VISIBLE_REASON,
    );

    // THE ARM, not the pair. An earlier version of this test asserted only that
    // the reason FOLLOWS the Retry, which is strictly weaker than the invariant
    // it stands for: appending a second control below the paragraph, a Copy
    // link or a Report a problem, satisfies document order and ships the same
    // defect. Only the browser gate would have noticed, and the gate is manual.
    // So this reads the arm's whole interactive set, the same way the gate's
    // sweep does rather than by naming Retry.
    const arm = retry.parentElement;
    expect(arm).not.toBeNull();
    const controls = [
      ...(arm as HTMLElement).querySelectorAll(
        "button, a[href], input, select, textarea, [role='button'], [role='link'], [role='menuitem'], [role='option'], [role='tab'], [role='checkbox'], [role='switch'], summary, label[for], [contenteditable='true'], [tabindex]:not([tabindex='-1'])",
      ),
    ];
    expect(controls).toEqual([retry]);
    // And it is the FIRST thing in the arm, so nothing that responds to a press
    // can sit at the bottom of it, whatever the sentence below does when it
    // wraps.
    expect((arm as HTMLElement).firstElementChild).toBe(retry);
    // DOCUMENT_POSITION_FOLLOWING. Reversing the two children fails here, which
    // is the mutation that shipped.
    expect(
      retry.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // And the reason still reaches a screen reader as this control's reason,
    // which is what the visual order no longer says on its own.
    const describedBy = retry.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(reason.id).toBe(describedBy);
  });

  /**
   * The resolving line ends the way every other in-flight label in this app
   * does. `RetryButton` says "Retrying…" with a real ellipsis, and a full stop
   * here read as a finished sentence about a thing that had not finished.
   *
   * MEASURED RATHER THAN ASSUMED, because "every other" is the kind of claim
   * that is usually false. Eleven labels in this package carry the character and
   * three did not. One of the three was this panel's own push control, covered
   * by its own assertion above; the other two are in different components and
   * are their own change rather than a ride-along here.
   */
  it("says the lookup is still running, not that it has finished", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link") ? pendingForever() : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    expect(
      await screen.findByText("Looking up the folder\u2026"),
    ).toBeInTheDocument();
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

  it("gives the resolving row the same minimum height as the resolved one", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link") ? pendingForever() : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const resolving = await screen.findByText(/looking up the folder/i);
    // NAMED FOR WHAT IT PROVES. An earlier version was called "reserves the
    // row's height" and its comment said a row that changes height moves the
    // Send again button under a travelling thumb. That is the goal the
    // component explicitly gave up on: the failure arm IS taller, by a measured
    // 24px, and no reserved number survives a wrapped sentence. The minimum
    // still earns its place, on the transition a PM meets on a good connection:
    // resolving and resolved are both one 44px row, so nothing moves there.
    // jsdom has no layout, so the geometry is the browser gate's job; what is
    // falsifiable here is that the class is on the wrapper. The failure arm's
    // own guarantee is the document-order test above plus the gate.
    expect(resolving.parentElement?.className).toContain("min-h-11");
  });

  /**
   * A RETRY THAT WORKS MUST LAND THE FOCUS IT TAKES WITH IT.
   *
   * The press is covered above: the arm survives the refetch, so the button
   * under the finger does not vanish. SUCCESS is the other end, and it was the
   * gap. `isSuccess` turns the failure arm off, it unmounts with the focused
   * Retry inside it, and the link renders in its place. Measured before the fix:
   * `document.activeElement` came back as `body`, which is the focus-loss class
   * PR #81 shipped twice here.
   *
   * ASSERTED ON THE LINK, not on "not body". `activeElement === body` is two
   * different states, focused-body and nothing-focused, and an assertion that
   * only rules it out passes on the wrong one.
   */
  it("lands the focus on the folder link when the retry succeeds", async () => {
    let calls = 0;
    stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse({ url: LINK });
    });
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const retry = await screen.findByRole("button", { name: /retry/i });
    // Focused rather than only clicked, because a keyboard user can arrive here
    // by tabbing and the component reads focus rather than the press.
    retry.focus();
    await userEvent.click(retry);

    const link = await screen.findByRole("link", {
      name: /open the jobsite folder/i,
    });
    await waitFor(() => expect(document.activeElement).toBe(link));
  });

  /**
   * A RETRY THAT ANSWERS "NEVER" MUST LAND ITS FOCUS SOMEWHERE TOO.
   *
   * Reachable without anything odd happening: the first lookup fails with a
   * 502, which paints the Retry, and the second answers `folder_missing`
   * because the folder went in between, or because the first failure was the
   * timeout ahead of the same answer. The Retry is then removed under the
   * finger that just pressed it, and the successor it was written for, the
   * folder link, is not on the page in this arm. Measured before the fix:
   * `document.activeElement` came back as `body`.
   *
   * ASSERTED ON THE PARAGRAPH, not on "not body", for the reason the success
   * case states: ruling out body passes on the wrong one of the two states it
   * conflates. The paragraph is the right successor because it is the thing
   * that replaced the button, and it carries the sentence explaining why the
   * button went away.
   */
  it("lands the focus on the reason when the retry answers with a failure that has no Retry", async () => {
    let calls = 0;
    stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse(
            {
              error: "This report's folder is no longer in Dropbox.",
              reason: "folder_missing",
            },
            { status: 409 },
          );
    });
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const retry = await screen.findByRole("button", { name: /retry/i });
    retry.focus();
    await userEvent.click(retry);

    const reason = await screen.findByText(
      /this jobsite's folder was moved, renamed or deleted in dropbox/i,
      VISIBLE_REASON,
    );
    await waitFor(() => expect(document.activeElement).toBe(reason));
  });

  /**
   * AND IT DOES NOT STEAL FOCUS FROM SOMEBODY WHO NEVER TOUCHED THE RETRY.
   *
   * The flag is the whole guard. Without it, any transition out of the failure
   * state pulls focus to this link, which on a phone means the panel grabbing
   * the caret while a PM is typing in the summary field two sections up.
   */
  it("leaves the focus alone when the lookup succeeds on its own", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: LINK })
        : jsonResponse({}),
    );
    renderWithClient(
      <>
        <button type="button">elsewhere</button>
        <DropboxDelivery report={delivered()} />
      </>,
    );

    const elsewhere = screen.getByRole("button", { name: /elsewhere/i });
    elsewhere.focus();
    await screen.findByRole("link", { name: /open the jobsite folder/i });
    expect(document.activeElement).toBe(elsewhere);
  });

  /**
   * THE SENTENCE DOES NOT CHANGE UNDER THE RETRY.
   *
   * The refetch clears `error`, which is the whole reason `linkFailed` exists,
   * and the message was read straight off it. Measured before the fix: pressing
   * Retry on a `no_folder_yet` failure replaced "Nothing has reached Dropbox for
   * this jobsite yet." with the generic sentence while the attempt was still in
   * flight, in a node that is both a live region and the Retry's own
   * description. So a screen reader was told a different failure had happened,
   * and the panel made a claim about the client's delivery that was not a
   * reading of anything.
   */
  it("keeps saying the same reason while the retry is in flight", async () => {
    let calls = 0;
    stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      calls += 1;
      return calls === 1
        ? jsonResponse(
            { error: "nothing there", reason: "no_folder_yet" },
            { status: 409 },
          )
        : pendingForever();
    });
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const retry = await screen.findByRole("button", { name: /retry/i });
    const reason = screen.getByText(
      /nothing has reached dropbox/i,
      VISIBLE_REASON,
    );
    await userEvent.click(retry);

    // Same node, same words, with the request still open.
    await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
    expect(reason).toHaveTextContent(/nothing has reached dropbox/i);
    expect(
      screen.queryByText(/could not get a link to the folder/i),
    ).toBeNull();
  });

  /**
   * AND IT IS HELD PER REPORT, not for the panel.
   *
   * ASSERTED ON THE RULE, not through the screen, and that is a deliberate
   * choice rather than a shortcut. The panel is re-rendered instead of remounted
   * when the report changes, so an unkeyed hold would explain report 7's failure
   * on report 8's screen, which is the ref-outliving-its-UI trap this codebase
   * has recorded. Three attempts to drive that through rendered state all failed
   * to reach the held value: a report whose lookup is merely pending never
   * renders the failure arm, and a report that has failed has already written
   * its own error into the hold. A test through the component would therefore
   * have passed with the key deleted, which is the hollow test this project
   * keeps writing. So the rule is a function and this reads it directly.
   */
  describe("which failure the row explains", () => {
    const held = { reportId: 7, error: { data: { reason: "no_folder_yet" } } };

    it("prefers the live error over anything held", () => {
      const live = { data: { reason: "folder_unknown" } };
      expect(folderFailureToExplain({ error: live, held, reportId: 7 })).toBe(
        live,
      );
    });

    it("falls back to the held failure for the same report", () => {
      expect(
        folderFailureToExplain({ error: undefined, held, reportId: 7 }),
      ).toBe(held.error);
    });

    it("refuses a held failure belonging to another report", () => {
      expect(
        folderFailureToExplain({ error: undefined, held, reportId: 8 }),
      ).toBeUndefined();
    });

    it("has nothing to say when nothing has failed", () => {
      expect(
        folderFailureToExplain({ error: undefined, held: null, reportId: 7 }),
      ).toBeUndefined();
    });
  });

  /**
   * A RECONNECT DOES NOT SPEND THE BUDGET, and unlike its sibling option this
   * one IS reachable from a test.
   *
   * `refetchOnWindowFocus` is documented in the component as unreachable, and
   * the earlier test for it was deleted rather than kept as coverage it did not
   * provide. This one is different: React Query consults `onlineManager`, which
   * a test can drive, so the offline-to-online transition is a real lever.
   *
   * WHAT THIS PINS IS THE BEHAVIOUR, NOT THE OPTION, and the difference was
   * measured. Deleting `refetchOnReconnect: false` from the component leaves
   * this green, because `networkMode: "always"` already takes the query off the
   * online-gated path and the default therefore never refetches on reconnect.
   * Setting the option to `true` DOES turn this red. So the guard is real and
   * the option is a pin rather than the mechanism, and both are written that way
   * in the component. The cost being avoided, if a later change put this query
   * back on the online path: a second POST that can create a sharing object in
   * the client's Dropbox against the quota the sweeper spends, and a Retry that
   * goes busy and stops accepting presses without anybody pressing it. A phone
   * in a metal building produces that transition constantly.
   */
  it("does not ask again when the phone comes back on signal", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse({}),
    );
    renderWithClient(<DropboxDelivery report={delivered()} />);
    await screen.findByRole("button", { name: /retry/i });
    expect(linkCalls(fetchStub)).toHaveLength(1);

    onlineManager.setOnline(false);
    onlineManager.setOnline(true);

    // Given time to fire. A bare assertion straight after the transition passes
    // whether or not the refetch was scheduled.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(linkCalls(fetchStub)).toHaveLength(1);
  });

  /**
   * A RECOVERED REPORT STAYS RECOVERED, which is what makes the held failure
   * safe to keep for the life of the panel.
   *
   * `errorUpdateCount` never decreases, so the obvious worry is that a report
   * which failed once would show the failure row again on the next refetch, with
   * the held sentence in it. Measured: it does not, because a query holding data
   * is never `isPending` again, so the retry-after-failure predicate is false
   * from the success onward. This test is what says so, and it is deliberately
   * NOT presented as a test of a release branch: there is no release branch,
   * because nothing could execute it.
   */
  it("stops explaining a failure the report has since recovered from", async () => {
    let calls = 0;
    stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          { error: "nothing there", reason: "no_folder_yet" },
          { status: 409 },
        );
      }
      if (calls === 2) return jsonResponse({ url: LINK });
      // The third attempt hangs, which is the window the stale sentence would
      // be rendered in.
      return pendingForever();
    });

    const client = createTestQueryClient();
    renderWithClient(<DropboxDelivery report={delivered()} />, client);

    await userEvent.click(
      await screen.findByRole("button", { name: /retry/i }),
    );
    await screen.findByRole("link", { name: /open the jobsite folder/i });

    // Anything that refetches: a remount past the cache window, or an
    // invalidation. Either lands on a pending query whose error history is not
    // empty.
    // NOT awaited: the third attempt never settles, and `invalidateQueries`
    // resolves only when the refetch does, so awaiting it hangs the test rather
    // than measuring anything.
    void client.invalidateQueries({ queryKey: ["dropboxFolderLink", 7] });

    // Wait for the refetch to be observable, then read the row. Waiting on the
    // absence alone would pass before the invalidation had any effect at all.
    await waitFor(() => expect(calls).toBe(3));
    expect(screen.queryByText(/nothing has reached dropbox/i)).toBeNull();
  });

  /**
   * THE FOCUS FLAG IS CONSUMED ON EVERY EXIT, not only on success.
   *
   * The Retry leaves the page four ways and `linkFailed` is still true on three
   * of them: delivery switched off under it, `synced_at` cleared, and the two
   * early returns. A flag left set on those paths fires on the next unrelated
   * success and pulls the caret out of whatever the PM is typing by then, which
   * can be minutes later and a different part of the screen.
   */
  it("does not reclaim the focus after the row has already gone", async () => {
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse({}),
    );
    const client = createTestQueryClient();
    const { rerenderWithClient } = renderWithClient(
      <>
        <button type="button">elsewhere</button>
        <DropboxDelivery report={delivered()} />
      </>,
      client,
    );

    const retry = await screen.findByRole("button", { name: /retry/i });
    retry.focus();
    expect(document.activeElement).toBe(retry);

    // Delivery switched off under it: the whole row goes, taking the focused
    // control with it, and nothing in this component can restore it.
    rerenderWithClient(
      <>
        <button type="button">elsewhere</button>
        <DropboxDelivery
          report={{
            ...delivered(),
            dropbox_sync: { ...delivered().dropbox_sync!, state: "off" },
          }}
        />
      </>,
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull(),
    );

    // The PM carries on somewhere else.
    const elsewhere = screen.getByRole("button", { name: /elsewhere/i });
    elsewhere.focus();

    // Delivery comes back and the lookup works. The panel must not take the
    // caret back.
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ url: LINK })
        : jsonResponse({}),
    );
    rerenderWithClient(
      <>
        <button type="button">elsewhere</button>
        <DropboxDelivery report={{ ...delivered(), id: 9 }} />
      </>,
    );
    await screen.findByRole("link", { name: /open the jobsite folder/i });
    expect(document.activeElement).toBe(elsewhere);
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

  /**
   * WHAT A SCREEN READER IS TOLD, which is a different question from what is on
   * screen and was answered by nothing before this.
   *
   * The visible sentence carries `aria-describedby` and is read AT FOCUS. That
   * is a description, not an announcement, and in the `folder_unknown` arm
   * there is no control to focus at all, so the reason reached a screen reader
   * through nothing whatsoever.
   *
   * NONE OF THESE ASSERT THAT ANYTHING IS SPOKEN, because jsdom cannot hear.
   * They assert the three structural properties that decide whether it will be:
   * the region is present before the news, it is the SAME NODE across the
   * transition rather than a remount, and the thing that changes is its text.
   * A region that fails any of those is the one `error-panel.tsx` measured as
   * announced inconsistently, iOS VoiceOver commonly not at all.
   */
  describe("what it announces", () => {
    it("is mounted and empty before there is any news", async () => {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? pendingForever()
          : jsonResponse({}),
      );
      renderWithClient(<DropboxDelivery report={delivered()} />);

      // Present while the lookup is still running, which is the whole point:
      // the region has to exist before the message does.
      await screen.findByText("Looking up the folder…");
      expect(announcement()).not.toBeNull();
      expect(announcement()).toHaveTextContent("");
    });

    it("is mounted and empty for a report that has no folder row at all", () => {
      stubFetch(() => jsonResponse({}));
      // Never delivered, so `linkEnabled` is false and the row does not render.
      // The region still must, or it cannot be there before the news when a
      // delivery later lands.
      renderWithClient(
        <DropboxDelivery report={report({ state: "pending" })} />,
      );

      expect(
        screen.queryByText("Looking up the folder…"),
      ).not.toBeInTheDocument();
      expect(announcement()).not.toBeNull();
      expect(announcement()).toHaveTextContent("");
    });

    /**
     * THE TRANSITION THE WHOLE FEATURE RESTS ON, and the one the identity
     * assertion further down does NOT cover.
     *
     * That one captures the region after the first failure has already landed,
     * so it proves the node survives failure to retry to failure. It says
     * nothing about empty to FIRST failure, which is the announcement a PM
     * actually gets. Keying the region on whether the lookup has failed would
     * remount it already populated exactly there, killing the first
     * announcement, and every other test in this file would stay green.
     */
    it("is the same node before the news and after it", async () => {
      // The FIRST request is held open, so the resolving arm is observable,
      // and then it is failed. One mount, one query, one real transition.
      let fail: () => void = () => {
        throw new Error("the lookup never reached the stub");
      };
      stubFetch((url) => {
        if (!url.includes("dropbox-folder-link")) return jsonResponse({});
        return new Promise<Response>((resolve) => {
          fail = () =>
            resolve(jsonResponse({ error: "nope" }, { status: 502 }));
        });
      });
      renderWithClient(<DropboxDelivery report={delivered()} />);

      await screen.findByText("Looking up the folder…");
      const before = announcement();
      expect(before).toHaveTextContent("");

      fail();
      await waitFor(() =>
        expect(announcement()).toHaveTextContent(/could not get a link/i),
      );
      // The node that was empty is the node that now carries the reason. A
      // remount here would have announced nothing.
      expect(announcement()).toBe(before);
    });

    it("carries the reason, with a lead-in, once the lookup fails", async () => {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? jsonResponse(
              { error: "nothing there", reason: "no_folder_yet" },
              { status: 409 },
            )
          : jsonResponse({}),
      );
      renderWithClient(<DropboxDelivery report={delivered()} />);

      await screen.findByRole("button", { name: /retry/i });
      // The lead-in is not decoration. This region is read BEFORE the visible
      // paragraph, so without it a linear reader meets the same sentence twice
      // with nothing saying which row either belongs to.
      await waitFor(() =>
        expect(announcement()).toHaveTextContent(
          /^Jobsite folder link: .*nothing has reached dropbox/i,
        ),
      );
    });

    it("speaks the reason on the arm that has no control to describe it", async () => {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? jsonResponse(
              { error: "cannot work out the folder", reason: "folder_unknown" },
              { status: 409 },
            )
          : jsonResponse({}),
      );
      renderWithClient(<DropboxDelivery report={delivered()} />);

      await screen.findByText(/folder link is not available/i, VISIBLE_REASON);
      // THE ARM THIS FEATURE IS FOR. No Retry, therefore no
      // `aria-describedby`, therefore this region is the only channel rather
      // than the belt to the description's braces.
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
      expect(announcement()).toHaveTextContent(
        /^Jobsite folder link: .*folder link is not available/i,
      );
    });

    /**
     * THE FAILURE THIS WHOLE ARM EXISTS FOR, and the one an end-state
     * assertion cannot see.
     *
     * A second identical failure leaves the same words in the region, so
     * without an intermediate state the text never changes and a polite live
     * region announces NOTHING. The PM presses Retry on jobsite cellular,
     * waits, and hears silence, which is verbatim the defect `retry-button.tsx`
     * exists to fix on the visual side.
     *
     * So the intermediate commit is asserted WHILE THE SECOND REQUEST IS STILL
     * OPEN, not inferred from the end state. A test that only checked the
     * final text would pass on the broken implementation and on a React batch
     * that coalesced the two notifications into one render.
     */
    it("announces again when the retry fails the same way", async () => {
      // Seeded with a THROW rather than null or a no-op. If the second
      // lookup never reaches the stub, this test would otherwise sail past
      // the release and assert the end state it was going to reach anyway.
      let release: () => void = () => {
        throw new Error("the retry never reached the stub");
      };
      let calls = 0;
      stubFetch((url) => {
        if (!url.includes("dropbox-folder-link")) return jsonResponse({});
        calls += 1;
        const answer = () =>
          jsonResponse(
            { error: "nothing there", reason: "no_folder_yet" },
            { status: 409 },
          );
        if (calls === 1) return answer();
        return new Promise<Response>((resolve) => {
          release = () => resolve(answer());
        });
      });
      renderWithClient(<DropboxDelivery report={delivered()} />);

      const retry = await screen.findByRole("button", { name: /retry/i });
      const region = announcement();
      await waitFor(() =>
        expect(region).toHaveTextContent(/nothing has reached dropbox/i),
      );

      await userEvent.click(retry);
      // OBSERVED IN FLIGHT. This is the assertion the feature turns on.
      await waitFor(() =>
        expect(region).toHaveTextContent(
          "Trying the jobsite folder link again.",
        ),
      );

      release();
      await waitFor(() =>
        expect(region).toHaveTextContent(/nothing has reached dropbox/i),
      );
      // SAME NODE THROUGHOUT. A region that unmounted and came back would have
      // satisfied every text assertion above and announced nothing at all.
      expect(announcement()).toBe(region);
      expect(region).toBeInTheDocument();
    });

    /**
     * SUCCESS SAYS NOTHING, and that is a decision this file already made.
     *
     * The component moves focus to the recovered link on purpose, and a screen
     * reader reads the newly focused control, whose accessible name already
     * says the folder link is here. A second polite announcement would either
     * queue behind that or interrupt it.
     */
    it("says nothing when the lookup recovers, because the focus already does", async () => {
      let calls = 0;
      stubFetch((url) => {
        if (!url.includes("dropbox-folder-link")) return jsonResponse({});
        calls += 1;
        return calls === 1
          ? jsonResponse({ error: "nope" }, { status: 502 })
          : jsonResponse({ url: LINK });
      });
      renderWithClient(<DropboxDelivery report={delivered()} />);

      const retry = await screen.findByRole("button", { name: /retry/i });
      const region = announcement();
      await userEvent.click(retry);

      const link = await screen.findByRole("link", {
        name: /open the jobsite folder/i,
      });
      await waitFor(() => expect(link).toHaveFocus());
      expect(region).toHaveTextContent("");
    });

    /**
     * A REMOUNT MUST NOT CLAIM SOMEBODY RETRIED.
     *
     * `heldFailure` is component state and dies with the unmount, while
     * `errorUpdateCount` survives in the query cache and this query holds no
     * data when it fails. So the first commit after returning to a report
     * inside `gcTime` has `linkFailed` true, `isFetching` true, and no reason
     * at all. Announcing there would mount the region already populated, which
     * announces nothing, AND assert a lookup nobody asked for.
     *
     * Deleting the `folderFailure !== undefined` clause turns this red.
     */
    it("does not claim a retry when a remount refetches on its own", async () => {
      // THE SECOND LOOKUP IS HELD OPEN, and that is what makes this a reliable
      // test rather than a lucky one. The commit under test is the first one
      // after the remount, where the error has been optimistically cleared and
      // no reason is known yet. If the refetch is allowed to settle, the panel
      // is back in its ordinary failed state by the time anything is read, and
      // whether the assertion lands inside the in-flight window is left to how
      // `waitFor` happens to poll. Measured: the mutation IS caught that way
      // today, which is worse than it sounds, because a kill that depends on
      // timing is a kill that stops happening on a slower machine.
      let release: () => void = () => {
        throw new Error("the remount refetch never reached the stub");
      };
      let calls = 0;
      const fetchStub = stubFetch((url) => {
        if (!url.includes("dropbox-folder-link")) return jsonResponse({});
        calls += 1;
        const answer = () => jsonResponse({ error: "nope" }, { status: 502 });
        if (calls === 1) return answer();
        return new Promise<Response>((resolve) => {
          release = () => resolve(answer());
        });
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 5 * 60_000 } },
      });
      const first = renderWithClient(
        <DropboxDelivery report={delivered()} />,
        client,
      );
      await screen.findByRole("button", { name: /retry/i });
      expect(linkCalls(fetchStub)).toHaveLength(1);
      first.unmount();

      renderWithClient(<DropboxDelivery report={delivered()} />, client);
      // THE REFETCH HAS TO ACTUALLY HAPPEN, or this proves nothing. A failed
      // query holds no data and is therefore always stale, so it is loaded
      // again on mount and the error is optimistically cleared while the error
      // count survives. That is the state under test. Without this assertion,
      // turning the refetch off would satisfy the one below by removing the
      // situation rather than by handling it.
      await waitFor(() => expect(linkCalls(fetchStub)).toHaveLength(2));
      // SILENCE, not the absence of one phrase. Forbidding only the word
      // "trying" pinned one of the two clauses guarding this window and left
      // the other tested by nothing: dropping `!isFetching` from the arm below
      // announced a FABRICATED generic reason for a lookup still in flight, and
      // passed every test in the package. There is no reason to give here, so
      // the only correct output is nothing at all.
      expect(announcement()).toHaveTextContent("");
      release();
      // And once it settles it says the reason, so the silence above was the
      // guard doing its job rather than the region being broken outright.
      await waitFor(() =>
        expect(announcement()).toHaveTextContent(/could not get a link/i),
      );
    });

    it("empties when delivery is switched off under a live failure", async () => {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? jsonResponse({ error: "nope" }, { status: 502 })
          : jsonResponse({}),
      );
      // `rerenderWithClient`, not testing-library's bare `rerender`: the bare
      // one replaces the provider too, remounting every hook, which is a
      // different transition from the one under test.
      const { rerenderWithClient } = renderWithClient(
        <DropboxDelivery report={delivered()} />,
      );
      await screen.findByRole("button", { name: /retry/i });
      expect(announcement()).toHaveTextContent(/could not get a link/i);

      // The row goes, but the region lives outside it and the observer still
      // holds the cached error, so without `linkEnabled` as the FIRST branch
      // this would keep announcing a reason for a row nobody can see.
      rerenderWithClient(
        <DropboxDelivery report={delivered({ state: "off" })} />,
      );
      expect(
        screen.queryByRole("button", { name: /retry/i }),
      ).not.toBeInTheDocument();
      expect(announcement()).toHaveTextContent("");
    });

    /**
     * THE DUPLICATION IS THE ACCEPTED COST, SO IT IS PINNED.
     *
     * Announcing the reason means it exists twice: once visible, once in the
     * region. Left unpinned it drifts silently in either direction. One would
     * mean the region emptied and nothing is announced any more; three would
     * mean a reader meets it a third time.
     */
    it("puts the sentence on screen exactly twice, and only one is a live region", async () => {
      stubFetch((url) =>
        url.includes("dropbox-folder-link")
          ? jsonResponse({ error: "nope" }, { status: 502 })
          : jsonResponse({}),
      );
      renderWithClient(<DropboxDelivery report={delivered()} />);

      const retry = await screen.findByRole("button", { name: /retry/i });
      await waitFor(() =>
        expect(
          screen.getAllByText(/could not get a link to the folder/i),
        ).toHaveLength(2),
      );

      const visible = screen.getByText(
        /could not get a link to the folder/i,
        VISIBLE_REASON,
      );
      // The visible half stopped claiming to announce. Two polite regions
      // carrying the same sentence is the double-read this split avoids.
      expect(visible.closest("[aria-live]")).toBeNull();
      // AND THE OTHER HALF POSITIVELY IS ONE. Asserting only the negative above
      // left the whole feature unguarded: deleting `aria-live` from the region
      // is the difference between announcing and not announcing anything at
      // all, and it passed the entire file. A mutation battery is what caught
      // that, which is the argument for running one.
      expect(announcement()).toHaveAttribute("aria-live", "polite");
      // Hidden, or it is a duplicate sentence on screen rather than an
      // announcement.
      expect(announcement()).toHaveClass("sr-only");
      // BEFORE the row, so a linear reader meets the lead-in as an
      // introduction rather than as an echo of a sentence already read.
      expect(
        announcement()!.compareDocumentPosition(visible) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // And it is still what the control describes itself with, which is the
      // job it was actually doing.
      expect(visible.id).toBe(retry.getAttribute("aria-describedby"));
    });
  });

  /**
   * WHAT TELLS THE TWO CONTROLS APART, which was the word inside them and
   * nothing else.
   *
   * Send again is a full-width bar, outline unless the push is itself the fix.
   * In the failure arm this Retry was
   * the same width, the same height, the same border and the same uppercase
   * treatment, and unlike the resolved arm's link it carries no glyph. Filling
   * it is the differentiator, and it is asserted on the emitted classes because
   * jsdom paints nothing: the browser gate measures the contrast.
   */
  /**
   * WHICH CONTROL IS FILLED, in both directions.
   *
   * A single case here would have shipped the defect this pair exists to
   * prevent. The row renders whenever a report was EVER delivered, so it is on
   * screen in states where the contractor does NOT have the current version,
   * and the browser gate's own fixture is one of those. Asserting the fill in
   * the delivered case alone measures the one state where a constant would have
   * looked right.
   */
  const failingLookup = () =>
    stubFetch((url) =>
      url.includes("dropbox-folder-link")
        ? jsonResponse({ error: "nope" }, { status: 502 })
        : jsonResponse({}),
    );

  // `bg-primary` is asserted rather than the absence of the old variant: it is
  // what the filled variant emits and what the outline one never does.
  const FILL = "bg-primary";

  it("fills the Retry when the lookup is the only thing broken", async () => {
    failingLookup();
    renderWithClient(<DropboxDelivery report={delivered()} />);

    const retry = await screen.findByRole("button", { name: /retry/i });
    const push = screen.getByRole("button", { name: /send again/i });

    expect(retry.className).toContain(FILL);
    expect(push.className).not.toContain(FILL);
    // The browser check's ONLY handle on this control, and nothing else in the
    // suite notices if it goes. Losing it degrades that check to "not
    // measured", which this project treats as noise rather than as a failure,
    // on a check that is manual and easy to skip.
    expect(retry).toHaveAttribute("data-dropbox-folder-retry");

    // Identical in every other respect, so the fill reads as rank rather than
    // as two unrelated controls. An earlier version made the promoted control
    // the smaller and lighter of the two, which ran every typographic signal
    // opposite to the fill.
    for (const shared of [
      "w-full",
      "min-h-11",
      "rounded-none",
      "font-bold",
      "tracking-widest",
    ]) {
      expect(retry.className).toContain(shared);
      expect(push.className).toContain(shared);
    }
    expect(retry.className).not.toContain("text-xs");
  });

  it("gives the fill to Send again when the contractor is the one missing out", async () => {
    failingLookup();
    // `stuck` with a previous delivery: the row still renders because a version
    // reached Dropbox once, but THIS one has not, and the push is the only
    // control that mends that. It is also the one state the push is pressable
    // in, and the state the browser gate drives.
    renderWithClient(
      <DropboxDelivery
        report={delivered({
          state: "stuck",
          has_stale_copy: true,
          can_push: true,
        })}
      />,
    );

    const retry = await screen.findByRole("button", { name: /retry/i });
    const push = screen.getByRole("button", { name: /send again/i });

    expect(push.className).toContain(FILL);
    expect(retry.className).not.toContain(FILL);
    // And the loud one is the one a PM can actually press.
    expect(push).toBeEnabled();
  });

  it("refuses to fill both, even if the server says both apply", async () => {
    failingLookup();
    // A payload today's server does not send: delivered AND pushable. The rule
    // has to hold anyway, because this bundle validates none of it and the file
    // next door says a newer server is expected. Making the flags independent
    // would render two equally loud commands here and pass every other test.
    renderWithClient(
      <DropboxDelivery
        report={delivered({ state: "synced", can_push: true })}
      />,
    );

    const retry = await screen.findByRole("button", { name: /retry/i });
    const push = screen.getByRole("button", { name: /send again/i });

    expect(retry.className).toContain(FILL);
    expect(push.className).not.toContain(FILL);
  });

  /**
   * THE FILL FOLLOWS THE AFFORDANCE, asserted in both directions.
   *
   * A control that cannot be pressed right now is never the loud one. Asserted
   * WHILE the request is open rather than after it settles: an earlier version
   * read the class straight after the click, which two different clauses could
   * satisfy in adjacent moments, so which one it killed was decided by where
   * the polling helper landed. This file rejects that pattern thirty lines up
   * and then committed it.
   */
  it("drops the promotion while the push is in flight, and takes it back after", async () => {
    let release: () => void = () => {
      throw new Error("the push never reached the stub");
    };
    stubFetch((url) => {
      if (url.includes("dropbox-folder-link"))
        return jsonResponse({ error: "nope" }, { status: 502 });
      if (url.includes("dropbox-sync"))
        return new Promise<Response>((resolve) => {
          release = () =>
            resolve(jsonResponse({ state: "stuck", can_push: true }));
        });
      return jsonResponse({});
    });
    renderWithClient(
      <DropboxDelivery
        report={delivered({
          state: "stuck",
          has_stale_copy: true,
          can_push: true,
        })}
      />,
    );

    const push = await screen.findByRole("button", { name: /send again/i });
    expect(push.className).toContain(FILL);

    await userEvent.click(push);

    // In flight: not pressable, so not promoted. Deleting the in-flight clause
    // leaves a filled control that refuses the next press.
    await waitFor(() => expect(push).toBeDisabled());
    expect(push.className).not.toContain(FILL);

    release();

    // And it comes back, because the fill tracks the affordance rather than
    // latching. An earlier version suppressed this permanently through a
    // mutation success flag that nothing ever clears, which left a later report
    // enabled and unfilled beside an outline Retry.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /send again/i }).className,
      ).toContain(FILL),
    );
  });

  it("leaves them tellable apart when it fills neither", async () => {
    failingLookup();
    // Queued: nothing is broken enough to act on, so neither is promoted. They
    // are still distinguishable, because the push is natively disabled here and
    // carries the primitive's dimming while the Retry does not.
    renderWithClient(
      <DropboxDelivery
        report={delivered({ state: "pending", can_push: false })}
      />,
    );

    const retry = await screen.findByRole("button", { name: /retry/i });
    const push = screen.getByRole("button", { name: /send again/i });

    expect(retry.className).not.toContain(FILL);
    expect(push.className).not.toContain(FILL);
    expect(push).toBeDisabled();
    expect(retry).not.toBeDisabled();
  });
});

/**
 * Copies this report left in folders it has moved away from.
 *
 * Every `abandoned_copies` fixture in this repo was `[]` until these tests, so
 * the whole block below the delivery lines, and the `pending` sentence that
 * branches on it, were reachable by nothing: deleting either passed the suite.
 */
describe("copies left in another jobsite's folder", () => {
  const copy = (path: string, abandonedAt: string) => ({
    path,
    delivered_at: "2026-08-01T09:00:00.000Z",
    abandoned_at: abandonedAt,
  });

  it("says nothing at all when the report has left nothing behind", async () => {
    // THE POSITIVE CONTROL for every assertion below. Without it, a block that
    // never rendered would satisfy this describe's absence checks, and a block
    // that always rendered would satisfy its presence checks.
    stubFetch(() => jsonResponse({}));
    renderWithClient(<DropboxDelivery report={report({ state: "synced" })} />);

    expect(screen.queryByText(/left in another jobsite/i)).toBeNull();
    expect(screen.queryByText(/you can, from Dropbox/i)).toBeNull();
  });

  it("names the path, so a person knows which file to delete", async () => {
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({ state: "synced" }, [
          copy(
            "perrys-katy-3/perrys-katy-report-7.pdf",
            "2026-08-20T09:00:00.000Z",
          ),
        ])}
      />,
    );

    // The FULL path. The folder alone says where to look; the path says which
    // file, and deleting it is the only resolution this app cannot perform.
    expect(
      screen.getByText("perrys-katy-3/perrys-katy-report-7.pdf"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/1 copy left in another jobsite/i),
    ).toBeInTheDocument();
    // It names who CAN remove it. "This app cannot" on its own reads as a
    // property of the world, and the people reading own that Dropbox.
    expect(screen.getByText(/you can, from Dropbox/i)).toBeInTheDocument();
  });

  it("counts and orders more than one, newest first", async () => {
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({ state: "synced" }, [
          copy("newer-9/newer-report-7.pdf", "2026-08-25T09:00:00.000Z"),
          copy("older-4/older-report-7.pdf", "2026-08-20T09:00:00.000Z"),
        ])}
      />,
    );

    // The PLURAL arm, which the manual browser gate cannot reach: it supplies
    // exactly one copy.
    expect(
      screen.getByText(/2 copies left in other jobsites/i),
    ).toBeInTheDocument();

    // ORDER, read off the rendered list rather than off the array. The server
    // sorts newest first; a component that reversed it, or that rendered a Set,
    // would pass a membership assertion and fail this one.
    const rendered = screen
      .getAllByText(/-report-7\.pdf$/)
      .map((el) => el.textContent);
    expect(rendered).toEqual([
      "newer-9/newer-report-7.pdf",
      "older-4/older-report-7.pdf",
    ]);
  });

  it("stops saying the contractor has nothing, once a copy is left behind", async () => {
    // THE STATE A RE-FILED REPORT ACTUALLY LANDS IN, and the reason the detail
    // function takes a count at all.
    //
    // A move deletes the delivery row, so the derived status has no row to read:
    // `synced_at` is null and `has_stale_copy` is FALSE, which is the same shape
    // as a report nobody has ever delivered. Without the third arm the panel
    // reads "Queued. Goes to Dropbox a few minutes after your last edit." two
    // lines above a list naming a copy Dropbox is holding right now.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report(
          { state: "pending", synced_at: null, has_stale_copy: false },
          [
            copy(
              "perrys-katy-3/perrys-katy-report-7.pdf",
              "2026-08-20T09:00:00.000Z",
            ),
          ],
        )}
      />,
    );

    expect(
      screen.getByText(/Queued under the new jobsite/i),
    ).toBeInTheDocument();
    // And NOT the sentence for a report the contractor has never received.
    expect(
      screen.queryByText(/Goes to Dropbox a few minutes after your last edit/i),
    ).toBeNull();
  });

  it("still shows the plain queued sentence when nothing was left behind", async () => {
    // The control for the arm above. Without it, a detail function that always
    // returned the "under the new jobsite" sentence would pass that test.
    stubFetch(() => jsonResponse({}));
    renderWithClient(
      <DropboxDelivery
        report={report({
          state: "pending",
          synced_at: null,
          has_stale_copy: false,
        })}
      />,
    );

    expect(
      screen.getByText(/Goes to Dropbox a few minutes after your last edit/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Queued under the new jobsite/i)).toBeNull();
  });
});
