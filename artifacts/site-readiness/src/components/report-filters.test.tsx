import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReportFiltersBar } from "./report-filters";
import {
  EMPTY_FILTERS,
  OWNER_MINE,
  OWNER_UNOWNED,
  type ReportFilters,
} from "@/lib/report-filters";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  errorResponse,
} from "@/test/utils";

// The harness stubs fetch and runs the generated hooks for real; see
// src/test/utils.tsx for why the module is never vi.mock'd.

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };
const PROJECTS = [
  { id: 1, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
  { id: 2, name: "136 30th Street", created_at: "2026-07-02" },
];
const OWNERS = {
  owners: [
    { id: 3, name: "Dana Cruz" },
    { id: 8, name: "Ryan Williamson" },
    // Deliberately owns NONE of the reports any test stubs. An implementation
    // that derived the options from the (filtered) reports list would never
    // offer this name, which is the whole point: without a third owner the
    // collapse test passed against the broken implementation too.
    { id: 9, name: "Marta Ibarra" },
  ],
  has_unowned: true,
};

interface StubOptions {
  owners?: unknown;
  ownersFail?: boolean;
}

function stubEndpoints({
  owners = OWNERS,
  ownersFail = false,
}: StubOptions = {}) {
  return stubFetch((url) => {
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects")) return jsonResponse(PROJECTS);
    if (url.startsWith("/api/reports/owners")) {
      return ownersFail ? errorResponse(500) : jsonResponse(owners);
    }
    return jsonResponse([]);
  });
}

interface BarState {
  isLoading?: boolean;
  isError?: boolean;
  isStale?: boolean;
  matchCount?: number;
}

function renderBar(
  over: Partial<ReportFilters> = {},
  onChange = vi.fn(),
  state: BarState = {},
  onClear = vi.fn(),
) {
  const filters = { ...EMPTY_FILTERS, ...over };
  const result = renderWithClient(
    <ReportFiltersBar
      filters={filters}
      onChange={onChange}
      onClear={onClear}
      resetSignal={0}
      matchCount={state.matchCount ?? 2}
      totalCount={6}
      isLoading={state.isLoading ?? false}
      isError={state.isError ?? false}
      isStale={state.isStale ?? false}
    />,
  );
  return { ...result, onChange, onClear, filters };
}

/** Open a shadcn Select by its label and return the listbox options. */
async function openSelect(
  user: ReturnType<typeof userEvent.setup>,
  name: RegExp,
) {
  const trigger = await screen.findByRole("combobox", { name });
  await user.click(trigger);
  return screen.findByRole("listbox");
}

describe("the owner control", () => {
  it("still offers EVERY owner while a single owner is selected", async () => {
    // The bug this encodes: with filtering on the server, deriving the owner
    // options from the reports response means deriving them from the FILTERED
    // set. Selecting one owner would shrink the dropdown to that owner and
    // leave no way back to any other. The reports stub below deliberately
    // returns a single owner's reports, exactly as the server would while this
    // filter is applied, and the dropdown must be unmoved by it.
    const user = userEvent.setup();
    stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: CURRENT_USER });
      if (url.startsWith("/api/projects")) return jsonResponse(PROJECTS);
      if (url.startsWith("/api/reports/owners")) return jsonResponse(OWNERS);
      // A filtered list: only Ryan's reports came back.
      return jsonResponse([
        {
          id: 1,
          project_id: 1,
          project_name: "Perry's - Cypress Wood",
          overall_status: "COMPLETE",
          findings_count: 0,
          created_at: "2026-07-01T00:00:00Z",
          pdf_url: null,
          created_by: 8,
          created_by_name: "Ryan Williamson",
        },
      ]);
    });

    renderBar({ owner: "8" });

    await openSelect(user, /owner/i);

    expect(
      screen.getByRole("option", { name: /ryan williamson/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^mine$/i })).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /all owners/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /no owner recorded/i }),
    ).toBeInTheDocument();
    // The load-bearing one. Marta owns none of the reports the stub returned,
    // so she can only be here if the options came from the owners endpoint
    // rather than from the filtered list.
    expect(
      screen.getByRole("option", { name: /marta ibarra/i }),
    ).toBeInTheDocument();
  });

  it("offers Mine even when the current user has never created a report", async () => {
    // 10 of the 11 users in production are in this position. Hiding the option
    // for them would make the control silently different per user.
    const user = userEvent.setup();
    stubEndpoints({
      owners: {
        owners: [{ id: 8, name: "Ryan Williamson" }],
        has_unowned: false,
      },
    });

    renderBar();

    await openSelect(user, /owner/i);

    expect(screen.getByRole("option", { name: /^mine$/i })).toBeInTheDocument();
  });

  it("does not list the current user twice, once as Mine and once by name", async () => {
    const user = userEvent.setup();
    stubEndpoints();

    renderBar();

    await openSelect(user, /owner/i);

    // Dana Cruz is the current user AND is in the owners payload.
    expect(screen.queryByRole("option", { name: /dana cruz/i })).toBeNull();
    expect(screen.getByRole("option", { name: /^mine$/i })).toBeInTheDocument();
  });

  it("hides the unowned bucket when the server says nothing is unowned", async () => {
    // has_unowned is a separate field precisely because it cannot be inferred
    // from the owners array, which never contains an entry for unowned reports.
    const user = userEvent.setup();
    stubEndpoints({
      owners: {
        owners: [{ id: 8, name: "Ryan Williamson" }],
        has_unowned: false,
      },
    });

    renderBar();

    await openSelect(user, /owner/i);

    expect(
      screen.queryByRole("option", { name: /no owner recorded/i }),
    ).toBeNull();
  });

  it("reports WHY it is disabled when the owner list fails to load", async () => {
    // A greyed-out control with no stated reason is how a PM gets stuck on a
    // jobsite. Same rule the generate button on this page already follows.
    stubEndpoints({ ownersFail: true });

    renderBar();

    const trigger = await screen.findByRole("combobox", { name: /owner/i });
    await waitFor(() => expect(trigger).toBeDisabled());
    expect(screen.getByText(/owner list unavailable/i)).toBeInTheDocument();
  });

  it("shows a link shared as the current user's own id as Mine, not as a blank", async () => {
    // The current user is stripped from the owners list so they are not offered
    // twice, which means their own id is a selected-but-unlisted value: the
    // trigger rendered permanently empty while the list stayed narrowed.
    stubEndpoints();

    renderBar({ owner: String(CURRENT_USER.id) });

    const trigger = await screen.findByRole("combobox", { name: /owner/i });
    await waitFor(() => expect(trigger).toHaveTextContent(/Mine/));
  });

  it("emits the sentinel, not a user id, when Mine is chosen", async () => {
    const user = userEvent.setup();
    stubEndpoints();
    const onChange = vi.fn();

    renderBar({}, onChange);

    await openSelect(user, /owner/i);
    await user.click(screen.getByRole("option", { name: /^mine$/i }));

    // The bar stores the sentinel; resolving it to an id is paramsFromFilters'
    // job. Storing the id here would put "Ana's reports" in a URL labelled
    // "mine" for whoever opened it next.
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ owner: OWNER_MINE }),
      ),
    );
  });
});

describe("the search box", () => {
  it("waits for a pause before reporting a change, instead of firing per keystroke", async () => {
    // Real timers on purpose. Faking them here freezes the promise resolution
    // that the generated hooks' fetch depends on, and the test times out
    // waiting for a render that can never happen. The debounce is only 300ms,
    // so the honest version costs a third of a second.
    const user = userEvent.setup();
    stubEndpoints();
    const onChange = vi.fn();

    renderBar({}, onChange);

    const box = await screen.findByLabelText(/search/i);
    await user.type(box, "cyp");

    // Filtering runs on the server, so an un-debounced box is one request per
    // character from a phone on jobsite cellular.
    expect(onChange).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ search: "cyp" }),
      ),
    );
    // Exactly once for three characters. The assertion above would pass just as
    // well against a box that fired on every keystroke and happened to end on
    // the right value, which is the failure mode a debounce exists to prevent.
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("does not revert a dropdown change made while the search was still settling", async () => {
    // The pending debounce timer must read the CURRENT filters when it fires,
    // not the ones captured when it was scheduled. Type, change a dropdown
    // inside the 300ms window, and a timer holding a stale copy will emit the
    // old project alongside the new search, silently undoing a choice the PM
    // just made and requesting the wrong set.
    const user = userEvent.setup();
    stubEndpoints();
    const onChange = vi.fn();

    // The parent owns filter state, so the test has to behave like one: apply
    // what the bar emits and re-render with it, exactly as home.tsx does
    // through the URL.
    let current = { ...EMPTY_FILTERS };
    const { rerenderWithClient } = renderWithClient(
      <ReportFiltersBar
        filters={current}
        onChange={onChange}
        onClear={vi.fn()}
        resetSignal={0}
        matchCount={2}
        totalCount={6}
        isLoading={false}
        isError={false}
        isStale={false}
      />,
    );

    await user.type(await screen.findByLabelText(/search/i), "cy");

    // A dropdown change lands before the debounce fires.
    current = { ...current, projectId: 2 };
    rerenderWithClient(
      <ReportFiltersBar
        filters={current}
        onChange={onChange}
        onClear={vi.fn()}
        resetSignal={0}
        matchCount={2}
        totalCount={6}
        isLoading={false}
        isError={false}
        isStale={false}
      />,
    );

    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange).toHaveBeenLastCalledWith({
      ...EMPTY_FILTERS,
      projectId: 2,
      search: "cy",
    });
  });

  it("shows a search restored from the URL rather than an empty box", async () => {
    stubEndpoints();

    renderBar({ search: "cypress" });

    expect(await screen.findByLabelText(/search/i)).toHaveValue("cypress");
  });
});

describe("the counter and the clear control", () => {
  it("shows a plain total when nothing is filtered", async () => {
    stubEndpoints();

    renderBar();

    expect(await screen.findByText("2 RECORDS FOUND")).toBeInTheDocument();
    // Nothing to clear, so offering it would be noise on a 390px screen.
    expect(screen.queryByRole("button", { name: /clear filters/i })).toBeNull();
  });

  it("shows matched-of-total once something is filtered", async () => {
    stubEndpoints();

    renderBar({ search: "cypress" });

    expect(await screen.findByText("2 OF 6 RECORDS")).toBeInTheDocument();
  });

  it("does not assert a count before there is an answer", async () => {
    // "0 RECORDS FOUND" over the first-load spinner is a claim the bar cannot
    // make yet, and aria-live reads it out and then corrects it.
    stubEndpoints();

    renderBar({}, vi.fn(), { isLoading: true, matchCount: 0 });

    expect(await screen.findByText(/counting/i)).toBeInTheDocument();
    expect(screen.queryByText(/0 RECORDS FOUND/)).toBeNull();
  });

  it("does not claim zero records when the request failed", async () => {
    // The list's error panel promises "Nothing has been lost". A counter
    // reading "0 RECORDS FOUND" directly above it says the opposite.
    stubEndpoints();

    renderBar({}, vi.fn(), { isError: true, matchCount: 0 });

    expect(await screen.findByText(/count unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/0 RECORDS FOUND/)).toBeNull();
  });

  it("does not present the previous filters' count as the current one", async () => {
    stubEndpoints();

    renderBar({ search: "cypress" }, vi.fn(), {
      isStale: true,
      matchCount: 12,
    });

    expect(await screen.findByText(/updating/i)).toBeInTheDocument();
    expect(screen.queryByText(/12 OF 6 RECORDS/)).toBeNull();
  });

  it("offers to clear a non-default SORT, which hides nothing but is still not the default", async () => {
    stubEndpoints();

    renderBar({ sort: "oldest" });

    expect(
      await screen.findByRole("button", { name: /clear filters/i }),
    ).toBeInTheDocument();
  });

  it("does not switch the counter to N OF M for a sort alone", async () => {
    // Sorting hides nothing, so "6 OF 6 RECORDS" would tell a PM something is
    // being held back when nothing is.
    stubEndpoints();

    renderBar({ sort: "oldest" });

    expect(await screen.findByText("2 RECORDS FOUND")).toBeInTheDocument();
  });

  it("routes Clear through the reset path rather than emitting a plain change", async () => {
    // A reset has to abandon a search the PM typed but never committed, which
    // onChange alone cannot do: clearing when filters.search is still "" changes
    // nothing either search effect watches, so the pending debounce survives and
    // restores the abandoned term 300ms later.
    const user = userEvent.setup();
    stubEndpoints();
    const onChange = vi.fn();
    const onClear = vi.fn();

    renderBar(
      { search: "cypress", projectId: 2, owner: OWNER_UNOWNED, sort: "oldest" },
      onChange,
      {},
      onClear,
    );

    await user.click(
      await screen.findByRole("button", { name: /clear filters/i }),
    );

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("the project control", () => {
  it("lists every project from the projects endpoint, plus an all option", async () => {
    const user = userEvent.setup();
    stubEndpoints();

    renderBar();

    await openSelect(user, /project/i);

    expect(
      screen.getByRole("option", { name: /all projects/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /cypress wood/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /136 30th street/i }),
    ).toBeInTheDocument();
  });

  it("reports WHY it is disabled when the project list fails to load", async () => {
    // The Owner control beside it already does this. A failed projects request
    // used to render a dropdown holding only "All projects", which a PM cannot
    // tell apart from an account that has none.
    stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: CURRENT_USER });
      if (url.startsWith("/api/reports/owners")) return jsonResponse(OWNERS);
      if (url.startsWith("/api/projects")) return errorResponse(500);
      return jsonResponse([]);
    });

    renderBar();

    const trigger = await screen.findByRole("combobox", { name: /project/i });
    await waitFor(() => expect(trigger).toBeDisabled());
    expect(screen.getByText(/project list unavailable/i)).toBeInTheDocument();
  });

  it("never renders a blank trigger for a project the option list has not got", async () => {
    // Radix shows the placeholder only when NOTHING is selected. A selected but
    // unlisted value renders an empty trigger, so a bookmarked ?project=4 whose
    // projects request is slow (or failed, leaving the control disabled too)
    // hides rows behind a control that says nothing at all.
    stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: CURRENT_USER });
      if (url.startsWith("/api/reports/owners")) return jsonResponse(OWNERS);
      if (url.startsWith("/api/projects")) return errorResponse(500);
      return jsonResponse([]);
    });

    renderBar({ projectId: 4 });

    const trigger = await screen.findByRole("combobox", { name: /project/i });
    await waitFor(() => expect(trigger).toHaveTextContent(/Project #4/));
  });

  it("emits a numeric project id, not the string the select carries", async () => {
    const user = userEvent.setup();
    stubEndpoints();
    const onChange = vi.fn();

    renderBar({}, onChange);

    await openSelect(user, /project/i);
    await user.click(screen.getByRole("option", { name: /136 30th street/i }));

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 2 }),
      ),
    );
  });
});
