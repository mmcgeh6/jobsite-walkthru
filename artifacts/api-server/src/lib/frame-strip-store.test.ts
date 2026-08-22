import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * THE HALF OF THE SWEEP THAT TALKS TO THE DATABASE, which nothing else covers.
 *
 * `frame-strip-retention.test.ts` injects `liveStripDirs` as a stub, so it proves
 * the sweep honours whatever the set says and proves nothing about what builds
 * it. `frame-strip-boot.test.ts` stubs the whole run. Measured before this file
 * existed: inverting the expiry comparison and dropping the dirname BOTH survived
 * the entire 1307-test suite, and either one deletes every live strip on disk on
 * the next tick.
 *
 * Two things here are the only place they can be checked:
 *
 *   - The horizon comparison. Inverted, the sweep reclaims everything that is
 *     still in date and keeps everything expired.
 *   - The set holds DIRECTORIES while the sweep compares directories. Two
 *     independently computed path strings have to agree, and if they do not,
 *     `live.has(full)` is never true and the whole live population is swept.
 */

const builderCalls: string[] = [];
let selectRows: Array<{ dir: string }> = [];
let updateSets: Array<Record<string, unknown>> = [];
/** What was asked for, not what the fake handed back. */
let selectShapes: unknown[] = [];

vi.mock("@workspace/db", () => {
  const col = (name: string) => ({ __col: name });
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...a: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["update", "selectDistinct", "from", "where", "delete"]) {
    c[m] = (...args: unknown[]) => {
      builderCalls.push(m);
      if (m === "where") builderCalls.push(`where:${JSON.stringify(args[0])}`);
      // The PROJECTION, captured by value. A fake that returns whatever the
      // fixture says cannot tell "asked for the directory" from "asked for the
      // file path and got lucky", and that mutation survived until this line.
      if (m === "selectDistinct") selectShapes.push(args[0]);
      return c;
    };
  }
  c.set = (...args: unknown[]) => {
    builderCalls.push("set");
    updateSets.push(args[0] as Record<string, unknown>);
    return c;
  };
  c.then = (resolve: (v: unknown) => void) => resolve(selectRows);
  return {
    db: {
      update: (...a: unknown[]) => c.update(...a),
      selectDistinct: (...a: unknown[]) => c.selectDistinct(...a),
      delete: (...a: unknown[]) => c.delete(...a),
    },
    findingFrameCandidatesTable: {
      path: col("path"),
      expiresAt: col("expires_at"),
      reclaimedAt: col("reclaimed_at"),
      findingId: col("finding_id"),
    },
  };
});

vi.mock("drizzle-orm", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    // Tagged rather than rendered, so the ASSERTIONS can name the operator.
    // `toContain("expires_at")` cannot tell `lt` from `gt`, which is exactly the
    // mutation that survived before this file existed.
    lt: (a: unknown, b: unknown) => ({ op: "lt", a, b }),
    gt: (a: unknown, b: unknown) => ({ op: "gt", a, b }),
    gte: (a: unknown, b: unknown) => ({ op: "gte", a, b }),
    inArray: (a: unknown, b: unknown) => ({ op: "inArray", a, b }),
    isNull: (a: unknown) => ({ op: "isNull", a }),
    and: (...parts: unknown[]) => ({ op: "and", parts }),
  };
});

vi.mock("./logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { liveStripDirs, markReclaimed } = await import("./frame-strip-boot");

const NOW = new Date(1_800_000_000_000);

beforeEach(() => {
  builderCalls.length = 0;
  selectRows = [];
  updateSets = [];
  selectShapes = [];
});

/** The rendered condition of the Nth `where` this pass issued. */
function whereAt(n: number): { op: string; parts?: unknown[] } {
  const wheres = builderCalls.filter((c) => c.startsWith("where:"));
  return JSON.parse(wheres[n].slice("where:".length));
}

describe("what the sweep considers live", () => {
  // IT ONLY READS. An earlier version wrote the tombstones here, before the
  // sweep touched the filesystem, and a removal that fails is swallowed on
  // purpose so one bad directory cannot abandon the rest. The row would then say
  // reclaimed while every byte stayed on disk and nothing warned, which is the
  // failure the sweep exists to prevent, recorded as its success.
  it("writes nothing at all", async () => {
    await liveStripDirs(NOW);
    expect(builderCalls).not.toContain("update");
    expect(builderCalls).not.toContain("delete");
    expect(updateSets).toEqual([]);
  });

  // THE DIRECTION OF THE HORIZON. Inverted, the pass considers everything
  // expired to be live and everything live to be expired: the whole live
  // population on disk is removed on the next tick.
  it("counts a row live while its expiry is still ahead", async () => {
    await liveStripDirs(NOW);
    const parts = whereAt(0).parts as Array<{
      op: string;
      a?: { __col?: string };
    }>;
    const expiry = parts.find((p) => p.a?.__col === "expires_at");
    expect(expiry?.op).toBe("gte");
  });

  // A reclaimed directory read as live is never removed from disk, so the
  // tombstone would bound nothing.
  it("excludes rows already reclaimed", async () => {
    await liveStripDirs(NOW);
    const parts = whereAt(0).parts as Array<{
      op: string;
      a?: { __col?: string };
    }>;
    expect(
      parts.some((p) => p.op === "isNull" && p.a?.__col === "reclaimed_at"),
    ).toBe(true);
  });

  // THE UNIT, asserted on what the DATABASE IS ASKED FOR. The sweep compares
  // DIRECTORY paths, so this must produce directory paths; selecting the file
  // path instead makes `live.has(...)` never true and deletes the entire live
  // population on the next tick. Asserting only on the returned rows cannot see
  // it, because the fake returns whatever the fixture says: that mutation
  // survived until this test read the projection.
  it("asks the database to strip the filename, not for the whole path", async () => {
    await liveStripDirs(NOW);
    expect(selectShapes).toHaveLength(1);
    const shape = selectShapes[0] as { dir: unknown };
    expect(shape).toHaveProperty("dir");
    expect(shape.dir).not.toHaveProperty("name");
    expect(JSON.stringify(shape.dir)).toContain("regexp_replace");
  });

  // THE TWO EXPRESSIONS MUST BE THE SAME ONE. `liveStripDirs` selects a
  // directory and `markReclaimed` matches on one, and if the spellings ever
  // diverge the second matches nothing: the files go and no row is ever stamped,
  // so every reclaimed strip reads as one that never existed. Asserted by
  // comparing the rendered expressions rather than by both containing a
  // substring, because two different expressions both contain `regexp_replace`.
  it("computes the directory the same way in both statements", async () => {
    await liveStripDirs(NOW);
    const selected = (selectShapes[0] as { dir: unknown }).dir;
    builderCalls.length = 0;
    selectShapes = [];
    await markReclaimed(["/d/report_a/strip_1"], NOW);
    const parts = whereAt(0).parts as Array<{ op: string; a?: unknown }>;
    const matched = parts.find((p) => p.op === "inArray")?.a;
    expect(matched).toBeDefined();
    expect(JSON.stringify(matched)).toBe(JSON.stringify(selected));
  });

  it("returns directories, not the files inside them", async () => {
    selectRows = [
      { dir: "/data/uploads/screenshots/report_abc/strip_3" },
      { dir: "/data/uploads/screenshots/report_abc/strip_4" },
    ];
    const live = await liveStripDirs(NOW);
    expect(live.has("/data/uploads/screenshots/report_abc/strip_3")).toBe(true);
    expect(
      live.has("/data/uploads/screenshots/report_abc/strip_3/strip_001.jpg"),
    ).toBe(false);
    expect(live.size).toBe(2);
  });

  // Collapsed in SQL rather than in memory. Ten rows share one directory, and
  // pulling every path holds ten times the answer in a process that also runs
  // the report pipeline, on a box this repository has already OOMed once.
  it("asks the database for distinct directories", async () => {
    await liveStripDirs(NOW);
    expect(builderCalls).toContain("selectDistinct");
  });

  it("is an empty set when nothing is live, rather than throwing", async () => {
    selectRows = [];
    await expect(liveStripDirs(NOW)).resolves.toEqual(new Set());
  });
});

describe("recording what was reclaimed", () => {
  // A TOMBSTONE, NOT A DELETE. With the row gone, the surface cannot tell "the
  // frames were reclaimed" from "this report predates the feature", and the
  // second sentence is the wrong thing to show a PM about a week-old report.
  it("marks the rows rather than deleting them", async () => {
    await markReclaimed(["/d/report_a/strip_1"], NOW);
    expect(builderCalls).toContain("update");
    expect(builderCalls).not.toContain("delete");
    expect(updateSets).toEqual([{ reclaimedAt: NOW }]);
  });

  // Scoped to the directories handed in. Unscoped, one pass would tombstone
  // every row in the table.
  it("scopes the update to the directories it was given", async () => {
    await markReclaimed(["/d/report_a/strip_1", "/d/report_a/strip_2"], NOW);
    const parts = whereAt(0).parts as Array<{ op: string; b?: unknown }>;
    const scoped = parts.find((p) => p.op === "inArray");
    expect(scoped).toBeDefined();
    expect(scoped?.b).toEqual(["/d/report_a/strip_1", "/d/report_a/strip_2"]);
  });

  // Idempotence. Without it every hourly pass rewrites the same rows and moves
  // the timestamp, so "when were these reclaimed" answers "an hour ago" for ever.
  it("does not re-stamp a row it already reclaimed", async () => {
    await markReclaimed(["/d/report_a/strip_1"], NOW);
    const parts = whereAt(0).parts as Array<{
      op: string;
      a?: { __col?: string };
    }>;
    expect(
      parts.some((p) => p.op === "isNull" && p.a?.__col === "reclaimed_at"),
    ).toBe(true);
  });

  // No statement at all for an empty pass, which is most of them. An unguarded
  // `inArray` with an empty list matches nothing in some dialects and everything
  // in others; not issuing it is the version that cannot be got wrong.
  it("issues no statement when nothing was removed", async () => {
    await markReclaimed([], NOW);
    expect(builderCalls).toEqual([]);
  });
});
