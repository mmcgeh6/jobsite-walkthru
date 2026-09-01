import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import {
  useGetReport,
  getGetReportQueryKey,
  type Finding,
  type Report,
} from "@workspace/api-client-react";
import {
  AddFindingSection,
  ActionItemsEditor,
  FindingEditor,
  ReportDetailsEditor,
  SEED_GRACE_MS,
  SummaryEditor,
} from "./report-editors";
import { draftKey, hasDraft } from "@/lib/draft-stash";
import { getGetCurrentUserQueryKey } from "@workspace/api-client-react";
import { noteSessionConfirmed } from "@/lib/auth";
import {
  errorResponse,
  jsonResponse,
  pendingForever,
  renderSignedIn,
  renderWithClient,
  stubFetch,
  TEST_USER,
  createTestQueryClient,
} from "@/test/utils";
import { OwnWriteProvider, useCommitOwnWrite } from "@/lib/own-write";
import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { AuthUser } from "@workspace/api-client-react";

/**
 * The report page's own-write broadcast, around the components under test.
 *
 * LOCAL to this file, and deliberately NOT added to `renderSignedIn` in
 * `@/test/utils`. `useCommitOwnWrite` throws without a provider precisely so
 * that a tree which forgot one fails loudly; putting the provider in the shared
 * render helper would make every component test pass without it and turn that
 * throw into decoration. `own-write.test.tsx` keeps the positive control that
 * the throw still fires.
 */
const renderInPage = (
  ui: ReactElement,
  queryClient?: QueryClient,
  user?: AuthUser,
) =>
  renderSignedIn(<OwnWriteProvider>{ui}</OwnWriteProvider>, queryClient, user);

// What this file protects: what a save actually PUTS ON THE WIRE, and what a PM
// sees while it is happening or after it fails.
//
// The request body is asserted on every save, not just the URL and method. A
// test that checks "a PATCH went to /api/reports/5" passes identically against
// a component that sent the wrong field, sent an untrimmed value, or sent all
// five fields when one changed. The body is the only place the difference
// shows.
//
// Following the harness rule in CLAUDE.md: global fetch is stubbed and
// everything above it runs for real, so isPending and isError are states these
// components genuinely reach rather than props a test sets.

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

/**
 * Renders an editor against the SAME query the page reads from, so a successful
 * save has to travel the whole loop (mutation, response, cache write, re-render)
 * before an assertion about the new value can pass.
 *
 * `enabled: false` with `initialData` means the query never fetches but does
 * subscribe: without the subscription, setQueryData would update the cache and
 * nothing on screen would change, and every "shows the saved value" test would
 * be asserting against a prop that never moved.
 */
function Harness({
  initial,
  render,
}: {
  initial: Report;
  render: (report: Report) => React.ReactNode;
}) {
  const { data } = useGetReport(initial.id, {
    query: {
      queryKey: getGetReportQueryKey(initial.id),
      initialData: initial,
      enabled: false,
    },
  });
  return <>{render(data ?? initial)}</>;
}

// Drafts now survive the component unmounting, on purpose, which means they
// also survive one test into the next: jsdom keeps sessionStorage for the whole
// file and every test here edits report 5. Without this, a draft left behind by
// an earlier test reopens inside a later one and its assertions quietly describe
// somebody else's setup.
beforeEach(() => {
  window.sessionStorage.clear();
});

const body = (call: { body?: string }) =>
  JSON.parse(call.body ?? "null") as unknown;

/** The concurrency token every patch carries; baseReport is at revision 2. */
const REV = { expected_revision: 2 };

describe("SummaryEditor", () => {
  it("sends only the summary, trimmed, and shows the saved value", async () => {
    const user = userEvent.setup();
    const saved: Report = {
      ...baseReport,
      summary: "The slab is cured.",
      revision: 3,
    };
    const fetchStub = stubFetch(() => jsonResponse(saved));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const field = screen.getByRole("textbox");
    await user.clear(field);
    await user.type(field, "  The slab is cured.  ");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    await waitFor(() =>
      expect(screen.getByText("The slab is cured.")).toBeInTheDocument(),
    );

    const patches = fetchStub.calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe("/api/reports/5");
    // Trimmed, and alone. A component sending { summary, overall_status,
    // action_items_for_gc, walkthrough_date } would pass a URL-only assertion.
    expect(body(patches[0])).toEqual({ ...REV, summary: "The slab is cured." });
  });

  it("disables Save and says why when nothing changed", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    const save = screen.getByRole("button", { name: /save summary/i });
    // aria-disabled, never the `disabled` attribute. A disabled element cannot
    // hold focus, and this is the control a PM stands on while a save runs, so
    // the attribute would hand them back to the top of the document. jest-dom's
    // toBeDisabled reads the attribute ONLY, so it is the wrong matcher here
    // rather than merely a weaker one.
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toHaveAttribute("disabled");
    // A dimmed button with no stated cause is how someone ends up retyping the
    // same paragraph twice.
    expect(screen.getByText(/no changes to save/i)).toBeInTheDocument();
    expect(save).toHaveAccessibleDescription(/no changes to save/i);
  });

  it("disables Save and says why when the summary is emptied", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));

    expect(
      screen.getByRole("button", { name: /save summary/i }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("button", { name: /save summary/i }),
    ).not.toHaveAttribute("disabled");
    expect(screen.getByText(/cannot be empty/i)).toBeInTheDocument();
  });

  it("shows a saving state and blocks a second submit while in flight", async () => {
    const user = userEvent.setup();
    stubFetch(() => pendingForever());

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.type(screen.getByRole("textbox"), " Now cured.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    // A PM on jobsite LTE waits seconds here. Without a visible state they tap
    // Save again, and the second PATCH bumps the revision a second time.
    const saving = await screen.findByRole("button", { name: /saving/i });
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).not.toHaveAttribute("disabled");
    // Cancel KEEPS the real attribute, and the difference is the whole rule.
    // Nobody is touching Cancel at this moment, so nothing loses its place, and
    // a locked form should drop out of the tab order rather than offer controls
    // that answer a keyboard press with silence.
    expect(screen.getByRole("button", { name: /cancel/i })).toBeDisabled();
  });

  it("keeps the draft and offers another go when the save fails", async () => {
    const user = userEvent.setup();
    stubFetch(() => errorResponse(500));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const field = screen.getByRole("textbox");
    await user.clear(field);
    await user.type(field, "Two paragraphs the PM just typed on a phone.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/did not save/i);
    // The text survives. Dropping back to read-only on failure would throw away
    // work that took a while to type on a phone, in the field, on bad signal.
    expect(screen.getByRole("textbox")).toHaveValue(
      "Two paragraphs the PM just typed on a phone.",
    );
    expect(screen.getByRole("button", { name: /save summary/i })).toBeEnabled();
  });

  it("discards the draft on cancel, and asks first", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.type(screen.getByRole("textbox"), " and never will be");

    // One tap arms it rather than discarding. Save and Cancel are stacked 8px
    // apart on a 390px screen, and everything else in this component exists to
    // stop a PM losing typed text.
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.getByRole("textbox")).toHaveValue(
      `${baseReport.summary} and never will be`,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /tap discard again/i,
    );

    await user.click(screen.getByRole("button", { name: /discard changes/i }));
    expect(screen.getByText(baseReport.summary)).toBeInTheDocument();
    expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);

    // Reopen and look at the FIELD. The read-only view renders report.summary
    // unconditionally, so asserting against it proved nothing about the draft:
    // deleting the re-seed in open() left every test green and a PM who
    // cancelled, reopened and saved would have shipped the abandoned text.
    // Proven hollow by the review's mutation run.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    expect(screen.getByRole("textbox")).toHaveValue(baseReport.summary);
  });

  it("does not ask before discarding a draft nobody changed", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));

    // Nothing to lose, so no friction.
    expect(screen.getByText(baseReport.summary)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /discard changes/i }),
    ).not.toBeInTheDocument();
  });

  it("confirms the save landed, not just silently closes", async () => {
    const user = userEvent.setup();
    const saved: Report = { ...baseReport, summary: "The slab is cured." };
    stubFetch(() => jsonResponse(saved));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "The slab is cured.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    // role="status" so a screen reader hears it. Without this the editor just
    // closed: no announcement at all for AT, and a silent text swap for
    // everyone else, while the file's own header claimed to cover success.
    expect(await screen.findByRole("status")).toHaveTextContent(/saved/i);
  });

  it("warns before a pull-to-refresh throws away a draft, valid or not", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    const unloadIsBlocked = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(unloadIsBlocked()).toBe(false);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.type(screen.getByRole("textbox"), " Now cured.");
    expect(unloadIsBlocked()).toBe(true);

    // And still guarded while the draft is momentarily INVALID, which is when
    // it is most fragile: a PM clearing the field to retype it had no
    // protection at all, because the guard was keyed on save validity.
    await user.clear(screen.getByRole("textbox"));
    expect(unloadIsBlocked()).toBe(true);
  });
});

describe("a draft outliving the page it was typed on", () => {
  // The beforeunload guard only fires on a real page unload, which "Back to
  // Dashboard" is not (wouter routes in-process) and neither is the session
  // expiring (the auth redirect unmounts this page). Those are the two ways a
  // PM's typing actually disappeared, and this is what closes them.

  it("restores a draft after the page unmounts and comes back", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    const first = renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "Typed on a jobsite.");

    // Navigating away. Nothing was saved: no PATCH went out.
    first.unmount();

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    // Announced BEFORE anything is opened, so a restored draft is not a
    // surprise the PM discovers by accident.
    expect(await screen.findByText(/unsaved changes/i)).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    expect(screen.getByRole("textbox")).toHaveValue("Typed on a jobsite.");
  });

  describe("and the report it was typed against, card 86bbfv5a8", () => {
    // The stash kept the words and nothing about which version of the report
    // they answered. Reopening therefore paired OLD text with the CURRENT
    // revision, so the server had nothing to refuse and a colleague's edit to
    // that section went under it with no conflict and no notice. That is the
    // exact outcome 86bbfrttr exists to prevent, reached by the one path it did
    // not cover: text typed BEFORE the editor opened.

    /** Type something, then leave without saving. */
    const stashADraft = async (
      user: ReturnType<typeof userEvent.setup>,
      text = "Typed before they edited.",
    ) => {
      const first = renderInPage(
        <Harness
          initial={baseReport}
          render={(report) => <SummaryEditor report={report} />}
        />,
      );
      await user.click(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      );
      await user.clear(screen.getByRole("textbox"));
      await user.type(screen.getByRole("textbox"), text);
      first.unmount();
    };

    /**
     * A LIVE query, unlike `Harness`, which sets `enabled: false`.
     *
     * The reload is `refetchQueries`, and a disabled query is one of the four
     * documented cases where that resolves without fetching anything. Against
     * `Harness` the reload therefore always reports a failure and no panel ever
     * opens, so a test written on it would assert the absence of a panel it
     * could never have produced.
     */
    function LiveSummary({ initial }: { initial: Report }) {
      const { data } = useGetReport(initial.id, {
        query: {
          queryKey: getGetReportQueryKey(initial.id),
          initialData: initial,
        },
      });
      return <SummaryEditor report={data ?? initial} />;
    }

    it("sends the revision the draft was typed against, not the one it came back to", async () => {
      const user = userEvent.setup();
      const fetchStub = stubFetch(() => jsonResponse(baseReport));
      await stashADraft(user);

      // The report moved while the PM was away. Session storage survives a
      // reload and a sign-in redirect, so this window is minutes to hours, not
      // milliseconds.
      const moved: Report = {
        ...baseReport,
        summary: "Their rewrite.",
        revision: 9,
      };
      renderInPage(
        <Harness
          initial={moved}
          render={(report) => <SummaryEditor report={report} />}
        />,
      );

      await user.click(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      );
      expect(screen.getByRole("textbox")).toHaveValue(
        "Typed before they edited.",
      );
      await user.click(screen.getByRole("button", { name: /save summary/i }));

      const patch = fetchStub.calls.find((c) => c.method === "PATCH");
      expect(patch).toBeDefined();
      // 2, from when the words were typed. Sending 9 is what shipped, and 9 is
      // the value the server cannot refuse: the PATCH would be accepted and
      // "Their rewrite." would be gone with nothing shown to anybody.
      expect(body(patch!)).toMatchObject({ expected_revision: 2 });
    });

    it("restores the KEY it was typed against, so the reload can still see their edit", async () => {
      // The other half of the pair, and the half nothing measured. Mutation
      // showed that pairing the STASHED revision with the LIVE section key left
      // the whole suite green, and that combination is a silent overwrite in
      // new clothes: the reload compares the live key against itself, reports
      // this section unchanged, hides the panel that would have shown the
      // colleague's text, and the re-anchored retry then goes over it.
      //
      // The only observable that reads the key half is the panel, so this test
      // has to reach it rather than assert a number.
      const user = userEvent.setup();
      const moved: Report = {
        ...baseReport,
        summary: "Their rewrite.",
        revision: 9,
      };
      stubFetch((_url, init) =>
        (init?.method ?? "GET").toUpperCase() === "PATCH"
          ? jsonResponse({ error: "conflict" }, { status: 409 })
          : jsonResponse(moved),
      );
      await stashADraft(user);

      renderInPage(<LiveSummary initial={moved} />);
      await user.click(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      );
      await user.click(screen.getByRole("button", { name: /save summary/i }));
      await screen.findByRole("alert");
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );

      // Their text, named as theirs, because there IS a stored anchor here and
      // it genuinely does not match. With a live key frozen at open this says
      // the section did not change and this assertion fails.
      expect(await screen.findByText("Their version")).toBeInTheDocument();
      expect(
        screen.queryByText(/this section did not change/i),
      ).not.toBeInTheDocument();
    });

    it("does not call the stored text theirs when nothing anchored the draft", async () => {
      // The unknown-anchor path. UNKNOWN_ANCHOR's key is the empty string and
      // no section key can equal it, so the comparison cannot run and comes
      // back "changed" unconditionally. Heading the stored text "Their version"
      // there asserts a colleague edited it when nothing recorded whether
      // anybody did, and the plausible next move is to cancel and lose the very
      // draft the stash exists to protect. This file has already paid once for
      // a banner that named somebody for the PM's own action.
      const user = userEvent.setup();
      stubFetch((_url, init) =>
        (init?.method ?? "GET").toUpperCase() === "PATCH"
          ? jsonResponse({ error: "conflict" }, { status: 409 })
          : jsonResponse({ ...baseReport, revision: 9 }),
      );
      window.sessionStorage.setItem(
        draftKey(TEST_USER.id, baseReport.id, "summary"),
        JSON.stringify("Words from before the deploy."),
      );

      renderInPage(<LiveSummary initial={{ ...baseReport, revision: 9 }} />);
      await user.click(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      );
      await user.click(screen.getByRole("button", { name: /save summary/i }));
      await screen.findByRole("alert");
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );

      // The stored text IS shown, because the PM has to be able to compare.
      expect(await screen.findByText("The saved version")).toBeInTheDocument();
      // But it is not attributed to anybody, and nothing offers to "take
      // theirs" on the strength of a missing record.
      expect(screen.queryByText("Their version")).not.toBeInTheDocument();
      expect(screen.queryByText(/take theirs/i)).not.toBeInTheDocument();
    });

    it("still saves normally when the report did not move", async () => {
      // Proven separately, because a fix that simply refused every restored
      // draft would satisfy the test above and break the feature: a PM who was
      // signed out mid-sentence would come back to a draft that can never be
      // saved.
      const user = userEvent.setup();
      const fetchStub = stubFetch(() => jsonResponse(baseReport));
      await stashADraft(user, "Nobody else touched this.");

      renderInPage(
        <Harness
          initial={baseReport}
          render={(report) => <SummaryEditor report={report} />}
        />,
      );
      await user.click(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      );
      await user.click(screen.getByRole("button", { name: /save summary/i }));

      const patch = fetchStub.calls.find((c) => c.method === "PATCH");
      expect(patch).toBeDefined();
      expect(body(patch!)).toMatchObject({
        summary: "Nobody else touched this.",
        ...REV,
      });
    });

    it("does not save blind on a stash written before this existed", async () => {
      // The migration case. A tab open across a deploy carries a bare draft
      // with no pair in it, and the two obvious answers are both wrong:
      // restoring it blind is the bug, and discarding it throws away the
      // paragraph the stash exists to protect. It restores the words anchored
      // to a revision the server cannot accept, so the PM sees the conflict
      // panel once and carries on.
      const user = userEvent.setup();
      // The server, not a fixed answer. What matters is not the number the
      // client sends but what the API DOES with it, and the first version of
      // this fix got that exactly wrong: it sent 0, which the generated schema
      // rejects as a malformed body long before any revision is compared, so
      // the PM got the generic failure with no reload button and no way out. A
      // test asserting the sent value agreed with that happily.
      const fetchStub = stubFetch((_url, init) => {
        if ((init?.method ?? "GET").toUpperCase() !== "PATCH") {
          return jsonResponse({ ...baseReport, revision: 9 });
        }
        const sent = JSON.parse(String(init?.body ?? "{}")) as {
          expected_revision?: unknown;
        };
        // The SCHEMA runs before any revision is compared, and it is where the
        // first version of this fix died: expected_revision has `minimum: 1` in
        // openapi.yaml, so a 0 comes back 400 rather than 409. Modelled here
        // rather than assumed, because the difference is the whole test.
        const revision = sent.expected_revision;
        if (
          typeof revision !== "number" ||
          !Number.isInteger(revision) ||
          revision < 1
        ) {
          return jsonResponse(
            { error: "Invalid request body" },
            { status: 400 },
          );
        }
        return sent.expected_revision === 9
          ? jsonResponse({ ...baseReport, revision: 10 })
          : jsonResponse({ error: "conflict" }, { status: 409 });
      });
      // Written the way a build BEFORE ANCHORS wrote it: the words with no
      // record of what they were typed against. Still this person's key: the
      // owner segment and the anchor arrived on different cards, and a key with
      // no owner is a different fixture, covered in draft-stash.test.ts.
      window.sessionStorage.setItem(
        draftKey(TEST_USER.id, baseReport.id, "summary"),
        JSON.stringify("Words from before the deploy."),
      );

      renderInPage(
        <Harness
          initial={{ ...baseReport, revision: 9 }}
          render={(report) => <SummaryEditor report={report} />}
        />,
      );
      await user.click(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      );
      // The words survived, which is the half that must not regress.
      expect(screen.getByRole("textbox")).toHaveValue(
        "Words from before the deploy.",
      );

      await user.click(screen.getByRole("button", { name: /save summary/i }));

      // REFUSED, not accepted: nothing recorded what these words answered, so
      // the server must not be able to take them.
      const patch = fetchStub.calls.find((c) => c.method === "PATCH");
      expect(patch).toBeDefined();
      expect(body(patch!)).not.toMatchObject({ expected_revision: 9 });

      // And refused in the way that leaves an EXIT. This is the assertion the
      // first version was missing: a 400 renders a message with no reload
      // button, so the draft would be stuck for ever.
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /this report changed while you had this open/i,
      );
      expect(
        screen.getByRole("button", { name: /load the latest version/i }),
      ).toBeInTheDocument();
    });
  });

  it("every editor anchors a restored draft to the STASH, as a source rule", () => {
    // The component tests above drive SummaryEditor. The diff changes the open
    // handler of all four editors, and mutation showed the other three could be
    // reverted to `baseline.capture(baseline.live)` with the entire suite green,
    // which is card 86bbfv5a8's defect fully restored for action items, report
    // details and every finding edit.
    //
    // A scan rather than four more component tests, for the same reason the
    // `expected_revision` scan exists in report-editing.test.ts: the type system
    // cannot help here. `capture` takes an OpenedAt and `baseline.live` IS one,
    // so the wrong spelling compiles everywhere.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.join(here, "report-editors.tsx"), "utf8");
    // Comments stripped, because this one explains the hazard by naming the
    // forbidden spelling and would otherwise count itself.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    const captures = [...code.matchAll(/baseline\.capture\(([^)]*)\)/g)].map(
      (m) => m[1].trim(),
    );
    // Not dead, and the exact population: one per editor. A lower bound alone
    // passes whether or not the stripping worked, and a scan that matches
    // nothing passes for the wrong reason.
    expect(captures.length).toBeGreaterThanOrEqual(4);
    expect(captures).toHaveLength(4);
    expect(captures.every((arg) => arg === "restored.openedAt")).toBe(true);

    // And the fallback is threaded through restore() rather than passed to
    // capture directly, which is the other way to reinstate the bug.
    const restores = [...code.matchAll(/stash\.restore\(/g)];
    expect(restores).toHaveLength(5); // four editors plus the add form
    expect(code).not.toMatch(/baseline\.capture\(baseline\.live\)/);
  });

  it("leaves the action items editor a way out after a save with a trailing blank row", async () => {
    // The state with NO EXIT, and the reason this editor is called out by name.
    // A trailing blank row counts as a change for the badge but is dropped
    // before the save, so with the stash surviving the save the editor reopens
    // holding a draft that Save then refuses with "no changes to save". There is
    // no conflict, so no refusal panel and no reload button appear, and
    // refreshing does not help because session storage survives a refresh. The
    // only way out was Discard, which throws the text away.
    const user = userEvent.setup();
    const saved: Report = {
      ...baseReport,
      action_items_for_gc: ["Cure the slab", "Chase the electrician"],
      revision: 3,
    };
    let done = false;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        done = true;
        return jsonResponse(saved);
      }
      return jsonResponse(done ? saved : baseReport);
    });

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <ActionItemsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    await user.click(screen.getByRole("button", { name: /add action item/i }));
    const boxes = screen.getAllByRole("textbox");
    await user.type(boxes[boxes.length - 1], "Chase the electrician");
    // The trailing blank the save will drop.
    await user.click(screen.getByRole("button", { name: /add action item/i }));
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /edit the action items/i }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    // Reopening lands on what the server has, and Save is in its ordinary
    // nothing-to-do state rather than refusing a draft the PM cannot clear.
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    const reopened = screen.getAllByRole("textbox");
    expect(reopened.map((box) => (box as HTMLInputElement).value)).toEqual([
      "Cure the slab",
      "Chase the electrician",
    ]);
    expect(
      screen.getByRole("button", { name: /save action items/i }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("every stash on the page is emptied by a save that landed, as a source rule", () => {
    // The four component tests above cover the four editors that exist today,
    // and mutation shows each of them dies on its own. What no component test
    // can cover is the FIFTH editor somebody adds next year: nothing in the type
    // system pairs a stash with a success handler, so the convention would hold
    // by memory alone, and this file's own comment about `useReportEdit.reload`
    // is there because failure by omission already happened once here.
    //
    // The population, not a lower bound: a scan that matches nothing passes for
    // the wrong reason.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.join(here, "report-editors.tsx"), "utf8");
    // Comments stripped, because the ones this rule exists for name both
    // spellings and would count themselves.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    // One per editor, plus the add form. Anchored on the assignment so the
    // function's own declaration is not counted as a sixth call site.
    expect([...code.matchAll(/= useDraftStash\(/g)]).toHaveLength(5);

    // Every forget: four cancels, one discard, four section saves and the add
    // form's own success. A stash created without a paired success clear moves
    // this number without moving the one above it.
    const forgets = [...code.matchAll(/stash\.forget\(\)/g)];
    expect(forgets).toHaveLength(10);

    // And each of the five surfaces reaches one from inside a success handler
    // rather than only from a cancel. `onSaved` is the callback the three
    // section editors hand to useReportEdit; `onSuccess` is the finding editor's
    // and the add form's.
    //
    // MATCHED BY BRACE BALANCE, not by a character budget. The first version
    // allowed 600 characters between the handler and the forget, and measured
    // against the real file the finding editor's arm had about 200 to spare: a
    // few lines added inside that handler drops the match, and the failure reads
    // as "this editor stopped clearing the stash" when the pairing never
    // changed. Raising the budget to clear that red is worse, because the two
    // nearest non-matching handlers sit thousands of characters from a forget,
    // so a generous window lets one editor's forget satisfy another's handler.
    const bodyAfter = (openerEnd: number): string => {
      let depth = 1;
      let i = openerEnd;
      while (i < code.length && depth > 0) {
        if (code[i] === "{") depth += 1;
        else if (code[i] === "}") depth -= 1;
        i += 1;
      }
      return code.slice(openerEnd, i);
    };
    const clearsInside = (opener: RegExp): number =>
      [...code.matchAll(opener)].filter((m) =>
        bodyAfter((m.index ?? 0) + m[0].length).includes("stash.forget()"),
      ).length;

    // `async` is optional in the pattern because every success handler on this
    // page became one when the own-write announcement landed: they await the
    // cache commit before collapsing the editor. A matcher pinned to the
    // synchronous spelling reported ZERO here, which reads as "no editor clears
    // its stash any more" for a pairing that never changed. Spelling, not rule.
    const onSuccessOpener = /onSuccess: (?:async )?\([^)]*\) => \{/g;
    expect(clearsInside(/useReportEdit\(report\.id, \(\) => \{/g)).toBe(3);
    expect(clearsInside(onSuccessOpener)).toBe(2);
    // The scan is only worth anything if it can also SEE handlers that do not
    // clear. A matcher that found nothing at all would satisfy the two counts
    // above the moment they were both zero.
    const allOnSuccess = [...code.matchAll(onSuccessOpener)];
    expect(allOnSuccess.length).toBeGreaterThan(2);
  });

  it("keeps nothing once the draft matches what is stored again", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    const first = renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.type(screen.getByRole("textbox"), " extra");
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), baseReport.summary);
    first.unmount();

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    // A stash that outlives the edit would resurrect old text weeks later.
    expect(screen.queryByText(/unsaved changes/i)).not.toBeInTheDocument();
  });

  it("forgets the draft when the PM discards it", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    const first = renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.type(screen.getByRole("textbox"), " and gone");
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    await user.click(screen.getByRole("button", { name: /discard changes/i }));
    first.unmount();

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    // Discarding has to mean it, or the text the PM deliberately threw away
    // comes back the next time they open the section.
    expect(screen.queryByText(/unsaved changes/i)).not.toBeInTheDocument();
  });
});

describe("when somebody else edited first", () => {
  it("says what happened and offers their version, keeping the draft", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse({ error: "conflict" }, { status: 409 }));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    // Different words from a 500: the request was fine, the report moved.
    // Telling a PM to "try again" here would just overwrite the other person.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      /this report changed while you had this open/i,
    );
    expect(alert).not.toHaveTextContent(/try again/i);
    expect(
      screen.getByRole("button", { name: /load the latest version/i }),
    ).toBeInTheDocument();
    // And their own work is untouched.
    expect(screen.getByRole("textbox")).toHaveValue("My version.");
  });

  it("SHOWS their text when asked, rather than only fetching it", async () => {
    // The assertion above stops at "the button is on screen", and that is
    // exactly how the defect survived: the handler refetched the report and the
    // only thing that changed on screen was the revision line at the top of the
    // page, which on a 390px phone is scrolled far off the top while the editor
    // is open. Live QA in a real browser found a PM tapping a button that
    // appeared to do nothing at all. What has to be true is that their words
    // reach the PM's eyes, so that is what this asserts.
    const user = userEvent.setup();
    const theirs: Report = {
      ...baseReport,
      summary: "Marcus corrected this from the office.",
      revision: 3,
      updated_by_name: "Marcus Vega",
    };
    // A live query rather than the shared Harness: `enabled: false` there means
    // the query never fetches, and a refetch against a disabled query is a no-op,
    // so the test would prove nothing about the reload.
    function LiveHarness() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          queryKey: getGetReportQueryKey(baseReport.id),
          initialData: baseReport,
        },
      });
      return <SummaryEditor report={data ?? baseReport} />;
    }

    // The other person's edit arrives AFTER the PM starts typing, which is the
    // sequence the test name describes and the only one where their version is
    // something to reveal.
    //
    // Answering every GET with `theirs` instead, as this stub used to, lands it
    // on the mount refetch before the PM has touched anything: the editor then
    // opens on their text, the PM is editing on top of it, and there is no
    // difference left for the button to show. That fixture passed only because
    // nothing compared anything.
    let conflicted = false;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        conflicted = true;
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      return jsonResponse(conflicted ? theirs : baseReport);
    });

    renderInPage(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    // Their version must not be on screen BEFORE the PM asks for it: seeing it
    // is a decision, not an ambush. Asserted on the panel rather than on their
    // words, because their words have not been fetched yet either way, so a
    // queryByText here would pass whether or not the reveal is gated. Exact
    // match, so the "Load the latest version" BUTTON does not satisfy it.
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );

    expect(
      await screen.findByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    // And the whole reason the reload exists: the PM's own draft is still theirs
    // to keep. Showing their text must not be a euphemism for replacing it.
    expect(screen.getByRole("textbox")).toHaveValue("My version.");
  });

  it("waits for their version to arrive before claiming to show it", async () => {
    // Without this, revealing the panel the instant the button is tapped passes
    // every assertion above: the refetch lands a moment later and the text is
    // there by the time findByText looks. What the PM would actually see on a
    // jobsite connection is their OWN stored text sitting under a heading that
    // says "Their version", for as long as the request takes.
    const user = userEvent.setup();
    const theirs: Report = {
      ...baseReport,
      summary: "Marcus corrected this from the office.",
      revision: 3,
    };

    let releaseReload: (() => void) | null = null;
    let getCount = 0;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      getCount += 1;
      // The first GET is the query mounting; only the RELOAD is held open.
      if (getCount === 1) return jsonResponse(baseReport);
      return new Promise<Response>((resolve) => {
        releaseReload = () => resolve(jsonResponse(theirs));
      });
    });

    function LiveHarness() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          queryKey: getGetReportQueryKey(baseReport.id),
          initialData: baseReport,
        },
      });
      return <SummaryEditor report={data ?? baseReport} />;
    }
    renderInPage(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );

    // Mid-flight: the request is out and the PM is told so, and NOTHING is
    // presented as the other person's version yet.
    const inFlight = await screen.findByRole("button", { name: /loading/i });
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();

    // A second press while it is in flight sends nothing. The handler's own
    // re-entrancy check is the only thing stopping it: this button is
    // aria-disabled rather than disabled, precisely so it can keep focus, and
    // that is exactly what lets a keyboard Enter through. Deleting the check
    // left every other test in this file green.
    const before = getCount;
    inFlight.focus();
    await user.keyboard("{Enter}");
    expect(getCount).toBe(before);

    await waitFor(() => expect(releaseReload).not.toBeNull());
    releaseReload!();

    expect(
      await screen.findByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Their version")).toBeInTheDocument();

    // Revealing the panel destroys the button the tap landed on. Without
    // somewhere for focus to go it falls back to <body>, which drops a keyboard
    // or screen reader user at the top of the document with the conflict they
    // were reading now somewhere below them.
    expect(document.activeElement).toBe(
      screen.getByRole("group", { name: "Their version" }),
    );
  });

  it("does not present the PM's own text as somebody else's when the reload fails", async () => {
    // The likely case on a jobsite, because the save that produced the conflict
    // just failed over the same connection. `refetchQueries` RESOLVES when the
    // refetch errors, so a handler that treats resolution as success opens the
    // panel over unchanged cached data: the PM is shown their own stored text
    // under the heading "Their version", told "yours is still in the field
    // below", and the plausible reading is that the other person changed
    // nothing. Cancel from there throws away their own edit.
    const user = userEvent.setup();
    let getCount = 0;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      getCount += 1;
      // The first GET is the query mounting. Only the RELOAD fails.
      if (getCount === 1) return jsonResponse(baseReport);
      return jsonResponse({ error: "unavailable" }, { status: 503 });
    });

    function LiveHarness() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          queryKey: getGetReportQueryKey(baseReport.id),
          initialData: baseReport,
        },
      });
      return <SummaryEditor report={data ?? baseReport} />;
    }
    renderInPage(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    const reload = screen.getByRole("button", {
      name: /load the latest version/i,
    });
    await user.click(reload);

    // Said out loud, so the PM knows the request did not land, and it names a
    // cause the PM can act on. A 503 is not a signal problem: this file has
    // already paid once for telling somebody on a perfectly good connection to
    // go and fix their signal.
    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/try again in a moment/i)).toBeInTheDocument();
    expect(screen.queryByText(/check your signal/i)).not.toBeInTheDocument();

    // The heart of it. Nothing is labelled as the other person's text, and the
    // stored summary is not sitting under that heading.
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "Their version" }),
    ).not.toBeInTheDocument();

    // Their draft is untouched and they can try again from the same control,
    // which still holds focus: the button is aria-disabled rather than
    // disabled, so a failed reload does not strand a keyboard or screen reader
    // user at the top of the document.
    expect(screen.getByRole("textbox")).toHaveValue("My version.");
    expect(document.activeElement).toBe(reload);
    expect(reload).toHaveAttribute("aria-disabled", "false");

    // And the reason travels with the control. The live region announces it
    // once; a screen reader user who tabs back afterwards would otherwise get
    // "Load the latest version, button" with no trace of the failure.
    expect(reload).toHaveAccessibleDescription(
      /could not load the latest version/i,
    );
  });

  it("treats a reload the phone never sent as a failure", async () => {
    // The likelier field case than an HTTP error, and it defeats throwOnError
    // completely. React Query's default network mode PAUSES a query when the
    // browser reports itself offline: the query function is never called, no
    // request is made, nothing errors, and refetchQueries resolves anyway. So
    // "it did not reject" is not evidence that anything arrived, and treating
    // it as success reopens the whole defect on a phone that has lost signal
    // between the failed save and the tap.
    const user = userEvent.setup();
    let sawReloadRequest = false;
    let getCount = 0;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      getCount += 1;
      if (getCount === 1) return jsonResponse(baseReport);
      sawReloadRequest = true;
      return jsonResponse({
        ...baseReport,
        summary: "Marcus corrected this from the office.",
      });
    });

    function LiveHarness() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          queryKey: getGetReportQueryKey(baseReport.id),
          initialData: baseReport,
        },
      });
      return <SummaryEditor report={data ?? baseReport} />;
    }
    const { queryClient } = renderInPage(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    // Signal goes after the conflict, which is the ordering that makes this
    // reachable: the save had to reach the server to be refused.
    onlineManager.setOnline(false);
    try {
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );

      expect(
        await screen.findByText(/could not load the latest version/i),
      ).toBeInTheDocument();
      // Named cause. Only this branch is about signal; a server that answered
      // badly gets different words, asserted in the test above.
      expect(screen.getByText(/check your signal/i)).toBeInTheDocument();
      expect(screen.queryByText("Their version")).not.toBeInTheDocument();
      // No request left the phone, so there was never anything to show.
      expect(sawReloadRequest).toBe(false);
      expect(screen.getByRole("textbox")).toHaveValue("My version.");

      // The fetch is ABANDONED, not parked. React Query leaves a paused query
      // waiting for signal, and under throwOnError it has already discarded the
      // promise that fetch resolves, so the request would go out later with
      // nobody holding it: a failure becomes an unhandled rejection the UI has
      // already reported, and a success writes the other person's report into
      // the cache under a message saying the reload did not land.
      expect(
        queryClient.getQueryState(getGetReportQueryKey(baseReport.id))
          ?.fetchStatus,
      ).toBe("idle");
    } finally {
      onlineManager.setOnline(true);
    }

    // NOT asserted here, deliberately: that no request goes out after the
    // reconnect. `refetchOnReconnect` is on by default, so the query refetches
    // itself the moment signal returns, and asserting silence would be
    // asserting against the app working. What `cancelQueries` prevents on the
    // failure path is the ORPHANED promise refetchQueries discards under
    // throwOnError, whose rejection nothing can catch and which this suite has
    // no honest way to observe. It is kept for that reason and stated as such
    // rather than credited to a test.
    //
    // The positive control instead, which is also the recovery path: the same
    // stub branch that stayed silent above answers when the PM asks again. A
    // negative assertion needs a live recorder, and this is it.
    //
    // Let the reconnect refetch land FIRST and then count across the tap. That
    // refetch hits the same stub branch, so `sawReloadRequest` would flip to
    // true on its own and the assertions below would pass whether or not the
    // tap sent anything: the control would be measuring the reconnect.
    await waitFor(() => expect(sawReloadRequest).toBe(true));
    const beforeRetry = getCount;

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    expect(
      await screen.findByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    expect(getCount).toBeGreaterThan(beforeRetry);
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();
  });

  it("refuses to open the panel when the query cannot be refetched at all", async () => {
    // The third door, and the one that shows why this guard is written as
    // "prove the arrival" rather than "list the failures". `refetchQueries`
    // filters out a disabled query BEFORE anything is fetched, so it resolves
    // having done nothing, with a fetch status of idle and no error. Every
    // check phrased as "was it paused" or "did it throw" reads that as success
    // and opens the panel over the PM's own unchanged text.
    //
    // Reached through this file's shared Harness, which is `enabled: false` and
    // is what most tests here render. That is the realistic way somebody
    // reintroduces this: the flow is unreachable from the shipped page today,
    // but a future conflict test written against the default harness would go
    // green while describing the defect.
    const user = userEvent.setup();
    let sawReloadRequest = false;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      sawReloadRequest = true;
      return jsonResponse({
        ...baseReport,
        summary: "Marcus corrected this from the office.",
      });
    });

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );

    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();
    // Nothing was fetched, which is the premise: a disabled query is skipped
    // rather than refused, so there is no error anywhere to notice.
    expect(sawReloadRequest).toBe(false);
    expect(screen.getByRole("textbox")).toHaveValue("My version.");
  });

  it("shows their version when a retry after a failed reload succeeds", async () => {
    // The other half. A message that never clears is its own trap: the PM
    // reads "could not load" beside the text that did load and cannot tell
    // which run it belongs to.
    const user = userEvent.setup();
    const theirs: Report = {
      ...baseReport,
      summary: "Marcus corrected this from the office.",
      revision: 3,
    };
    let getCount = 0;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      getCount += 1;
      if (getCount === 1) return jsonResponse(baseReport);
      if (getCount === 2) {
        return jsonResponse({ error: "unavailable" }, { status: 503 });
      }
      return jsonResponse(theirs);
    });

    function LiveHarness() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          queryKey: getGetReportQueryKey(baseReport.id),
          initialData: baseReport,
        },
      });
      return <SummaryEditor report={data ?? baseReport} />;
    }
    renderInPage(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await screen.findByText(/could not load the latest version/i);

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );

    expect(
      await screen.findByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Their version")).toBeInTheDocument();
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();
  });

  it("clears a stale reload failure when the PM saves again", async () => {
    // The reachable flow, and it took a mutation run to find that the obvious
    // one is not. Saving again after a conflict does NOT unmount this editor,
    // it just moves the mutation back to pending, so a failure flag left set
    // sits there through the retry and reappears with the next conflict banner
    // describing a reload that failed before the PM pressed Save.
    //
    // The first version of this test closed the editor between the two
    // conflicts, which unmounts the component and resets the state by
    // construction. It passed with the reset deleted, and proved nothing.
    const user = userEvent.setup();
    let getCount = 0;
    let patchCount = 0;
    let releaseSecondSave: (() => void) | null = null;
    stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        patchCount += 1;
        if (patchCount === 1) {
          return jsonResponse({ error: "conflict" }, { status: 409 });
        }
        // The retry is HELD OPEN. An immediately resolved stub settles before
        // React flushes a pending render, so the moment being asserted here,
        // the save in flight, never reaches the DOM at all and the assertion
        // measures the wrong thing. A save over a jobsite connection is not
        // instant either.
        return new Promise<Response>((resolve) => {
          releaseSecondSave = () =>
            resolve(jsonResponse({ error: "conflict" }, { status: 409 }));
        });
      }
      getCount += 1;
      if (getCount === 1) return jsonResponse(baseReport);
      return jsonResponse({ error: "unavailable" }, { status: 503 });
    });

    function LiveHarness() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          queryKey: getGetReportQueryKey(baseReport.id),
          initialData: baseReport,
        },
      });
      return <SummaryEditor report={data ?? baseReport} />;
    }
    renderInPage(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await screen.findByText(/could not load the latest version/i);

    // Save again. This waitFor is a SYNCHRONISATION POINT, not coverage: the
    // whole conflict banner unmounts while the save is pending, so the text
    // cannot be present whatever the failure state holds. It passes with the
    // reset deleted. The assertion that carries this test is the one after the
    // banner comes back.
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await waitFor(() =>
      expect(
        screen.queryByText(/could not load the latest version/i),
      ).not.toBeInTheDocument(),
    );

    // It conflicts again, so the banner comes back. It must come back
    // describing this attempt, with the control offered fresh.
    await waitFor(() => expect(releaseSecondSave).not.toBeNull());
    releaseSecondSave!();
    await screen.findByRole("alert");
    expect(
      await screen.findByRole("button", { name: /load the latest version/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();
  });

  it("carries a concurrency token on every patch", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "Corrected.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    // 2, the fixture's revision. Sending anything else, or nothing, would make
    // the server's guard either useless or permanently wrong.
    //
    // This used to be named for the revision the draft was OPENED against, and
    // it could never have measured that: the harness holds the query frozen, so
    // the report cannot move between opening and saving, and the assertion
    // passes whether the patch reads an open-time revision or the live one. The
    // name here says only what the test checks.
    //
    // The patch DOES now read the open-time revision, and that hole is closed
    // rather than open. What proves it is the block below, which needs a live
    // query to move the report underneath the editor. Do not read this
    // assertion as covering it.
    expect(body(patch)).toMatchObject({ expected_revision: 2 });
  });
});

/**
 * The conflict token is the report's revision and all four editors share it, so
 * the LIKELY conflict is "they edited a different section", not "we both edited
 * this one". When that happens the reload lands, and the panel used to open
 * over text that had not changed: the PM read their own words under "Their
 * version", and the plausible next move is Cancel, which throws away their own
 * edit.
 *
 * Every editor gets its own four cases rather than trusting the shared
 * component, because what is shared is the plumbing and what can be wrong is
 * four hand-written key functions. Measured before these existed: forcing the
 * comparison to "unchanged" on the summary path killed four tests, and the same
 * mutation on the other three paths killed nothing at all.
 *
 * The dangerous direction is a comparison that ALWAYS says unchanged. It hides
 * the panel for a section that really did change, which is worse than the bug
 * being fixed, and it is what two one-line shortcuts produce: keying on
 * `revision`, or on the whole report. Both leave the suite green. So each
 * editor gets the negative case AND the positive one, and the battery mutates
 * in both directions.
 */
describe("whether their edit was in THIS section", () => {
  const theirName = "Marcus Vega";

  /**
   * A live query rather than the shared Harness, for the reason the block above
   * gives: `enabled: false` there means a refetch is a no-op, so a reload test
   * against it would measure nothing.
   */
  function LiveHarness({
    render,
  }: {
    render: (report: Report) => React.ReactNode;
  }) {
    const { data } = useGetReport(baseReport.id, {
      query: {
        queryKey: getGetReportQueryKey(baseReport.id),
        initialData: baseReport,
      },
    });
    return <>{render(data ?? baseReport)}</>;
  }

  /**
   * Serve `baseReport` until the PM's save is refused, then serve `after`.
   *
   * The ordering is the whole point. Answering every GET with the new report
   * lands it on the mount refetch, so the editor opens on the other person's
   * text and there is no difference left to detect.
   */
  function serveUntilConflict(after: Report) {
    let conflicted = false;
    return stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        conflicted = true;
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      return jsonResponse(conflicted ? after : baseReport);
    });
  }

  /** The other person edited a section this editor does not own. */
  const elsewhere: Report = {
    ...baseReport,
    project_name: "Perry's - Katy (renamed)",
    created_by_name: "Somebody Else",
    revision: 3,
    updated_by_name: theirName,
  };

  const editors = [
    {
      name: "SummaryEditor",
      render: (report: Report) => <SummaryEditor report={report} />,
      open: /edit the executive summary/i,
      save: /save summary/i,
      type: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "My version.");
      },
      // Only THIS editor's own field moves.
      changedHere: (): Report => ({
        ...elsewhere,
        summary: "Marcus corrected the summary from the office.",
      }),
      theirText: /marcus corrected the summary from the office/i,
      typedText: "My version.",
      // What the field shows when the stash is EMPTY: the value the save came
      // back with. Distinct from `typedText`, which is what it shows when the
      // stash outlived the save.
      reopenShows: "Marcus corrected the summary from the office.",
      field: () => screen.getByRole("textbox") as HTMLTextAreaElement,
    },
    {
      name: "ActionItemsEditor",
      render: (report: Report) => <ActionItemsEditor report={report} />,
      open: /edit the action items/i,
      save: /save action items/i,
      type: async (user: ReturnType<typeof userEvent.setup>) => {
        const boxes = screen.getAllByRole("textbox");
        await user.clear(boxes[0]);
        await user.type(boxes[0], "My action item.");
      },
      changedHere: (): Report => ({
        ...elsewhere,
        action_items_for_gc: ["Marcus rewrote the action item."],
      }),
      theirText: /marcus rewrote the action item/i,
      typedText: "My action item.",
      reopenShows: "Marcus rewrote the action item.",
      field: () => screen.getAllByRole("textbox")[0] as HTMLInputElement,
    },
    {
      name: "ReportDetailsEditor",
      render: (report: Report) => <ReportDetailsEditor report={report} />,
      open: /edit the overall status and date/i,
      save: /save details/i,
      type: async (user: ReturnType<typeof userEvent.setup>) => {
        const date = screen.getByLabelText(/walkthrough date/i);
        await user.clear(date);
        await user.type(date, "My date.");
      },
      changedHere: (): Report => ({
        ...elsewhere,
        walkthrough_date: "Marcus set a different date.",
      }),
      theirText: /marcus set a different date/i,
      typedText: "My date.",
      reopenShows: "Marcus set a different date.",
      field: () =>
        screen.getByLabelText(/walkthrough date/i) as HTMLInputElement,
    },
    {
      name: "FindingEditor",
      render: (report: Report) => (
        <FindingEditor report={report} finding={report.findings[0]}>
          <p>{report.findings[0].description}</p>
        </FindingEditor>
      ),
      open: /edit finding/i,
      save: /save finding/i,
      type: async (user: ReturnType<typeof userEvent.setup>) => {
        const title = screen.getByLabelText(/^title$/i);
        await user.clear(title);
        await user.type(title, "My title.");
      },
      // `location`, deliberately. It is one of the five fields the finding
      // PATCH can write and one of the two the panel did not used to show, so
      // a key copied from that markup reports "unchanged" here. That is the
      // case where this card's own message would talk a PM into overwriting
      // somebody else's edit.
      changedHere: (): Report => ({
        ...elsewhere,
        findings: [
          { ...baseFinding, location: "Marcus moved it to the west bay." },
        ],
      }),
      theirText: /marcus moved it to the west bay/i,
      typedText: "My title.",
      // This editor's own save writes the title; `changedHere` moves the
      // LOCATION, so an emptied stash reopens on the stored title.
      reopenShows: "Slab edge undercut",
      field: () => screen.getByLabelText(/^title$/i) as HTMLInputElement,
    },
  ];

  /**
   * A save that LANDED must empty the stash, and a save that FAILED must not.
   *
   * Both directions, per editor, and the per-editor part is not padding. Three
   * of these save through one shared hook and the fourth through its own, so a
   * fix applied to the shared one leaves the finding editor reproducing the bug
   * with the suite green. Measured: clearing the stash in only three of the four
   * places passes every test that existed before this block.
   *
   * The discriminator is what the editor REOPENS on, not the badge. A version
   * that dropped `clearDraft` and kept `setStashed(false)` removes the badge and
   * leaves the words, so a badge-only assertion calls that a pass and the PM
   * still gets their pre-save draft back over the value the server holds.
   */
  for (const editor of editors) {
    describe(`${editor.name}: what a save does to the stash`, () => {
      const saveSucceedsAs = (after: Report) => {
        let saved = false;
        return stubFetch((_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
            saved = true;
            return jsonResponse(after);
          }
          return jsonResponse(saved ? after : baseReport);
        });
      };

      it("empties the stash when the save landed", async () => {
        const user = userEvent.setup();
        const after = editor.changedHere();
        saveSucceedsAs(after);
        renderInPage(<LiveHarness render={editor.render} />);

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));

        // The editor closes on success, which is how we know the save landed.
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: editor.open }),
          ).toBeInTheDocument(),
        );
        expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

        // And the part the badge cannot prove.
        await user.click(screen.getByRole("button", { name: editor.open }));
        expect(editor.field().value).toBe(editor.reopenShows);
        expect(editor.field().value).not.toBe(editor.typedText);
      });

      it("KEEPS the stash when the save failed", async () => {
        // Proven separately and per editor, because this is the whole reason the
        // stash exists. A fix that cleared on every settled mutation rather than
        // on success satisfies the test above and throws away the paragraph of
        // somebody standing on a jobsite with no signal.
        const user = userEvent.setup();
        // 500, not 409: a conflict opens the comparison panel and this is about
        // the plain failure path.
        stubFetch((_url, init) =>
          (init?.method ?? "GET").toUpperCase() === "PATCH"
            ? jsonResponse({ error: "boom" }, { status: 500 })
            : jsonResponse(baseReport),
        );
        const first = renderInPage(<LiveHarness render={editor.render} />);

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");

        // UNMOUNT AND COME BACK, not Cancel. Cancel discards the draft on
        // purpose, so closing that way destroys the thing under test and the
        // assertion would fail against correct code. Unmounting is also the
        // honest reproduction: navigating away and the session expiring are the
        // two ways an editor really disappears with words still in it, and they
        // are what the module was written for.
        const returned = editor.field().value;
        expect(returned).toBe(editor.typedText);
        first.unmount();

        renderInPage(<LiveHarness render={editor.render} />);
        // Announced before anything is opened, so the draft is not a surprise.
        expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: editor.open }));
        expect(editor.field().value).toBe(editor.typedText);
      });
    });
  }

  it("lets two editors reload at once without failing each other", async () => {
    // Reachable because all four editors share ONE revision, so a single
    // foreign edit refuses every open editor's save at the same moment and the
    // PM can reasonably tap reload on two of them.
    //
    // What is asserted is the REQUEST COUNT, and that is deliberate. A review
    // predicted that query-core's default (cancel the in-flight refetch when a
    // second starts) would make both editors report a failure; driven with a
    // held-open GET, it does not. Both panels still open. The real difference
    // is two requests against one, on a metered connection that has just
    // failed a save, so the count is the only thing that separates the two
    // spellings and asserting the panels alone would prove nothing.
    const user = userEvent.setup();
    const after: Report = {
      ...baseReport,
      summary: "Marcus corrected the summary.",
      action_items_for_gc: ["Marcus rewrote the action item."],
      revision: 3,
    };
    let conflicted = false;
    const fetchStub = stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        conflicted = true;
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      return jsonResponse(conflicted ? after : baseReport);
    });
    renderInPage(
      <LiveHarness
        render={(report) => (
          <>
            <SummaryEditor report={report} />
            <ActionItemsEditor report={report} />
          </>
        )}
      />,
    );

    // One refused save is enough to put both editors in conflict, but each has
    // to be opened and dirtied first.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My summary.");
    await user.click(screen.getByRole("button", { name: /edit the action/i }));
    const boxes = screen.getAllByRole("textbox");
    await user.clear(boxes[boxes.length - 1]);
    await user.type(boxes[boxes.length - 1], "My action item.");

    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /load the latest version/i }),
      ).toHaveLength(2),
    );

    const buttons = screen.getAllByRole("button", {
      name: /load the latest version/i,
    });
    const getsBeforeTaps = fetchStub.calls.filter(
      (c) => c.method === "GET",
    ).length;
    // Both in flight before either resolves.
    buttons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    buttons[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await waitFor(() =>
      expect(screen.getAllByText("Their version")).toHaveLength(2),
    );
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();
    // One request served both taps.
    expect(
      fetchStub.calls.filter((c) => c.method === "GET").length - getsBeforeTaps,
    ).toBe(1);
  });

  /**
   * WHAT ACTUALLY MAKES A RELOAD REPORT A FAILURE IT DID NOT HAVE, and it is
   * not the test above.
   *
   * Two things cancel this key: the reload's own give-up, and
   * `useCommitOwnWrite`, which cancels before it seeds so an in-flight fetch
   * cannot land on top of the value it just wrote. The second is not scoped to
   * anything, so any successful save elsewhere on the page kills a reload in
   * flight. A cancelled refetch RESOLVES rather than rejects, so the waiting
   * editor sees its update count unmoved and used to conclude nothing arrived,
   * while the page's copy of the report was in fact fresher than at the tap.
   *
   * The sequence is ordinary on a jobsite: a PM correcting several sections,
   * one refused because another already moved the revision, taps reload, and
   * finishes the next section while the reload is still going out over LTE.
   */
  const saveActionItemsHere = async (
    user: ReturnType<typeof userEvent.setup>,
    text: string,
  ) => {
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    await user.click(screen.getByRole("button", { name: /add action item/i }));
    const boxes = screen.getAllByRole("textbox");
    await user.type(boxes[boxes.length - 1], text);
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /edit the action items/i }),
      ).toBeInTheDocument(),
    );
  };

  /**
   * Refuse every summary save, accept every other one.
   *
   * UNCONDITIONAL on purpose, and worth saying because a comment here used to
   * claim the first action-item save was what refused the summary. It is not:
   * any summary PATCH is refused at any revision. What that first save really
   * contributes is a cache advance and an own-write, which is what a test needs
   * when it wants the reload button and a moved revision without depending on
   * the server to model one.
   *
   * The accepted save answers with its OWN section changed and the summary
   * untouched, which is what such a save really does. An earlier version of
   * this helper let a test move the summary from an action-items save to make
   * the outcome easier to assert; that fixture was a lie, and the honest one
   * separates the outcomes better anyway. See the verdict assertions below.
   *
   * IT ECHOES WHAT WAS SENT rather than answering with a fixed list, and that
   * is load-bearing rather than realism for its own sake. With a constant, the
   * second accepted save in a test returns the FIRST one's content, so an
   * assertion that the page advanced onto the second write is already true
   * before that write happens and proves nothing. Caught by review after
   * exactly that assertion went in.
   */
  const refuseTheSummaryOnly = (
    onGet: (n: number) => Response | Promise<Response>,
  ) => {
    let patches = 0;
    let gets = 0;
    const counts = { gets: () => gets };
    stubFetch((_url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        patches += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          summary?: string;
          action_items_for_gc?: string[];
        };
        if (body.summary !== undefined) {
          return jsonResponse({ error: "conflict" }, { status: 409 });
        }
        return jsonResponse({
          ...baseReport,
          action_items_for_gc:
            body.action_items_for_gc ?? baseReport.action_items_for_gc,
          revision: 2 + patches,
        });
      }
      gets += 1;
      return onGet(gets);
    });
    return counts;
  };

  const bothEditors = (report: Report) => (
    <>
      <SummaryEditor report={report} />
      <ActionItemsEditor report={report} />
    </>
  );

  const openAndRefuseTheSummary = async (
    user: ReturnType<typeof userEvent.setup>,
  ) => {
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const box = screen.getAllByRole("textbox")[0];
    await user.clear(box);
    await user.type(box, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");
  };

  it("delivers the write that cancelled it, and reports nothing", async () => {
    // ONE test where there were two, and the merge is what makes it mean
    // something. The pair asserted an absence and a request count separately,
    // and a mutation battery walked through both: deleting the cache
    // subscription outright, so the reload can NEVER settle, left all of them
    // green. Two reasons, both worth keeping in mind when editing this file.
    //
    // `waitFor` runs its callback synchronously before it starts polling, so an
    // absence that is already true resolves in the first tick, at t=0. The
    // failure this forbids arrives at the deadline, 100ms later, so the
    // assertion was looking before the thing it forbids could exist.
    //
    // And the sibling's response used to carry the same summary as the report
    // already on screen, so a reload that resolved with the seed, with stale
    // data, or with nothing at all rendered identically. Nothing separated
    // "did not fail" from "delivered".
    //
    // So: a DISTINCT summary, a positive assertion that it reached the panel,
    // and the absence checked after the grace period has had time to fire.
    const user = userEvent.setup();
    let release!: (value: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : held,
    );

    renderInPage(<LiveHarness render={bothEditors} />);
    await saveActionItemsHere(user, "Chase the electrician");
    await openAndRefuseTheSummary(user);

    // The reload goes out and stays out.
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    // And now the next section saves, successfully, while it is in flight. This
    // is the cancel that is not scoped to its caller.
    await saveActionItemsHere(user, "Book the crane");

    // IT SETTLED, and this verdict is the proof. "This section did not change"
    // is written only on the SUCCESS path, where the arriving report is
    // compared against the frozen baseline; the failure path renders the
    // "could not load" message instead and no verdict at all. So this sentence
    // cannot appear unless the reload resolved with a report.
    //
    // It is also the TRUE verdict here, which is why it is the right assertion
    // rather than a weaker stand-in for "Their version": the write that
    // cancelled this reload was a save of the action items, so it did not touch
    // the summary, and a panel claiming otherwise would be the defect.
    expect(
      await screen.findByText("This section did not change"),
    ).toBeInTheDocument();
    // And the page really did advance onto the write that cancelled it, rather
    // than the reload resolving over the copy it already had. The SECOND save's
    // text, which is what makes this an assertion rather than a restatement:
    // the first save's text was already on screen before the reload was tapped,
    // and asserting that proved nothing.
    expect(screen.getByText(/book the crane/i)).toBeInTheDocument();
    // Well past the deadline, so a failure would have had every chance.
    await new Promise((r) => setTimeout(r, SEED_GRACE_MS * 3));
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();
    // And it cost no request of its own: two GETs is the page load and the
    // reload. Asking again was the first version of this fix and it spends a
    // GET on a metered connection to fetch what was already arriving.
    expect(counts.gets()).toBe(2);

    release(jsonResponse(baseReport));
    // FLUSHED, then asserted. `waitFor` runs its callback before it starts
    // polling, so a count that is already right passes at t=0 and proves
    // nothing about what the released response goes on to do.
    await new Promise((r) => setTimeout(r, 0));
    expect(counts.gets()).toBe(2);
  });

  it("reports the failure when the write it waited for never comes", async () => {
    // THE DEADLINE, driven rather than reasoned about. The query is cancelled
    // with nothing seeding and nothing fetching behind it, which is the shape
    // that would otherwise leave a reload spinning for ever.
    const user = userEvent.setup();
    let release!: (value: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : held,
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    // A cancel with no write and no request behind it, which no code path in
    // the product produces today and every future one might.
    await queryClient.cancelQueries({
      queryKey: getGetReportQueryKey(baseReport.id),
    });

    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    // Told to wait, not to go and fix a signal that is fine.
    expect(screen.getByText(/try again in a moment/i)).toBeInTheDocument();
    expect(screen.queryByText(/check your signal/i)).not.toBeInTheDocument();
    expect(counts.gets()).toBe(2);

    release(jsonResponse(baseReport));
  });

  it("keeps waiting while a request the cancel started is still out", async () => {
    // THE 204 PATH, and it is the same defect through a second door.
    //
    // `useCommitOwnWrite` has two branches. It SEEDS when the server sent a
    // body, and it INVALIDATES when the server answered 204, which the contract
    // documents for straightening a photo and for choosing a different frame.
    // An invalidation is not a cache write, it is a fresh GET, so the update
    // count moves only when that request lands, and a report over jobsite LTE
    // does not land in a tenth of a second. A fixed deadline would report
    // "Could not load the latest version" and then replace the report
    // underneath a message that never clears.
    //
    // Staged through the query client with the same two calls that branch
    // makes, in the same order, rather than through a photo control: the
    // mechanism under test is the reload's, and reaching it through a second
    // component would test that component's wiring instead.
    const user = userEvent.setup();
    let releaseSecond!: (value: Response) => void;
    let releaseThird!: (value: Response) => void;
    const second = new Promise<Response>((r) => {
      releaseSecond = r;
    });
    const third = new Promise<Response>((r) => {
      releaseThird = r;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : n === 2 ? second : third,
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    const queryKey = getGetReportQueryKey(baseReport.id);
    await queryClient.cancelQueries({ queryKey });
    void queryClient.invalidateQueries({ queryKey });
    await waitFor(() => expect(counts.gets()).toBe(3));

    // THREE deadlines past, with the answer still on its way. Nothing is
    // reported, because nothing has failed: a fixed number of deadlines would
    // have given up by now, and that is the bug this asserts against.
    await new Promise((r) => setTimeout(r, SEED_GRACE_MS * 3));
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();

    releaseThird(
      jsonResponse({
        ...baseReport,
        summary: "Marcus corrected this from the office.",
        revision: 3,
      }),
    );

    // And it lands as an arrival rather than a failure.
    expect(await screen.findByText("Their version")).toBeInTheDocument();
    expect(
      screen.getByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/could not load the latest version/i),
    ).not.toBeInTheDocument();
    // Still no request of this function's own: three GETs is the page load, the
    // reload, and the invalidation's.
    expect(counts.gets()).toBe(3);

    releaseSecond(jsonResponse(baseReport));
  });

  it("reports the failure when that request errors instead", async () => {
    // THE TERMINATION PROOF for the branch above. Waiting out a live request
    // rather than a count of deadlines is only safe if a request that FAILS
    // ends the wait, and the fetch going idle is what does it.
    const user = userEvent.setup();
    let releaseSecond!: (value: Response) => void;
    let releaseThird!: (value: Response) => void;
    const second = new Promise<Response>((r) => {
      releaseSecond = r;
    });
    const third = new Promise<Response>((r) => {
      releaseThird = r;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : n === 2 ? second : third,
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    const queryKey = getGetReportQueryKey(baseReport.id);
    await queryClient.cancelQueries({ queryKey });
    void queryClient.invalidateQueries({ queryKey });
    await waitFor(() => expect(counts.gets()).toBe(3));

    releaseThird(jsonResponse({ error: "upstream is down" }, { status: 503 }));

    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/try again in a moment/i)).toBeInTheDocument();
    expect(counts.gets()).toBe(3);
    // Their draft survived the whole thing, which is the point of reporting a
    // failure rather than swallowing it.
    expect(screen.getAllByRole("textbox")[0]).toHaveValue("My version.");

    releaseSecond(jsonResponse(baseReport));
  });

  it("names the signal when it goes while the reload is waiting", async () => {
    // The cause is read at the GIVE-UP, not at the tap, and up to a deadline
    // separates the two. A phone that drops during the wait used to be told to
    // try again in a moment, which is advice that cannot work, and the parked
    // fetch was left to resume later and write somebody else's report under the
    // message.
    const user = userEvent.setup();
    let release!: (value: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : held,
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    const queryKey = getGetReportQueryKey(baseReport.id);
    // Online at the tap, gone by the time the wait gives up.
    await queryClient.cancelQueries({ queryKey });
    onlineManager.setOnline(false);
    try {
      expect(
        await screen.findByText(/could not load the latest version/i),
      ).toBeInTheDocument();
      expect(screen.getByText(/check your signal/i)).toBeInTheDocument();
      expect(
        screen.queryByText(/try again in a moment/i),
      ).not.toBeInTheDocument();
      // And the parked request went with it, rather than being left to resume.
      await waitFor(() =>
        expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("idle"),
      );
    } finally {
      onlineManager.setOnline(true);
    }

    release(jsonResponse(baseReport));
  });

  it("is not settled by another query's traffic", async () => {
    // The subscription is on the whole cache, not on this key: query-core fans
    // every event for every query to every listener. `arrived()` is the only
    // thing scoping it, and the product fires cross-key events inside exactly
    // this window, because deleting a finding invalidates the report LIST right
    // after its own write. Without the scope the reload resolves on somebody
    // else's traffic and opens the panel over the PM's own text.
    const user = userEvent.setup();
    let release!: (value: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : held,
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    // Traffic on a different key, during the wait. It must move nothing here.
    queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);
    queryClient.setQueryData(["/api/reports/stats"], { total: 1 });

    // Not "Their version" and not the PM's own text under it: the reload is
    // still waiting, so the panel has not opened at all.
    await new Promise((r) => setTimeout(r, SEED_GRACE_MS / 2));
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();
    expect(counts.gets()).toBe(2);

    release(jsonResponse(baseReport));
  });

  it("reports a server failure without asking again itself", async () => {
    // NAMED FOR WHAT IS ASSERTED. The title used to say "without asking twice",
    // which is false of the product: the app's own query client retries a 503
    // three times with backoff (src/App.tsx), while this harness runs
    // retry: false and App.tsx says in as many words that no component test can
    // observe the real policy. What IS asserted is that this function adds no
    // request of its own on top of whatever the retry policy does.
    const user = userEvent.setup();
    const counts = refuseTheSummaryOnly((n) =>
      n === 1
        ? jsonResponse(baseReport)
        : jsonResponse({ error: "upstream is down" }, { status: 503 }),
    );

    renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );

    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/try again in a moment/i)).toBeInTheDocument();
    expect(counts.gets()).toBe(2);
    expect(screen.getAllByRole("textbox")[0]).toHaveValue("My version.");
  });

  it("reports a server failure even when a sibling's write lands in the wait", async () => {
    // WHY THE ERROR BRANCH IS LOAD-BEARING, and this test had to be rewritten
    // to actually show it.
    //
    // The first version drove the sibling's save through the UI with
    // `saveActionItemsHere`, and a mutation battery proved that instrument
    // false: real typing and clicking take far longer than SEED_GRACE_MS, so
    // the deadline fired and the failure was reported before the seed ever
    // landed. Deleting the error branch then produced the same message a
    // hundred milliseconds later and the test stayed green. The assertions were
    // capable, measured by widening the grace period and watching them fail on
    // the mutant; the interleaving was the part that was missing.
    //
    // So the write is staged through the query client, which is what puts it
    // INSIDE the window. What it must not do is arrive before the error: the
    // reload's own request has to fail first, or this is just an arrival.
    const user = userEvent.setup();
    let release!: (value: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : held,
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBe(2));

    const queryKey = getGetReportQueryKey(baseReport.id);
    const errorsBefore =
      queryClient.getQueryState(queryKey)?.errorUpdateCount ?? 0;
    release(jsonResponse({ error: "upstream is down" }, { status: 503 }));
    // The reload's own request has failed. Only now is the seed inside the
    // window rather than ahead of it.
    await waitFor(() =>
      expect(
        queryClient.getQueryState(queryKey)?.errorUpdateCount ?? 0,
      ).toBeGreaterThan(errorsBefore),
    );
    queryClient.setQueryData(queryKey, {
      ...baseReport,
      action_items_for_gc: ["Cure the slab", "Chase the electrician"],
      revision: 9,
    });

    // The failure is reported, because it is the truth: this reload did not
    // land. Deciding on the error is what makes that possible.
    expect(
      await screen.findByText(/could not load the latest version/i),
    ).toBeInTheDocument();
    // And NO verdict, which is the half that separates the two
    // implementations. Falling through to the wait would find the seed,
    // resolve, and write a verdict as the answer to a request that errored, so
    // the PM could discard their draft against a report the server never gave
    // them.
    expect(
      screen.queryByText("This section did not change"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();
    expect(screen.getAllByRole("textbox")[0]).toHaveValue("My version.");
  });

  it("does not offer an emptied cache as somebody else's version", async () => {
    // A REMOVED QUERY IS NOT AN ARRIVAL, and the difference is invisible to a
    // count on its own: a query dropped from the cache reports no state at all,
    // so the count reads zero and any non-zero baseline compares unequal.
    //
    // Reachable from this very page rather than theoretical. Deleting a report
    // calls `removeQueries` on exactly this key, deliberately, so that nothing
    // asks the server about the id again.
    //
    // THIS ONE TEST IS THE ONLY INSTRUMENT FOR BOTH data-presence guards, the
    // one in the outer arrival check and the one inside the wait, measured by
    // removing each half and watching this test and only this test go red.
    // That is not an oversight to split: the two are the same rule at two
    // points on one path, and a scenario reaching only one of them is
    // observationally identical to this. It is written down because weakening
    // this test leaves two guards unprotected rather than one, on a hole whose
    // own history is that it already shipped once.
    //
    // ITS OWN HARNESS, without `initialData`, and that is the whole reason this
    // test exists in this shape. `LiveHarness` seeds the query, so removing it
    // and letting the mounted observer recreate it puts the seed straight back
    // and the emptied state is never reached: the first attempt at this test
    // measured the harness and passed against the defect. `report-detail.tsx`
    // passes `enabled` and a key and nothing else, so this mirrors the page.
    //
    // THE EDITORS STAY MOUNTED THROUGH THE REMOVAL, and knowing why is what
    // makes this test readable. A review argued the assertion was vacuous
    // because clearing the cache would render nothing. It does not: a mounted
    // observer RETAINS its last successful `data`, so `getQueryData` answers
    // undefined while the component's `data` is still the report. Measured at
    // the assertion, with the save control and the textbox both in the DOM and
    // the cache empty. The real page turns on the same value from the same
    // observer, which is why `delete-report.tsx` removes rather than
    // invalidates: its own comment says the page is still mounted when that
    // runs and a refetch would paint the error panel over the top. So this is
    // a production path, not a harness curiosity.
    function PageShaped() {
      const { data } = useGetReport(baseReport.id, {
        query: {
          enabled: true,
          queryKey: getGetReportQueryKey(baseReport.id),
        },
      });
      return data ? bothEditors(data) : null;
    }

    const user = userEvent.setup();
    let release!: (value: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : held,
    );

    const { queryClient } = renderInPage(<PageShaped />);
    // Nothing renders until the report is really there, which is the page's own
    // behaviour and what makes the removal below mean something.
    await screen.findByRole("button", {
      name: /edit the executive summary/i,
    });
    await openAndRefuseTheSummary(user);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(counts.gets()).toBeGreaterThanOrEqual(2));

    const queryKey = getGetReportQueryKey(baseReport.id);
    queryClient.removeQueries({ queryKey });

    // Nothing is offered as the other person's version, which is the defect
    // being guarded against: without the data-present half of the arrival
    // check, the emptied cache reads as an arrival, the wait resolves with
    // nothing, and the panel opens headed as somebody else's text over a
    // section that has no text in it at all.
    await new Promise((r) => setTimeout(r, SEED_GRACE_MS * 2));
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();

    release(jsonResponse(baseReport));
  });

  it("cancels the parked request even when a write lands in the wait", async () => {
    // THE OFFLINE CHECK IS DECIDED BEFORE THE WAIT, and a write inside the
    // window is what shows why that ordering matters.
    //
    // Deciding offline first reports the signal and cancels the parked fetch.
    // Leaving it to the wait instead lets a sibling's write resolve the reload,
    // so the give-up never runs, the cancel never happens, and the parked
    // request resumes when signal returns to write the other person's report
    // into the cache minutes later under a message about something else. That
    // is the exact harm the cancel exists for, and the existing offline test
    // cannot see it because nothing seeds inside its window.
    const user = userEvent.setup();
    const counts = refuseTheSummaryOnly((n) =>
      n === 1 ? jsonResponse(baseReport) : jsonResponse(baseReport),
    );

    const { queryClient } = renderInPage(<LiveHarness render={bothEditors} />);
    await openAndRefuseTheSummary(user);

    const queryKey = getGetReportQueryKey(baseReport.id);
    const getsBefore = counts.gets();
    onlineManager.setOnline(false);
    try {
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      // Nothing left the phone: React Query parks the fetch instead.
      expect(counts.gets()).toBe(getsBefore);
      // And a write lands while it is parked.
      queryClient.setQueryData(queryKey, {
        ...baseReport,
        action_items_for_gc: ["Cure the slab", "Chase the electrician"],
        revision: 9,
      });

      expect(
        await screen.findByText(/could not load the latest version/i),
      ).toBeInTheDocument();
      expect(screen.getByText(/check your signal/i)).toBeInTheDocument();
      // THE POINT: the parked request went with the failure rather than being
      // left to resume.
      await waitFor(() =>
        expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("idle"),
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("keeps the grace period a tenth of a second", () => {
    // The LITERAL, not the constant read back through itself. A test that
    // reaches through SEED_GRACE_MS can never see SEED_GRACE_MS change, which
    // is a defect this repository has found twice.
    expect(SEED_GRACE_MS).toBe(100);
    // And the CEILING, against a literal rather than against the constant, so
    // this says something the line above does not: the wait it bounds is a
    // cache handoff, and anything approaching a second would be holding the
    // spinner over a real failure. A ceiling read through SEED_GRACE_MS would
    // be true of every value it could ever hold.
    expect(SEED_GRACE_MS).toBeLessThanOrEqual(250);
  });

  for (const editor of editors) {
    describe(editor.name, () => {
      const arrive = async (after: Report) => {
        const user = userEvent.setup();
        serveUntilConflict(after);
        renderInPage(<LiveHarness render={editor.render} />);
        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");
        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        return user;
      };

      it("does not offer their version when their edit was somewhere else", async () => {
        await arrive(elsewhere);

        expect(
          await screen.findByText("This section did not change"),
        ).toBeInTheDocument();
        // The heading is not enough on its own. Rendering the stored value
        // under a caption saying it did not change is the original defect with
        // an explanation attached, and it would satisfy a criterion phrased as
        // "does not present it as the other person's version".
        expect(screen.queryByText("Their version")).not.toBeInTheDocument();
        expect(
          screen.queryByText(/keep it and save again/i),
        ).not.toBeInTheDocument();
      });

      it("STILL offers their version when their edit was in this section", async () => {
        const after = editor.changedHere();
        await arrive(after);

        // The anti-suppression guard. A comparison that always answers
        // "unchanged" passes the test above and fails only here, and it is the
        // failure that costs more than the bug.
        expect(await screen.findByText("Their version")).toBeInTheDocument();
        expect(screen.getByText(editor.theirText)).toBeInTheDocument();
        expect(
          screen.queryByText("This section did not change"),
        ).not.toBeInTheDocument();
      });

      it("still offers their version when the cache moved before the tap", async () => {
        // The regression test for the design this card rejected. Reading the
        // BEFORE value from the cache at the moment of the tap looks equivalent
        // and is not: a focus refetch, a reconnect refetch, another editor's
        // save or a remount can all land the new report between the refusal and
        // the tap. The tap-time baseline then equals what the reload brings
        // back, the panel says nothing changed, and the PM saves again carrying
        // the NEW revision, so the server accepts and the other person's edit
        // to this very section is destroyed with no conflict and no notice.
        //
        // Here the cache is advanced before the tap on purpose, and the panel
        // must still open, because the baseline belongs to when the editor was
        // OPENED.
        const user = userEvent.setup();
        const after = editor.changedHere();
        serveUntilConflict(after);
        const { queryClient } = renderInPage(
          <LiveHarness render={editor.render} />,
        );

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");

        // The cache genuinely moves, before the tap. A signal drop and recovery
        // is the jobsite version of this and the cheapest to drive: the default
        // refetchOnReconnect fires a GET, and every GET after the refusal
        // serves the other person's report.
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        // Waited on the CACHE, not on the request. A recorded GET only means
        // the request left; the response has not been parsed or installed yet,
        // and the manual reload can cancel and replace it. Waiting on the call
        // count lets the very design this test rejects pass it.
        await waitFor(() =>
          expect(
            queryClient.getQueryData<Report>(
              getGetReportQueryKey(baseReport.id),
            )?.revision,
          ).toBe(after.revision),
        );

        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        await screen.findByText("Their version");

        expect(screen.getByText(editor.theirText)).toBeInTheDocument();
      });

      /**
       * A stub that enforces the revision the way the real server does: a PATCH
       * whose `expected_revision` is not the stored one is refused, and an
       * accepted one moves the report on.
       *
       * A dumb always-409 stub cannot measure this card. The defect being fixed
       * is a save the server ACCEPTS, so a harness that refuses everything
       * reports the fix working while the bug is fully present.
       */
      function concurrentServer() {
        let stored = baseReport;
        const stub = stubFetch((_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() !== "PATCH") {
            return jsonResponse(stored);
          }
          const sent = JSON.parse(String(init?.body ?? "{}")) as {
            expected_revision?: number;
          };
          if (sent.expected_revision !== stored.revision) {
            return jsonResponse({ error: "conflict" }, { status: 409 });
          }
          stored = { ...stored, revision: stored.revision + 1 };
          return jsonResponse(stored);
        });
        return {
          stub,
          /** Somebody else saves, so the stored report moves on. */
          theyEdit: (next: Report) => {
            stored = next;
          },
        };
      }

      /**
       * Open the editor, then move the report underneath it, exactly as a
       * jobsite does: signal drops and returns, the default `refetchOnReconnect`
       * fires, and the other person's report lands in the cache while the PM is
       * still typing.
       *
       * Waited on the CACHE rather than on the request, for the reason the test
       * above gives: a recorded GET only means the request left.
       */
      const openThenTheyEdit = async (
        server: ReturnType<typeof concurrentServer>,
        after: Report,
      ) => {
        const user = userEvent.setup();
        const { queryClient } = renderInPage(
          <LiveHarness render={editor.render} />,
        );
        await user.click(screen.getByRole("button", { name: editor.open }));

        server.theyEdit(after);
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        await waitFor(() =>
          expect(
            queryClient.getQueryData<Report>(
              getGetReportQueryKey(baseReport.id),
            )?.revision,
          ).toBe(after.revision),
        );
        return user;
      };

      it("refuses a save when the report moved after the editor opened", async () => {
        // The card's whole subject. The token used to be read off the report
        // being RENDERED, which the reconnect refetch above has just replaced,
        // so the request went out carrying the other person's revision, the
        // server had nothing to object to, and their edit was overwritten with
        // no refusal, no banner, and no way for either PM to find out.
        const server = concurrentServer();
        const user = await openThenTheyEdit(server, elsewhere);

        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));

        // Refused, by the server, on the real client path.
        expect(await screen.findByRole("alert")).toHaveTextContent(
          /this report changed while you had this open/i,
        );
        // And the mechanism, pinned: the frozen 2, not the live 3. Asserting
        // only the alert would also pass if the request were refused for some
        // unrelated reason.
        const patches = server.stub.calls.filter((c) => c.method === "PATCH");
        expect(patches).toHaveLength(1);
        expect(body(patches[0])).toMatchObject({ expected_revision: 2 });
      });

      it("does NOT refuse when the report moved before the editor opened", async () => {
        // The other half of the guarantee, and the one a careless freeze gets
        // wrong. "Frozen" has to mean frozen at OPEN, not frozen at mount: the
        // report page is on screen for as long as the PM spends reading it, and
        // a focus refetch in that window is ordinary. If the token were taken
        // when the component first rendered, the PM would be refused a save
        // against the very text they are looking at, for somebody else's edit
        // they had already been shown.
        const server = concurrentServer();
        const user = userEvent.setup();
        const { queryClient } = renderInPage(
          <LiveHarness render={editor.render} />,
        );

        // Let the MOUNT refetch land first. `initialData` with no
        // `initialDataUpdatedAt` is stale on arrival, so the query fetches
        // immediately; moving the stored report while that request is in flight
        // just serves the old one and the reconnect below finds nothing to do.
        // Every other test in this block opens and types first, which spends
        // enough ticks to hide this.
        // Waits for the mount refetch to LAND AND GO IDLE, not merely to have
        // landed once. `dataUpdateCount > 0` alone proves one fetch finished
        // and says nothing about one still in flight; a GET already running
        // when the stored report changes below resolves with the OLD value,
        // the reconnect refetch dedupes into it, and the cache never reaches
        // the new revision. That is a real flake, not a theoretical one: it
        // failed roughly one run in twenty before this line, on whichever
        // editor lost the CPU race.
        await waitFor(() => {
          const state = queryClient.getQueryState(
            getGetReportQueryKey(baseReport.id),
          );
          expect(state?.dataUpdateCount ?? 0).toBeGreaterThan(0);
          expect(state?.fetchStatus).toBe("idle");
        });

        // Moves BEFORE the editor is opened, which is the difference from every
        // other test in this block.
        server.theyEdit(elsewhere);
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        await waitFor(() =>
          expect(
            queryClient.getQueryData<Report>(
              getGetReportQueryKey(baseReport.id),
            )?.revision,
          ).toBe(elsewhere.revision),
        );

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));

        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: editor.open }),
          ).toBeInTheDocument(),
        );
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        const patches = server.stub.calls.filter((c) => c.method === "PATCH");
        expect(patches).toHaveLength(1);
        expect(body(patches[0])).toMatchObject({ expected_revision: 3 });
      });

      it("lets the retry through after a reload, so the panel's promise is true", async () => {
        // Freezing the token creates a trap that freezing alone does not close.
        // The panel this card's predecessor shipped says "Tap Save again and
        // your changes will go in". With a token frozen at open and never
        // re-anchored, that retry carries the same stale value, is refused
        // again, and the PM loops with no exit. The sentence is already in
        // production, so the code has to make it true.
        const server = concurrentServer();
        const user = await openThenTheyEdit(server, elsewhere);

        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");

        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        await screen.findByText("This section did not change");

        await user.click(screen.getByRole("button", { name: editor.save }));

        // Accepted. The alert is gone and the editor has closed, which is what
        // this component does on a successful save.
        await waitFor(() =>
          expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
        );
        expect(
          screen.getByRole("button", { name: editor.open }),
        ).toBeInTheDocument();

        // The retry carried the revision the reload brought back, not the one
        // frozen at open. Without the re-anchor this is 2 and the save is
        // refused for ever.
        const patches = server.stub.calls.filter((c) => c.method === "PATCH");
        expect(patches).toHaveLength(2);
        expect(body(patches[1])).toMatchObject({ expected_revision: 3 });
      });

      it("catches focus on the message when nothing changed here", async () => {
        await arrive(elsewhere);

        // Revealing either panel destroys the button the tap landed on, so
        // without this focus falls to <body>. Asserted on the positive target
        // rather than on "not body", because a focused body and nothing
        // focused read identically.
        const panel = await screen.findByRole("group", {
          name: "This section did not change",
        });
        await waitFor(() => expect(document.activeElement).toBe(panel));
      });

      it("does not carry an unchanged verdict into the next conflict", async () => {
        const user = await arrive(elsewhere);
        await screen.findByText("This section did not change");

        // A second save, refused again. If the verdict survives, the next
        // conflict opens already asserting that this section did not change,
        // about a save it was never computed from. The banner unmounts between
        // the two, so nothing on screen gives that away.
        await user.click(screen.getByRole("button", { name: editor.save }));

        // Asserted positively. A waitFor on something VANISHING is a
        // synchronisation point rather than coverage: it also passes while the
        // component sits briefly between states. The reload button being back
        // is what proves the banner is describing the new attempt.
        expect(
          await screen.findByRole("button", {
            name: /load the latest version/i,
          }),
        ).toBeInTheDocument();
        expect(
          screen.queryByText("This section did not change"),
        ).not.toBeInTheDocument();
      });

      it("hands focus back when the message clears on its own", async () => {
        // The verdict can be withdrawn with no action from the PM, on a
        // background refetch. That destroys the focused panel, and without a
        // handoff a keyboard or screen reader user is dropped at the top of the
        // document mid-read with nothing to explain it. Focus loss nobody asked
        // for is worse than the kind a tap causes, not milder.
        const user = userEvent.setup();
        const after = editor.changedHere();
        let landed = false;
        stubFetch((_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
            return jsonResponse({ error: "conflict" }, { status: 409 });
          }
          return jsonResponse(landed ? after : baseReport);
        });
        const { queryClient } = renderInPage(
          <LiveHarness render={editor.render} />,
        );

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");
        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        await screen.findByText("This section did not change");

        landed = true;
        await queryClient.refetchQueries({
          queryKey: getGetReportQueryKey(baseReport.id),
        });

        const button = await screen.findByRole("button", {
          name: /load the latest version/i,
        });
        // The positive target, never "not body": a focused body and nothing
        // focused read identically.
        await waitFor(() => expect(document.activeElement).toBe(button));
      });

      it("takes its baseline from what the PM opened, not from page load", async () => {
        // The gap between the page loading and the PM tapping Edit is not
        // small: they read the report, walk to the next bay, take a photo. A
        // focus or reconnect refetch in that window replaces what is on screen,
        // and the editor then opens on the NEW text, which is what the PM sees
        // and types over.
        //
        // Anchoring the baseline at page load instead means the reload compares
        // against a version the PM never worked from, calls it changed, and
        // opens "Their version" over text they have been looking at all along.
        // That is the original defect, reached from the other side, and a
        // baseline captured on the open tap is the only thing that stops it.
        const user = userEvent.setup();
        const after = editor.changedHere();
        let moved = false;
        stubFetch((_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
            return jsonResponse({ error: "conflict" }, { status: 409 });
          }
          return jsonResponse(moved ? after : baseReport);
        });
        const { queryClient } = renderInPage(
          <LiveHarness render={editor.render} />,
        );

        // Somebody else's edit to THIS section lands while the report is just
        // being read, before the editor is ever opened.
        moved = true;
        await queryClient.refetchQueries({
          queryKey: getGetReportQueryKey(baseReport.id),
        });
        await waitFor(() =>
          expect(
            queryClient.getQueryData<Report>(
              getGetReportQueryKey(baseReport.id),
            )?.revision,
          ).toBe(after.revision),
        );

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");
        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );

        // Nothing has changed since the editor opened, so there is no other
        // version to show.
        expect(
          await screen.findByText("This section did not change"),
        ).toBeInTheDocument();
        expect(screen.queryByText("Their version")).not.toBeInTheDocument();
      });

      it("drops the unchanged message when a later fetch lands in this section", async () => {
        // A verdict describes the report the reload brought back, and the world
        // does not stop afterwards. A focus or reconnect refetch seconds later
        // can bring an edit that DOES touch this section, and the message would
        // otherwise go on saying it did not while the PM decides what to do.
        const user = userEvent.setup();
        const after = editor.changedHere();
        let landed = false;
        stubFetch((_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
            return jsonResponse({ error: "conflict" }, { status: 409 });
          }
          // The reload sees an edit elsewhere; only the NEXT fetch touches this
          // section.
          if (!landed) return jsonResponse(baseReport);
          return jsonResponse(after);
        });
        const { queryClient } = renderInPage(
          <LiveHarness render={editor.render} />,
        );

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");
        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        await screen.findByText("This section did not change");

        landed = true;
        await queryClient.refetchQueries({
          queryKey: getGetReportQueryKey(baseReport.id),
        });

        await waitFor(() =>
          expect(
            screen.queryByText("This section did not change"),
          ).not.toBeInTheDocument(),
        );
      });

      it("will not save while it is fetching the latest version", async () => {
        const user = userEvent.setup();
        // The reload never lands, so the window this guards stays open for the
        // length of the test.
        let conflicted = false;
        const fetchStub = stubFetch((_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
            conflicted = true;
            return jsonResponse({ error: "conflict" }, { status: 409 });
          }
          return conflicted ? pendingForever() : jsonResponse(baseReport);
        });
        renderInPage(<LiveHarness render={editor.render} />);

        await user.click(screen.getByRole("button", { name: editor.open }));
        await editor.type(user);
        await user.click(screen.getByRole("button", { name: editor.save }));
        await screen.findByRole("alert");
        const patchesBefore = fetchStub.calls.filter(
          (c) => c.method === "PATCH",
        ).length;

        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        const save = await screen.findByRole("button", { name: editor.save });
        await waitFor(() =>
          expect(save).toHaveAttribute("aria-disabled", "true"),
        );
        // A save landing mid-reload leaves isError true, so the reset effect
        // never fires and the reload's verdict arrives describing the previous
        // conflict.
        await user.click(save);

        expect(
          fetchStub.calls.filter((c) => c.method === "PATCH"),
        ).toHaveLength(patchesBefore);
        // Off with a reason, never silently. A dead control with no stated
        // cause is what this file spent a card removing.
        expect(save).toHaveAccessibleDescription(/loading the latest version/i);
      });
    });
  }

  // ONE editor, deliberately, rather than a fifth row in the table above. The
  // guard lives in `reloadReport` and `useSectionBaseline`, which all four share
  // verbatim, so a second copy would exercise the same lines and cost four times
  // the setup. The table exists for the four hand-written section keys, which is
  // the part that genuinely differs per editor.
  it("ignores a reload that lands after the editor was closed and reopened", async () => {
    // The re-anchor outlives the panel that asked for it, and that is a route
    // back to the silent overwrite this card removed. Cancel stays live during
    // a reload (only a SAVE switches it off), the frozen pair lives on the
    // editor rather than on the actions row that unmounts, and the refetch
    // promise holds it. So a reload started, abandoned, and answered later
    // writes whatever the cache holds by then over the pair the REOPEN froze,
    // and the next save carries a revision this session never saw.
    //
    // Found by the cross-model review. The suite was green.
    let stored = baseReport;
    let holdNextGet = false;
    let releaseGet: (() => void) | undefined;
    const stub = stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        const sent = JSON.parse(String(init?.body ?? "{}")) as {
          expected_revision?: number;
        };
        return sent.expected_revision === stored.revision
          ? jsonResponse({ ...stored, revision: stored.revision + 1 })
          : jsonResponse({ error: "conflict" }, { status: 409 });
      }
      if (!holdNextGet) return jsonResponse(stored);
      holdNextGet = false;
      // Parked, and answered only once the test says so, with whatever the
      // stored report has become by then.
      return new Promise<Response>((resolve) => {
        releaseGet = () => resolve(jsonResponse(stored));
      });
    });

    const user = userEvent.setup();
    const { queryClient } = renderInPage(
      <LiveHarness render={(report) => <SummaryEditor report={report} />} />,
    );
    const revisionInCache = () =>
      queryClient.getQueryData<Report>(getGetReportQueryKey(baseReport.id))
        ?.revision;
    await waitFor(() => expect(revisionInCache()).toBe(2));

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    // Somebody else saves. The reconnect refetch lands it, and the save that
    // follows is refused, which is what puts the reload button on screen.
    stored = elsewhere;
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await waitFor(() => expect(revisionInCache()).toBe(3));

    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    // Tap reload, then abandon it before it answers. Discarding a dirty draft
    // takes two taps.
    holdNextGet = true;
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await waitFor(() => expect(releaseGet).toBeDefined());
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    await user.click(screen.getByRole("button", { name: /discard changes/i }));

    // Reopened. This session has seen revision 3 and nothing else.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    // Now a THIRD version exists, and the abandoned request answers with it.
    // The buggy re-anchor takes 4 as this session's baseline, so the save below
    // is accepted and overwrites an edit the PM was never shown.
    stored = { ...elsewhere, summary: "A third version.", revision: 4 };
    releaseGet!();
    await waitFor(() => expect(revisionInCache()).toBe(4));

    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My second version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    // Refused, on the revision this session actually froze.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /this report changed while you had this open/i,
    );
    const patches = stub.calls.filter((c) => c.method === "PATCH");
    // Counted, not just indexed. Reading "the last one" says nothing about
    // whether the second save left the browser at all, and a second tap that
    // silently did nothing would leave the FIRST request under that index.
    expect(patches).toHaveLength(2);
    expect(body(patches[1])).toMatchObject({ expected_revision: 3 });
  });
});

describe("where focus goes when a section flips mode", () => {
  // Clicking Edit destroys the button that was clicked. Without explicit
  // handling the browser drops focus to <body>, so a keyboard or screen reader
  // user is thrown to the top of the document and has to tab back to the form
  // they just opened, and thrown there again when they close it. It is
  // completely invisible while clicking with a mouse.

  it("moves focus into the first field when the editor opens", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
  });

  it("returns focus to the Edit button when the editor closes", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <SummaryEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.click(screen.getByRole("button", { name: /cancel/i }));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /edit the executive summary/i }),
      ).toHaveFocus(),
    );
  });

  it("gives a report with no action items a field to type in and to focus", async () => {
    // Opening this editor on an empty list used to render no fields at all:
    // nothing to type in until the PM found "Add action item", and
    // firstFieldRef attached to nothing, so focus fell to <body> — the exact
    // failure useSectionFocus exists to prevent, on precisely the report that
    // most needs items added. Found by the frontend review.
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));
    const empty: Report = { ...baseReport, action_items_for_gc: [] };

    renderInPage(
      <Harness
        initial={empty}
        render={(report) => <ActionItemsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );

    const field = screen.getByRole("textbox", { name: /^action item 1$/i });
    await waitFor(() => expect(field).toHaveFocus());
    // And the seeded blank row is not itself a change, so Save stays honestly
    // disabled until something is typed.
    expect(
      screen.getByRole("button", { name: /save action items/i }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("button", { name: /save action items/i }),
    ).not.toHaveAttribute("disabled");
  });

  it("does not steal focus back while the PM is typing", async () => {
    // The effect fires on a transition, not on every render. Keyed on the wrong
    // thing it would yank the caret back to the start of the field on each
    // keystroke, which is unusable and would still pass a "focus is in the
    // field" assertion.
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <ActionItemsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    await user.click(screen.getByRole("button", { name: /add action item/i }));
    const second = screen.getByRole("textbox", { name: /^action item 2$/i });
    await user.type(second, "Clear the approach");

    expect(second).toHaveFocus();
    expect(second).toHaveValue("Clear the approach");
  });
});

describe("FindingEditor", () => {
  const renderFinding = (report: Report) => (
    <FindingEditor report={report} finding={report.findings[0]}>
      <p>{report.findings[0].description}</p>
    </FindingEditor>
  );

  it("addresses the finding by its row id, not its position", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(<Harness initial={baseReport} render={renderFinding} />);

    await user.click(screen.getByRole("button", { name: /edit finding 1/i }));
    const title = screen.getByLabelText(/^title$/i);
    await user.clear(title);
    await user.type(title, "Slab edge undercut at grid C4");
    await user.click(screen.getByRole("button", { name: /save finding/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    // 91 is the row id; 1 is display_order. The fixture uses different numbers
    // deliberately, because with both equal to 1 this assertion would pass
    // against a component that sent the position and edited whichever finding
    // happened to sit in that slot.
    expect(patch.url).toBe("/api/reports/5/findings/91");
    expect(body(patch)).toEqual({
      ...REV,
      title: "Slab edge undercut at grid C4",
    });
  });

  it("sends only the field that changed", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(<Harness initial={baseReport} render={renderFinding} />);

    await user.click(screen.getByRole("button", { name: /edit finding 1/i }));
    const location = screen.getByLabelText(/^location$/i);
    await user.clear(location);
    await user.type(location, "West bay");
    await user.click(screen.getByRole("button", { name: /save finding/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    expect(body(patch)).toEqual({ ...REV, location: "West bay" });
  });

  it("clears the trade with an explicit null", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(<Harness initial={baseReport} render={renderFinding} />);

    await user.click(screen.getByRole("button", { name: /edit finding 1/i }));
    await user.clear(screen.getByLabelText(/^trade$/i));
    await user.click(screen.getByRole("button", { name: /save finding/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    // null, not "". The server stores exactly what it is sent, and "" would
    // render as an empty TRADE row in the PDF instead of no row at all.
    expect(body(patch)).toEqual({ ...REV, trade: null });
  });

  it("refuses to save a finding with an empty required field, and says which", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    renderInPage(<Harness initial={baseReport} render={renderFinding} />);

    await user.click(screen.getByRole("button", { name: /edit finding 1/i }));
    await user.clear(screen.getByLabelText(/^title$/i));

    expect(
      screen.getByRole("button", { name: /save finding/i }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("button", { name: /save finding/i }),
    ).not.toHaveAttribute("disabled");
    expect(screen.getByText(/the title cannot be empty/i)).toBeInTheDocument();
  });
});

describe("ActionItemsEditor", () => {
  it("adds an item and sends the whole list", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <ActionItemsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    await user.click(screen.getByRole("button", { name: /add action item/i }));
    // Anchored, and by role. A bare /action item 2/i also matches that row's
    // "Remove action item 2" button.
    await user.type(
      screen.getByRole("textbox", { name: /^action item 2$/i }),
      "Clear the approach",
    );
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    expect(body(patch)).toEqual({
      ...REV,
      action_items_for_gc: ["Cure the slab", "Clear the approach"],
    });
  });

  it("removes an item and can send an empty list", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <ActionItemsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    await user.click(
      screen.getByRole("button", { name: /remove action item 1/i }),
    );
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    expect(body(patch)).toEqual({ ...REV, action_items_for_gc: [] });
  });

  it("offers the editor on a report the model gave no action items", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));
    const empty: Report = { ...baseReport, action_items_for_gc: [] };

    renderInPage(
      <Harness
        initial={empty}
        render={(report) => <ActionItemsEditor report={report} />}
      />,
    );

    // The empty state has to be a real state, not an absent section: a report
    // with no action items is exactly the one a PM needs to add some to.
    expect(screen.getByText(/no action items recorded/i)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    expect(
      screen.getByRole("button", { name: /add action item/i }),
    ).toBeEnabled();
  });
});

describe("ReportDetailsEditor", () => {
  it("sends only the overall status when only it changed", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <ReportDetailsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the overall status and date/i }),
    );
    await user.click(screen.getByRole("combobox", { name: /overall status/i }));
    await user.click(screen.getByRole("option", { name: "COMPLETE" }));
    await user.click(screen.getByRole("button", { name: /save details/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    expect(body(patch)).toEqual({ ...REV, overall_status: "COMPLETE" });
  });

  it("clears the walkthrough date with an explicit null", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => <ReportDetailsEditor report={report} />}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /edit the overall status and date/i }),
    );
    await user.clear(screen.getByLabelText(/walkthrough date/i));
    await user.click(screen.getByRole("button", { name: /save details/i }));

    await waitFor(() =>
      expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
        1,
      ),
    );
    const patch = fetchStub.calls.find((c) => c.method === "PATCH")!;
    expect(body(patch)).toEqual({ ...REV, walkthrough_date: null });
  });
});

/**
 * WHO the stash belongs to, and what happens when that changes underneath a
 * mounted page.
 *
 * The bug this closes: the key had no person in it and nothing swept it, so on a
 * phone two project managers share, the second could restore and save the
 * first's half-written words under their own name.
 *
 * The hazard the FIX introduces, which is why the owner is frozen while an
 * editor is open: `RequireAuth` has no identity boundary. It renders its
 * children the moment the session probe answers with any user, so a session
 * that changes from one person to another answers the next probe and renders
 * THIS SAME MOUNTED TREE. That is reachable with no sign out on this tab at
 * all, because the cookie is shared between tabs and session storage is not.
 * With the owner read live, the effect would then write the first person's words
 * under the second one's key: worse than the bug, because it MOVES them.
 */
describe("whose draft it is", () => {
  const OTHER = { id: 99, name: "Somebody Else", email: "other@tmeco.com" };
  const meKey = () => getGetCurrentUserQueryKey();

  function LiveSummaryPage() {
    const { data } = useGetReport(baseReport.id, {
      query: {
        queryKey: getGetReportQueryKey(baseReport.id),
        initialData: baseReport,
      },
    });
    return <SummaryEditor report={data ?? baseReport} />;
  }

  it("keys the draft on the signed-in person", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));
    renderInPage(<LiveSummaryPage />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "Mine.");

    await waitFor(() =>
      expect(hasDraft(draftKey(TEST_USER.id, baseReport.id, "summary"))).toBe(
        true,
      ),
    );
    expect(hasDraft(draftKey(OTHER.id, baseReport.id, "summary"))).toBe(false);
  });

  /**
   * The one that has to be driven on a MOUNTED tree.
   *
   * Unmounting and rendering again as the other person re-runs every state
   * initialiser in the hook and HIDES this: the key would be rebuilt from
   * scratch and there would be no transition to observe. The transition is the
   * bug.
   */
  it("does not move an open draft to whoever the session becomes", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));
    const { queryClient } = renderInPage(<LiveSummaryPage />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "Mine, mid-sentence.");
    await waitFor(() =>
      expect(hasDraft(draftKey(TEST_USER.id, baseReport.id, "summary"))).toBe(
        true,
      ),
    );

    const mine = draftKey(TEST_USER.id, baseReport.id, "summary");
    const before = window.sessionStorage.getItem(mine);

    // The session becomes somebody else while the editor is still open and
    // still dirty. No unmount: this is what the next probe does.
    await act(async () => {
      queryClient.setQueryData(meKey(), { user: OTHER });
      await Promise.resolve();
    });
    // Typing UNDER THE NEW IDENTITY. Three outcomes are possible here and only
    // one is right: the words must not be written under the new owner's key
    // (that is the draft being moved), must not be added to the previous
    // owner's stash (that is the same leak reversed), and the previous owner's
    // own draft must not be deleted, because it is genuinely theirs.
    await user.type(screen.getByRole("textbox"), " Typed by somebody else.");

    expect(hasDraft(draftKey(OTHER.id, baseReport.id, "summary"))).toBe(false);
    expect(hasDraft(mine)).toBe(true);
    expect(window.sessionStorage.getItem(mine)).toBe(before);
    expect(window.sessionStorage.getItem(mine)).not.toContain("somebody else");
  });

  /**
   * No owner is not the same as no draft, and the difference is the whole
   * module. The session expiring reaches this state, and it is the case the
   * stash was built for, so the branch has to be a plain early return. Written
   * as "treat it like not dirty" it deletes the words on the one path that
   * matters.
   */
  it("with nobody signed in, writes nothing and DELETES nothing", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));
    const client = createTestQueryClient();
    client.setQueryData(meKey(), { user: null });
    const theirs = draftKey(TEST_USER.id, baseReport.id, "summary");
    window.sessionStorage.setItem(theirs, JSON.stringify("Still here."));

    renderWithClient(
      <OwnWriteProvider>
        <LiveSummaryPage />
      </OwnWriteProvider>,
      client,
    );

    // No badge, because nothing can be read without knowing whose it is.
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "Typed with no session.");

    // And the draft that was already there is untouched.
    expect(hasDraft(theirs)).toBe(true);
    expect(window.sessionStorage.getItem(theirs)).toBe(
      JSON.stringify("Still here."),
    );
    // NOTHING NEW EITHER, and this is the half the first version of this test
    // left out. Without it, three mutations pass: dropping the early return so
    // the words land under the literal key "null", and any owner fallback such
    // as `draftKey(owner ?? 0, ...)`. All three file a signed-out person's
    // typing into storage while every other assertion here stays green.
    expect(window.sessionStorage.length).toBe(1);
  });

  /**
   * The CLOSED half of the same condition, and nothing covered it.
   *
   * Mutating the resync out of the not-editing branch passes every other test
   * in this block and reinstates the original bug: after the session changes
   * hands the page keeps describing the previous person's key.
   *
   * BOTH HALVES OF THE IDENTITY CHANGE ARE DRIVEN, because production makes
   * both: the query cache's own success handler writes the module value and the
   * cache in one go, and the stash reads the module when an editor opens while
   * the badge reads the rendered value. Driving only the cache is a state that
   * cannot happen, and an earlier version of this test did exactly that and
   * then asserted the arriving person's words came back from a key the open had
   * never looked at.
   */
  it("follows the session to a different person while the editor is closed", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));
    const { queryClient } = renderInPage(<LiveSummaryPage />);
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    // What the other person left in this tab on an earlier visit. Reachable:
    // they were the confirmed person when they typed it, and every sweep since
    // has been for them.
    window.sessionStorage.setItem(
      draftKey(OTHER.id, baseReport.id, "summary"),
      JSON.stringify("The other person's words."),
    );

    await act(async () => {
      noteSessionConfirmed(OTHER.id);
      queryClient.setQueryData(meKey(), { user: OTHER });
      await Promise.resolve();
    });

    expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    expect(screen.getByRole("textbox")).toHaveValue(
      "The other person's words.",
    );
  });

  /**
   * And the previous person's draft does not survive the change, which is the
   * other half of the same event. The sweep is what makes the state the test
   * above sets up the ONLY reachable one: a tab cannot hold two people's drafts
   * at once for longer than one confirmed probe.
   */
  it("takes the previous person's draft with it", async () => {
    stubFetch(() => jsonResponse(baseReport));
    const { queryClient } = renderInPage(<LiveSummaryPage />);
    const mine = draftKey(TEST_USER.id, baseReport.id, "summary");
    window.sessionStorage.setItem(mine, JSON.stringify("Mine, from earlier."));

    await act(async () => {
      noteSessionConfirmed(OTHER.id);
      queryClient.setQueryData(meKey(), { user: OTHER });
      await Promise.resolve();
    });

    expect(hasDraft(mine)).toBe(false);
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
  });

  /**
   * The waiting draft has to be reachable, not only announced.
   *
   * The badge is a live region inserted already populated, and usually present
   * at this section's first paint, which `error-panel.tsx` records as announced
   * inconsistently and commonly not at all on iOS VoiceOver. Without the fact in
   * the button's name, the one control a screen reader user lands on is named
   * identically whether or not tapping it replaces what is on screen.
   */
  it("says in the Edit button's own name that a draft is waiting", async () => {
    stubFetch(() => jsonResponse(baseReport));
    window.sessionStorage.setItem(
      draftKey(TEST_USER.id, baseReport.id, "summary"),
      JSON.stringify("From earlier."),
    );
    renderInPage(<LiveSummaryPage />);

    expect(
      await screen.findByRole("button", {
        name: "Edit the executive summary, unsaved changes waiting",
      }),
    ).toBeInTheDocument();
  });

  it("does not say it when there is nothing waiting", async () => {
    stubFetch(() => jsonResponse(baseReport));
    renderInPage(<LiveSummaryPage />);

    expect(
      await screen.findByRole("button", {
        name: "Edit the executive summary",
      }),
    ).toBeInTheDocument();
  });

  /**
   * The badge is seeded once, from the key that existed at mount. A key that
   * arrives afterwards would otherwise never be reflected: the draft is there,
   * the PM is told nothing, and they find it by accident on opening the editor.
   */
  it("announces a draft whose owner only arrives after the first render", async () => {
    stubFetch(() => jsonResponse(baseReport));
    const client = createTestQueryClient();
    client.setQueryData(meKey(), { user: null });
    window.sessionStorage.setItem(
      draftKey(TEST_USER.id, baseReport.id, "summary"),
      JSON.stringify("From earlier."),
    );

    renderWithClient(
      <OwnWriteProvider>
        <LiveSummaryPage />
      </OwnWriteProvider>,
      client,
    );
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    await act(async () => {
      client.setQueryData(meKey(), { user: TEST_USER });
      await Promise.resolve();
    });

    expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
  });
});

/**
 * WHO OWNS THE MEANING OF A 404.
 *
 * `EditorActions` is shared by all four editors and carries a `missing` flag
 * that removes the reload, switches Save off, and says the row is no longer in
 * the report. Only a FINDING editor may set it: a finding is one row and can
 * genuinely disappear on its own, while these three sections cannot. Their
 * endpoint answers 404 when the whole REPORT is unavailable, so the same notice
 * here would replace a vague message with a false one, and it would switch off
 * a Save that has nothing wrong with it.
 *
 * Nothing in the type system says that. `missing` is optional and equally
 * available to every caller, and the copy is built from `label`, so moving one
 * call to `isNotFound` from the finding editor into the shared component
 * composes a wrong sentence for these three with no failing test. Measured
 * before this block existed: that exact refactor left all 121 tests in this
 * file and its neighbour green, and `errorResponse` appeared exactly once in
 * 3115 lines, for a 500.
 */
describe("a 404 on a section editor is about the report, not the section", () => {
  const cases = [
    {
      name: "summary",
      open: /edit the executive summary/i,
      save: /save summary/i,
      render: (report: Report) => <SummaryEditor report={report} />,
    },
    {
      name: "action items",
      open: /edit the action items/i,
      save: /save action items/i,
      render: (report: Report) => <ActionItemsEditor report={report} />,
    },
    {
      name: "report details",
      open: /edit the overall status and date/i,
      save: /save details/i,
      render: (report: Report) => <ReportDetailsEditor report={report} />,
    },
  ];

  for (const c of cases) {
    it(`keeps the ordinary failure message for the ${c.name} editor`, async () => {
      const user = userEvent.setup();
      stubFetch((_url, init) => {
        if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
          return errorResponse(404, "no such report");
        }
        return jsonResponse(baseReport);
      });

      renderInPage(<Harness initial={baseReport} render={c.render} />);

      await user.click(screen.getByRole("button", { name: c.open }));
      const field = screen.getAllByRole("textbox")[0];
      await user.clear(field);
      await user.type(field, "Something the PM just typed.");
      await user.click(screen.getByRole("button", { name: c.save }));

      // The vague message, which is the honest one here: this section did not
      // vanish, and the PM cannot act on anything more specific.
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /did not save/i,
      );
      // NOT the terminal notice, and NOT a Save switched off for ever.
      expect(
        screen.queryByText(/no longer in the report/i),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: c.save })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
  }
});

/**
 * THE RULE THIS PINS: only a FINDING editor may read a 404 as "this row is
 * gone". `EditorActions` is shared by all four editors, and a 404 from the
 * three section endpoints means the whole REPORT is unavailable, not that a
 * summary went missing.
 *
 * It exists because the rule had nothing enforcing it. Measured: moving the
 * `isNotFound` check out of the finding editor's call site and into
 * `EditorActions` itself left every test in this file and the page-level file
 * green, while telling a PM "This summary is no longer in the report" and
 * switching Save off for good. There was no 404 test on these three editors at
 * all; the single error case in this file is a 500.
 */
describe("a 404 reaching a section editor", () => {
  const sections = [
    {
      name: "summary",
      open: /edit the executive summary/i,
      save: /save summary/i,
      render: (report: Report) => <SummaryEditor report={report} />,
    },
    {
      name: "action items",
      open: /edit the action items/i,
      save: /save action items/i,
      render: (report: Report) => <ActionItemsEditor report={report} />,
    },
    {
      name: "report details",
      open: /edit the overall status and date/i,
      save: /save details/i,
      render: (report: Report) => <ReportDetailsEditor report={report} />,
    },
  ];

  for (const section of sections) {
    it(`keeps the ordinary message and a live Save for ${section.name}`, async () => {
      const user = userEvent.setup();
      stubFetch(() => errorResponse(404, "report not found"));

      renderInPage(<Harness initial={baseReport} render={section.render} />);

      await user.click(screen.getByRole("button", { name: section.open }));
      const field = screen.getAllByRole("textbox")[0];
      await user.clear(field);
      await user.type(field, "Something the PM typed on a phone.");
      await user.click(screen.getByRole("button", { name: section.save }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/so you can try again/i);
      // The claim this editor is not entitled to make.
      expect(alert).not.toHaveTextContent(/no longer in the report/i);
      // And the control is still live, because a retry here CAN work: the
      // report may be back on the next attempt.
      expect(
        screen.getByRole("button", { name: section.save }),
      ).toHaveAttribute("aria-disabled", "false");
    });
  }
});

/**
 * The PM's OWN writes, and why an open editor must not be refused for one.
 *
 * All four editors share one revision and each freezes it when it opens, so
 * before this every write the PM made on this page refused every other editor
 * they had left open. The sequence is ordinary: open the summary, scroll down,
 * fix a finding, save it, come back and tap Save. Refused.
 *
 * What is NOT relaxed is the guarantee that makes the freeze worth having. The
 * cases below come in pairs on purpose: for every refusal removed there is a
 * refusal that must survive, and a version that advances on any movement passes
 * the first half of every pair.
 */
describe("a write the PM made on this page", () => {
  /**
   * A live query plus a server that enforces the revision the way the real one
   * does: a write whose `expected_revision` is not the stored one is refused,
   * an accepted one moves the report on by exactly one.
   *
   * An always-409 stub cannot measure this. The outcome being prevented is a
   * save the server ACCEPTS, so a harness that refuses everything reports every
   * one of these green while the guarantee is fully absent.
   */
  function page() {
    let stored: Report = baseReport;
    const stub = stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") return jsonResponse(stored);
      // The spelling check the add-finding form runs before it creates. It
      // writes nothing and must not move the revision.
      if (url.endsWith("/proofread")) {
        return jsonResponse({ edits: [], checked: true });
      }
      // The create path posts multipart FormData, because a new finding can
      // carry a photo. Every other write posts JSON. Reading only the JSON
      // shape made `JSON.parse` throw on "[object FormData]", the create
      // failed, and the test read as "the announcement did not reach the
      // summary editor" for a request that never landed.
      const raw = init?.body;
      const sent = (
        typeof FormData !== "undefined" && raw instanceof FormData
          ? {
              expected_revision: Number(raw.get("expected_revision")),
            }
          : JSON.parse(String(raw ?? "{}"))
      ) as {
        expected_revision?: number;
        summary?: string;
        action_items_for_gc?: string[];
      };
      if (sent.expected_revision !== stored.revision) {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      stored = {
        ...stored,
        revision: stored.revision + 1,
        ...(sent.summary !== undefined ? { summary: sent.summary } : {}),
        ...(sent.action_items_for_gc !== undefined
          ? { action_items_for_gc: sent.action_items_for_gc }
          : {}),
        ...(method === "DELETE" ? { findings: [] } : {}),
      };
      return jsonResponse(stored);
    });
    return {
      stub,
      /** Somebody else saves, so the stored report moves on under the page. */
      theyEdit: (next: Partial<Report>) => {
        stored = { ...stored, revision: stored.revision + 1, ...next };
      },
      stored: () => stored,
    };
  }

  function BothEditors() {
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
        {/* Guarded, because one of the cases below deletes it: rendering an
          editor for a finding that is gone crashes the whole tree and the
          failure reads as "the summary editor vanished". */}
        {report.findings[0] && (
          <FindingEditor report={report} finding={report.findings[0]}>
            <p>Slab undercut</p>
          </FindingEditor>
        )}
      </>
    );
  }

  const patches = (server: ReturnType<typeof page>) =>
    server.stub.calls.filter((c) => c.method === "PATCH");

  const saveTheActionItems = async (
    user: ReturnType<typeof userEvent.setup>,
  ) => {
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    const boxes = screen.getAllByRole("textbox");
    await user.clear(boxes[boxes.length - 1]);
    await user.type(boxes[boxes.length - 1], "Clear the east approach.");
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /save action items/i }),
      ).not.toBeInTheDocument(),
    );
  };

  it("does not refuse an open editor after the PM saves a DIFFERENT section", async () => {
    // The card's whole subject, driven end to end through two real editors
    // sharing one report.
    const user = userEvent.setup();
    const server = page();
    renderInPage(<BothEditors />);

    // Open the summary FIRST, so its pair freezes at revision 2.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await saveTheActionItems(user);

    const summaryBox = screen.getByRole("textbox");
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    await waitFor(() => expect(patches(server)).toHaveLength(2));
    // THE EXACT INTEGER. "Some newer revision" passes on the wrong value, and
    // the wrong value here is the one that would be refused.
    expect(body(patches(server)[1])).toMatchObject({ expected_revision: 3 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(server.stored().summary).toBe("My version.");
  });

  it("STILL refuses when anything landed before the PM's own write", async () => {
    // The other half of the pair: a version that advances whenever the report
    // moves passes the test above and fails here.
    //
    // NAMED FOR WHAT IT PROVES. An earlier title said "the open editor's own
    // section", which this does not measure: the colleague's edit takes the
    // report to 3 before the PM's own write announces from 3, and the summary
    // editor is frozen at 2, so it is the CONTIGUITY guard that refuses, and it
    // would refuse whichever field the colleague had touched. The section check
    // has its own coverage in `report-editing.test.ts`, where it can be
    // isolated. A title claiming the wrong guard is how a mutation to the other
    // one reads as covered.
    const user = userEvent.setup();
    const server = page();
    const { queryClient } = renderInPage(<BothEditors />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    // Their edit lands in THIS editor's section, and the page picks it up the
    // way a jobsite does: signal drops and returns, the reconnect refetch runs.
    server.theyEdit({
      summary: "Marcus corrected the summary from the office.",
    });
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await waitFor(() =>
      expect(
        queryClient.getQueryData<Report>(getGetReportQueryKey(baseReport.id))
          ?.revision,
      ).toBe(3),
    );

    // Now the PM writes from this page, which advances the report again.
    await saveTheActionItems(user);

    const summaryBox = screen.getByRole("textbox");
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /this report changed while you had this open/i,
    );
    // The frozen 2, not the live 4. Asserting only the alert would also pass if
    // the request were refused for some unrelated reason.
    expect(body(patches(server)[1])).toMatchObject({ expected_revision: 2 });
    expect(server.stored().summary).toBe(
      "Marcus corrected the summary from the office.",
    );
  });

  it("advances NOTHING on a background refetch, however far the report moves", async () => {
    // No write from this page at all: only the cache moving underneath. This is
    // the tap-time baseline the whole design rejects, and the one shortcut that
    // would make the test above pass with three fewer guards.
    const user = userEvent.setup();
    const server = page();
    const { queryClient } = renderInPage(<BothEditors />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    server.theyEdit({ project_name: "Perry's - Katy (renamed)" });
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await waitFor(() =>
      expect(
        queryClient.getQueryData<Report>(getGetReportQueryKey(baseReport.id))
          ?.revision,
      ).toBe(3),
    );

    const summaryBox = screen.getByRole("textbox");
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /this report changed while you had this open/i,
    );
    expect(body(patches(server)[0])).toMatchObject({ expected_revision: 2 });
  });

  it("does not refuse an open editor after the PM saves a FINDING", async () => {
    // The finding patch as the WRITER, which the other cases do not cover.
    // Measured by mutation: reading the token from the response rather than
    // from the request survived every other test in this block, and it makes
    // `advanceOnOwnWrite` return null for every listener, which is the whole
    // defect restored on the path the design calls most adjacent.
    const user = userEvent.setup();
    const server = page();
    renderInPage(<BothEditors />);

    // Summary open first, frozen at 2.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await user.click(screen.getByRole("button", { name: /edit finding 1/i }));
    const title = screen.getByLabelText(/^title$/i);
    await user.clear(title);
    await user.type(title, "Slab edge undercut at grid C4");
    await user.click(screen.getByRole("button", { name: /save finding/i }));
    await waitFor(() => expect(patches(server)).toHaveLength(1));

    const summaryBox = screen.getByRole("textbox", {
      name: /executive summary/i,
    });
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    await waitFor(() => expect(patches(server)).toHaveLength(2));
    expect(body(patches(server)[1])).toMatchObject({ expected_revision: 3 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not refuse an open editor after the PM DELETES a finding", async () => {
    // The delete path announces too, and nothing covered it: reading the token
    // from the rendered report rather than from the request survived every
    // other case in this block. It is also the path whose response can arrive
    // with no body at all, so the branch that DOES carry one is worth pinning.
    const user = userEvent.setup();
    const server = page();
    renderInPage(<BothEditors />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await user.click(screen.getByRole("button", { name: /delete finding/i }));
    await user.click(
      screen.getByRole("button", { name: /delete finding/i, hidden: false }),
    );
    await waitFor(() =>
      expect(
        server.stub.calls.filter((c) => c.method === "DELETE"),
      ).toHaveLength(1),
    );

    const summaryBox = screen.getByRole("textbox", {
      name: /executive summary/i,
    });
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    await waitFor(() => expect(patches(server)).toHaveLength(1));
    expect(body(patches(server)[0])).toMatchObject({ expected_revision: 3 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not refuse an open editor after the PM ADDS a finding", async () => {
    // The create path shares `useApplyReportUpdate` with the section editors
    // but had no announcement test of its own, so reading the token from the
    // response instead of from the request survived here as well.
    const user = userEvent.setup();
    const server = page();
    function WithAddForm() {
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
          <AddFindingSection report={report} />
        </>
      );
    }
    renderInPage(<WithAddForm />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.type(screen.getByLabelText(/^title$/i), "Missing handrail");
    await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
    await user.type(
      screen.getByLabelText(/deficiency/i),
      "No handrail on the east stair.",
    );
    // Both the collapsed trigger and the form's submit read "Add finding"; the
    // submit is the second one on screen once the form is open.
    const addButtons = screen.getAllByRole("button", { name: /add finding/i });
    await user.click(addButtons[addButtons.length - 1]);
    await waitFor(() =>
      expect(
        server.stub.calls.filter(
          (c) => c.method === "POST" && !c.url.endsWith("/proofread"),
        ),
      ).toHaveLength(1),
    );

    const summaryBox = screen.getByRole("textbox", {
      name: /executive summary/i,
    });
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    await waitFor(() => expect(patches(server)).toHaveLength(1));
    expect(body(patches(server)[0])).toMatchObject({ expected_revision: 3 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("seeds the cache BEFORE the editor collapses", async () => {
    // The `await` in front of the cache commit, which nothing else observes.
    // Without it the panel closes over the report as it was before the save and
    // the PM watches their own edit vanish and come back. Every other assertion
    // in this file is behind `waitFor`, which tolerates the extra tick, so the
    // dropped await is invisible to all of them.
    const user = userEvent.setup();
    const server = page();
    const { queryClient } = renderInPage(<BothEditors />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    const summaryBox = screen.getByRole("textbox", {
      name: /executive summary/i,
    });
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    // Read the cache in the SAME commit the editor closes in: the collapse is
    // what marks the end of the awaited work.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /save summary/i }),
      ).not.toBeInTheDocument(),
    );
    expect(
      queryClient.getQueryData<Report>(getGetReportQueryKey(baseReport.id))
        ?.summary,
    ).toBe("My version.");
  });

  it("advances BOTH open editors from one write, not just the first", async () => {
    // Two listeners, one announcement. A publish that stopped after the first
    // subscriber would leave one editor still refusing, which is the defect
    // surviving in half the cases and is invisible with a single editor open.
    const user = userEvent.setup();
    const server = page();
    renderInPage(<BothEditors />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );

    // A THIRD writer, so neither editor under test is the one that saved. The
    // first version of this drove the report forward through the action items
    // editor itself, which closes on its own success, so only the summary's
    // token was ever checked and a publish reaching one listener would have
    // passed.
    await user.click(screen.getByRole("button", { name: /edit finding 1/i }));
    const title = screen.getByLabelText(/^title$/i);
    await user.clear(title);
    await user.type(title, "Slab edge undercut at grid C4");
    await user.click(screen.getByRole("button", { name: /save finding/i }));
    await waitFor(() => expect(patches(server)).toHaveLength(1));

    // BOTH still open, and both must now save against the new revision.
    const summaryBox = screen.getByRole("textbox", {
      name: /executive summary/i,
    });
    await user.clear(summaryBox);
    await user.type(summaryBox, "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await waitFor(() => expect(patches(server)).toHaveLength(2));
    expect(body(patches(server)[1])).toMatchObject({ expected_revision: 3 });

    const itemBoxes = screen.getAllByRole("textbox");
    await user.clear(itemBoxes[itemBoxes.length - 1]);
    await user.type(
      itemBoxes[itemBoxes.length - 1],
      "Clear the east approach.",
    );
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );
    await waitFor(() => expect(patches(server)).toHaveLength(3));
    // The action items editor advanced too, and to the revision the SUMMARY
    // save produced, so it heard both writes rather than only the first.
    expect(body(patches(server)[2])).toMatchObject({ expected_revision: 4 });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

/**
 * An editor left OPEN while the page changes report.
 *
 * The report page renders `/reports/:id` through one route instance, so moving
 * between two reports that are both cached RE-RENDERS rather than remounts.
 * Everything an editor holds survives that: the frozen pair is a ref, `editing`
 * and the draft are state. So the pair has to carry the report it was frozen
 * on, or the editor judges the NEW report's writes against the OLD report's
 * frozen revision.
 *
 * Section keys collide across reports trivially, which is what makes this
 * reachable rather than theoretical: two reports with the same action items key
 * as the same string. Once the old frozen revision matches the new report's
 * live one, an unguarded editor advances onto the new report and its next save
 * carries a revision the server accepts.
 *
 * Not reachable from today's screens, which route every report-to-report move
 * through the dashboard and so do unmount. Pinned because nothing else in the
 * suite would notice the guard being removed: both halves of it survived a
 * mutation battery green.
 */
describe("an editor open while the page moves to another report", () => {
  const reportA: Report = { ...baseReport, id: 5, revision: 2 };
  // Same section content, so `actionItemsKey` is the SAME STRING for both, and
  // the same revision, so the contiguity guard cannot be what refuses.
  const reportB: Report = { ...baseReport, id: 9, revision: 2 };

  let commit:
    | ((
        reportId: number,
        from: number,
        updated: Report | null,
      ) => Promise<void>)
    | null = null;

  function Writer() {
    commit = useCommitOwnWrite();
    return null;
  }

  function Page({ report }: { report: Report }) {
    return (
      <>
        <ActionItemsEditor report={report} />
        <Writer />
      </>
    );
  }

  const patchesTo = (stub: ReturnType<typeof stubFetch>, id: number) =>
    stub.calls.filter((c) => c.method === "PATCH" && c.url.includes(`/${id}`));

  it("does not advance onto the new report's write", async () => {
    const user = userEvent.setup();
    const stub = stubFetch((_url, init) =>
      (init?.method ?? "GET").toUpperCase() === "PATCH"
        ? jsonResponse({ error: "conflict" }, { status: 409 })
        : jsonResponse(reportA),
    );

    const { rerenderWithClient } = renderInPage(<Page report={reportA} />);
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );

    // The page moves to another report WITHOUT remounting, exactly as the route
    // does. Same element shape, so React reconciles rather than rebuilding, and
    // the editor keeps its frozen pair.
    rerenderWithClient(
      <OwnWriteProvider>
        <Page report={reportB} />
      </OwnWriteProvider>,
    );

    // A write on the NEW report, correctly labelled, one revision ahead, with
    // this section's key unchanged. Everything except the report matches.
    await act(async () => {
      await commit!(reportB.id, 2, { ...reportB, revision: 3 });
    });

    const boxes = screen.getAllByRole("textbox");
    await user.clear(boxes[0]);
    await user.type(boxes[0], "My action item.");
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );

    await waitFor(() => expect(patchesTo(stub, reportB.id)).toHaveLength(1));
    // STILL the revision this editor froze on report A, not the 3 that report
    // B's write produced. The exact integer, because "some older revision"
    // passes on the wrong value.
    expect(body(patchesTo(stub, reportB.id)[0])).toMatchObject({
      expected_revision: 2,
    });
  });

  it("does advance once the editor is REOPENED on the new report", async () => {
    // The other half, and the one that fails if the freeze is never refreshed.
    // Reopening is what re-freezes both the pair and the report it belongs to,
    // so an editor the PM opened on the new report must behave normally.
    const user = userEvent.setup();
    let stored: Report = reportB;
    const stub = stubFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() !== "PATCH") {
        return jsonResponse(stored);
      }
      const sent = JSON.parse(String(init?.body ?? "{}")) as {
        expected_revision?: number;
      };
      if (sent.expected_revision !== stored.revision) {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      stored = { ...stored, revision: stored.revision + 1 };
      return jsonResponse(stored);
    });

    const { rerenderWithClient } = renderInPage(<Page report={reportA} />);
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));

    rerenderWithClient(
      <OwnWriteProvider>
        <Page report={reportB} />
      </OwnWriteProvider>,
    );
    // Opened on report B, so the pair freezes against B.
    await user.click(
      screen.getByRole("button", { name: /edit the action items/i }),
    );

    await act(async () => {
      await commit!(reportB.id, 2, { ...reportB, revision: 3 });
    });
    stored = { ...reportB, revision: 3 };

    const boxes = screen.getAllByRole("textbox");
    await user.clear(boxes[0]);
    await user.type(boxes[0], "My action item.");
    await user.click(
      screen.getByRole("button", { name: /save action items/i }),
    );

    await waitFor(() => expect(patchesTo(stub, reportB.id)).toHaveLength(1));
    expect(body(patchesTo(stub, reportB.id)[0])).toMatchObject({
      expected_revision: 3,
    });
  });
});
