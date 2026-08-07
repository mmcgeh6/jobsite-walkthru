import { describe, it, expect } from "vitest";
import { SITE_STATUSES } from "./status-vocabulary";
import {
  orderFindingsForDisplay,
  statusRank,
  STATUS_DISPLAY_ORDER,
  UNKNOWN_STATUS_RANK,
} from "./finding-order";

/**
 * Rows shaped like the drizzle findings rows both callers pass, carrying a
 * `label` the assertions can read back so a wrong order is legible in the
 * failure output rather than being a diff of two arrays of objects.
 */
function finding(label: string, status: string, findingOrder: number) {
  return { label, status, findingOrder };
}

/** The order the caller would see, as a flat list of labels. */
function labels(rows: readonly { status: string; findingOrder: number }[]) {
  return orderFindingsForDisplay(rows).map(
    ({ row }) => (row as unknown as { label: string }).label,
  );
}

describe("STATUS_DISPLAY_ORDER", () => {
  // The point of this test, and of STATUS_DISPLAY_ORDER existing separately
  // from SITE_STATUSES at all. Adding a fourth status to the vocabulary without
  // deciding where it sorts in a client's report is a silent behaviour change
  // otherwise: the new value would fall into the unknown bucket and land at the
  // top of every PDF containing it, which nobody would have chosen.
  it("ranks exactly the statuses in the vocabulary, no more and no fewer", () => {
    expect([...STATUS_DISPLAY_ORDER].sort()).toEqual([...SITE_STATUSES].sort());
  });

  it("gives every vocabulary status a rank above the unknown bucket", () => {
    for (const status of SITE_STATUSES) {
      expect(statusRank(status)).toBeGreaterThan(UNKNOWN_STATUS_RANK);
    }
  });

  it("ranks the three statuses strictly in reading order", () => {
    // Spelled out rather than derived from STATUS_DISPLAY_ORDER, which would
    // make this test pass against any order at all, including a reversed one.
    expect(statusRank("NOT READY")).toBeLessThan(statusRank("PARTIALLY READY"));
    expect(statusRank("PARTIALLY READY")).toBeLessThan(statusRank("COMPLETE"));
  });
});

describe("orderFindingsForDisplay", () => {
  it("puts every NOT READY before every PARTIALLY READY before every COMPLETE", () => {
    const rows = [
      finding("c1", "COMPLETE", 1),
      finding("n1", "NOT READY", 2),
      finding("p1", "PARTIALLY READY", 3),
      finding("c2", "COMPLETE", 4),
      finding("n2", "NOT READY", 5),
      finding("p2", "PARTIALLY READY", 6),
    ];

    expect(labels(rows)).toEqual(["n1", "n2", "p1", "p2", "c1", "c2"]);
  });

  it("keeps finding_order sequence within a status group", () => {
    const rows = [
      finding("third", "NOT READY", 30),
      finding("first", "NOT READY", 10),
      finding("second", "NOT READY", 20),
    ];

    expect(labels(rows)).toEqual(["first", "second", "third"]);
  });

  it("numbers 1..n top to bottom with no gaps and no repeats", () => {
    const rows = [
      finding("a", "COMPLETE", 7),
      finding("b", "NOT READY", 3),
      finding("c", "PARTIALLY READY", 91),
      finding("d", "NOT READY", 1),
    ];

    const positions = orderFindingsForDisplay(rows).map(
      ({ displayOrder }) => displayOrder,
    );

    // Not `toHaveLength(4)` plus a spot check. The gap-and-repeat guarantee is
    // the whole assertion, and finding_order here (7, 3, 91, 1) is deliberately
    // nothing like 1..n so returning it straight through cannot pass.
    expect(positions).toEqual([1, 2, 3, 4]);
  });

  it("pairs each position with the row that is actually in it", () => {
    const rows = [
      finding("complete", "COMPLETE", 1),
      finding("notready", "NOT READY", 2),
    ];

    expect(orderFindingsForDisplay(rows)).toEqual([
      { row: rows[1], displayOrder: 1 },
      { row: rows[0], displayOrder: 2 },
    ]);
  });

  describe("a status outside the vocabulary", () => {
    it("sorts above NOT READY rather than below COMPLETE", () => {
      const rows = [
        finding("complete", "COMPLETE", 1),
        finding("drifted", "NOT STARTED", 2),
        finding("notready", "NOT READY", 3),
      ];

      // The fail-safe case this bucket exists for. "NOT STARTED" is a plausible
      // drift out of the vocabulary, and it means the opposite of done; sorting
      // it last would put it below COMPLETE in a document a general contractor
      // reads top down.
      expect(labels(rows)).toEqual(["drifted", "notready", "complete"]);
    });

    it("keeps unknown values in their own group rather than merging them into NOT READY", () => {
      const rows = [
        finding("notready-early", "NOT READY", 1),
        finding("drifted-late", "IN PROGRESS", 9),
      ];

      // Merged into NOT READY, finding_order would decide and the NOT READY row
      // would come first. Its own group means the drifted row leads regardless.
      expect(labels(rows)).toEqual(["drifted-late", "notready-early"]);
    });

    it("orders several unknown values among themselves by finding_order", () => {
      const rows = [
        finding("second", "IN PROGRESS", 20),
        finding("first", "NOT STARTED", 10),
      ];

      expect(labels(rows)).toEqual(["first", "second"]);
    });

    it("treats an empty status as unknown rather than crashing", () => {
      expect(labels([finding("blank", "", 1)])).toEqual(["blank"]);
    });

    it("is case sensitive, because the stored vocabulary is upper case", () => {
      // Documents the behaviour rather than endorsing it: a lower-case value is
      // a drifted value and lands in the unknown bucket, where the audit and the
      // top of the report will both surface it.
      expect(statusRank("not ready")).toBe(UNKNOWN_STATUS_RANK);
    });
  });

  describe("determinism", () => {
    // AC6 on the card: two identical requests order the report identically.
    // These two tests are what make that a property of this function rather
    // than of whatever ORDER BY the caller happened to use.
    it("gives the same answer whatever order the rows arrive in", () => {
      const rows = [
        finding("a", "NOT READY", 1),
        finding("b", "COMPLETE", 2),
        finding("c", "PARTIALLY READY", 3),
        finding("d", "NOT READY", 4),
        finding("e", "COMPLETE", 5),
      ];
      const expected = ["a", "d", "c", "b", "e"];

      expect(labels(rows)).toEqual(expected);
      expect(labels([...rows].reverse())).toEqual(expected);
      // A rotation, which a stable sort over an unsorted input would reorder
      // differently from the reversal above.
      expect(labels([...rows.slice(2), ...rows.slice(0, 2)])).toEqual(expected);
    });

    it("is a total order even when two rows tie on status", () => {
      const rows = [
        finding("high", "NOT READY", 2),
        finding("low", "NOT READY", 1),
      ];

      expect(labels(rows)).toEqual(["low", "high"]);
      expect(labels([...rows].reverse())).toEqual(["low", "high"]);
    });
  });

  it("does not reorder the caller's array", () => {
    // Defensive today, and pinned before it stops being. sort() mutates in
    // place and both callers hand over the array drizzle just returned, but
    // neither reads it again afterwards, so nothing currently depends on the
    // copy. This test is what makes the second reader safe rather than the
    // afternoon somebody spends finding out.
    const rows = [
      finding("complete", "COMPLETE", 1),
      finding("notready", "NOT READY", 2),
    ];

    orderFindingsForDisplay(rows);

    expect(rows.map((r) => r.label)).toEqual(["complete", "notready"]);
  });

  it("leaves finding_order untouched on the rows it returns", () => {
    // AC5: a status edit must not renumber finding_order. This function is the
    // only thing between the rows and both wire formats, so it is where that
    // could quietly stop being true.
    const rows = [finding("a", "COMPLETE", 41), finding("b", "NOT READY", 17)];

    expect(
      orderFindingsForDisplay(rows).map(({ row }) => row.findingOrder),
    ).toEqual([17, 41]);
  });

  it("returns an empty list for a report with no findings", () => {
    // A legitimate outcome, not an edge case: a fully ready site produces zero
    // findings, which report-pipeline.ts guards for explicitly.
    expect(orderFindingsForDisplay([])).toEqual([]);
  });
});
