import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import {
  useGetReport,
  getGetReportQueryKey,
  type Finding,
  type Report,
} from "@workspace/api-client-react";
import {
  ActionItemsEditor,
  FindingEditor,
  ReportDetailsEditor,
  SummaryEditor,
} from "./report-editors";
import {
  errorResponse,
  jsonResponse,
  pendingForever,
  renderWithClient,
  stubFetch,
} from "@/test/utils";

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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    const first = renderWithClient(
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

    renderWithClient(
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

  it("keeps nothing once the draft matches what is stored again", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(baseReport));

    const first = renderWithClient(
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

    renderWithClient(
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

    const first = renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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
    expect(alert).toHaveTextContent(/somebody else edited this report/i);
    expect(alert).not.toHaveTextContent(/try again/i);
    expect(
      screen.getByRole("button", { name: /load their version/i }),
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

    stubFetch((_url, init) =>
      (init?.method ?? "GET").toUpperCase() === "PATCH"
        ? jsonResponse({ error: "conflict" }, { status: 409 })
        : jsonResponse(theirs),
    );

    renderWithClient(<LiveHarness />);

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
    // match, so the "Load their version" BUTTON does not satisfy it.
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /load their version/i }),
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
    renderWithClient(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load their version/i }),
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
    renderWithClient(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    const reload = screen.getByRole("button", { name: /load their version/i });
    await user.click(reload);

    // Said out loud, so the PM knows the request did not land, and it names a
    // cause the PM can act on. A 503 is not a signal problem: this file has
    // already paid once for telling somebody on a perfectly good connection to
    // go and fix their signal.
    expect(
      await screen.findByText(/could not load the other version/i),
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
    // "Load their version, button" with no trace of the failure.
    expect(reload).toHaveAccessibleDescription(
      /could not load the other version/i,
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
    const { queryClient } = renderWithClient(<LiveHarness />);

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
        screen.getByRole("button", { name: /load their version/i }),
      );

      expect(
        await screen.findByText(/could not load the other version/i),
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
      screen.getByRole("button", { name: /load their version/i }),
    );
    expect(
      await screen.findByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    expect(getCount).toBeGreaterThan(beforeRetry);
    expect(
      screen.queryByText(/could not load the other version/i),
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

    renderWithClient(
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
      screen.getByRole("button", { name: /load their version/i }),
    );

    expect(
      await screen.findByText(/could not load the other version/i),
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
    renderWithClient(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load their version/i }),
    );
    await screen.findByText(/could not load the other version/i);

    await user.click(
      screen.getByRole("button", { name: /load their version/i }),
    );

    expect(
      await screen.findByText(/marcus corrected this from the office/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Their version")).toBeInTheDocument();
    expect(
      screen.queryByText(/could not load the other version/i),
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
    renderWithClient(<LiveHarness />);

    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "My version.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await screen.findByRole("alert");

    await user.click(
      screen.getByRole("button", { name: /load their version/i }),
    );
    await screen.findByText(/could not load the other version/i);

    // Save again. This waitFor is a SYNCHRONISATION POINT, not coverage: the
    // whole conflict banner unmounts while the save is pending, so the text
    // cannot be present whatever the failure state holds. It passes with the
    // reset deleted. The assertion that carries this test is the one after the
    // banner comes back.
    await user.click(screen.getByRole("button", { name: /save summary/i }));
    await waitFor(() =>
      expect(
        screen.queryByText(/could not load the other version/i),
      ).not.toBeInTheDocument(),
    );

    // It conflicts again, so the banner comes back. It must come back
    // describing this attempt, with the control offered fresh.
    await waitFor(() => expect(releaseSecondSave).not.toBeNull());
    releaseSecondSave!();
    await screen.findByRole("alert");
    expect(
      await screen.findByRole("button", { name: /load their version/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/could not load the other version/i),
    ).not.toBeInTheDocument();
  });

  it("sends the revision the draft was opened against", async () => {
    const user = userEvent.setup();
    const fetchStub = stubFetch(() => jsonResponse(baseReport));

    renderWithClient(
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
    expect(body(patch)).toMatchObject({ expected_revision: 2 });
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(<Harness initial={baseReport} render={renderFinding} />);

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

    renderWithClient(<Harness initial={baseReport} render={renderFinding} />);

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

    renderWithClient(<Harness initial={baseReport} render={renderFinding} />);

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

    renderWithClient(<Harness initial={baseReport} render={renderFinding} />);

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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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

    renderWithClient(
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
