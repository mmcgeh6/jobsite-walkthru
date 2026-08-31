import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Report } from "@workspace/api-client-react";
import { ReportMoveRefusedReason } from "@workspace/api-client-react";
import { MoveReportSection, REFUSAL_COPY } from "./move-report";
import {
  errorResponse,
  jsonResponse,
  renderSignedIn,
  stubFetch,
} from "@/test/utils";

/**
 * The re-filing control, card 86bb0vkvw.
 *
 * `renderSignedIn`, never `renderWithClient`, and it is not interchangeable
 * here. The editors on this page key their draft stash on the signed-in person,
 * and with no session in the query cache the stash holds no key and every
 * operation is a no-op: the tests asserting an ABSENCE then pass BECAUSE the
 * feature is switched off. This component has no stash of its own, but it sits
 * in the same tree, and the repo's own gotcha entry is about exactly this
 * mistake being invisible.
 *
 * Fetch is stubbed rather than the generated hook mocked, for the reason
 * CLAUDE.md gives: mocking the module turns loading, error and success into
 * props a test sets rather than states the component reaches.
 */

const baseReport: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [],
  action_items_for_gc: [],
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

const pending: Report = {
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
    synced_at: "2026-02-02T00:00:00.000Z",
    has_stale_copy: false,
    next_attempt_at: null,
    can_push: false,
    push_unavailable_reason: "Dropbox has this version.",
  },
};

/**
 * Delivered, then edited. The ONE fixture that separates the two predicates.
 *
 * Its state is `pending` and its `synced_at` is set, so a component gating on
 * `state` rather than on `synced_at` offers a move the server refuses. The
 * component's own header says it gates on `synced_at` for exactly this reason,
 * and without this fixture that sentence is untested.
 */
const deliveredThenEdited: Report = {
  ...baseReport,
  dropbox_sync: {
    state: "pending",
    synced_at: "2026-02-02T00:00:00.000Z",
    has_stale_copy: true,
    next_attempt_at: null,
    can_push: false,
    push_unavailable_reason: "Already queued.",
  },
};

/** Delivery switched off on this server. Nothing is going anywhere. */
const deliveryOff: Report = {
  ...baseReport,
  dropbox_sync: {
    state: "off",
    synced_at: null,
    has_stale_copy: false,
    next_attempt_at: null,
    can_push: false,
    push_unavailable_reason: "Delivery is off.",
  },
};

/** No delivery record at all, which is what an older server answers. */
const noSyncAtAll: Report = { ...baseReport };

const excluded: Report = {
  ...baseReport,
  dropbox_sync: {
    state: "excluded",
    synced_at: null,
    has_stale_copy: false,
    next_attempt_at: null,
    can_push: false,
    push_unavailable_reason: "Older than the cutoff.",
  },
};

/**
 * Two jobsites sharing a name, which is the population this feature is most
 * likely used on and the one a picker without a disambiguator makes unusable.
 * The schema records the client confirming several real sites called "Perry's".
 */
const projects = [
  { id: 4, name: "Perry's", created_at: "2026-06-12T09:00:00.000Z" },
  { id: 7, name: "Perry's", created_at: "2026-08-03T09:00:00.000Z" },
  { id: 9, name: "Cypress Wood", created_at: "2026-07-01T09:00:00.000Z" },
];

const projectList = () => jsonResponse(projects);

const openControl = () =>
  screen.getByRole("button", {
    name: /move the report .* to another jobsite/i,
  });

describe("moving a report to another jobsite", () => {
  it("offers every jobsite except the one it is already filed under", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));

    expect(
      screen.queryByRole("option", { name: /Cypress Wood/ }),
    ).toBeInTheDocument();
    // Its own jobsite is absent, so a move that changes nothing is not offered.
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
  });

  it("tells two identically named jobsites apart in the list", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));

    // The disambiguator is computed over the WHOLE list before the current
    // jobsite is excluded. Excluding first would leave project 7 as the only
    // "Perry's" in the candidate set, so it would read as unique and lose the
    // detail, at the step that cannot be undone.
    expect(
      screen.getByRole("option", { name: /Perry's \(.+\)/ }),
    ).toBeInTheDocument();
  });

  it("asks a second time, naming BOTH jobsites, before it sends anything", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("/projects") ? projectList() : jsonResponse(pending),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));

    // Both names, because the mistake this exists to fix is picking the wrong
    // one of two rows that read alike.
    const question = screen.getByText(/Move this report from/i);
    expect(question).toHaveTextContent(/Perry's/);
    expect(question).toHaveTextContent(/Cypress Wood/);
    // Nothing sent yet. Only the project list was fetched.
    expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("sends the chosen jobsite, and only that", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("/projects") ? projectList() : jsonResponse(pending),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    await user.click(screen.getByRole("button", { name: /^move the report/i }));

    await waitFor(() =>
      expect(fetchStub.callsTo("/api/reports/5/project")).toHaveLength(1),
    );
    const [call] = fetchStub.callsTo("/api/reports/5/project");
    expect(call.method).toBe("PATCH");
    // The whole body, not a property check: a component sending the report's
    // own project id, or sending extra fields, passes a `toContain`.
    // The WHOLE body. `expected_project_id` is the jobsite the confirmation
    // named one line above the tap, and the server refuses if the report has
    // left it since; a component that stopped sending it would silently give up
    // the guarantee that the sentence the PM confirmed was still true.
    expect(JSON.parse(call.body ?? "{}")).toEqual({
      project_id: 9,
      expected_project_id: 4,
    });
  });

  it("changing the jobsite takes back a primed confirmation", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    expect(screen.getByText(/Move this report from/i)).toBeInTheDocument();

    await user.click(screen.getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Perry's \(.+\)/ }));

    // Otherwise the confirmation keeps naming the jobsite it was opened for
    // while the control underneath it says something else.
    expect(
      screen.queryByText(/Move this report from/i),
    ).not.toBeInTheDocument();
  });

  it("has a sentence for EVERY refusal reason the API can send", async () => {
    // DERIVED FROM THE GENERATED ENUM, not hand-listed, so the next reason
    // added to the contract fails here instead of falling through to
    // UNKNOWN_REFUSAL. That fallback says "we could not confirm whether the
    // report moved", which is the right answer for a value nobody has heard of
    // and the wrong one for every value this bundle was built against.
    const known = Object.values(ReportMoveRefusedReason);
    expect(known.length).toBeGreaterThan(3);
    for (const reason of known) {
      expect(
        REFUSAL_COPY[reason],
        `no sentence for the refusal reason "${reason}"`,
      ).toBeTruthy();
    }
  });

  it("offers the move for a report Dropbox already has", async () => {
    // The inverse of what this asserted before API 0.24.0, when the control was
    // switched off for any report carrying a `synced_at`. The server accepts it
    // now, records the copy left behind, and the delivery panel names it.
    stubFetch(() => projectList());
    renderSignedIn(<MoveReportSection report={delivered} />);

    expect(openControl()).toBeEnabled();
    expect(screen.queryByText(/cannot be re-filed yet/i)).toBeNull();
  });

  it("warns that the delivered copy stays, on the step before the tap", async () => {
    // The informed half of an operation that cannot be undone, and it is on the
    // CONFIRM step rather than the collapsed control: that is the last screen
    // before the move runs, and the only one where the sentence can still
    // change a mind.
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={delivered} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));

    expect(
      screen.getByText(/stays in the old jobsite's folder/i),
    ).toBeInTheDocument();
    // It names who CAN remove it. Saying only that this app cannot reads as a
    // property of the world, and the people reading own that Dropbox.
    expect(screen.getByText(/you can, from Dropbox/i)).toBeInTheDocument();
  });

  it("promises no delivery for a report older than the cutoff", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={excluded} />);

    await user.click(openControl());

    // `updated_at` is what lifts such a report back into scope and a move
    // deliberately does not touch it, so saying Dropbox will get it would be
    // false.
    expect(
      await screen.findByText(/does not send it anywhere/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Dropbox gets it under the new/i)).toBeNull();
  });

  it("offers a real retry when the jobsite list fails", async () => {
    let attempt = 0;
    stubFetch(() => {
      attempt += 1;
      return attempt === 1 ? errorResponse(500, "nope") : projectList();
    });
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());

    // The picker's treatment, not the rename section's fail-soft: here the list
    // IS the operation, so a failed load is a dead end rather than a degraded
    // view.
    const retry = await screen.findByRole("button", { name: /retry/i });
    await user.click(retry);

    // A real second request has to arrive. Asserting the button exists would
    // pass against a control wired to nothing.
    await waitFor(() => expect(attempt).toBeGreaterThan(1));
    expect(await screen.findByRole("combobox")).toBeInTheDocument();
  });

  it("says there is nowhere to move it when no other jobsite exists", async () => {
    stubFetch(() =>
      jsonResponse([
        { id: 4, name: "Perry's", created_at: "2026-06-12T09:00:00.000Z" },
      ]),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());

    // Reachable whenever the account has one jobsite, and a jobsite cannot be
    // created from this page: one is created by the upload that first names it.
    expect(
      await screen.findByText(/No other jobsite to move this to/i),
    ).toBeInTheDocument();
  });

  it("does not claim the move landed when the server would not confirm it", async () => {
    stubFetch((url) =>
      url.includes("/projects")
        ? projectList()
        : errorResponse(500, "Failed to move report"),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    await user.click(screen.getByRole("button", { name: /^move the report/i }));

    // NOT "try again". A move that committed and lost its answer meets the
    // same-jobsite refusal on a second tap, so it is not idempotent from the
    // PM's side even though its effect is.
    expect(
      await screen.findByText(/could not confirm whether the report moved/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("offers the move for a report delivered and then edited, which is still `pending`", async () => {
    // This case is why the component must not gate on the shared unsettled
    // predicate in EITHER direction. It carries a `synced_at` and a `pending`
    // state at once, so it used to be the case the old gate got right and a
    // state-based gate got wrong. Now nothing gates it, and the test survives
    // as the one that would catch a gate being reintroduced against `state`.
    stubFetch(() => projectList());
    renderSignedIn(<MoveReportSection report={deliveredThenEdited} />);

    expect(openControl()).toBeEnabled();
  });

  it("promises a delivery only for a report that will actually get one", async () => {
    const user = userEvent.setup();
    stubFetch(() => projectList());
    const { unmount } = renderSignedIn(<MoveReportSection report={pending} />);
    await user.click(openControl());
    // The positive control for the two absence assertions below.
    expect(
      await screen.findByText(/Dropbox gets it under the new jobsite/i),
    ).toBeInTheDocument();
    unmount();

    for (const report of [deliveryOff, noSyncAtAll]) {
      const view = renderSignedIn(<MoveReportSection report={report} />);
      await user.click(openControl());
      // Branched positively, so a report with no delivery record and one on a
      // server with delivery switched off are both told nothing rather than
      // promised something this bundle cannot deliver.
      expect(
        screen.queryByText(/Dropbox gets it under the new jobsite/i),
      ).toBeNull();
      view.unmount();
    }
  });

  it("says delivery is off rather than staying silent about it", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={deliveryOff} />);
    await user.click(openControl());

    expect(await screen.findByText(/switched off here/i)).toBeInTheDocument();
  });

  it("says why the review control is off before a jobsite is chosen", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);
    await user.click(openControl());

    const review = await screen.findByRole("button", { name: /review move/i });
    // A switched-off control always says why, and it is wired to the button
    // rather than merely sitting near it. Without the description a screen
    // reader reaches a refusing control with no explanation, which this repo
    // has shipped once already.
    expect(review).toHaveAttribute("aria-disabled", "true");
    const describedBy = review.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toHaveTextContent(
      /choose a jobsite first/i,
    );
    // And it LOOKS off. Dropping the dim leaves a full-contrast 44px control
    // that answers a tap with silence, which is the defect in-flight-focus
    // pins by name.
    //
    // `classList`, NOT `className.toContain`. The shared Button's own base
    // classes carry `disabled:opacity-50`, so a substring test matches that and
    // passes whether or not this control has the class at all: measured, the
    // mutant that drops the dim survived the substring form. classList
    // tokenises, so the two are different entries.
    expect(review.classList.contains("opacity-50")).toBe(true);
  });

  it.each([
    ["delivery_in_progress", /busy or waiting to retry/i],
    ["delivery_backing_off", /waiting to try again/i],
    ["moved_meanwhile", /somebody else re-filed/i],
    ["same_project", /already filed under that jobsite/i],
    ["project_gone", /jobsite no longer exists/i],
    // Dropped from the API in 0.24.0 and deliberately still mapped here,
    // because an OLD server answers a NEW bundle during every changeover.
    ["already_delivered", /cannot re-file it/i],
  ])("says what a %s refusal actually means", async (reason, expected) => {
    stubFetch((url) =>
      url.includes("/projects")
        ? projectList()
        : new Response(JSON.stringify({ error: "no", reason }), {
            status: reason === "project_gone" ? 404 : 409,
            headers: { "Content-Type": "application/json" },
          }),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    await user.click(screen.getByRole("button", { name: /^move the report/i }));

    // Each of these is a DECISION the server made and explained. Rendering the
    // unknown-outcome sentence for them is false, and most wrong on the
    // likeliest one: a delivery holding the report is a wait of a minute, not a
    // reason to go and check whether the move landed.
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(screen.queryByText(/could not confirm/i)).toBeNull();
  });

  it("falls back to the honest sentence for a reason it has never heard of", async () => {
    stubFetch((url) =>
      url.includes("/projects")
        ? projectList()
        : new Response(
            JSON.stringify({ error: "no", reason: "invented_later" }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    await user.click(screen.getByRole("button", { name: /^move the report/i }));

    // A bundle outlives the server it talks to, so an unknown reason has to
    // degrade to honest uncertainty rather than to an empty banner.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /could not confirm/i,
    );
  });

  it("ignores a second tap while the move is in flight", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const fetchStub = stubFetch(async (url) => {
      if (url.includes("/projects")) return projectList();
      await held;
      return jsonResponse(pending);
    });
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    const confirm = screen.getByRole("button", { name: /^move the report/i });
    await user.click(confirm);

    // Busy, and switched off the way a control that HOLDS FOCUS must be:
    // aria-disabled plus a press guard, never `disabled`, which would drop
    // focus to the body on the phone this runs on.
    await waitFor(() =>
      expect(confirm).toHaveAttribute("aria-disabled", "true"),
    );
    expect(confirm).not.toBeDisabled();
    expect(confirm).toHaveTextContent(/moving/i);

    await user.click(confirm);
    expect(fetchStub.callsTo("/api/reports/5/project")).toHaveLength(1);
    release?.();
  });

  it("re-reads the report and the jobsites after a move lands", async () => {
    const fetchStub = stubFetch((url) =>
      url.includes("/projects") ? projectList() : jsonResponse(pending),
    );
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    const before = fetchStub.calls.length;
    await user.click(screen.getByRole("button", { name: /^move the report/i }));

    // A real refetch has to ARRIVE. Without the invalidations the report page,
    // the list, the stats, the filter bar and the job panel all keep showing
    // the old jobsite name, which is the one thing this feature exists to fix.
    await waitFor(() =>
      expect(
        fetchStub.calls
          .slice(before)
          .some((c) => c.method === "GET" && c.url.includes("/projects")),
      ).toBe(true),
    );
  });

  it("keeps focus on a real control when the confirmation is taken back", async () => {
    stubFetch(() => projectList());
    const user = userEvent.setup();
    renderSignedIn(<MoveReportSection report={pending} />);

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));

    const confirm = screen.getByRole("button", { name: /^move the report/i });
    expect(document.activeElement).toBe(confirm);

    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    // Cancel destroys the button under the finger. Without a catch, focus lands
    // on <body>, and on a phone the next swipe scrolls the page instead of
    // moving through the form.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /review move/i }),
      ),
    );
  });

  it("announces the move through a region that was already there", async () => {
    stubFetch((url) =>
      url.includes("/projects") ? projectList() : jsonResponse(pending),
    );
    const user = userEvent.setup();
    const { container } = renderSignedIn(
      <MoveReportSection report={pending} />,
    );

    // Mounted and EMPTY before anything happens. A live region rendered with
    // its content is frequently missed, because the announcement depends on the
    // region already being observed when the text lands.
    const region = container.querySelector('[data-live="report-moved"]');
    expect(region).not.toBeNull();
    expect(region).toHaveTextContent("");

    await user.click(openControl());
    await user.click(await screen.findByRole("combobox"));
    await user.click(screen.getByRole("option", { name: /Cypress Wood/ }));
    await user.click(screen.getByRole("button", { name: /review move/i }));
    await user.click(screen.getByRole("button", { name: /^move the report/i }));

    await waitFor(() =>
      expect(
        container.querySelector('[data-live="report-moved"]'),
      ).toHaveTextContent(/moved to Cypress Wood/i),
    );
  });
});
