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
    // ADOPTING CLEARS THE TURN. The adopted file carries no turn in its bytes,
    // so a row that went on claiming an angle would describe a picture that
    // does not have it, and the next turn would read the stale source column
    // and silently bring back the frame the PM had just replaced. Both CHECK
    // constraints stay satisfied through all of that, so nothing raises.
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
      { id: 11, originalScreenshotPath: "/x/frame_2.jpg", screenshotRotation: 0 },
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
      { id: 11, originalScreenshotPath: "/x/frame_2.jpg", screenshotRotation: 0 },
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
      { id: 11, originalScreenshotPath: "/x/frame_2.jpg", screenshotRotation: 0 },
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
