import { describe, it, expect } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Report } from "@workspace/api-client-react";
import { MoveReportSection } from "./move-report";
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
    expect(JSON.parse(call.body ?? "{}")).toEqual({ project_id: 9 });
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

  it("refuses outright for a report Dropbox already has, and says why", async () => {
    stubFetch(() => projectList());
    renderSignedIn(<MoveReportSection report={delivered} />);

    expect(openControl()).toBeDisabled();
    // A disabled control always says why; nothing else on this page explains it.
    expect(screen.getByText(/cannot be re-filed yet/i)).toBeInTheDocument();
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
    const retry = await screen.findByRole("button", { name: /try again/i });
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
