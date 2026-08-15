import { describe, it, expect } from "vitest";
import { idsWithSharedNames, formatAddedOn } from "./duplicate-project-names";

const p = (id: number, name: string) => ({ id, name });

describe("which jobsites need telling apart", () => {
  it("marks every project sharing a name, and leaves the rest alone", () => {
    const shared = idsWithSharedNames([
      p(1, "Perry's"),
      p(2, "Perry's"),
      p(3, "Katy Mills"),
    ]);

    // BOTH sides of the collision, not just the second one. Marking only the
    // later row would leave the first looking like the unambiguous one.
    expect(shared).toEqual(new Set([1, 2]));
  });

  it("returns nothing when every name is distinct", () => {
    expect(idsWithSharedNames([p(1, "Perry's"), p(2, "Katy Mills")]).size).toBe(
      0,
    );
  });

  it("catches the collisions a human cannot see", () => {
    // Trailing whitespace is invisible and a difference in case is nearly so in
    // a list of short names on a phone. Both are collisions for this purpose.
    const shared = idsWithSharedNames([
      p(1, "Perry's "),
      p(2, "perry's"),
      p(3, "PERRY'S"),
    ]);

    expect(shared).toEqual(new Set([1, 2, 3]));
  });

  it("handles three or more sharing one name", () => {
    const shared = idsWithSharedNames([
      p(1, "Perry's"),
      p(2, "Perry's"),
      p(3, "Perry's"),
      p(4, "Elsewhere"),
    ]);

    expect(shared).toEqual(new Set([1, 2, 3]));
  });

  it("says nothing about an empty list", () => {
    expect(idsWithSharedNames([]).size).toBe(0);
  });
});

describe("the date shown to tell them apart", () => {
  /**
   * The suite pins TZ to America/Chicago (vitest.config.ts), which is the
   * client's own zone and deliberately not UTC, so these exercise the offset
   * rather than hiding it.
   */
  it("names the day in the viewer's timezone", () => {
    // 18:00 UTC on 1 July is still 1 July in Chicago.
    expect(formatAddedOn("2026-07-01T18:00:00.000Z")).toBe("Jul 1, 2026");
  });

  it("shows the local day, not the UTC one, when they differ", () => {
    // 02:00 UTC on 2 July is 21:00 on 1 July in Chicago. This is the assertion
    // that would be identical under a UTC-pinned suite, which is why the suite
    // is not pinned to UTC.
    expect(formatAddedOn("2026-07-02T02:00:00.000Z")).toBe("Jul 1, 2026");
  });

  it("returns null rather than throwing on something it cannot read", () => {
    // One chip on a row that reads fine without it. The server twin that feeds
    // the client PDF throws instead, for the opposite reason.
    expect(formatAddedOn("not a date")).toBeNull();
    expect(formatAddedOn("")).toBeNull();
  });

  it("gives two projects created on different days different text", () => {
    // The whole job. A formatter that returned a constant would satisfy every
    // assertion above about a single value.
    expect(formatAddedOn("2026-07-01T18:00:00.000Z")).not.toBe(
      formatAddedOn("2026-08-01T18:00:00.000Z"),
    );
  });
});
