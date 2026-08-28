import { describe, it, expect, vi, beforeEach } from "vitest";
import { STRIP_TTL_MS } from "./frame-strip-retention";

/**
 * WHAT THE PIPELINE PERSISTS FOR THE STRIP, which nothing covered.
 *
 * The strip's own suites drive `extractStrip` and the sweep. The step between
 * them — turning captured frames into rows attached to the right findings — had
 * no test at all, and five separate mutations of it survived the whole 1307-test
 * suite when review checked: mapping by array position instead of by
 * `finding_order`, inverting the budget comparison, capturing a strip for a
 * finding whose screenshot failed, writing rows born expired, and escaping the
 * transaction.
 *
 * The first of those is the one worth naming. Postgres does not promise
 * `RETURNING` comes back in the order rows were supplied, and if it does not,
 * every strip attaches to the wrong finding with offsets describing a moment
 * that finding was never narrated at. Nothing about that is loud.
 */

const insertedValues = vi.hoisted(
  () => [] as Array<{ chain: string; table: string; values: unknown }>,
);
const findingsReturning = vi.hoisted(() => ({
  rows: [] as Array<{ id: number; findingOrder: number }>,
}));

vi.mock("@workspace/db", async () => {
  // The two constants below come from the REAL schema rather than a copy.
  // `@workspace/db` itself throws without a database and opens a pool, which
  // is why this factory exists; its `./schema` subpath does neither, so the
  // values can be imported instead of retyped. A literal here cannot be
  // checked by anything: nothing typechecks a mock factory, and a stale copy
  // does not crash, it just makes every test in this file agree with itself
  // about a threshold the product no longer uses.
  const schema = await import("@workspace/db/schema");
  const table = (name: string) => ({ __table: name });
  const reportsTable = table("reports");
  const findingsTable = table("findings");
  const findingFrameCandidatesTable = table("finding_frame_candidates");
  const projectsTable = table("projects");

  const makeChain = (prefix: string) => {
    const c: Record<string, unknown> = {};
    const self = c as {
      [k: string]: (...a: unknown[]) => unknown;
      then: (r: (v: unknown) => void) => void;
    };
    let lastTable = "";
    for (const m of ["insert", "update", "select", "from", "where", "set"]) {
      self[m] = (...args: unknown[]) => {
        const t = (args[0] as { __table?: string } | undefined)?.__table;
        if (t) lastTable = t;
        return self;
      };
    }
    self.values = (v: unknown) => {
      insertedValues.push({ chain: prefix, table: lastTable, values: v });
      return self;
    };
    self.returning = () => {
      if (lastTable === "projects") return [{ id: 3, name: "Site" }];
      if (lastTable === "findings") return findingsReturning.rows;
      return [{ id: 1, projectId: 3, createdAt: new Date("2026-01-01") }];
    };
    // The pipeline re-reads the project inside the transaction, guarded, and
    // treats an empty result as "it disappeared between validation and insert".
    self.then = (r: (v: unknown) => void) =>
      r(lastTable === "projects" ? [{ name: "Site" }] : []);
    return self;
  };

  const db = makeChain("db:");
  const tx = makeChain("tx:");
  return {
    db: {
      insert: (...a: unknown[]) => db.insert(...a),
      update: (...a: unknown[]) => db.update(...a),
      select: (...a: unknown[]) => db.select(...a),
      transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    },
    reportsTable,
    findingsTable,
    findingFrameCandidatesTable,
    projectsTable,
    usersTable: table("users"),
    reportJobsTable: table("report_jobs"),
    reportDropboxSyncsTable: table("report_dropbox_syncs"),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };
});

const geminiFindings = vi.hoisted(() => ({
  list: [] as Array<Record<string, unknown>>,
}));

vi.mock("./gemini", () => ({
  analyzeVideo: vi.fn(async () => ({
    summary: "s",
    overall_status: "NOT READY",
    walkthrough_date: null,
    findings: geminiFindings.list,
    action_items_for_gc: [],
  })),
}));

const extractFrameOutcomes = vi.hoisted(() => ({ list: [] as boolean[] }));

vi.mock("./frame-extractor", () => ({
  getVideoDuration: vi.fn(async () => 600),
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(async () => ({
    success: extractFrameOutcomes.list.shift() ?? true,
  })),
}));

const stripCalls = vi.hoisted(() => ({ dirs: [] as string[] }));
const stripDelayMs = vi.hoisted(() => ({ value: 0 }));

vi.mock("./frame-strip", () => ({
  stripDirName: (n: number) => `strip_${n}`,
  extractStrip: vi.fn(async (_v: string, _t: string, dir: string) => {
    stripCalls.dirs.push(dir);
    if (stripDelayMs.value > 0) {
      // Real elapsed time, so the budget check is exercised by the clock the
      // code actually reads rather than by a stubbed Date.now the code could
      // stop consulting.
      await new Promise((r) => setTimeout(r, stripDelayMs.value));
    }
    return {
      success: true,
      frames: [
        {
          frameIndex: 1,
          path: `${dir}/strip_001.jpg`,
          thumbPath: `${dir}/thumb_001.jpg`,
          offsetMs: 1000,
        },
        {
          frameIndex: 2,
          path: `${dir}/strip_002.jpg`,
          thumbPath: `${dir}/thumb_002.jpg`,
          offsetMs: 2000,
        },
      ],
    };
  }),
}));

vi.mock("./ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => "/tmp/r.pdf"),
}));
vi.mock("./report-document", () => ({
  loadReportDocument: vi.fn(async () => ({
    reportId: 1,
    projectName: "Site",
    walkthroughDate: null,
    summary: "s",
    overallStatus: "NOT READY",
    actionItemsForGc: [],
    findings: [],
    revision: 1,
    updatedAt: new Date("2026-01-01"),
  })),
}));

const warnMock = vi.hoisted(() => vi.fn());
vi.mock("./logger", () => ({
  logger: { warn: warnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { runReportPipeline } = await import("./report-pipeline");

function finding(n: number) {
  return {
    id: n,
    timestamp: `0:${String(n).padStart(2, "0")}`,
    title: `finding ${n}`,
    location: "l",
    description: "d",
    status: "NOT READY",
    trade: null,
  };
}

/** Rows the candidate insert was handed, if it happened. */
function candidateRows(): Array<Record<string, unknown>> {
  const call = insertedValues.find(
    (v) => v.table === "finding_frame_candidates",
  );
  return (call?.values ?? []) as Array<Record<string, unknown>>;
}

async function run(findings: number[]) {
  geminiFindings.list = findings.map(finding);
  // In finding_order, which is the ordinary case. The reversed RETURNING that
  // tells mapping-by-order apart from mapping-by-position is set up by the
  // mapping test itself; saying it here was simply wrong.
  findingsReturning.rows = findings.map((n) => ({
    id: n * 10,
    findingOrder: n,
  }));
  return runReportPipeline({
    videoPath: "/tmp/v.mp4",
    mimeType: "video/mp4",
    originalFilename: "v.mp4",
    projectId: 3,
    newProjectName: null,
    createdBy: null,
  });
}

beforeEach(() => {
  insertedValues.length = 0;
  stripCalls.dirs.length = 0;
  extractFrameOutcomes.list = [];
  stripDelayMs.value = 0;
  warnMock.mockClear();
});

describe("persisting a finding's alternate frames", () => {
  it("writes a row per captured frame", async () => {
    await run([1, 2]);
    const rows = candidateRows();
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.frameIndex)).toEqual([1, 2, 1, 2]);
    expect(rows.map((r) => r.offsetMs)).toEqual([1000, 2000, 1000, 2000]);
  });

  // THE MAPPING, and it is the highest-value assertion in this file. Postgres
  // does not promise RETURNING preserves the order rows were supplied in.
  // Handed back reversed, a position-based implementation attaches finding 1's
  // strip to finding 3 and every offset then describes a moment that finding was
  // never narrated at. Silent and total.
  it("attaches each strip by finding_order, never by array position", async () => {
    geminiFindings.list = [1, 2, 3].map(finding);
    findingsReturning.rows = [
      { id: 30, findingOrder: 3 },
      { id: 10, findingOrder: 1 },
      { id: 20, findingOrder: 2 },
    ];
    await runReportPipeline({
      videoPath: "/tmp/v.mp4",
      mimeType: "video/mp4",
      originalFilename: "v.mp4",
      projectId: 3,
      newProjectName: null,
      createdBy: null,
    });
    const rows = candidateRows();
    // Findings are inserted in order 1,2,3 so their strips come out in that
    // order; the ids must follow finding_order, not the RETURNING sequence.
    expect(rows.map((r) => r.findingId)).toEqual([10, 10, 20, 20, 30, 30]);
    // And the strip directory each row names matches the finding it is on.
    expect(rows[0].path).toContain("strip_1/");
    expect(rows[4].path).toContain("strip_3/");
  });

  // A finding with no screenshot has no `frame_<n>.jpg` for a chosen frame to
  // replace, so a strip captured for it is unreachable by construction and leaks
  // until the sweep. That is the leak this card exists partly to close.
  it("captures nothing for a finding whose screenshot failed", async () => {
    extractFrameOutcomes.list = [true, false, true];
    await run([1, 2, 3]);
    expect(stripCalls.dirs.map((d) => d.split("/").pop())).toEqual([
      "strip_1",
      "strip_3",
    ]);
    expect(new Set(candidateRows().map((r) => r.findingId))).toEqual(
      new Set([10, 30]),
    );
  });

  it("stamps an expiry in the future, inside the retention horizon", async () => {
    const before = Date.now();
    await run([1]);
    const rows = candidateRows();
    for (const r of rows) {
      const at = (r.expiresAt as Date).getTime();
      expect(at).toBeGreaterThan(before);
      expect(at).toBeLessThanOrEqual(Date.now() + STRIP_TTL_MS);
    }
  });

  // One expiry for the whole report rather than one per row. Re-evaluating the
  // clock inside the map gives a report's rows a spread of expiries, so a strip
  // half-vanishes.
  // Asserted on IDENTITY, not on the timestamp. Reading the clock per row inside
  // the map produces distinct Date objects that happen to hold the same
  // millisecond, so comparing values passes on timing luck; comparing references
  // fails the moment the clock moves back inside the loop.
  it("gives every row of one report one shared expiry", async () => {
    await run([1, 2]);
    const rows = candidateRows();
    expect(rows.length).toBeGreaterThan(1);
    const first = rows[0].expiresAt;
    for (const r of rows) expect(r.expiresAt).toBe(first);
  });

  // The rows belong to the findings they name. Outside the transaction, a
  // rollback leaves rows pointing at findings that were never committed.
  it("writes the rows inside the same transaction as the findings", async () => {
    await run([1]);
    const call = insertedValues.find(
      (v) => v.table === "finding_frame_candidates",
    );
    expect(call?.chain).toBe("tx:");
  });

  it("writes no candidate insert at all when nothing was captured", async () => {
    extractFrameOutcomes.list = [false];
    await run([1]);
    expect(
      insertedValues.some((v) => v.table === "finding_frame_candidates"),
    ).toBe(false);
  });
});

describe("the extraction budget", () => {
  // The budget bounds the OPTIONAL half. Findings extracted before it is spent
  // keep their strips, the rest simply have none, and the REPORT still commits
  // with every finding and every screenshot. A budget that cost the report would
  // be worse than no budget.
  it("keeps earlier strips, skips later ones, and still commits the report", async () => {
    // Each strip sleeps well past the budget, so the first is captured and the
    // second is refused entry.
    stripDelayMs.value = 30;
    vi.stubEnv("NODE_ENV", "test");
    const original = Date.now;
    let base = original();
    // Advance the clock past the budget after the first strip returns.
    let calls = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      calls += 1;
      // First read is the loop's start stamp; from the third read on, pretend
      // the budget is spent.
      return calls >= 3 ? base + 10 * 60 * 1000 : base;
    });
    try {
      const out = await run([1, 2, 3]);
      expect(out).toBeTruthy();
      // Only the first finding got a strip.
      expect(stripCalls.dirs).toHaveLength(1);
      const rows = candidateRows();
      expect(new Set(rows.map((r) => r.findingId))).toEqual(new Set([10]));
      // The report still carries every finding.
      const findingsInsert = insertedValues.find((v) => v.table === "findings");
      expect(findingsInsert?.values).toHaveLength(3);
      // And it said so, once, rather than silently.
      expect(
        warnMock.mock.calls.some(
          (c) =>
            (c[0] as { stripsSkippedForBudget?: number })
              ?.stripsSkippedForBudget === 2,
        ),
      ).toBe(true);
    } finally {
      vi.mocked(Date.now).mockRestore?.();
      Date.now = original;
      vi.unstubAllEnvs();
    }
  });

  // The control. Without it the test above passes against a budget of zero,
  // which would skip every strip on every report.
  it("does not skip anything when the budget is not spent", async () => {
    await run([1, 2, 3]);
    expect(stripCalls.dirs).toHaveLength(3);
    expect(
      warnMock.mock.calls.some(
        (c) =>
          (c[0] as { stripsSkippedForBudget?: number })
            ?.stripsSkippedForBudget !== undefined,
      ),
    ).toBe(false);
  });
});
