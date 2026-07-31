import { describe, it, expect } from "vitest";
import {
  EMPTY_FILTERS,
  filtersFromSearchParams,
  hasActiveFilters,
  hasNonDefaultView,
  paramsFromFilters,
  searchParamsFromFilters,
  OWNER_ANY,
  OWNER_MINE,
  OWNER_UNOWNED,
  type ReportFilters,
} from "./report-filters";

// Why this module is tested on its own: every rule in it is silent when it
// breaks. A wrong translation between the URL, the filter state and the API
// parameters still renders a healthy-looking list, just of the wrong reports,
// and no error reaches a log or a screen.

const withFilters = (over: Partial<ReportFilters>): ReportFilters => ({
  ...EMPTY_FILTERS,
  ...over,
});

describe("reading filters out of a URL", () => {
  it("reads every filter from the query string", () => {
    const filters = filtersFromSearchParams(
      new URLSearchParams("q=cypress&project=4&owner=7&sort=oldest"),
    );

    expect(filters).toEqual({
      search: "cypress",
      projectId: 4,
      owner: "7",
      sort: "oldest",
    });
  });

  it("falls back to no filters for an empty query string", () => {
    expect(filtersFromSearchParams(new URLSearchParams(""))).toEqual(
      EMPTY_FILTERS,
    );
  });

  it("ignores a project id that is not a plain decimal integer", () => {
    // A URL is user-editable and arrives from bookmarks and shared links.
    // Throwing, or passing "abc" through to become project NaN, would turn a
    // mistyped link into a broken page instead of an unfiltered list.
    //
    // 0x10, 1e2 and " 4 " are the load-bearing entries. Number() turns them
    // into 16, 100 and 4, all integers greater than zero, so the earlier
    // fixture (which held only values Number() rejects outright) passed
    // identically against the unguarded implementation this test now pins.
    for (const raw of ["abc", "0", "-3", "2.5", "", "0x10", "1e2", " 4 "]) {
      expect(
        filtersFromSearchParams(new URLSearchParams(`project=${raw}`))
          .projectId,
      ).toBeNull();
    }
  });

  it("falls back to every owner for an owner value it cannot act on", () => {
    // Without this an owner the API layer refuses to send still counts as an
    // active filter: the bar shows Clear and the counter switches to "N OF M"
    // while the request goes out unfiltered, so the PM reads every report as a
    // filtered result. "0x10" is in the list because Number() makes it 16, so
    // a hand-edited URL would otherwise resolve to a different real owner.
    for (const raw of ["everyone", "0", "-1", "2.5", "0x10", ""]) {
      expect(
        filtersFromSearchParams(new URLSearchParams(`owner=${raw}`)).owner,
      ).toBe(OWNER_ANY);
    }
  });

  it("keeps the owner values it can act on", () => {
    for (const raw of [OWNER_MINE, OWNER_UNOWNED, "7"]) {
      expect(
        filtersFromSearchParams(new URLSearchParams(`owner=${raw}`)).owner,
      ).toBe(raw);
    }
  });

  it("falls back to newest for an unrecognised sort rather than passing it on", () => {
    // The API rejects an unknown sort with a 400. Passing it through would turn
    // a stale bookmark into an error page.
    expect(
      filtersFromSearchParams(new URLSearchParams("sort=sideways")).sort,
    ).toBe("newest");
  });

  it("clamps an over-long search rather than letting the API reject it", () => {
    // maxLength on the input constrains typing, not a value seeded from a
    // shared link. Unclamped, a 121-character q is a 400 and the list renders
    // "Could not load reports. Check your signal" for a URL problem.
    const filters = filtersFromSearchParams(
      new URLSearchParams(`q=${"a".repeat(200)}`),
    );

    expect(filters.search).toHaveLength(120);
  });
});

describe("writing filters into a URL", () => {
  it("omits every filter that is at its default", () => {
    expect(searchParamsFromFilters(EMPTY_FILTERS).toString()).toBe("");
  });

  it("round-trips a fully populated filter set", () => {
    const original = withFilters({
      search: "perry's",
      projectId: 9,
      owner: OWNER_UNOWNED,
      sort: "oldest",
    });

    expect(filtersFromSearchParams(searchParamsFromFilters(original))).toEqual(
      original,
    );
  });

  it("round-trips a search containing characters that need URL encoding", () => {
    // Real jobsite names carry apostrophes, ampersands and percent signs.
    const original = withFilters({ search: "Perry's & 50% #2" });

    expect(
      filtersFromSearchParams(searchParamsFromFilters(original)).search,
    ).toBe("Perry's & 50% #2");
  });
});

describe("translating filters into API parameters", () => {
  it("sends nothing at all when nothing is filtered", () => {
    // Not "sends empty values": the API reads an empty search as a
    // match-everything pattern and rejects an empty sort outright, so absent
    // and "" are not interchangeable on the wire.
    expect(paramsFromFilters(EMPTY_FILTERS, 3)).toEqual({});
  });

  it("resolves Mine to the current user's id", () => {
    expect(paramsFromFilters(withFilters({ owner: OWNER_MINE }), 3)).toEqual({
      owner: 3,
    });
  });

  it("DROPS the owner filter when Mine is selected but the user is not loaded yet", () => {
    // The session probe can still be in flight on first paint. Guessing an id
    // here would show someone else's reports under the label "Mine", which is
    // worse than briefly showing everything.
    expect(
      paramsFromFilters(withFilters({ owner: OWNER_MINE }), undefined),
    ).toEqual({});
  });

  it("passes the 'none' literal through for unowned reports", () => {
    expect(paramsFromFilters(withFilters({ owner: OWNER_UNOWNED }), 3)).toEqual(
      {
        owner: "none",
      },
    );
  });

  it("sends a specific owner as a NUMBER, not the string the URL carried", () => {
    // The generated client stringifies whatever it is given, so a string would
    // still produce a working URL. It would stop matching the declared type,
    // which is the only thing keeping this contract honest.
    const params = paramsFromFilters(withFilters({ owner: "7" }), 3);

    expect(params.owner).toBe(7);
    expect(typeof params.owner).toBe("number");
  });

  it("omits a specific owner that is not a usable id", () => {
    for (const owner of ["abc", "0", "-1"]) {
      expect(paramsFromFilters(withFilters({ owner }), 3)).toEqual({});
    }
  });

  it("omits sort when it is newest, because that is the server's default", () => {
    expect(paramsFromFilters(withFilters({ sort: "newest" }), 3)).toEqual({});
    expect(paramsFromFilters(withFilters({ sort: "oldest" }), 3)).toEqual({
      sort: "oldest",
    });
  });

  it("sends every filter at once when every filter is set", () => {
    const params = paramsFromFilters(
      withFilters({
        search: "cypress",
        projectId: 4,
        owner: OWNER_MINE,
        sort: "oldest",
      }),
      3,
    );

    // Compared whole rather than key by key: a mapping that dropped one filter
    // would still satisfy any per-key assertion for the others.
    expect(params).toEqual({
      search: "cypress",
      project_id: 4,
      owner: 3,
      sort: "oldest",
    });
  });
});

describe("knowing whether anything is filtered", () => {
  it("is false only for the empty filter set", () => {
    expect(hasActiveFilters(EMPTY_FILTERS)).toBe(false);
  });

  it.each([
    ["a search", { search: "a" }],
    ["a project", { projectId: 1 }],
    ["an owner", { owner: OWNER_MINE }],
    ["the unowned bucket", { owner: OWNER_UNOWNED }],
  ])("is true for %s", (_label, over) => {
    expect(hasActiveFilters(withFilters(over))).toBe(true);
  });

  it("is FALSE for a non-default sort, because sorting hides nothing", () => {
    // This drives the copy that explains why rows are missing. Counting sort
    // here made an empty database under "Oldest first" claim "Every report is
    // still here, the filters above are hiding them", and made the counter
    // print "6 OF 6 RECORDS" that a comment in the bar says must never appear.
    expect(hasActiveFilters(withFilters({ sort: "oldest" }))).toBe(false);
  });

  it("is false when the owner is explicitly set back to everyone", () => {
    expect(hasActiveFilters(withFilters({ owner: OWNER_ANY }))).toBe(false);
  });
});

describe("knowing whether the view differs from the default", () => {
  it("counts sort, unlike hasActiveFilters", () => {
    // The Clear control uses this one: a PM who picked "Oldest first" still
    // needs a way back to the default even though that choice hid nothing.
    const sorted = withFilters({ sort: "oldest" });

    expect(hasNonDefaultView(sorted)).toBe(true);
    expect(hasActiveFilters(sorted)).toBe(false);
  });

  it("is false for the empty filter set", () => {
    expect(hasNonDefaultView(EMPTY_FILTERS)).toBe(false);
  });

  it("is true for anything that narrows", () => {
    expect(hasNonDefaultView(withFilters({ search: "a" }))).toBe(true);
  });
});
