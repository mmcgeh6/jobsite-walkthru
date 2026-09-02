import { describe, it, expect, beforeEach, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import type { Finding, Report } from "@workspace/api-client-react";
import {
  renderSignedIn,
  createTestQueryClient,
  stubFetch,
  jsonResponse,
  errorResponse,
  TEST_USER,
  type FetchStub,
} from "@/test/utils";
import { draftKey } from "@/lib/draft-stash";
import { AUTH_QUERY_OPTIONS, noteProbeAnswer } from "@/lib/auth";
import { OwnWriteProvider } from "@/lib/own-write";
import { ReportDetail } from "./report-detail";

/**
 * Card 86bbfrtxt. What this file protects: a finding whose editor is OPEN stays
 * on screen while it is open, whatever the filter says and whatever happened to
 * it in the report.
 *
 * The defect it exists for is a button that destroyed work. Every editor on a
 * report shares one revision, so a single foreign edit refuses every open
 * editor's save, and the PM is offered "Load the latest version". Tapping it
 * fetched a report in which this finding had moved out of the active filter, or
 * had gone entirely, so the page stopped drawing the card. The card owns
 * `editing`, the draft and the conflict state, so the banner, the offer and the
 * paragraph the PM typed all left with it, and nothing said why.
 *
 * Everything here drives the PAGE rather than the editor, and that is forced by
 * the defect rather than chosen: the card cannot see the list that removes it,
 * so a test that renders the card alone cannot reach any of this.
 *
 * Every assertion carries a control. A presence assertion on its own passes on
 * a page that never filtered anything, and an absence assertion passes on a
 * page that rendered nothing at all, which is a shape this repository has
 * shipped more than once.
 */

const finding = (
  id: number,
  title: string,
  status: Finding["status"],
): Finding => ({
  id,
  display_order: id,
  timestamp: "00:42",
  title,
  location: "East bay",
  description: `Stored text for ${title}.`,
  status,
  trade: "Concrete",
  screenshot_url: null,
  added_on: "2026-08-07",
  screenshot_rotation: 0 as const,
  frames: {
    available: false as const,
    count: 0 as const,
    reason: "never_captured" as const,
  },
});

const SLAB = finding(12, "Slab undercut", "NOT READY");
const FLASHING = finding(13, "Roof flashing", "NOT READY");
/**
 * THE CONTROL FINDING, and it is not decoration.
 *
 * It is excluded by the filter every test here applies, and nobody ever opens
 * its editor. Without it, "the pinned card is on screen" passes just as well on
 * a page that stopped filtering altogether, which is the single most likely way
 * for this fix to be wrong. It also kills a second mutant on its own: pinning
 * on MOUNT rather than on open puts every card on screen, and this one is the
 * assertion that notices.
 */
const GUTTER = finding(14, "Gutter fall", "COMPLETE");

const REPORT: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [SLAB, FLASHING, GUTTER],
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
 * The report the reload brings back MUST differ from the one already on screen.
 *
 * If every GET answers with the same body the comparison decides this section
 * did not change, no card was ever in danger, and the test asserts the presence
 * of something nothing threatened. The flag is flipped inside the PATCH arm so
 * the swap happens at exactly the moment the conflict does.
 */
function stubConflictThen(after: Report) {
  let conflicted = false;
  return stubFetch((url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "PATCH") {
      conflicted = true;
      return errorResponse(409, "revision moved");
    }
    if (url.startsWith("/api/reports/5"))
      return jsonResponse(conflicted ? after : REPORT);
    if (url.includes("/auth/"))
      return jsonResponse({ user: null }, { status: 401 });
    return jsonResponse({ total_reports: 1 });
  });
}

beforeEach(() => {
  /**
   * The draft stash is sessionStorage, and jsdom keeps one per FILE, not per
   * test. Without this, a draft left by an earlier test is restored when the
   * next one opens the same finding, the restored draft is paired with no
   * anchor, and the conflict panel takes the `anchorUnknown` branch instead of
   * the one under test.
   *
   * Not defensive tidying. Measured: the reload-suppression test below passed
   * with its own subject deleted from the component, because the panel it
   * asserts the absence of was never the panel that rendered. Isolated with
   * `-t` it failed correctly, which is the worst version of this: the file was
   * green and the test was inert.
   */
  window.sessionStorage.clear();
  // wouter reads the real location and ReportDetail parses the id out of it.
  // Without this the route does not match, reportId is 0, the query never runs,
  // and the failure arrives as a 20 second timeout rather than as anything a
  // reader can act on.
  window.history.pushState({}, "", "/reports/5");
});

/** Open the given finding's editor and type into its Deficiency box. */
async function openAndType(
  user: ReturnType<typeof userEvent.setup>,
  order: number,
  text: string,
) {
  await user.click(
    screen.getByRole("button", {
      name: new RegExp(`edit finding ${order}`, "i"),
    }),
  );
  const box = within(editorFor(order)).getByLabelText("Deficiency");
  await user.clear(box);
  await user.type(box, text);
}

/**
 * The open editor for one finding, found through the only text that names it.
 *
 * Queried by content rather than by a test id because the alternative is
 * indexing into `getAllByRole`, and an index silently follows the rendered
 * order this fix deliberately changes. A query that names the finding cannot
 * quietly start pointing at its neighbour.
 */
function editorFor(order: number): HTMLElement {
  const heading = screen.getByText(new RegExp(`Editing finding #${order}\\b`));
  const panel = heading.closest("div.space-y-4");
  if (!panel) throw new Error(`no open editor for finding ${order}`);
  return panel as HTMLElement;
}

/** Tap a readiness filter. Confirms nothing; the caller asserts. */
async function filterTo(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
) {
  await user.click(screen.getByRole("button", { name: label }));
}

async function reload(
  user: ReturnType<typeof userEvent.setup>,
  stub: FetchStub,
) {
  const before = stub.callsTo("/api/reports/5").length;
  await user.click(
    screen.getByRole("button", { name: /load the latest version/i }),
  );
  // A reload that never left the building would otherwise read as a pass: the
  // card is on screen either way, because nothing arrived to remove it.
  await waitFor(() =>
    expect(stub.callsTo("/api/reports/5").length).toBeGreaterThan(before),
  );
}

describe("a finding whose status changes under an open editor", () => {
  it("keeps the card, the conflict banner and the typed text on screen", async () => {
    const user = userEvent.setup();
    // The other person moves this finding out of the filter the PM is using.
    const moved: Report = {
      ...REPORT,
      revision: 3,
      findings: [{ ...SLAB, status: "COMPLETE" }, FLASHING, GUTTER],
    };
    const stub = stubConflictThen(moved);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");

    await openAndType(user, 12, "The rebar is exposed along the whole edge.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);

    await reload(user, stub);

    // The three things the button used to destroy.
    const panel = editorFor(12);
    expect(panel).toBeInTheDocument();
    expect(
      screen.getByText(/this report changed while you had this open/i),
    ).toBeInTheDocument();
    expect(within(panel).getByLabelText("Deficiency")).toHaveValue(
      "The rebar is exposed along the whole edge.",
    );

    // Said out loud, because a card the filter excludes appearing with no
    // explanation reads as a broken filter rather than as a kindness.
    expect(screen.getByText(/Editing · Complete/i)).toBeInTheDocument();
    // And NOT the terminal label: this finding still exists.
    expect(
      screen.queryByText(/no longer in the report/i),
    ).not.toBeInTheDocument();

    // THE CONTROL. Same filter, nobody editing it, still gone. Without this the
    // whole test passes on a page that stopped filtering.
    expect(screen.queryByText("Gutter fall")).not.toBeInTheDocument();
  });

  it("counts the kept card as shown rather than hidden", async () => {
    const user = userEvent.setup();
    const moved: Report = {
      ...REPORT,
      revision: 3,
      findings: [{ ...SLAB, status: "COMPLETE" }, FLASHING, GUTTER],
    };
    const stub = stubConflictThen(moved);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // TWO cards are on screen: the one that still matches, and the one kept
    // because its editor is open. Counting only what MATCHES says "1 of 3, 2
    // hidden" while the PM is looking at two, which makes the control they just
    // used look broken. Only the untouched control finding is really hidden.
    await waitFor(() =>
      expect(
        screen.getByText(/Showing 2 of 3\. 1 hidden by this filter\./i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Gutter fall")).not.toBeInTheDocument();
  });

  it("leaves a deleted finding out of the count entirely", async () => {
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // The other direction, and the one that goes NEGATIVE if the count is taken
    // from what is drawn. A finding the report no longer holds is not part of
    // the "of N" at all: two remain, one matches, one is hidden. Counting the
    // rendered cards gives two shown out of two and the line vanishes.
    await waitFor(() =>
      expect(
        screen.getByText(/Showing 1 of 2\. 1 hidden by this filter\./i),
      ).toBeInTheDocument(),
    );
    // THE ASSERTION THAT MAKES THIS A TEST OF THE FIX. Without it the whole
    // test passes on the unfixed page byte for byte, because there the deleted
    // finding is simply gone and the same two numbers fall out. Measured: with
    // both source files reverted, 11 of 13 tests here fail and this was one of
    // the two that did not.
    expect(within(editorFor(12)).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
  });
});

describe("a finding deleted under an open editor", () => {
  it("says it is gone, keeps the text, and refuses to save it", async () => {
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");

    // TWO editors open, in the SAME render, and that is what makes the control
    // below mean anything. A control in a separate test cannot tell "Save was
    // switched off" from "the editor never rendered at all".
    await openAndType(user, 13, "The flashing lifted at the parapet.");
    await openAndType(user, 12, "The rebar is exposed along the whole edge.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);

    await reload(user, stub);

    const gone = editorFor(12);
    expect(
      within(gone).getByText(/this finding is no longer in the report/i),
    ).toBeInTheDocument();
    expect(within(gone).getByLabelText("Deficiency")).toHaveValue(
      "The rebar is exposed along the whole edge.",
    );

    // Save is STILL RENDERED and switched off, not removed. At 390px the row is
    // a column with Save above Cancel, so removing Save moves the discard
    // control up into the coordinates Save just left, under a thumb already
    // travelling toward it.
    const deadSave = within(gone).getByRole("button", {
      name: /save finding/i,
    });
    expect(deadSave).toHaveAttribute("aria-disabled", "true");
    // The reason, not just the dimming. A screen reader otherwise gets
    // "button, dimmed" and no way to find out why.
    expect(within(gone).getByText("No longer in the report.")).toHaveAttribute(
      "id",
      deadSave.getAttribute("aria-describedby"),
    );

    // THE CONTROL, same render, same page: the other open editor is untouched.
    const liveSave = within(editorFor(13)).getByRole("button", {
      name: /save finding/i,
    });
    expect(liveSave).toHaveAttribute("aria-disabled", "false");

    // AND IT MUST STOP LOOKING LIKE THE LIVE ONE. Switching a control off only
    // in the accessibility tree leaves a full-contrast primary button that
    // swallows every tap for ever, which is the shape this file's own comments
    // record as the defect a previous card removed. `loadingTheirs` gets away
    // with full contrast because a spinner explains it and it lasts seconds;
    // this state never clears.
    //
    // The fill class is read off the LIVE button rather than written out here,
    // so this cannot go stale against the button primitive, and so no class
    // name is quoted into a file Tailwind scans as source.
    const liveFill = liveSave.className
      .split(" ")
      .find((klass) => klass.startsWith("bg-"));
    expect(liveFill).toBeTruthy();
    expect(deadSave.className.split(" ")).not.toContain(liveFill);
    // Exact class TOKENS, not a substring. The button primitive already ships
    // a `disabled:` variant of this same utility, so a substring match is true
    // of every button on the page and asserts nothing at all.
    const dim = "opacity-50";
    expect(deadSave.className.split(" ")).toContain(dim);
    expect(liveSave.className.split(" ")).not.toContain(dim);
  });

  it("labels the dead card, and does not also claim it is merely filtered", async () => {
    // A MEASURED SURVIVING MUTANT. Collapsing the card label's two branches so
    // an orphan carries the editing tag as well left all 950 frontend tests
    // green, and the card then says two contradictory things about itself at
    // once. Every other deleted-finding test asserts the notice is PRESENT and
    // none asserts the wrong label is absent.
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    expect(screen.getByText(/^No longer in the report$/i)).toBeInTheDocument();
    expect(screen.queryByText(/Editing ·/i)).not.toBeInTheDocument();

    // The CHROME carries it too, so the card is distinguishable while
    // scrolling rather than only by stopping to read. Colour is never the only
    // signal: the label above says it in words, and this is the reinforcement.
    const card = (el: HTMLElement | null) => el?.closest("div.border-2");
    const dead = card(screen.getByText(/^No longer in the report$/i));
    const live = card(screen.getByText("Roof flashing"));
    const mark = "border-destructive";
    expect(dead?.className.split(" ")).toContain(mark);
    // The control, in the same render: a card that still exists is unmarked, so
    // this cannot pass on a page that marks every card.
    expect(live?.className.split(" ")).not.toContain(mark);
  });

  it("shows only the terminal alert, not the conflict banner underneath it", async () => {
    // Both are role="alert", both border-2 p-3, both open with a sentence about
    // the changes still being here, and they differ only in hue. Worse, what
    // the amber one says here is false by implication: nothing was saved is an
    // invitation to retry, and this row can never accept one.
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    // CONTROL: the amber banner really was on screen a moment ago, so its
    // absence below is a suppression rather than a banner that never rendered.
    expect(
      await screen.findByText(/this report changed while you had this open/i),
    ).toBeInTheDocument();

    await reload(user, stub);

    expect(
      screen.queryByText(/this report changed while you had this open/i),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/this finding is no longer in the report/i),
    ).toBeInTheDocument();
  });

  it("catches focus when the control the PM used is the one that disappears", async () => {
    // MEASURED: replacing the focus catch with a no-op left all 121 tests in
    // both files green. Nothing asserted where focus goes after a deletion.
    // Two removals happen in that commit: the reload button itself, and the
    // verdict watcher closing the panel and handing focus back to a button that
    // is no longer rendered.
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    const notice = screen
      .getByText(/this finding is no longer in the report/i)
      .closest('[role="alert"]');
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(notice);
  });

  it("does not yank the caret out of a sentence the PM is still typing", async () => {
    // The control for the test above, and the reason the catch is conditional
    // rather than unconditional. Forcing the move would take the caret away
    // mid-sentence, which is the failure this file spends most of its focus
    // handling avoiding.
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);

    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    // Back into the field WHILE the reload is in flight, which is exactly what
    // a PM does on a connection that takes seconds to answer.
    const field = within(editorFor(12)).getByLabelText("Deficiency");
    field.focus();
    await waitFor(() =>
      expect(
        screen.getByText(/this finding is no longer in the report/i),
      ).toBeInTheDocument(),
    );

    expect(document.activeElement).toBe(field);
  });

  it("keeps the LAST version of a finding, not the one from when the editor opened", async () => {
    // MEASURED SURVIVING MUTANT: narrowing the snapshot write to fill once kept
    // every test green, because no fixture changed a finding before deleting it.
    //
    // What is observable is narrower than it first looks, and the first version
    // of this test asserted the wrong thing. A rename does NOT show up in the
    // fields: those are bound to the PM's draft, which is deliberately frozen
    // while the editor is open. The snapshot surfaces through the editor's own
    // heading, which carries `display_order`, and the server renumbers on any
    // status edit. So a stale snapshot mislabels the card the PM is typing in.
    const user = userEvent.setup();
    const moved = { ...SLAB, display_order: 3 };
    // Counted on the REPORT reads rather than flagged by the PATCH arm. A flag
    // the PATCH resets replays the same stage for every save, so the second
    // reload would fetch the renumber again and never reach the delete.
    let reads = 0;
    const stub = stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") return errorResponse(409, "revision moved");
      if (url.startsWith("/api/reports/5")) {
        reads += 1;
        // 1: the initial load. 2: somebody else's edit renumbers this finding,
        // which still exists. 3 onward: they delete it.
        if (reads === 1) return jsonResponse(REPORT);
        if (reads === 2)
          return jsonResponse({
            ...REPORT,
            revision: 3,
            findings: [moved, FLASHING, GUTTER],
          });
        return jsonResponse({ ...REPORT, revision: 4, findings: [FLASHING] });
      }
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);

    await reload(user, stub);
    // The renumber has landed and the finding still exists.
    expect(await screen.findByText(/Editing finding #3\b/)).toBeInTheDocument();

    // A second save brings the reload control back: the first reload replaced
    // it with the comparison panel, and starting a new save clears that.
    await user.click(
      within(editorFor(3)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByRole("button", { name: /load the latest version/i });
    await reload(user, stub);

    expect(
      screen.getByText(/this finding is no longer in the report/i),
    ).toBeInTheDocument();
    // The LAST state anybody saw, not the one from editor-open. Write-once
    // leaves this reading #12, mislabelling the card the draft belongs to.
    expect(screen.getByText(/Editing finding #3\b/)).toBeInTheDocument();
    expect(screen.queryByText(/Editing finding #12\b/)).not.toBeInTheDocument();
  });

  it("says so when the deletion arrives with no tap at all", async () => {
    // THE LIKELIEST PRODUCTION PATH, and it was the one path with no test. The
    // report query runs on React Query defaults, so it refetches on window
    // focus and on reconnect. A PM who takes a photo of the thing they are
    // describing and comes back gets the other person's delete delivered with
    // no press of anything.
    const user = userEvent.setup();
    let deleted = false;
    stubFetch((url) => {
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(
          deleted
            ? { ...REPORT, revision: 3, findings: [FLASHING, GUTTER] }
            : REPORT,
        );
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");

    deleted = true;
    // A reconnect, not a synthesised window focus event. React Query's managers
    // do not listen for one on `window`, so firing it drives nothing and the
    // test would fail for a reason that has nothing to do with the feature.
    // This is the technique the rest of the suite already uses.
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);

    expect(
      await screen.findByText(/this finding is no longer in the report/i),
    ).toBeInTheDocument();
    expect(within(editorFor(12)).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    // No save was ever attempted, so there is no conflict to report either.
    expect(
      screen.queryByText(/this report changed while you had this open/i),
    ).not.toBeInTheDocument();
  });

  it("keeps both cards when two open findings are deleted at once", async () => {
    // `orphaned` is built by walking the pinned Set, whose order is pin
    // insertion, not report order. With one orphan nothing observes that.
    const user = userEvent.setup();
    const deleted: Report = { ...REPORT, revision: 3, findings: [GUTTER] };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 13, "Parapet flashing lifted.");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // Both drafts survive, each reachable by the finding it belongs to rather
    // than by index, and each carries its own notice.
    expect(within(editorFor(12)).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    expect(within(editorFor(13)).getByLabelText("Deficiency")).toHaveValue(
      "Parapet flashing lifted.",
    );
    expect(
      screen.getAllByText(/this finding is no longer in the report/i),
    ).toHaveLength(2);
    // Pin insertion order, which is the order they were opened in.
    const open = screen
      .getAllByText(/Editing finding #\d+/)
      .map((node) => node.textContent);
    expect(open[0]).toMatch(/#13\b/);
    expect(open[1]).toMatch(/#12\b/);
  });

  it("puts the deleted card first, where it can be explained", async () => {
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");
    await openAndType(user, 13, "Parapet flashing lifted.");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // A finding the report no longer holds has no server position, so appending
    // it to the end is the obvious implementation and it survives every other
    // assertion in this file. Reading the order is what kills it.
    const open = screen
      .getAllByText(/Editing finding #\d+/)
      .map((node) => node.textContent);
    expect(open[0]).toMatch(/#12\b/);
    expect(open[1]).toMatch(/#13\b/);
  });

  it("does not offer to load a version of something that is gone", async () => {
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    const gone = editorFor(12);
    // Left alone, the reload resolves, compares the frozen key against the one
    // an absent finding produces, decides the section changed, and renders the
    // PM's own stale values under a heading reading "Their version" beside a
    // sentence telling them to save again. Three lies in one panel.
    expect(within(gone).queryByText("Their version")).not.toBeInTheDocument();
    expect(
      within(gone).queryByRole("button", { name: /load the latest version/i }),
    ).not.toBeInTheDocument();
  });

  it("refuses the save for real, not only in the accessibility tree", async () => {
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // `aria-disabled` does not stop a click and does not stop Enter, and
    // `pointer-events-none` stops only the finger. The handler guard is the
    // actual refusal, and a mutant that leaves the attribute, the styling and
    // the reason all in place while dropping the guard passes every other
    // assertion in this file and still PATCHes a row that no longer exists.
    const patchesBefore = stub.calls.filter((c) => c.method === "PATCH").length;
    const deadSave = within(editorFor(12)).getByRole("button", {
      name: /save finding/i,
    });
    deadSave.focus();
    await user.keyboard("{Enter}");
    await user.click(deadSave);

    expect(stub.calls.filter((c) => c.method === "PATCH")).toHaveLength(
      patchesBefore,
    );
  });

  it("keeps the card when the deleted finding was the only one", async () => {
    const user = userEvent.setup();
    // THE FIXTURE THAT BREAKS THE OBVIOUS IMPLEMENTATION. Every other test here
    // has three findings, so the page always reaches the branch that draws the
    // list. With one finding, deleting it drops `report.findings.length` to
    // zero, and a page that asks THAT rather than what it is about to render
    // announces an empty report and unmounts the editor, destroying the draft
    // this whole card exists to protect.
    const only: Report = { ...REPORT, findings: [SLAB] };
    let conflicted = false;
    const stub = stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        conflicted = true;
        return errorResponse(409, "revision moved");
      }
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(
          conflicted ? { ...only, revision: 3, findings: [] } : only,
        );
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    expect(
      screen.getByText(/this finding is no longer in the report/i),
    ).toBeInTheDocument();
    expect(within(editorFor(12)).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    // The competing message, which is the failure this test is named for.
    expect(
      screen.queryByText("No specific findings documented."),
    ).not.toBeInTheDocument();
  });
});

describe("a card nobody was editing", () => {
  it("does not drag focus to the top when it leaves on its own", async () => {
    // MEASURED SURVIVING MUTANT. Arming the focus recovery at the top of the
    // page's open/close handler rather than where a pin is actually released
    // arms it on EVERY editor unmount, because the cleanup fires for opened and
    // never-opened editors alike. A background refetch that drops any card the
    // PM never touched then jumps focus to the findings heading and scrolls a
    // 390px screen for no reason at all.
    //
    // Nothing focused is the state this reaches on a phone: the PM has scrolled
    // rather than tapped. It is also the state the recovery guard cannot
    // distinguish from "the focused element was just destroyed", which is
    // exactly why the arming has to be precise instead.
    let dropped = false;
    stubFetch((url) => {
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(
          dropped
            ? { ...REPORT, revision: 3, findings: [SLAB, GUTTER] }
            : REPORT,
        );
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Roof flashing")).toBeInTheDocument();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    dropped = true;
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);

    await waitFor(() =>
      expect(screen.queryByText("Roof flashing")).not.toBeInTheDocument(),
    );
    // CONTROL that this is a real removal and not an empty page: the other two
    // findings are still drawn.
    expect(screen.getByText("Slab undercut")).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("closing a kept editor", () => {
  it("lets the filter take the card back, and does not strand focus", async () => {
    const user = userEvent.setup();
    const moved: Report = {
      ...REPORT,
      revision: 3,
      findings: [{ ...SLAB, status: "COMPLETE" }, FLASHING, GUTTER],
    };
    const stub = stubConflictThen(moved);

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // TWO taps, and asserting the transition rather than the end state. The
    // draft is dirty by construction here, so the first tap only primes the
    // discard: a test that expected the card to be gone after one tap would
    // fail, and the obvious repair, not typing at all, removes the very thing
    // that made the finding stop matching the filter.
    const cancel = within(editorFor(12)).getByRole("button", {
      name: /cancel/i,
    });
    await user.click(cancel);
    expect(screen.getByText("Slab undercut")).toBeInTheDocument();

    await user.click(
      within(editorFor(12)).getByRole("button", { name: /discard changes/i }),
    );

    await waitFor(() =>
      expect(screen.queryByText("Slab undercut")).not.toBeInTheDocument(),
    );
    // The card that held focus has just gone. Landing on <body> drops a
    // keyboard or screen reader user at the top of the document with nothing
    // said, which is the failure this page carries a heading ref to prevent.
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent).toMatch(
      /inspection log & findings/i,
    );

    // CONTROL: the finding nobody edited is still subject to the same filter,
    // so the page did not simply stop filtering on the way through.
    expect(screen.getByText("Roof flashing")).toBeInTheDocument();
    expect(screen.queryByText("Gutter fall")).not.toBeInTheDocument();
  });

  it("does not strand focus when the PM's own save moves the card out of the filter", async () => {
    // THE CASE A CALL-SITE DECISION CANNOT SEE, and the most ordinary one on
    // this page. A status save is exactly what the filter selects on, so the
    // single most common successful edit is the one that removes its own card.
    // Everything the close handler knows about which findings match comes from
    // the render BEFORE the save landed, where this finding still matched, so a
    // handler that decides there is nothing to catch is wrong precisely when it
    // matters.
    const user = userEvent.setup();
    const saved: Report = {
      ...REPORT,
      revision: 3,
      findings: [{ ...SLAB, status: "COMPLETE" }, FLASHING, GUTTER],
    };
    let done = false;
    stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        done = true;
        return jsonResponse(saved);
      }
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(done ? saved : REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await filterTo(user, "Not Ready");
    await user.click(screen.getByRole("button", { name: /edit finding 12/i }));

    await user.click(within(editorFor(12)).getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "COMPLETE" }));
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );

    await waitFor(() =>
      expect(screen.queryByText("Slab undercut")).not.toBeInTheDocument(),
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent).toMatch(
      /inspection log & findings/i,
    );
  });
});

describe("a save that lands on a row the server has already dropped", () => {
  it("does not tell the PM to try again forever", async () => {
    const user = userEvent.setup();
    // The race the conflict path cannot catch: the delete has landed on the
    // server and this client's report has not caught up, so the revision check
    // passes and the row lookup fails. A 404, not a 409.
    const stub = stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") return errorResponse(404, "no such finding");
      if (url.startsWith("/api/reports/5")) return jsonResponse(REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );

    const gone = editorFor(12);
    expect(
      await within(gone).findByText(/this finding is no longer in the report/i),
    ).toBeInTheDocument();
    // The advice that cannot work, no matter how many times it is taken.
    expect(
      within(gone).queryByText(/so you can try again/i),
    ).not.toBeInTheDocument();

    // THE HALF THAT WAS MISSING. Changing the message and leaving the control
    // live is not a fix: the PM is told it is hopeless beside a Save that still
    // works, and every further tap sends another request that cannot succeed.
    // Asserting one PATCH after ONE tap proves nothing about that, because one
    // tap is all that had happened.
    const deadSave = within(gone).getByRole("button", {
      name: /save finding/i,
    });
    expect(deadSave).toHaveAttribute("aria-disabled", "true");
    await user.click(deadSave);
    deadSave.focus();
    await user.keyboard("{Enter}");
    expect(stub.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);

    // The reload goes too: there is nothing left for it to find out, and left
    // in it would render the PM's own stale text under "Their version".
    expect(
      within(gone).queryByRole("button", { name: /load the latest version/i }),
    ).not.toBeInTheDocument();
  });

  it("still says try again for a failure that a retry could fix", async () => {
    const user = userEvent.setup();
    stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") return errorResponse(500, "boom");
      if (url.startsWith("/api/reports/5")) return jsonResponse(REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );

    expect(
      await within(editorFor(12)).findByText(/so you can try again/i),
    ).toBeInTheDocument();
  });
});

describe("the registration an editor leaves behind", () => {
  it("is cleared when the editor unmounts without being cancelled", async () => {
    // The mutation this kills: drop the unmount cleanup and keep only the three
    // handlers. Every test above closes an editor through Cancel or leaves it
    // open, so all of them stay green while a pin outlives its editor and draws
    // a card the filter excludes with no editor in it.
    //
    // Pinned at COMPONENT level. The unmount that motivates the cleanup is the
    // page replacing its whole findings list from the error branch while
    // staying mounted itself, and this does not drive that; it drives the same
    // lifecycle by hand. Said plainly rather than claimed, because a comment
    // naming a path the test does not take is how a guard stops being checked.
    const user = userEvent.setup();
    const onEditingChange = vi.fn();
    const { FindingEditor } = await import("@/components/report-editors");

    stubFetch((url) => {
      if (url.startsWith("/api/reports/5")) return jsonResponse(REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    const { unmount } = renderSignedIn(
      // The provider is local to this one bare render. Every other test in
      // this file renders the real page, which brings its own, and that is
      // what makes them the proof that the page actually has it.
      <OwnWriteProvider>
        <FindingEditor
          report={REPORT}
          finding={SLAB}
          onEditingChange={onEditingChange}
        >
          <p>Slab undercut</p>
        </FindingEditor>
      </OwnWriteProvider>,
    );

    await user.click(screen.getByRole("button", { name: /edit finding 12/i }));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);

    unmount();
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
  });
});

/**
 * Card 86bbjteuk. What this block protects: the text on an orphaned card can
 * become a new finding without being retyped, and no path through that rescue
 * destroys the last copy of it.
 *
 * Everything here drives the PAGE, and that is forced rather than chosen. The
 * source and the destination are siblings that cannot see each other, the
 * destination is rendered earlier in the tree, and the draft travels through
 * the page between them. A test that renders either component alone cannot
 * reach any of this.
 */
describe("a draft on a deleted finding", () => {
  /** Orphan finding 12 with `text` typed into it, and hand the stub back. */
  async function orphanWithText(
    user: ReturnType<typeof userEvent.setup>,
    text: string,
  ) {
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, text);
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);
    await within(editorFor(12)).findByText(
      /this finding is no longer in the report/i,
    );
    return stub;
  }

  const rescueButton = (order: number) =>
    within(editorFor(order)).getByRole("button", {
      name: /start a new finding with this text/i,
    });

  const addForm = () => screen.getByRole("region", { name: /new finding/i });

  /** A refusal must always leave a way back in. */
  function expectStillOffering(order: number) {
    expect(
      within(editorFor(order)).getByRole("button", {
        name: /start a new finding with this text/i,
      }),
    ).toBeInTheDocument();
  }

  const stashed = () =>
    window.sessionStorage.getItem(draftKey(TEST_USER.id, 5, "new-finding"));

  it("moves every field into the add-finding form, and into its stash", async () => {
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed along the whole edge.");

    await user.click(rescueButton(12));

    // EVERY field, not just the one that was typed into. Seeding only the
    // description while resetting title, location and trade is a one-line
    // mutation that a "the text arrived" assertion survives untouched.
    const region = addForm();
    expect(within(region).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed along the whole edge.",
    );
    expect(within(region).getByLabelText("Title")).toHaveValue("Slab undercut");
    expect(within(region).getByLabelText("Location")).toHaveValue("East bay");
    // The add form labels this one "Trade (optional)", the finding editor
    // labels it "Trade". Matching loosely on purpose: the assertion is about
    // the VALUE arriving, and pinning the add form's label wording here would
    // make a copy change fail a test about seeding.
    expect(within(region).getByLabelText(/^trade\b/i)).toHaveValue("Concrete");

    /**
     * THE DURABILITY HALF, and it is the point of the whole design.
     *
     * Leaving the rescued draft in React state alone passes every assertion
     * above and loses the text on the next reload, which is the failure the
     * stash exists to prevent. The raw key is read rather than `hasDraft`, so
     * the test is not asking the module under test whether it worked.
     */
    await waitFor(() =>
      expect(stashed()).toContain("Rebar exposed along the whole edge."),
    );
  });

  it("carries the STATUS across, which the default would hide", async () => {
    /**
     * Finding 14 is COMPLETE; the add form defaults to NOT READY. Every other
     * assertion in this block uses finding 12, which is NOT READY, so a
     * handover that dropped the status entirely would land on the default and
     * look right in all of them. This is the only fixture that can tell.
     *
     * It matters beyond tidiness: status is what a general contractor reads to
     * decide whether to send somebody. A rescue that silently reset a finished
     * item to NOT READY would put a false problem in a client's report.
     */
    const user = userEvent.setup();
    const deleted: Report = { ...REPORT, revision: 3, findings: [SLAB] };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Gutter fall")).toBeInTheDocument();
    await openAndType(user, 14, "The fall is short of the outlet.");
    await user.click(
      within(editorFor(14)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);
    await within(editorFor(14)).findByText(
      /this finding is no longer in the report/i,
    );

    await user.click(
      within(editorFor(14)).getByRole("button", {
        name: /start a new finding with this text/i,
      }),
    );

    // The stash is the honest place to read it: the control is a Radix Select
    // whose value lives in a trigger, and the stored record is what the next
    // reload would restore anyway.
    await waitFor(() => expect(stashed()).toContain("COMPLETE"));
    expect(stashed()).toContain("The fall is short of the outlet.");
  });

  it("keeps the rescued text in the SOURCE stash too, so nothing rests on one copy", async () => {
    /**
     * THE INVARIANT THE WHOLE DESIGN RESTS ON, and it was unasserted until the
     * cross-model review of this diff pointed that out.
     *
     * Acceptance can only ever mean the destination scheduled a state update,
     * never that its write landed: `writeDraft` reports a quota or
     * private-mode failure and the hook then clears its own key. So the source
     * keeps its copy. Clearing it on acceptance passes every other test in
     * this file, which is exactly why this one exists.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    const sourceKey = draftKey(TEST_USER.id, 5, "finding-12");
    expect(window.sessionStorage.getItem(sourceKey)).toContain(
      "Rebar exposed.",
    );

    await user.click(rescueButton(12));
    await waitFor(() => expect(stashed()).toContain("Rebar exposed."));

    // Both copies, after the card has gone.
    await waitFor(() =>
      expect(
        screen.queryByText(/Editing finding #12\b/),
      ).not.toBeInTheDocument(),
    );
    expect(window.sessionStorage.getItem(sourceKey)).toContain(
      "Rebar exposed.",
    );
  });

  it("lands focus on the heading when the form was ALREADY open, and does not hijack the next open", async () => {
    /**
     * An open but empty add form is an accepted rescue, not a rare one: the PM
     * taps Add finding, types nothing, then decides to rescue instead.
     *
     * `setEditing(true)` on an open form is not a transition, so the focus
     * hook never runs. That fails twice over. Focus never reaches the heading
     * for this rescue, and the deferred getter is never consumed, so it
     * survives to redirect the NEXT ordinary open: a PM taps Add finding to
     * type and is put on a heading instead of the field. The second half is
     * the one no single-rescue assertion can see.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    const region = () => screen.getByRole("region", { name: /new finding/i });
    expect(within(region()).getByLabelText("Deficiency")).toHaveValue("");

    await user.click(rescueButton(12));

    expect(within(region()).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: /^new finding$/i }),
    );

    // THE SECOND HALF. Close and reopen normally: the PM is about to type, so
    // they must land in the first field, not back on the heading.
    await user.click(
      within(region()).getByRole("button", { name: /^cancel$/i }),
    );
    await user.click(
      within(region()).getByRole("button", { name: /^discard changes$/i }),
    );
    await user.click(screen.getByRole("button", { name: /add finding/i }));

    expect(document.activeElement).toBe(
      within(region()).getByLabelText(/^title$/i),
    );
  });

  it("keeps a photo the PM already attached, and does not refuse over it", async () => {
    /**
     * Two mutations live here and both destroy work silently.
     *
     * Seeding `photo: null` throws away a picture the PM took on the jobsite,
     * which is the one thing in this form they cannot retype. And counting a
     * photo as "unsaved text in the way" refuses the rescue over a conflict
     * that does not exist, because the seed carries no photo of its own: the
     * rescued finding's SCREENSHOT is what cannot travel, not a picture
     * attached here.
     *
     * `newFindingIsDirty` returns true for a photo alone, so the refusal has
     * to test the draft with the photo stripped, and nothing without a File
     * fixture can tell whether it does.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.upload(
      within(addForm()).getByLabelText(/photo/i),
      new File([new Uint8Array(2048)], "east-bay.jpg", { type: "image/jpeg" }),
    );
    expect(
      within(addForm()).getByRole("button", { name: /remove photo/i }),
    ).toBeInTheDocument();

    await user.click(rescueButton(12));

    // ACCEPTED, and the card going away is what says so: a refusal keeps the
    // orphan exactly where it was. Querying the editor for a refusal message
    // cannot work here, because on the accepted path there is no editor left
    // to query.
    await waitFor(() =>
      expect(
        screen.queryByText(/Editing finding #12\b/),
      ).not.toBeInTheDocument(),
    );
    expect(within(addForm()).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    // And the picture is still attached.
    expect(
      within(addForm()).getByRole("button", { name: /remove photo/i }),
    ).toBeInTheDocument();
  });

  it("does not arrive on a form whose Discard is already primed", async () => {
    /**
     * ONE TAP FROM LOSING THE RESCUED PARAGRAPH, and every part of the setup
     * is an ordinary thing to do.
     *
     * A photo alone makes the add form dirty, so tapping Cancel once primes
     * the Discard. The PM changes their mind and leaves it primed. The seed
     * then arrives through a bare `setDraft`, which does not go through the
     * edit path that clears the latch, and `dirty` never transitions because
     * the photo already made it true. So the rescued text lands under a
     * control that already reads "Discard changes", with the source card
     * already gone. Found by the red team.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.upload(
      within(addForm()).getByLabelText(/photo/i),
      new File([new Uint8Array(1024)], "bay.jpg", { type: "image/jpeg" }),
    );
    await user.click(
      within(addForm()).getByRole("button", { name: /^cancel$/i }),
    );
    // Primed, and deliberately not followed through.
    expect(
      within(addForm()).getByRole("button", { name: /^discard changes$/i }),
    ).toBeInTheDocument();

    await user.click(rescueButton(12));

    expect(within(addForm()).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    // Back to two taps. The next press must not be the destroying one.
    expect(
      within(addForm()).getByRole("button", { name: /^cancel$/i }),
    ).toBeInTheDocument();
    expect(
      within(addForm()).queryByRole("button", { name: /^discard changes$/i }),
    ).not.toBeInTheDocument();
  });

  it("refuses when nobody is signed in, rather than promising it was saved", async () => {
    /**
     * With no owner there is no stash key, so the effect writes nothing. The
     * source was being closed and the PM told their text was in the New
     * finding form, while the only copy was React state on a page one commit
     * from redirecting to the sign in screen. Found by the red team.
     *
     * Both halves of the owner have to go, and that is the point of driving it
     * rather than reasoning about it: the freeze reads
     * `confirmedTabUser() ?? liveOwner`, so clearing either one alone leaves a
     * perfectly good owner behind and the test would pass on broken code.
     */
    const user = userEvent.setup();
    const client = createTestQueryClient();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />, client);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);
    await within(editorFor(12)).findByText(
      /this finding is no longer in the report/i,
    );

    // The session lapses: the probe answers 401 and the cache stops naming
    // anybody. This is the state the page reaches one commit before it
    // redirects.
    noteProbeAnswer(401);
    client.setQueryData(AUTH_QUERY_OPTIONS.query.queryKey, { user: null });

    await user.click(rescueButton(12));

    expect(
      within(editorFor(12)).getByText(/you are signed out/i),
    ).toBeInTheDocument();
    // Refused means nothing moved: the words, the editor and the card all stay.
    expect(within(editorFor(12)).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    expectStillOffering(12);
  });

  it("takes the CARD away, not just the editor", async () => {
    /**
     * `setEditing(false)` alone closes the editor and leaves the card. The
     * card only leaves because `onEditingChange(false)` un-pins the finding,
     * and `pinned` is the whole reason a deleted row is rendered at all.
     *
     * Dropping that call leaves a collapsed ghost on the page for ever: a card
     * for a finding the server no longer has, carrying an Edit button and a
     * Delete button that can only 404. Asserting the editor heading is gone
     * does not see it, because closing delivers that either way.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");

    await user.click(rescueButton(12));

    await waitFor(() =>
      expect(
        screen.queryByText(/Editing finding #12\b/),
      ).not.toBeInTheDocument(),
    );
    /**
     * "Slab undercut" as a TEXT NODE is the ghost, and it can only be asserted
     * here. While the editor is open the card renders the editor rather than
     * the read-only view, so the title exists as an input VALUE and not as
     * text; asserting it before the rescue fails against correct code. Drop
     * the un-pin and the card falls back to that read-only view, and the title
     * appears as text for the first time. So the absence below is what makes
     * the two outcomes distinguishable at all.
     */
    expect(screen.queryByText("Slab undercut")).not.toBeInTheDocument();
    // The control: a finding the report still HAS is untouched by any of this.
    expect(screen.getByText("Roof flashing")).toBeInTheDocument();
  });

  it("refuses while the spelling check is running, with its OWN sentence", async () => {
    /**
     * The branch that a collapsed predicate hides best. A form mid-check is
     * necessarily a filled form, so `dirty` answers for it and the PM is told
     * their own unsaved text is in the way when what is actually in the way is
     * a check that will finish in seconds. Deleting this branch leaves every
     * other refusal test green.
     */
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    let conflicted = false;
    stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        conflicted = true;
        return errorResponse(409, "revision moved");
      }
      // The spelling check never answers, which is what holds the form in it.
      if (method === "POST") return new Promise<Response>(() => {});
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(conflicted ? deleted : REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await within(editorFor(12)).findByText(
      /this finding is no longer in the report/i,
    );

    const region = () => screen.getByRole("region", { name: /new finding/i });
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.type(within(region()).getByLabelText(/^title$/i), "Handrail");
    await user.type(
      within(region()).getByLabelText(/^location$/i),
      "Mezzanine",
    );
    await user.type(
      within(region()).getByLabelText("Deficiency"),
      "No handrail.",
    );
    await user.click(
      within(region()).getByRole("button", { name: /add finding/i }),
    );
    await within(region()).findByText(/checking/i);

    await user.click(rescueButton(12));

    // ITS OWN SENTENCE. The dirty sentence would also be true here, which is
    // exactly why matching on it would prove nothing.
    expect(
      within(editorFor(12)).getByText(/still checking its spelling/i),
    ).toBeInTheDocument();
    expect(
      within(editorFor(12)).queryByText(/already has unsaved text/i),
    ).not.toBeInTheDocument();
    expectStillOffering(12);
  });

  it("names the refused card, and only that one", async () => {
    /**
     * The refusal travels through page state shared by every card. Without the
     * finding-id comparison it renders on BOTH orphans: two dead cards, one of
     * them lying about why. Two DIRTY orphans is the only fixture that sees
     * it, and the nearest existing one has a clean second orphan, so no
     * refusal is ever published there.
     */
    const user = userEvent.setup();
    const deleted: Report = { ...REPORT, revision: 3, findings: [GUTTER] };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 13, "Parapet flashing lifted.");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // Put something in the way, then ask from ONE of the two cards.
    const region = () => screen.getByRole("region", { name: /new finding/i });
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.type(
      within(region()).getByLabelText("Deficiency"),
      "A handrail is missing.",
    );
    await user.click(rescueButton(12));

    expect(
      within(editorFor(12)).getByText(/already has unsaved text/i),
    ).toBeInTheDocument();
    expect(
      within(editorFor(13)).queryByText(/already has unsaved text/i),
    ).not.toBeInTheDocument();
    // The reason is TIED to the control, so tabbing back to the button says
    // why rather than leaving a button that did nothing last time.
    const button = within(editorFor(12)).getByRole("button", {
      name: /start a new finding with this text/i,
    });
    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)?.textContent).toMatch(
      /already has unsaved text/i,
    );
  });

  it("does not redirect the NEXT ordinary open after a rescue from a closed form", async () => {
    /**
     * The armed getter is consumed by the open transition. Left uncleared it
     * survives to redirect the next ordinary open, and a PM who tapped Add
     * finding to start typing lands on a heading instead of the field.
     *
     * The already-open rescue test cannot see this: that path focuses the
     * heading directly and never arms the getter. Only a rescue into a CLOSED
     * form arms it, so only this fixture proves it is cleared.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    // The add form is closed here, which is the arming path.
    await user.click(rescueButton(12));
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: /^new finding$/i }),
    );

    await user.click(
      within(addForm()).getByRole("button", { name: /^cancel$/i }),
    );
    await user.click(
      within(addForm()).getByRole("button", { name: /^discard changes$/i }),
    );
    await user.click(screen.getByRole("button", { name: /add finding/i }));

    expect(document.activeElement).toBe(
      within(addForm()).getByLabelText(/^title$/i),
    );
  });

  it("keeps stashing what the PM types AFTER the rescue", async () => {
    /**
     * The mutant this exists for: write the destination key directly and skip
     * `stash.restore()`. The assertion above still passes, because the seed
     * lands either way. What breaks is everything after it. `restore()` is the
     * only writer of the frozen owner, and the stash effect writes nothing
     * while that is null, so the rescued draft would be the LAST thing ever
     * persisted for this form and every keystroke after it would be lost.
     */
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    await user.click(rescueButton(12));
    await waitFor(() => expect(stashed()).toContain("Rebar exposed."));

    await user.type(within(addForm()).getByLabelText("Deficiency"), " Survey.");

    await waitFor(() => expect(stashed()).toContain("Survey."));
  });

  it("closes the orphaned card and lands focus in the form the text went to", async () => {
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    // The control, in the same render: a card that is not orphaned stays put,
    // so "the card went away" cannot pass on a page that rendered nothing.
    expect(screen.getByText("Roof flashing")).toBeInTheDocument();

    await user.click(rescueButton(12));

    await waitFor(() =>
      expect(
        screen.queryByText(/Editing finding #12\b/),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Roof flashing")).toBeInTheDocument();
    /**
     * The HEADING, not the Title input and not the findings heading.
     *
     * Naming the element rules out three separate failures. Focusing the first
     * field opens the software keyboard on a phone and halves the viewport, on
     * a form whose fields are already filled. And closing the orphan arms the
     * page's own focus recovery, which sends focus to the findings heading
     * whenever it finds `<body>`; it stands down here only because focus has
     * already arrived. Asserting the absence of a jump would prove nothing,
     * since an absence resolves at t=0; this is the positive form of it.
     */
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: /^new finding$/i }),
    );
  });

  it("announces the rescue, and announces it AGAIN on a second one", async () => {
    /**
     * A live region only speaks when its contents CHANGE, and this sentence is
     * identical every time, so without the counter the second rescue is silent
     * to a screen reader. Nothing but a second rescue can see that, which is
     * why the counter its two sibling regions carry keeps getting left off new
     * ones.
     */
    const user = userEvent.setup();
    const deleted: Report = { ...REPORT, revision: 3, findings: [GUTTER] };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 13, "Parapet flashing lifted.");
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    const region = () =>
      document.querySelector('[data-live="finding-rescued"]') as HTMLElement;
    // Mounted before it has anything to say, or the first announcement is the
    // insertion of the region and is frequently not read at all.
    expect(region()).toBeInTheDocument();
    expect(region().textContent).toBe("");

    await user.click(rescueButton(12));
    await waitFor(() =>
      expect(region().textContent).toMatch(/screenshot did not come with it/i),
    );
    const first = region().textContent;

    // Clear the form so the second rescue is accepted, then rescue the other.
    await user.click(
      within(addForm()).getByRole("button", { name: /^cancel$/i }),
    );
    await user.click(
      within(addForm()).getByRole("button", { name: /^discard changes$/i }),
    );
    await user.click(rescueButton(13));

    await waitFor(() => expect(region().textContent).not.toBe(first));
    expect(region().textContent).toMatch(/screenshot did not come with it/i);
  });

  it("stops saying the text came from a deleted finding once it is saved", async () => {
    // A standing notice that never leaves goes on lying over the NEXT finding
    // the PM types by hand.
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    let conflicted = false;
    stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        conflicted = true;
        return errorResponse(409, "revision moved");
      }
      if (method === "POST") {
        if (url.includes("/proofread"))
          return jsonResponse({ edits: [], truncated: false });
        return jsonResponse({ ...REPORT, revision: 4 });
      }
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(conflicted ? deleted : REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await within(editorFor(12)).findByText(
      /this finding is no longer in the report/i,
    );
    await user.click(rescueButton(12));
    expect(
      within(addForm()).getByText(/came from a finding that is no longer/i),
    ).toBeInTheDocument();

    // Save it. The form collapses and the notice must go with it.
    await user.click(
      within(addForm()).getByRole("button", { name: /add finding/i }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText(/came from a finding that is no longer/i),
      ).not.toBeInTheDocument(),
    );

    // And it stays gone on the next hand-typed finding.
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    expect(
      screen.queryByText(/came from a finding that is no longer/i),
    ).not.toBeInTheDocument();
  });

  it("tells the PM the screenshot did not come, and keeps telling them", async () => {
    // The standing notice is not the same thing as the warning before the tap.
    // The photo control is the next decision the PM makes, several fields
    // below where they read that warning.
    const user = userEvent.setup();
    await orphanWithText(user, "Rebar exposed.");
    await user.click(rescueButton(12));
    expect(
      within(addForm()).getByText(
        /came from a finding that is no longer in the report/i,
      ),
    ).toBeInTheDocument();
  });

  it("offers nothing when the PM never typed, so nothing is resurrected", async () => {
    /**
     * `missing` says nothing about whether anybody typed, and an editor opens
     * seeded from the row's OWN stored text. Ungated, this card would offer to
     * start a new finding "with this text" over words the PM never wrote, and
     * two taps would re-create a row somebody deliberately deleted.
     */
    const user = userEvent.setup();
    const deleted: Report = { ...REPORT, revision: 3, findings: [GUTTER] };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    // 13 is typed into and saved, which is what makes the report change.
    // 12 is opened and left ALONE: that is the finding under test.
    await openAndType(user, 13, "Parapet flashing lifted.");
    await user.click(screen.getByRole("button", { name: /edit finding 12/i }));
    await user.click(
      within(editorFor(13)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);

    // THE CONTROL: 13 was typed into and is orphaned too, so it DOES offer.
    // Without this the test passes on a page that renders no control at all,
    // which is the most likely way for this gate to be wrong.
    expect(rescueButton(13)).toBeInTheDocument();
    expect(
      within(editorFor(12)).queryByRole("button", {
        name: /start a new finding with this text/i,
      }),
    ).not.toBeInTheDocument();
    expect(
      within(editorFor(12)).getByText(/nothing here was changed/i),
    ).toBeInTheDocument();
  });
});

/**
 * The rescue REFUSED, once per reason.
 *
 * One test per reason, each asserting its OWN sentence, and that is a
 * testability requirement rather than copy-writing. Two of these states imply
 * a dirty draft: nothing can be saving, and no suggestions can be on screen,
 * over empty fields. So a single shared refusal string would let the whole
 * predicate collapse to `if (dirty)` with every one of these still green.
 *
 * A refusal must also leave BOTH drafts intact. It cannot be a path that loses
 * anything, which is the whole reason the source never gives its copy up.
 */
describe("a rescue the add-finding form cannot take", () => {
  async function orphanAnd(
    user: ReturnType<typeof userEvent.setup>,
    prepare: () => Promise<void>,
  ) {
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    const stub = stubConflictThen(deleted);
    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await prepare();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await reload(user, stub);
    await user.click(
      within(editorFor(12)).getByRole("button", {
        name: /start a new finding with this text/i,
      }),
    );
    return stub;
  }

  /** Everything a refusal must be true of, whatever the reason was. */
  function expectNothingLost() {
    // The orphan still holds its words.
    expect(within(editorFor(12)).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    expect(screen.getByText(/Editing finding #12\b/)).toBeInTheDocument();
    /**
     * AND THE CONTROL IS STILL THERE, which the first version of this got
     * wrong: it rendered the reason INSTEAD of the button, so clearing the
     * blockage left the PM with a permanent explanation and no way to act on
     * it. Every refusal here clears on its own, so the control must outlive
     * it. Asserting the words survive without asserting the way out is how
     * that shipped past the first review.
     */
    expect(
      within(editorFor(12)).getByRole("button", {
        name: /start a new finding with this text/i,
      }),
    ).toBeInTheDocument();
  }

  it("refuses over unsaved text, and says that is the reason", async () => {
    const user = userEvent.setup();
    await orphanAnd(user, async () => {
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await user.type(
        within(
          screen.getByRole("region", { name: /new finding/i }),
        ).getByLabelText("Deficiency"),
        "A handrail is missing.",
      );
    });

    expect(
      within(editorFor(12)).getByText(/already has unsaved text in it/i),
    ).toBeInTheDocument();
    expectNothingLost();
    // And the thing it refused over is untouched, which is the point.
    expect(
      within(
        screen.getByRole("region", { name: /new finding/i }),
      ).getByLabelText("Deficiency"),
    ).toHaveValue("A handrail is missing.");
  });

  it("refuses over a saved draft waiting, and says THAT is the reason", async () => {
    /**
     * THE ONE REASON A COLLAPSED `if (dirty)` PREDICATE CANNOT FAKE.
     *
     * The form is CLOSED here, so its own draft is empty and `dirty` is false;
     * what stands in the way is a stash from an earlier session, which the
     * open handler would restore straight over the seed. The other three
     * reasons all imply a dirty draft, so this is the test that forces the
     * predicate to be four things rather than one.
     *
     * The stash is seeded directly because no control reaches this state:
     * Cancel discards, and the only other route is a remount this harness has
     * no way to drive. Writing the key is what the previous session's own
     * effect would have written.
     */
    window.sessionStorage.setItem(
      draftKey(TEST_USER.id, 5, "new-finding"),
      JSON.stringify({
        title: "Missing handrail",
        location: "Mezzanine stair",
        description: "No handrail on the east stair.",
        status: "NOT READY",
        trade: "",
      }),
    );
    const user = userEvent.setup();
    // Nothing is done to the add form: it stays collapsed, holding the badge.
    await orphanAnd(user, async () => {});

    expect(
      within(editorFor(12)).getByText(/has a saved draft waiting/i),
    ).toBeInTheDocument();
    expectNothingLost();
    // And the waiting draft is still waiting.
    expect(
      screen.getByText(/you have an unsaved finding here/i),
    ).toBeInTheDocument();
  });

  it("refuses while a create is in flight, and says THAT is the reason", async () => {
    // Distinct from the dirty sentence, and it has to be: this state implies a
    // dirty draft, so a shared string would let `dirty` alone answer for it.
    const user = userEvent.setup();
    const deleted: Report = {
      ...REPORT,
      revision: 3,
      findings: [FLASHING, GUTTER],
    };
    let conflicted = false;
    stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        conflicted = true;
        return errorResponse(409, "revision moved");
      }
      if (method === "POST") {
        // The spelling check answers; the CREATE never does, which is what
        // holds the form in its pending state for the rescue to meet.
        if (url.includes("/proofread"))
          return jsonResponse({ edits: [], truncated: false });
        return new Promise<Response>(() => {});
      }
      if (url.startsWith("/api/reports/5"))
        return jsonResponse(conflicted ? deleted : REPORT);
      if (url.includes("/auth/"))
        return jsonResponse({ user: null }, { status: 401 });
      return jsonResponse({ total_reports: 1 });
    });

    renderSignedIn(<ReportDetail />);
    expect(await screen.findByText("Slab undercut")).toBeInTheDocument();
    await openAndType(user, 12, "Rebar exposed.");
    await user.click(
      within(editorFor(12)).getByRole("button", { name: /save finding/i }),
    );
    await screen.findByText(/this report changed while you had this open/i);
    await user.click(
      screen.getByRole("button", { name: /load the latest version/i }),
    );
    await within(editorFor(12)).findByText(
      /this finding is no longer in the report/i,
    );

    // Start a create that will never answer.
    const region = () => screen.getByRole("region", { name: /new finding/i });
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.type(within(region()).getByLabelText(/^title$/i), "Handrail");
    await user.type(
      within(region()).getByLabelText(/^location$/i),
      "Mezzanine",
    );
    await user.type(
      within(region()).getByLabelText("Deficiency"),
      "No handrail.",
    );
    await user.click(
      within(region()).getByRole("button", { name: /add finding/i }),
    );
    await within(region()).findByText(/adding/i);

    await user.click(
      within(editorFor(12)).getByRole("button", {
        name: /start a new finding with this text/i,
      }),
    );

    expect(
      within(editorFor(12)).getByText(
        /is saving\. try again when it finishes/i,
      ),
    ).toBeInTheDocument();
    expectNothingLost();
  });

  it("takes the rescue once the way is clear, so a refusal is not a dead end", async () => {
    /**
     * The failure this exists for is not a wrong message, it is a one-way
     * door. A refusal that replaces the control leaves the PM reading why it
     * could not work, doing the thing it asked for, and finding nothing to
     * press. Every reason here clears on its own, so the retry has to land.
     */
    const user = userEvent.setup();
    const region = () => screen.getByRole("region", { name: /new finding/i });
    await orphanAnd(user, async () => {
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await user.type(
        within(region()).getByLabelText("Deficiency"),
        "A handrail is missing.",
      );
    });
    expect(
      within(editorFor(12)).getByText(/already has unsaved text in it/i),
    ).toBeInTheDocument();

    // Clear the way, exactly as the refusal told the PM to. Scoped to the add
    // form: the orphaned editor is open too and has its own Cancel, so a
    // page-wide query matches two buttons and throws.
    await user.click(
      within(region()).getByRole("button", { name: /^cancel$/i }),
    );
    await user.click(
      within(region()).getByRole("button", { name: /^discard changes$/i }),
    );

    await user.click(
      within(editorFor(12)).getByRole("button", {
        name: /start a new finding with this text/i,
      }),
    );

    expect(within(region()).getByLabelText("Deficiency")).toHaveValue(
      "Rebar exposed.",
    );
    await waitFor(() =>
      expect(
        screen.queryByText(/Editing finding #12\b/),
      ).not.toBeInTheDocument(),
    );
  });
});
