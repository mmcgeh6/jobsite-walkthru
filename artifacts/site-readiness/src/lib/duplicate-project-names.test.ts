import { describe, it, expect } from "vitest";
import {
  idsWithSharedNames,
  formatAddedOn,
  disambiguatorsFor,
} from "./duplicate-project-names";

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

  it("folds the apostrophe iOS substitutes for the one that was typed", () => {
    // Smart punctuation is on by default on iOS, and this product is used on
    // phones. The picker's own placeholder reads with the curly form while
    // every fixture in the repository uses the straight one, so the same
    // jobsite typed on a laptop and on a phone is two keys, the rows look
    // identical, and NEITHER is marked. That is the defect this module exists
    // to prevent, arriving through the input it is most likely to see.
    const shared = idsWithSharedNames([
      p(1, "Perry's"),
      p(2, "Perry\u2019s"),
      p(3, "Katy Mills"),
    ]);

    expect(shared).toEqual(new Set([1, 2]));
  });

  it("treats a doubled internal space as the same name", () => {
    expect(
      idsWithSharedNames([p(1, "Katy  Mills"), p(2, "Katy Mills")]),
    ).toEqual(new Set([1, 2]));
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

  it("reads a date-only string as UTC midnight, which the local day may precede", () => {
    // NOT the shape this receives in production: the server sends
    // `createdAt.toISOString()`. It is pinned because the generated type is a
    // bare string with no format, so nothing stops a date-only value arriving,
    // and because the browser gate's shared project fixture uses exactly this
    // shape. `new Date("2026-07-01")` is UTC midnight, which in Chicago is the
    // evening of 30 June. Harmless for a disambiguator, whose only job is to
    // DIFFER between two rows, and recorded so the next reader does not have to
    // rediscover it while chasing an off-by-one.
    expect(formatAddedOn("2026-07-01")).toBe("Jun 30, 2026");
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

describe("the label each colliding row actually shows", () => {
  const withDate = (id: number, name: string, created_at: string) => ({
    id,
    name,
    created_at,
  });

  it("uses the day when the days already differ", () => {
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:00.000Z"),
      withDate(2, "Perry's", "2026-09-12T15:00:00.000Z"),
    ]);

    expect(labels.get(1)).toBe("Mar 4, 2026");
    expect(labels.get(2)).toBe("Sep 12, 2026");
  });

  /**
   * The case an earlier version of this module called "genuinely
   * indistinguishable from anything this screen knows". That was wrong, and a
   * review said so: the instants differ, only the rendering threw the
   * difference away. It matters most where it is least visible, because this
   * label feeds the Remove button's accessible name, the confirmation question
   * and the announcement afterwards.
   */
  it("falls back to a time when two rows share a day", () => {
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:00.000Z"),
      withDate(2, "Perry's", "2026-03-04T19:30:00.000Z"),
    ]);

    expect(labels.get(1)).not.toBe(labels.get(2));
    // Both carry a time, not just the one that would otherwise repeat.
    expect(labels.get(1)).toMatch(/\d/);
    expect(labels.get(2)).toMatch(/\d/);
    expect(labels.get(1)).toMatch(/Mar 4, 2026/);
  });

  it("falls back again when two rows share the minute", () => {
    // Reachable because created_at carries sub-minute precision. Found by a
    // second review round after the minute rung had already fixed the
    // same-afternoon case.
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:10.000Z"),
      withDate(2, "Perry's", "2026-03-04T15:00:40.000Z"),
    ]);

    expect(labels.get(1)).not.toBe(labels.get(2));
  });

  it("still separates two rows created in the same second", () => {
    // The last rung. The id means nothing to a project manager, which is why it
    // is last, but it is what the API contract says clients must key on, and a
    // visible discriminator beats two identical sentences at the step that
    // cannot be undone.
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:10.000Z"),
      withDate(2, "Perry's", "2026-03-04T15:00:10.000Z"),
    ]);

    expect(labels.get(1)).not.toBe(labels.get(2));
    expect(labels.get(1)).toMatch(/#1/);
    expect(labels.get(2)).toMatch(/#2/);
  });

  it("never leaves two colliding rows reading the same, whatever the data", () => {
    // The property the ladder exists for, asserted as a property rather than as
    // one more example: every rung above is a case that once got through.
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:10.000Z"),
      withDate(2, "Perry's", "2026-03-04T15:00:10.000Z"),
      withDate(3, "Perry's", "2026-03-04T15:00:10.000Z"),
      withDate(4, "Perry's", "not a date at all"),
    ]);

    const shown = [1, 2, 3, 4].map((id) => labels.get(id));
    expect(shown.every(Boolean)).toBe(true);
    expect(new Set(shown).size).toBe(4);
  });

  it("leaves a uniquely named project out of the map entirely", () => {
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:00.000Z"),
      withDate(2, "Perry's", "2026-09-12T15:00:00.000Z"),
      withDate(3, "Katy Mills", "2026-03-04T15:00:00.000Z"),
    ]);

    expect(labels.has(3)).toBe(false);
    expect(labels.size).toBe(2);
  });

  it("groups by the same widened rule, so an iOS apostrophe still collides", () => {
    const labels = disambiguatorsFor([
      withDate(1, "Perry's", "2026-03-04T15:00:00.000Z"),
      withDate(2, "Perry\u2019s", "2026-09-12T15:00:00.000Z"),
    ]);

    expect(labels.size).toBe(2);
  });
});
