import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  type FetchStub,
} from "@/test/utils";

// The seam this file covers, and nothing else does: the URL query string is the
// source of truth for the filters, and the filters become query parameters on
// the reports request. Every other test here works on one side of that
// translation. This one asserts the two sides actually meet, which is where a
// mistake is completely invisible: the page renders a healthy list either way,
// just of the wrong reports.

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };

function stubAll(): FetchStub {
  return stubFetch((url) => {
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({
        owners: [{ id: 8, name: "Ryan Williamson" }],
        has_unowned: true,
      });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({
        total_reports: 6,
        not_ready_count: 1,
        partially_ready_count: 2,
        complete_count: 3,
        total_findings: 9,
      });
    if (url.startsWith("/api/jobs")) return jsonResponse([]);
    return jsonResponse([]);
  });
}

/** Every URL the page requested from the reports LIST endpoint. */
const listRequests = (stub: FetchStub) =>
  stub.calls
    .map((call) => call.url)
    .filter(
      (url) =>
        url.startsWith("/api/reports") &&
        !url.startsWith("/api/reports/owners") &&
        !url.startsWith("/api/reports/stats"),
    );

const setUrl = (url: string) => window.history.replaceState({}, "", url);

beforeEach(() => {
  setUrl("/");
});

afterEach(() => {
  setUrl("/");
});

describe("the URL drives the request", () => {
  it("asks for an unfiltered list when the URL carries no filters", async () => {
    const stub = stubAll();

    renderWithClient(<Home />);

    await waitFor(() => expect(listRequests(stub).length).toBeGreaterThan(0));
    // No query string at all, rather than empty values. The API reads an empty
    // search as a match-everything pattern and rejects an empty sort outright.
    expect(listRequests(stub)[0]).toBe("/api/reports");
  });

  it("turns every filter in the URL into a query parameter", async () => {
    setUrl("/?q=cypress&project=4&owner=8&sort=oldest");
    const stub = stubAll();

    renderWithClient(<Home />);

    await waitFor(() => expect(listRequests(stub).length).toBeGreaterThan(0));

    const requested = new URL(listRequests(stub)[0], "http://test");
    expect(requested.pathname).toBe("/api/reports");
    // Read back as parsed parameters rather than as one string, so the
    // assertion does not depend on the order the client happened to serialise
    // them in.
    expect(Object.fromEntries(requested.searchParams)).toEqual({
      search: "cypress",
      project_id: "4",
      owner: "8",
      sort: "oldest",
    });
  });

  it("resolves a 'mine' URL to the signed-in user's id", async () => {
    // The wire has no "me" literal. The client knows its own id, so it resolves
    // it, and this is the only place that translation is exercised end to end.
    setUrl("/?owner=mine");
    const stub = stubAll();

    renderWithClient(<Home />);

    // Asserted on the LAST request, as a whole URL. "some request eventually
    // carried owner=3" was the first version of this and it was hollow: it
    // passed just as well if an unfiltered request also went out and won,
    // leaving the PM looking at every report under a "mine" filter.
    await waitFor(() =>
      expect(listRequests(stub).at(-1)).toBe("/api/reports?owner=3"),
    );
    expect(listRequests(stub).some((url) => url.includes("owner=mine"))).toBe(
      false,
    );
  });

  it("never sends the filters to the owners endpoint", async () => {
    // The owner options must come from an unfiltered source, or selecting one
    // owner shrinks the dropdown to that owner with no way back.
    setUrl("/?owner=8&q=cypress");
    const stub = stubAll();

    renderWithClient(<Home />);

    await waitFor(() =>
      expect(
        stub.calls.some((call) => call.url.startsWith("/api/reports/owners")),
      ).toBe(true),
    );
    const ownerCalls = stub.calls
      .map((call) => call.url)
      .filter((url) => url.startsWith("/api/reports/owners"));
    for (const url of ownerCalls) {
      expect(url).toBe("/api/reports/owners");
    }
  });
});

describe("changing a filter writes back to the URL", () => {
  it("clears the query string when the filters are cleared", async () => {
    setUrl("/?q=cypress&sort=oldest");
    const user = userEvent.setup();
    stubAll();

    renderWithClient(<Home />);

    await user.click(
      await screen.findByRole("button", { name: /clear filters/i }),
    );

    // The URL is the state, so this is what makes the cleared filters survive
    // tapping into a report and coming back.
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("is not undone by a debounce that was still pending when Clear was pressed", async () => {
    // Found by the red team pass. The ref that makes the debounce read CURRENT
    // filters at fire time is also what lets it outlive a reset: clearing while
    // the typed search has not landed changes neither `filters.search` (still
    // "") nor `searchDraft`, so without an explicit reset signal neither effect
    // re-runs, the timer survives, and ~300ms later the abandoned search is back
    // in the URL. fireEvent rather than userEvent because the two actions have
    // to land inside the 300ms window; with userEvent's own delays the debounce
    // fires first and the bug hides.
    setUrl("/?owner=8");
    stubAll();

    renderWithClient(<Home />);

    const box = await screen.findByLabelText(/search/i);
    const clear = await screen.findByRole("button", { name: /clear filters/i });
    fireEvent.change(box, { target: { value: "cy" } });
    fireEvent.click(clear);

    await waitFor(() => expect(window.location.search).toBe(""));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(window.location.search).toBe("");
  });

  it("issues a NEW request when the filter changes, rather than reusing the cached one", async () => {
    // The generated query key includes the params object. If it did not, every
    // filter combination would read and write one cache entry and the list
    // would show the previous filter's rows.
    setUrl("/?sort=oldest");
    const user = userEvent.setup();
    const stub = stubAll();

    renderWithClient(<Home />);

    await waitFor(() => expect(listRequests(stub).length).toBeGreaterThan(0));
    const before = listRequests(stub).length;

    await user.click(
      await screen.findByRole("button", { name: /clear filters/i }),
    );

    await waitFor(() =>
      expect(listRequests(stub).length).toBeGreaterThan(before),
    );
    expect(listRequests(stub).at(-1)).toBe("/api/reports");
  });
});
