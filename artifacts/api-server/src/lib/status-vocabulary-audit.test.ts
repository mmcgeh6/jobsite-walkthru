import { describe, it, expect, vi, beforeEach } from "vitest";

// What this file protects: the boot check that reports stored statuses which are
// no longer part of the agreed vocabulary.
//
// It is the only thing standing between a row written during the deploy window
// and nobody ever noticing. Migration 0006 runs before the new image goes live,
// so the old code can still write a retired value after the rewrite, and
// migrations are append-only. Every downstream reader degrades quietly: both
// columns are plain text, the stats route counts an unknown value into no
// bucket, and both badge renderers fall back rather than throw.
//
// The mock records the column each query filtered on, not just the table. A
// filter is invisible to a result-queue mock otherwise, which is how a wrong or
// missing WHERE survives a green suite.

let queryResults: unknown[][] = [];
let queryIndex = 0;
const builderCalls: string[] = [];

// Pulls a drizzle condition apart without executing it. notInArray returns an SQL
// object whose queryChunks hold, in order: a StringChunk of surrounding syntax,
// the Column it was handed, a StringChunk carrying the operator (" not in "), and
// the bare array of values. Tagging the mock's columns with __col is enough to
// read all three back.
//
// The operator is captured on purpose. Without it, swapping notInArray for
// inArray produces an identical column-and-values tag, and that mutation inverts
// the entire check: it would report every HEALTHY row as retired.
const describeCondition = (condition: unknown): string => {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return "";
  const parts: string[] = [];
  for (const chunk of chunks) {
    if (Array.isArray(chunk)) {
      for (const value of chunk)
        if (typeof value === "string") parts.push(value);
      continue;
    }
    const col = (chunk as { __col?: unknown })?.__col;
    if (typeof col === "string") {
      parts.push(col);
      continue;
    }
    // StringChunk: the SQL syntax around the operands. Only the operator carries
    // meaning; the empty separators do not.
    const value = (chunk as { value?: unknown })?.value;
    if (Array.isArray(value)) {
      const text = value
        .filter((v) => typeof v === "string")
        .join("")
        .trim();
      if (text) parts.push(text);
    }
  }
  return parts.join("|");
};

vi.mock("@workspace/db", () => {
  const fakeTable = (table: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", table],
      ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
    ]) as Record<string, never>;

  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["select", "selectDistinct", "from", "where"]) {
    c[m] = (...args: unknown[]) => {
      const arg = args[0] as { __table?: string } | undefined;
      const cond = describeCondition(args[0]);
      let tag = m;
      if (arg?.__table) tag += `:${arg.__table}`;
      if (cond) tag += `:${cond}`;
      builderCalls.push(tag);
      return c;
    };
  }
  c.then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);

  return {
    db: c,
    reportsTable: fakeTable("reports", ["id", "overallStatus"]),
    findingsTable: fakeTable("findings", ["id", "status"]),
  };
});

const { findRetiredStatusValues } = await import("./status-vocabulary-audit");
const { SITE_STATUSES } = await import("./status-vocabulary");

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls.length = 0;
});

describe("SITE_STATUSES", () => {
  it("is exactly the three values the client agreed", () => {
    expect([...SITE_STATUSES]).toEqual([
      "NOT READY",
      "PARTIALLY READY",
      "COMPLETE",
    ]);
  });
});

describe("findRetiredStatusValues", () => {
  it("reports nothing when every stored status is current", async () => {
    queryResults = [[], []];

    await expect(findRetiredStatusValues()).resolves.toEqual({
      reports: [],
      findings: [],
    });
  });

  it("returns the offending values, not a count, so the operator knows which UPDATE to re-run", async () => {
    queryResults = [
      [{ status: "READY" }],
      [{ status: "NEEDS ATTENTION" }, { status: "READY" }],
    ];

    await expect(findRetiredStatusValues()).resolves.toEqual({
      reports: ["READY"],
      findings: ["NEEDS ATTENTION", "READY"],
    });
  });

  // The filter is the whole function. Without the column assertion, swapping
  // reports.overall_status for reports.id, or dropping the WHERE entirely, would
  // return the queued rows either way and every test above would still pass.
  it("filters each table on its own status column against the agreed set", async () => {
    queryResults = [[], []];

    await findRetiredStatusValues();

    expect(builderCalls).toContain("from:reports");
    expect(builderCalls).toContain("from:findings");
    expect(builderCalls).toContain(
      "where:reports.overallStatus|not in|NOT READY|PARTIALLY READY|COMPLETE",
    );
    expect(builderCalls).toContain(
      "where:findings.status|not in|NOT READY|PARTIALLY READY|COMPLETE",
    );
  });

  // selectDistinct, not select: the caller logs the values, so a table with 400
  // stale rows must not produce a 400-entry log line.
  it("asks for distinct values rather than every row", async () => {
    queryResults = [[], []];

    await findRetiredStatusValues();

    expect(
      builderCalls.filter((call) => call === "selectDistinct"),
    ).toHaveLength(2);
    expect(builderCalls.filter((call) => call === "select")).toHaveLength(0);
  });
});
