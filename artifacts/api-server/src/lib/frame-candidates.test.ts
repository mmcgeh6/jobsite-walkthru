import { describe, it, expect, beforeEach } from "vitest";
import path from "path";
import sharp from "sharp";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  chosenScreenshotName,
  CHOSEN_NAME_OFFSET,
  isLive,
  listCandidates,
  chooseCandidate,
  restoreOriginal,
  restoreFindingQuery,
  candidateRowsQuery,
  RollbackWith,
  type CandidateRow,
  type CandidateDb,
} from "./frame-candidates";

/**
 * THE DATABASE HALF OF THE PICKER, driven through a recording fake.
 *
 * What this file can prove: the ORDER of the statements, which refusal each
 * branch produces, that a refusal issues no writes at all, and the exact SQL of
 * the query that carries the authorization.
 *
 * What it cannot prove, stated so nobody credits it with more: row locking under
 * a real `FOR UPDATE`, rollback of a partially applied transaction, two genuinely
 * concurrent choices, or drizzle's own returned shapes. Those need a real
 * driver, and they live in `dropbox-sync-sql-gate.mjs`, which is the only file
 * in this repository that runs SQL against the real schema.
 *
 * The ordering assertions here are the ones that matter most, and they are worth
 * a sentence about why. The rejected design copied the chosen frame over the
 * finding's screenshot BEFORE any of these checks ran, so every refusal below
 * returned its correct status code with the file already replaced. A test that
 * asserted only the return value passed all of them. So each refusal here also
 * asserts that NOTHING was written and that the file copy was never called.
 */

const NOW = new Date("2026-08-22T12:00:00Z");
const LATER = new Date("2026-08-29T12:00:00Z");
const EARLIER = new Date("2026-08-15T12:00:00Z");

function row(over: Partial<CandidateRow> = {}): CandidateRow {
  return {
    id: 42,
    frameIndex: 3,
    path: "/data/screenshots/report_a/strip_2/strip_003.jpg",
    thumbPath: "/data/screenshots/report_a/strip_2/thumb_003.jpg",
    offsetMs: 30_000,
    expiresAt: LATER,
    unrotatedScreenshotPath: null,
    reclaimedAt: null,
    chosenAt: null,
    screenshotPath: "/data/screenshots/report_a/frame_2.jpg",
    originalScreenshotPath: null,
    screenshotRotation: 0,
    findingTimestamp: "00:35",
    ...over,
  };
}

interface Recorder {
  db: CandidateDb;
  /** Every builder method called, in order, across every statement. */
  calls: string[];
  /** The `.set({...})` payload of each update, in order. */
  sets: Array<Record<string, unknown>>;
  /** Rows the next select resolves to. */
  selectRows: unknown[];
  /** Rows each `.returning()` resolves to, shifted in order. */
  returning: unknown[][];
}

/**
 * A builder-shaped fake.
 *
 * It records rather than simulates: `where` is captured by its call, not
 * evaluated, so a test that wants to know a filter is PRESENT reads `calls`, and
 * a test that wants to know a filter is CORRECT reads the rendered SQL instead.
 * Conflating those two is how a fake ends up asserting its own fixture.
 */
function recorder(): Recorder {
  const r: Recorder = {
    calls: [],
    sets: [],
    selectRows: [],
    returning: [],
    db: null as unknown as CandidateDb,
  };

  const chain = (kind: "select" | "update") => {
    const node: Record<string, unknown> = {};
    for (const m of [
      "from",
      "innerJoin",
      "where",
      "orderBy",
      "set",
      "for",
    ] as const) {
      node[m] = (...args: unknown[]) => {
        r.calls.push(`${kind}.${m}`);
        if (m === "set") r.sets.push(args[0] as Record<string, unknown>);
        if (m === "for") r.calls.push(`for:${String(args[0])}`);
        return node;
      };
    }
    node.returning = () => {
      r.calls.push(`${kind}.returning`);
      return Promise.resolve(r.returning.shift() ?? []);
    };
    node.then = (resolve: (v: unknown) => void) =>
      resolve(kind === "select" ? r.selectRows : []);
    return node;
  };

  r.db = {
    select: () => {
      r.calls.push("select");
      return chain("select");
    },
    update: () => {
      r.calls.push("update");
      return chain("update");
    },
  } as unknown as CandidateDb;

  return r;
}

const copied: Array<[string, string]> = [];
const copyFrame = async (from: string, to: string) => {
  copied.push([from, to]);
  // True: this call created it. The real one answers false when it found an
  // identical leftover from a crashed attempt, so the undo removes only what
  // this call is responsible for.
  return true;
};

/** Every path handed to the byte-writing half, in order. */
const written: string[] = [];
/** Set by a test to make the SECOND write fail after the first one succeeded. */
let writeFails = false;
/** Whether an exclusive write reports that it created the file. */
let writeCreates = true;
/** Set by a test to make the source of a turn unreadable. */
let sourceReadable = true;

/**
 * A real, ASYMMETRIC JPEG.
 *
 * Not a solid rectangle, and not a square. Dimensions alone cannot tell 90 from
 * 270, because both swap the axes, and cannot tell 0 from 180, because neither
 * changes them. The only thing that can catch a turn applied the wrong way round
 * is where a marked corner ends up, so this carries a bright block in one corner
 * of an otherwise dark picture.
 */
const MARKED_JPEG = await sharp({
  create: {
    width: 40,
    height: 20,
    channels: 3,
    background: { r: 10, g: 10, b: 10 },
  },
})
  .composite([
    {
      input: await sharp({
        create: {
          width: 8,
          height: 8,
          channels: 3,
          background: { r: 250, g: 250, b: 250 },
        },
      })
        .png()
        .toBuffer(),
      top: 0,
      left: 0,
    },
  ])
  .jpeg()
  .toBuffer();

/** Where the bright block sits, as a corner name. */
async function markedCorner(bytes: Buffer): Promise<string> {
  const { data, info } = await sharp(bytes)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) =>
    data[(y * info.width + x) * info.channels] ?? 0;
  const w = info.width - 1;
  const h = info.height - 1;
  const corners: Array<[string, number]> = [
    ["top-left", at(2, 2)],
    ["top-right", at(w - 2, 2)],
    ["bottom-right", at(w - 2, h - 2)],
    ["bottom-left", at(2, h - 2)],
  ];
  const brightest = corners.reduce((a, b) => (b[1] > a[1] ? b : a));
  return brightest[0];
}

/** The four filesystem doubles both writers now take. */
const FS_DEPS = {
  readSource: async () => (sourceReadable ? MARKED_JPEG : null),
  writeExclusive: async (at: string, bytes: Buffer) => {
    written.push(at);
    if (writeFails) throw new Error("disk full");
    lastWritten = bytes;
    return writeCreates;
  },
  withinRoot: async () => rootAllows,
};

/** The bytes the last exclusive write received, for the direction assertions. */
let lastWritten: Buffer | null = null;

beforeEach(() => {
  copied.length = 0;
  written.length = 0;
  rootAllows = true;
  originalReadable = true;
  writeFails = false;
  writeCreates = true;
  sourceReadable = true;
  lastWritten = null;
});

/** True unless a test says otherwise, so containment is exercised explicitly. */
let rootAllows = true;
/** Whether the recorded original is still a readable regular file. */
let originalReadable = true;

const ARGS = {
  reportId: 7,
  findingId: 11,
  frameIndex: 3,
  expectedRevision: 4,
  userId: 99,
  now: NOW,
  copyFrame,
  ...FS_DEPS,
};

/**
 * A database whose Nth `.set` throws, so a failure lands exactly where the files
 * have already been written.
 *
 * Counting `.set` rather than statements because that is what tells the writes
 * apart: adopting sets the bump, the claim, the reclaim and then the pointer, so
 * the pointer is the fourth; restoring sets the bump and then the pointer, so it
 * is the second.
 */
function failingOnSet(r: Recorder, nth: number): CandidateDb {
  let sets = 0;
  return {
    ...r.db,
    update: (...a: unknown[]) => {
      const node = (
        r.db as unknown as { update: (...x: unknown[]) => any }
      ).update(...a);
      const realSet = node.set;
      node.set = (...b: unknown[]) => {
        sets += 1;
        if (sets === nth) throw new Error("the transaction went away");
        return realSet(...b);
      };
      return node;
    },
  } as unknown as CandidateDb;
}

describe("naming the adopted frame", () => {
  // THE PROPERTY THE WHOLE FILENAME DECISION RESTS ON. If this stops matching,
  // the picker silently stops being able to SERVE what it just chose: the
  // screenshot route's alternation refuses the name and every finding a PM has
  // corrected renders a broken image.
  const SERVABLE = /^(?:frame_\d+|photo_[0-9a-f]{32})\.jpg$/;

  it("produces a name the screenshot route already serves", () => {
    for (const id of [1, 2, 999, 123456]) {
      expect(chosenScreenshotName(id)).toMatch(SERVABLE);
    }
  });

  // The offset is what keeps it clear of a positional `frame_<display_order>`
  // in the same directory. Asserted as a floor rather than by example, so
  // lowering the constant fails here rather than in production.
  it("never collides with a positional frame name", () => {
    expect(CHOSEN_NAME_OFFSET).toBeGreaterThanOrEqual(1000);
    expect(chosenScreenshotName(1)).toBe("frame_1001.jpg");
  });

  // UNIQUENESS, which the two assertions above do not cover between them: both
  // of them pass on a function that returns the constant "frame_1001.jpg" for
  // every candidate, and that function would have one finding's chosen frame
  // overwrite another's inside the same report directory. Every distinct id
  // must produce a distinct name.
  it("gives every candidate its own name", () => {
    const ids = [1, 2, 3, 41, 42, 1000, 123456];
    const names = ids.map(chosenScreenshotName);
    expect(new Set(names).size).toBe(ids.length);
  });

  // And the name is a function of the ID alone, so two calls for the same row
  // agree. A retry after a rollback depends on this: the leftover file is
  // recognised as this call's own only because the name is stable.
  it("is stable for one candidate", () => {
    expect(chosenScreenshotName(42)).toBe(chosenScreenshotName(42));
  });
});

describe("which rows a caller may still see", () => {
  it("accepts a live row", () => {
    expect(isLive(row(), NOW)).toBe(true);
  });

  it("refuses a reclaimed row", () => {
    expect(isLive(row({ reclaimedAt: NOW }), NOW)).toBe(false);
  });

  it("refuses a chosen row", () => {
    expect(isLive(row({ chosenAt: NOW }), NOW)).toBe(false);
  });

  it("refuses an expired row", () => {
    expect(isLive(row({ expiresAt: EARLIER }), NOW)).toBe(false);
  });

  // The boundary, both sides. `>` and `>=` measure identical on any fixture
  // whose expiry is not exactly the clock.
  it("refuses a row expiring exactly now, and accepts one a millisecond later", () => {
    expect(isLive(row({ expiresAt: NOW }), NOW)).toBe(false);
    expect(isLive(row({ expiresAt: new Date(NOW.getTime() + 1) }), NOW)).toBe(
      true,
    );
  });

  // A row arriving WITHOUT the column must read as not-set. Under `=== null` an
  // absent column makes every row look reclaimed and the strip silently empties.
  it("treats an absent tombstone as not set", () => {
    const partial = { ...row() } as Record<string, unknown>;
    delete partial.reclaimedAt;
    delete partial.chosenAt;
    expect(isLive(partial as unknown as CandidateRow, NOW)).toBe(true);
  });
});

describe("the statement that carries the authorization", () => {
  // Rendered through drizzle's REAL dialect and compared as text, never
  // `toContain`. A substring assertion cannot see the difference between
  // `finding_id = $1 and report_id = $2` and `finding_id = $1 or report_id = $2`,
  // and the second one serves every report's frames to anybody.
  it("names the report and the finding in one WHERE", () => {
    const dialect = new PgDialect();
    // A real query builder is needed to render, so this one test uses drizzle
    // rather than the fake.
    const built = candidateRowsQuery(
      makeRenderable(),
      7,
      11,
    ) as unknown as Parameters<typeof dialect.sqlToQuery>[0];
    const { sql, params } = dialect.sqlToQuery(
      (built as unknown as { getSQL: () => never }).getSQL(),
    );
    expect(sql).toContain('"findings"."report_id" = $');
    expect(sql).toContain('"finding_frame_candidates"."finding_id" = $');
    expect(sql).toMatch(/finding_id" = \$\d+ and "findings"\."report_id"/);
    expect(sql).toContain("inner join");
    expect(sql).toContain('order by "finding_frame_candidates"."frame_index"');
    expect(params).toEqual([11, 7]);
  });

  // THE ONE ASSERTION THAT CAN SEE A DROPPED COLUMN. Everything else in this
  // file drives a recording fake, which hands back whatever the fixture names,
  // so deleting `screenshot_rotation` from the real select leaves all of them
  // green while adopting silently stops carrying the PM's turn. Measured: it
  // survived the whole suite before this existed.
  it("selects the angle the adopt path has to carry", () => {
    const dialect = new PgDialect();
    const built = candidateRowsQuery(
      makeRenderable(),
      7,
      11,
    ) as unknown as Parameters<typeof dialect.sqlToQuery>[0];
    const { sql } = dialect.sqlToQuery(
      (built as unknown as { getSQL: () => never }).getSQL(),
    );
    expect(sql).toContain('"findings"."screenshot_rotation"');
    // Its partner, for the same reason: the two describe one fact and the
    // schema refuses a row carrying one without the other.
    expect(sql).toContain('"findings"."unrotated_screenshot_path"');
  });

  // THE SAME HOLE, ONE PATH OVER. Restoring reads its own row, and its own
  // fixture, so dropping the angle there survived this file entirely until the
  // select was extracted far enough to be rendered.
  it("selects the angle the restore path has to carry", () => {
    const dialect = new PgDialect();
    const built = restoreFindingQuery(
      makeRenderable(),
      7,
      11,
    ) as unknown as Parameters<typeof dialect.sqlToQuery>[0];
    const { sql } = dialect.sqlToQuery(
      (built as unknown as { getSQL: () => never }).getSQL(),
    );
    // UNQUALIFIED, and asserted against the select list rather than the whole
    // statement. drizzle renders a column bare when only one table is involved,
    // which the candidate query above does not show because it joins. Matching
    // the whole statement would also accept the name appearing in a WHERE.
    const selected = sql.slice(0, sql.indexOf(' from "findings"'));
    expect(selected).toContain('"screenshot_rotation"');
    expect(selected).toContain('"original_screenshot_path"');
    // The row lock, which is what serialises this against a turn in another tab.
    expect(sql).toContain("for update");
  });
});

/** A drizzle builder rooted at the real dialect, for rendering only. */
function makeRenderable(): CandidateDb {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { drizzle } = require("drizzle-orm/node-postgres");
  return drizzle({} as never) as unknown as CandidateDb;
}

describe("listing a finding's candidates", () => {
  it("drops rows that are not live", async () => {
    const r = recorder();
    r.selectRows = [
      row({ id: 1, frameIndex: 1 }),
      row({ id: 2, frameIndex: 2, reclaimedAt: NOW }),
      row({ id: 3, frameIndex: 3, expiresAt: EARLIER }),
      row({ id: 4, frameIndex: 4, chosenAt: NOW }),
    ];
    const out = await listCandidates(r.db, 7, 11, NOW);
    expect(out.map((c) => c.frameIndex)).toEqual([1]);
  });

  it("does not lock, because listing is a read", async () => {
    const r = recorder();
    r.selectRows = [row()];
    await listCandidates(r.db, 7, 11, NOW);
    expect(r.calls.filter((c) => c.startsWith("for:"))).toEqual([]);
  });
});

describe("adopting a candidate", () => {
  it("claims under FOR UPDATE before anything else happens", async () => {
    const r = recorder();
    r.selectRows = [row()];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    await chooseCandidate(r.db, ARGS);

    // The REPORT is locked first, then the candidate, and both before any
    // write. Locking the candidate first would deadlock against an ordinary
    // finding edit, which takes the report first everywhere else in this
    // product.
    expect(r.calls[0]).toBe("select");
    expect(r.calls.filter((c) => c === "for:update").length).toBe(2);
    expect(r.calls.indexOf("for:update")).toBeLessThan(
      r.calls.indexOf("update"),
    );
  });

  it("moves the pointer to a new file and never overwrites the old one", async () => {
    const r = recorder();
    const target = row();
    r.selectRows = [target];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    const out = await chooseCandidate(r.db, ARGS);

    expect(out).toMatchObject({ ok: true, repeat: false });
    if (!out.ok) return;
    // The chosen frame is COPIED to a new name beside the incumbent.
    expect(copied).toEqual([
      [
        target.path,
        path.join("/data/screenshots/report_a", chosenScreenshotName(42)),
      ],
    ]);
    // And the incumbent's own path is untouched, which is what makes a restore
    // possible at all.
    expect(copied[0][1]).not.toBe(target.screenshotPath);
    expect(out.previousScreenshotPath).toBe(target.screenshotPath);
  });

  // THE BUMP CARRIES `updated_at`, and this is the assertion that catches the
  // most expensive silent failure available here. The column forbids
  // `$onUpdate`, so it moves only where a route moves it, and Dropbox delivery
  // eligibility is anchored on it. Without this the PDF rebuilds on the next
  // download and the corrected report is NEVER re-delivered to the client, with
  // every other test in this file still green.
  it("stamps updated_at and updated_by on the report", async () => {
    const r = recorder();
    r.selectRows = [row()];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    await chooseCandidate(r.db, ARGS);

    const bump = r.sets[0];
    expect(bump).toHaveProperty("revision");
    expect(bump).toHaveProperty("updatedAt");
    expect(bump).toHaveProperty("updatedBy", 99);
  });

  it("stamps chosen_at and reclaimed_at, in that order, after the bump", async () => {
    const r = recorder();
    r.selectRows = [row()];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    await chooseCandidate(r.db, ARGS);

    expect(r.sets.map((s) => Object.keys(s).sort().join(","))).toEqual([
      "revision,updatedAt,updatedBy",
      "chosenAt",
      "reclaimedAt",
      "originalScreenshotPath,screenshotPath,screenshotRotation,unrotatedScreenshotPath",
    ]);
    // A FINDING NOBODY HAS TURNED, which is the fixture's default and the only
    // case where carrying the angle and clearing it produce the same row. The
    // assertion is here to pin the untouched case, NOT to say that adopting
    // discards a turn: it does not, and the tests further down are what say so.
    const pointer = r.sets.at(-1)!;
    expect(pointer.screenshotRotation).toBe(0);
    expect(pointer.unrotatedScreenshotPath).toBeNull();
  });

  // THE DESTINATION IS THE REPORT DIRECTORY, never the strip. Writing it beside
  // the candidate put the adopted frame inside `strip_<n>/`, which the route
  // removes seconds later, and the finding then pointed at a file that had just
  // been deleted. Reachable on any finding whose extraction failed, because
  // those carry a null screenshot and the old code fell back to the candidate's
  // own directory.
  it("writes to the report directory even when the finding has no screenshot", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotPath: null })];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    const out = await chooseCandidate(r.db, ARGS);

    expect(out).toMatchObject({ ok: true });
    const [, destination] = copied[0];
    expect(destination).toBe(
      path.join("/data/screenshots/report_a", chosenScreenshotName(42)),
    );
    // And specifically NOT inside the directory the caller is about to purge.
    if (out.ok)
      expect(destination.startsWith(out.stripDir + path.sep)).toBe(false);
  });

  it("refuses a destination outside the screenshots tree, before writing it", async () => {
    const r = recorder();
    r.selectRows = [row()];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];
    rootAllows = false;

    const out = await chooseCandidate(r.db, ARGS);

    expect(out).toEqual({ ok: false, kind: "not_found" });
    expect(copied).toEqual([]);
  });

  describe("refusals, and none of them writes anything", () => {
    async function refusal(
      rows: CandidateRow[],
      over: Partial<typeof ARGS> = {},
      returning: unknown[][] = [[{ id: 7 }], [{ id: 42 }]],
    ) {
      const r = recorder();
      r.selectRows = rows;
      r.returning = returning;
      const out = await chooseCandidate(r.db, { ...ARGS, ...over });
      return { out, r };
    }

    it("refuses an index that does not exist", async () => {
      const { out, r } = await refusal([row({ frameIndex: 1 })]);
      expect(out).toEqual({ ok: false, kind: "not_found" });
      expect(r.sets).toEqual([]);
      expect(copied).toEqual([]);
    });

    // The recorder answers every select from one list, so an empty list is
    // consumed by the REPORT LOCK and this case would prove nothing about the
    // candidate query. A row shaped like neither is what separates them: the
    // lock accepts it, and the claim then finds no frame at the index.
    it("refuses a finding with no candidates at all", async () => {
      const r = recorder();
      r.selectRows = [{ id: 7 }] as unknown as CandidateRow[];
      const out = await chooseCandidate(r.db, ARGS);
      expect(out).toEqual({ ok: false, kind: "not_found" });
      expect(r.sets).toEqual([]);
      expect(copied).toEqual([]);
    });

    it("refuses when the report itself is gone", async () => {
      const r = recorder();
      r.selectRows = [];
      const out = await chooseCandidate(r.db, ARGS);
      expect(out).toEqual({ ok: false, kind: "not_found" });
      expect(r.sets).toEqual([]);
    });

    it("refuses a reclaimed row as gone, not as missing", async () => {
      const { out, r } = await refusal([row({ reclaimedAt: NOW })]);
      expect(out).toEqual({ ok: false, kind: "gone" });
      expect(r.sets).toEqual([]);
      expect(copied).toEqual([]);
    });

    it("refuses an expired row as gone", async () => {
      const { out, r } = await refusal([row({ expiresAt: EARLIER })]);
      expect(out).toEqual({ ok: false, kind: "gone" });
      expect(r.sets).toEqual([]);
      expect(copied).toEqual([]);
    });

    it("refuses when a DIFFERENT frame was already chosen", async () => {
      const { out, r } = await refusal([
        row({ id: 1, frameIndex: 1, chosenAt: NOW }),
        row({ id: 2, frameIndex: 3 }),
      ]);
      expect(out).toEqual({ ok: false, kind: "already_chosen" });
      expect(r.sets).toEqual([]);
      expect(copied).toEqual([]);
    });

    // The revision guard is the LAST refusal, and it is the one that proves the
    // ordering: it can only be reached after the claim, and it still writes no
    // file, because the copy comes after it.
    it("refuses a stale revision without copying anything", async () => {
      const { out, r } = await refusal([row()], {}, [[]]);
      expect(out).toEqual({ ok: false, kind: "revision_conflict" });
      expect(copied).toEqual([]);
      // The bump was ATTEMPTED, which is the difference from every refusal
      // above, and nothing after it ran.
      expect(r.sets).toHaveLength(1);
    });
  });

  // THE CONDITIONAL STAMP'S REFUSAL, which no fixture reached. Every other case
  // supplies a claim that wins or a bump that loses, so deleting the check
  // entirely, and letting a losing racer fall through to the file copy and the
  // pointer move, left the whole suite green. It is the guard the module calls
  // the mutual exclusion.
  //
  // It must also ROLL BACK rather than return, because the revision bump has
  // already written by then: returning would commit a revision increment for a
  // choice that did not happen, rebuilding the PDF and re-delivering the report
  // to the contractor with nothing changed.
  it("refuses, and rolls back, when the claim loses the race", async () => {
    const r = recorder();
    r.selectRows = [row()];
    // The bump wins, the stamp matches nothing.
    r.returning = [[{ id: 7 }], []];

    // IT MUST THROW, not return. This function IS the transaction callback and
    // drizzle rolls back only on a throw, so a returned refusal here would
    // COMMIT the revision bump above it: the PDF would rebuild and the report
    // would re-deliver to the contractor for a choice that did not happen. An
    // earlier version caught the sentinel in a wrapper inside this module, so
    // the throw never crossed the transaction boundary and the rollback was
    // inert while looking correct in every other way.
    await expect(chooseCandidate(r.db, ARGS)).rejects.toBeInstanceOf(
      RollbackWith,
    );

    expect(copied).toEqual([]);
    // The bump was attempted and the stamp was attempted; nothing after them
    // ran, and the throw is what undoes the bump.
    expect(r.sets.map((x) => Object.keys(x).sort().join(","))).toEqual([
      "revision,updatedAt,updatedBy",
      "chosenAt",
    ]);
  });

  // A RETRY, NOT A CHANGE. On a jobsite the request usually arrives and the
  // response is what gets lost. Answering 409 here would report a failure for an
  // operation that worked, on the one path where the PM cannot check by trying
  // again, because the strip is already gone.
  it("treats the same index arriving twice as success", async () => {
    const r = recorder();
    r.selectRows = [row({ chosenAt: NOW })];

    const out = await chooseCandidate(r.db, ARGS);

    expect(out).toMatchObject({ ok: true, repeat: true });
    expect(r.sets).toEqual([]);
    expect(copied).toEqual([]);
  });
});

describe("when the write after the copy fails", () => {
  // THE ORPHAN HAS TO GO, or the retry is poisoned for ever. The destination
  // name is derived from the row id, so it is identical on every attempt: a
  // rollback that left the file behind would make the exclusive create refuse
  // the next try, and the database would say no choice happened while the
  // filesystem made that choice impossible.
  it("removes the frame it just wrote", async () => {
    const r = recorder();
    r.selectRows = [row()];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];
    const discarded: string[] = [];

    // The pointer update is the fourth `.set`, so failing on it puts the
    // failure exactly where the copy has already happened.
    let sets = 0;
    const failing = {
      ...r.db,
      update: (...a: unknown[]) => {
        const node = (
          r.db as unknown as { update: (...x: unknown[]) => any }
        ).update(...a);
        const realSet = node.set;
        node.set = (...b: unknown[]) => {
          sets += 1;
          if (sets === 4) throw new Error("the transaction went away");
          return realSet(...b);
        };
        return node;
      },
    } as unknown as typeof r.db;

    await expect(
      chooseCandidate(failing, {
        ...ARGS,
        discardFrame: async (at: string) => {
          discarded.push(at);
        },
      }),
    ).rejects.toThrow(/transaction went away/);

    expect(discarded).toEqual([
      path.join("/data/screenshots/report_a", chosenScreenshotName(42)),
    ]);
  });
});

describe("putting the original back", () => {
  it("moves the pointer back and clears the record", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/data/screenshots/report_a/frame_2.jpg",
        screenshotRotation: 0,
      },
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(out).toEqual({
      ok: true,
      restoredPath: "/data/screenshots/report_a/frame_2.jpg",
    });
    expect(r.sets[1]).toEqual({
      screenshotPath: "/data/screenshots/report_a/frame_2.jpg",
      originalScreenshotPath: null,
      screenshotRotation: 0,
      unrotatedScreenshotPath: null,
    });
  });

  it("refuses a finding that was never changed", async () => {
    const r = recorder();
    r.selectRows = [{ id: 11, originalScreenshotPath: null }];

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(out).toEqual({ ok: false, kind: "not_found" });
    expect(r.sets).toEqual([]);
  });

  // THE CHOICE RECORD IS DELIBERATELY LEFT ALONE, and an earlier version
  // cleared it. Clearing read as "undo the choice" and undid three other things
  // by accident: the finding fell back to `expired`, so the surface apologised
  // for frames released after seven days one tap after the PM released them
  // themselves; the only record that a choice was ever made was destroyed,
  // which the column's own comment names as the drift measurement; and a lost
  // response became unrecoverable, because the retry found nothing to restore.
  //
  // What says there is nothing left to put back is `original_screenshot_path`
  // going null, which the payload carries as `can_restore`.
  it("moves the pointer back without erasing the record of the choice", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/data/screenshots/report_a/frame_2.jpg",
        screenshotRotation: 0,
      },
    ];
    r.returning = [[{ id: 7 }]];

    await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(r.sets.map((x) => Object.keys(x).sort().join(","))).toEqual([
      "revision,updatedAt,updatedBy",
      "originalScreenshotPath,screenshotPath,screenshotRotation,unrotatedScreenshotPath",
    ]);
    // A finding NOBODY HAS TURNED comes back untouched, and this is the case
    // that must stay byte-identical to the behaviour before the turn was
    // carried: no second file, no derived name, the recorded original itself.
    expect(r.sets.at(-1)!.screenshotRotation).toBe(0);
    expect(r.sets.at(-1)!.screenshotPath).toBe(
      "/data/screenshots/report_a/frame_2.jpg",
    );
    expect(written).toEqual([]);
    expect(r.sets.at(-1)!.unrotatedScreenshotPath).toBeNull();
    expect(r.sets.some((x) => "chosenAt" in x)).toBe(false);
  });

  // The rows stay RECLAIMED, because the alternates really are gone. Clearing
  // that too would put a strip back on screen whose every thumbnail 404s.
  it("does not un-reclaim the alternates", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/x/frame_2.jpg",
        screenshotRotation: 0,
      },
    ];
    r.returning = [[{ id: 7 }]];

    await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(r.sets.some((x) => "reclaimedAt" in x)).toBe(false);
  });

  // The report lock's own guard, which no fixture reached: every case seeded a
  // finding row, so `lockReport` always found something. Deleting it lets a
  // restore against a nonexistent report skip the lock and go straight to the
  // finding read, breaking the one-order rule that keeps this from deadlocking
  // against an ordinary edit.
  it("refuses when the report itself is gone", async () => {
    const r = recorder();
    r.selectRows = [];

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(out).toEqual({ ok: false, kind: "not_found" });
    expect(r.sets).toEqual([]);
  });

  // The one writer of `screenshot_path` in this feature that would otherwise
  // trust the database unconditionally. Pointing a delivered report at a path
  // whose bytes are gone answers 200 and then renders a broken image on every
  // screen that shows it.
  it("refuses when the recorded original is no longer readable", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/x/frame_2.jpg",
        screenshotRotation: 0,
      },
    ];
    r.returning = [[{ id: 7 }]];
    originalReadable = false;

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(out).toEqual({ ok: false, kind: "not_found" });
    // Before the bump, like every other refusal on this path.
    expect(r.sets).toEqual([]);
  });

  it("refuses a stale revision and writes nothing to the finding", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/x/frame_2.jpg",
        screenshotRotation: 0,
      },
    ];
    r.returning = [[]];

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(out).toEqual({ ok: false, kind: "revision_conflict" });
    expect(r.sets).toHaveLength(1);
  });
});

describe("carrying the PM's turn through the picker", () => {
  // THE CONTROL FOR THE INSTRUMENT BELOW, and it is not ceremony. Every
  // direction assertion in this block is a claim about where a corner landed, so
  // a reader that is itself inverted would agree with an implementation that is
  // inverted and both would look green. This pins the untouched fixture.
  it("reads the fixture's mark in the corner it was drawn in", async () => {
    expect(await markedCorner(MARKED_JPEG)).toBe("top-left");
    const meta = await sharp(MARKED_JPEG).metadata();
    // Landscape on purpose: a square reports the same size at every angle, so a
    // swap could not be seen at all.
    expect([meta.width, meta.height]).toEqual([40, 20]);
  });

  // THE DIRECTION, and it is the only assertion in this repository that can
  // catch a picture turned the wrong way round. Width and height cannot: 90 and
  // 270 swap the axes identically, and 0 and 180 change neither. So the fixture
  // carries a bright block in one corner and this reads where it landed.
  //
  // sharp turns CLOCKWISE, which is the direction the control describes, so a
  // top-left mark goes to the top-right at 90.
  it.each([
    [90, "top-right"],
    [180, "bottom-right"],
    [270, "bottom-left"],
  ])("turns an adopted frame %i degrees clockwise", async (angle, corner) => {
    const r = recorder();
    r.selectRows = [
      row({ screenshotRotation: angle, unrotatedScreenshotPath: "/u.jpg" }),
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    const out = await chooseCandidate(r.db, ARGS);

    expect(out).toMatchObject({ ok: true, repeat: false });
    expect(await markedCorner(lastWritten!)).toBe(corner);
  });

  // THE REMEMBERED ORIGINAL MUST BE THE UNTURNED PICTURE, and nothing asserted
  // its VALUE before this. The expression picks `unrotated_screenshot_path` when
  // the finding was already turned, in preference to the turned file the pointer
  // currently names. Replacing it with the pointer left the whole suite green
  // while making a later restore hand back turned bytes labelled untouched, so
  // the next turn would turn them a second time. That is the exact defect the
  // expression's own comment says it exists to prevent.
  //
  // Rendered rather than read off the object: it is a drizzle `sql` template, so
  // the captured value is a fragment and only its parameters say which path it
  // chose.
  it.each([
    ["the unturned source when the finding was turned", "/u.jpg", "/u.jpg"],
    [
      "the pointer itself when it was not",
      null,
      "/data/screenshots/report_a/frame_2.jpg",
    ],
  ])("remembers %s", async (_name, unrotated, expected) => {
    const r = recorder();
    r.selectRows = [
      row({
        screenshotRotation: unrotated ? 90 : 0,
        unrotatedScreenshotPath: unrotated,
      }),
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    await chooseCandidate(r.db, ARGS);

    const dialect = new PgDialect();
    const { params } = dialect.sqlToQuery(
      r.sets.at(-1)!.originalScreenshotPath as never,
    );
    expect(params).toContain(expected);
    // And never the candidate's own strip file, which is what a fallback
    // reaching for the wrong field would produce.
    expect(params).not.toContain(
      "/data/screenshots/report_a/strip_2/strip_003.jpg",
    );
  });

  // THE POINT OF THE CARD. The angle survives, and the row still describes what
  // its bytes carry: the turned file, the angle, and the file it was turned
  // from, which is the frame that was just adopted rather than whatever the
  // finding pointed at before.
  it("stores the turned file, the angle, and the frame it was turned from", async () => {
    const r = recorder();
    r.selectRows = [
      row({ screenshotRotation: 90, unrotatedScreenshotPath: "/u.jpg" }),
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    const out = await chooseCandidate(r.db, ARGS);

    const adopted = path.join(
      "/data/screenshots/report_a",
      chosenScreenshotName(42),
    );
    const turned = adopted.replace(/\.jpg$/, "_r90.jpg");

    const set = r.sets.at(-1)!;
    expect(set.screenshotPath).toBe(turned);
    expect(set.screenshotRotation).toBe(90);
    expect(set.unrotatedScreenshotPath).toBe(adopted);
    // Reported back as what the finding POINTS AT, not the copy it came from.
    // The route hands this to the response, so a stale value here would tell a
    // PM their picture is somewhere it is not.
    expect(out).toMatchObject({ newScreenshotPath: turned });
    // Beside its source, never at a bare basename. `rotatedScreenshotName`
    // returns a filename only, so a missing join would write this next to the
    // process working directory.
    expect(written).toEqual([turned]);
  });

  // The SECOND write is what the row's pointer names, so a turn that produced
  // nothing must not commit a row claiming it did.
  it("refuses when the picture to turn cannot be read", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 90 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];
    sourceReadable = false;

    await expect(chooseCandidate(r.db, ARGS)).rejects.toThrow(
      /could not read the picture to turn/,
    );
  });

  // A COLUMN VALUE THAT IS NOT A QUARTER TURN STOPS HERE. The CHECK constraint
  // in the schema says the column outlives the route; this is the same argument
  // one layer up, and it is what makes dropping `screenshotRotation` from the
  // select LOUD. Without it, undefined would be falsy, the turn would be skipped
  // and adopting would silently go back to discarding the PM's angle with every
  // other assertion in this file still green.
  it("refuses an angle that is not a quarter turn", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 45 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    await expect(chooseCandidate(r.db, ARGS)).rejects.toThrow(
      /not a quarter turn: 45/,
    );
  });

  it("refuses a row whose angle was never selected", async () => {
    const r = recorder();
    const { screenshotRotation: _dropped, ...withoutAngle } = row();
    r.selectRows = [withoutAngle as CandidateRow];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    await expect(chooseCandidate(r.db, ARGS)).rejects.toThrow(
      /not a quarter turn: undefined/,
    );
  });

  // THE REGRESSION BAR. A finding nobody has turned must reach the disk and the
  // row exactly as it did before this feature existed. `rotateJpeg` hands back
  // the same buffer at zero, so it is the EARLY RETURN that matters: continuing
  // would derive a name ending `_r0.jpg`, which the screenshot route's
  // alternation refuses, and the finding would stop being able to serve its own
  // picture.
  it("writes nothing extra, and stores no angle, at zero", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 0 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    const out = await chooseCandidate(r.db, ARGS);

    const adopted = path.join(
      "/data/screenshots/report_a",
      chosenScreenshotName(42),
    );
    expect(written).toEqual([]);
    expect(out).toMatchObject({ newScreenshotPath: adopted });
    const set = r.sets.at(-1)!;
    expect(set.screenshotPath).toBe(adopted);
    expect(set.screenshotRotation).toBe(0);
    expect(set.unrotatedScreenshotPath).toBeNull();
  });

  // BOTH FILES, and this is the mutation that a test asserting only the row, or
  // only the copy's undo, sails straight past. Two files now exist when the
  // pointer write fails, and cleanup that still tracks one boolean leaves the
  // turned one behind for good: nothing sweeps this directory.
  it("undoes both files when the pointer write fails", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 90 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    const discarded: string[] = [];
    await expect(
      chooseCandidate(failingOnSet(r, 4), {
        ...ARGS,
        discardFrame: async (at) => {
          discarded.push(at);
        },
      }),
    ).rejects.toThrow();

    const adopted = path.join(
      "/data/screenshots/report_a",
      chosenScreenshotName(42),
    );
    // Reverse order, so a directory empties from the leaf.
    expect(discarded).toEqual([adopted.replace(/\.jpg$/, "_r90.jpg"), adopted]);
  });

  // NEVER A FILE THIS CALL DID NOT CREATE. An exclusive write that tolerated an
  // existing name did so because the bytes matched, which means an earlier visit
  // to the same angle wrote it and something may still point at it. Deleting it
  // here would be this feature reaching outside its own blast radius.
  it("leaves a turned file it merely reused", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 90 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];
    writeCreates = false;

    const discarded: string[] = [];
    await expect(
      chooseCandidate(failingOnSet(r, 4), {
        ...ARGS,
        discardFrame: async (at) => {
          discarded.push(at);
        },
      }),
    ).rejects.toThrow();

    const adopted = path.join(
      "/data/screenshots/report_a",
      chosenScreenshotName(42),
    );
    expect(discarded).toEqual([adopted]);
  });

  // THE TURN IS INSIDE THE TRY, and this is what proves it. Moving `carryTurn`
  // above the try would leak the copy on every failed turn, and every other
  // assertion in this file would stay green because they all end at "it threw".
  it("undoes the copy when the turn itself fails", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 90 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];
    writeFails = true;

    const discarded: string[] = [];
    await expect(
      chooseCandidate(r.db, {
        ...ARGS,
        discardFrame: async (at) => {
          discarded.push(at);
        },
      }),
    ).rejects.toThrow(/disk full/);

    // Only the copy: the turned write threw, so it created nothing, and the
    // exclusive writer removes its own partial file.
    expect(discarded).toEqual([
      path.join("/data/screenshots/report_a", chosenScreenshotName(42)),
    ]);
  });

  // A FAILING UNDO MUST NOT REPLACE THE FAILURE THAT CAUSED IT. The original
  // error is what the route logs and what a reader needs; a discard that threw
  // over the top of it would report a missing file for a transaction problem.
  it("keeps the original error when the undo itself fails", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 90 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    await expect(
      chooseCandidate(failingOnSet(r, 4), {
        ...ARGS,
        discardFrame: async () => {
          throw new Error("the disk is gone too");
        },
      }),
    ).rejects.toThrow(/transaction went away/);
  });

  // AND IT STILL TRIES THE SECOND ONE. A loop that stopped at the first throw
  // would leave the copy behind whenever the turned file's removal failed.
  it("attempts every undo even when one of them fails", async () => {
    const r = recorder();
    r.selectRows = [row({ screenshotRotation: 90 })];
    r.returning = [[{ id: 7 }], [{ id: 42 }], []];

    const attempted: string[] = [];
    await expect(
      chooseCandidate(failingOnSet(r, 4), {
        ...ARGS,
        discardFrame: async (at) => {
          attempted.push(at);
          if (attempted.length === 1) throw new Error("that one is locked");
        },
      }),
    ).rejects.toThrow(/transaction went away/);

    const adopted = path.join(
      "/data/screenshots/report_a",
      chosenScreenshotName(42),
    );
    expect(attempted).toEqual([adopted.replace(/\.jpg$/, "_r90.jpg"), adopted]);
  });

  // RESTORE CARRIES IT TOO, or the complaint this card fixes just moves one path
  // over: a PM who turned their picture and then put the original back would get
  // the original on its side.
  it("puts the original back at the angle the PM is holding", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/data/screenshots/report_a/frame_2.jpg",
        screenshotRotation: 270,
      },
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    const turned = "/data/screenshots/report_a/frame_2_r270.jpg";
    const set = r.sets.at(-1)!;
    expect(set.screenshotPath).toBe(turned);
    expect(set.screenshotRotation).toBe(270);
    expect(set.unrotatedScreenshotPath).toBe(
      "/data/screenshots/report_a/frame_2.jpg",
    );
    // The adoption is what is being undone, so the recorded original goes.
    expect(set.originalScreenshotPath).toBeNull();
    expect(out).toMatchObject({ ok: true, restoredPath: turned });
    expect(await markedCorner(lastWritten!)).toBe("bottom-left");
  });

  // THE COLLISION IS THE ORDINARY CASE, not a corner. A turned file's name is a
  // pure function of its source and its angle, so restoring at an angle the
  // finding was directly turned to earlier derives the name that first turn
  // already wrote. Turn, adopt, restore is a sequence a PM reaches in three taps.
  // The write has to be the byte-comparing one; a bare exclusive create would
  // fail every time.
  it("accepts a turned file an earlier turn already wrote", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/data/screenshots/report_a/frame_2.jpg",
        screenshotRotation: 90,
      },
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];
    // The name was already there, so the write reports that it created nothing.
    writeCreates = false;

    const out = await restoreOriginal(r.db, {
      reportId: 7,
      findingId: 11,
      expectedRevision: 4,
      userId: 99,
      originalIsUsable: async () => originalReadable,
      ...FS_DEPS,
    });

    expect(out).toMatchObject({
      ok: true,
      restoredPath: "/data/screenshots/report_a/frame_2_r90.jpg",
    });
  });

  // The restore path performed NO filesystem write before this card, so it had
  // no undo at all. Bolting a write on without one leaks on its very first use.
  it("undoes a turned file it created when the restore write fails", async () => {
    const r = recorder();
    r.selectRows = [
      {
        id: 11,
        originalScreenshotPath: "/data/screenshots/report_a/frame_2.jpg",
        screenshotRotation: 90,
      },
    ];
    r.returning = [[{ id: 7 }], [{ id: 42 }]];

    const discarded: string[] = [];
    await expect(
      restoreOriginal(failingOnSet(r, 2), {
        reportId: 7,
        findingId: 11,
        expectedRevision: 4,
        userId: 99,
        originalIsUsable: async () => originalReadable,
        ...FS_DEPS,
        discardFrame: async (at) => {
          discarded.push(at);
        },
      }),
    ).rejects.toThrow();

    expect(discarded).toEqual(["/data/screenshots/report_a/frame_2_r90.jpg"]);
  });
});
