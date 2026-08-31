import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";

/**
 * THE THREE PICKER ROUTES.
 *
 * What lives here, because the route layer owns it: parsing, the status each
 * store outcome maps to, the urls the strip hands the client, the relative
 * offsets, the liveness filter applied to SERVING, and the purge that follows a
 * choice.
 *
 * What deliberately does NOT live here. The authorization is the report scope
 * inside the lookup's WHERE, and this file mocks the database, so a
 * cross-report test written here would pass with that clause deleted: the fake
 * returns whatever the fixture says regardless of what was asked. The rendered
 * SQL is pinned in `frame-candidates.test.ts` through drizzle's real dialect,
 * and the statement is executed against the real schema in
 * `dropbox-sync-sql-gate.mjs`. Splitting it that way is the only version of
 * this that is not self-congratulatory.
 *
 * Authentication is likewise not here. This router is mounted behind
 * `requireAuth` by its parent, and this file mounts the router directly, so an
 * auth assertion would prove nothing. `auth.test.ts` covers it.
 */

let queryResults: unknown[][] = [];
let queryIndex = 0;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const builderCalls: string[] = [];
const setValues: Array<{ chain: string; values: Record<string, unknown> }> = [];

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", async () => {
  const actual = await vi.importActual<typeof import("../lib/frame-extractor")>(
    "../lib/frame-extractor",
  );
  return {
    // timestampToSeconds is REAL: the route uses it to place the narrated
    // moment, and a stub would let the relative offsets be whatever this file
    // decided they should be.
    timestampToSeconds: actual.timestampToSeconds,
    getVideoDuration: vi.fn(),
    getVideoCreationDate: vi.fn(async () => null),
    extractFrame: vi.fn(),
    checkFfmpegAvailability: vi.fn(() => ({
      ffmpeg: true,
      ffprobe: true,
      ffmpegPath: "ffmpeg",
    })),
  };
});
vi.mock("../lib/pdf-generator", () => ({ generatePdf: vi.fn() }));
vi.mock("../lib/ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => null),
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
  const fakeTable = (table: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", table],
      ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
    ]) as Record<string, never>;

  const BUILDER_METHODS = [
    "select",
    "selectDistinct",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "limit",
    "groupBy",
    "orderBy",
    "update",
    "insert",
    "for",
  ];

  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...args: unknown[]) => unknown;
      then: (resolve: (v: unknown) => void) => void;
    };
    for (const m of BUILDER_METHODS) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        builderCalls.push(`${prefix}${m}${target ? `:${target}` : ""}`);
        return c;
      };
    }
    c.set = (...args: unknown[]) => {
      builderCalls.push(`${prefix}set`);
      setValues.push({
        chain: prefix,
        values: args[0] as Record<string, unknown>,
      });
      return c;
    };
    c.returning = () => returningResults[returningIndex++] ?? [];
    c.then = (resolve: (v: unknown) => void) =>
      resolve(queryResults[queryIndex++] ?? []);
    return c;
  };

  const c = makeChain("");
  const tx = makeChain("tx:");

  return {
    db: {
      select: (...a: unknown[]) => c.select(...a),
      selectDistinct: (...a: unknown[]) => c.selectDistinct(...a),
      insert: (...a: unknown[]) => c.insert(...a),
      update: (...a: unknown[]) => c.update(...a),
      transaction: async (fn: (tx: unknown) => unknown) => {
        builderCalls.push("transaction");
        return fn(tx);
      },
    },
    reportsTable: fakeTable("reports", [
      "id",
      "createdBy",
      "projectId",
      "createdAt",
      "overallStatus",
      "pdfPath",
      "revision",
      "updatedAt",
      "updatedBy",
    ]),
    findingsTable: fakeTable("findings", [
      "id",
      "reportId",
      "findingOrder",
      "screenshotPath",
      "originalScreenshotPath",
      "timestamp",
    ]),
    findingFrameCandidatesTable: fakeTable("finding_frame_candidates", [
      "id",
      "findingId",
      "frameIndex",
      "path",
      "thumbPath",
      "offsetMs",
      "expiresAt",
      "reclaimedAt",
      "chosenAt",
    ]),
    // Read by buildReportResponse inside the detail snapshot. Columns only:
    // no test in this file asserts on abandoned copies, and the clearing rule
    // is a SQL predicate a recording fake cannot evaluate, so it is pinned in
    // the rendered-SQL test and the PGlite gate instead of being invented here.
    reportAbandonedDeliveriesTable: fakeTable("report_abandoned_deliveries", [
      "reportId",
      "dropboxPath",
      "deliveredAt",
      "abandonedAt",
    ]),
    usersTable: fakeTable("users", ["id", "name"]),
    projectsTable: fakeTable("projects", ["id", "name"]),
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", ["reportId"]),
    reportJobsTable: fakeTable("report_jobs", ["id", "status"]),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };
});

let app: express.Express;
let dataDir: string;
let stripDir: string;

/** A candidate row as the fake database hands one back. */
function candidate(over: Record<string, unknown> = {}) {
  return {
    id: 42,
    frameIndex: 3,
    path: path.join(stripDir, "strip_003.jpg"),
    thumbPath: path.join(stripDir, "thumb_003.jpg"),
    offsetMs: 33_000,
    expiresAt: new Date(Date.now() + 86_400_000),
    reclaimedAt: null,
    chosenAt: null,
    screenshotPath: path.join(
      dataDir,
      "uploads",
      "screenshots",
      "report_a",
      "frame_2.jpg",
    ),
    originalScreenshotPath: null,
    // A REAL ROW ALWAYS HAS ONE: the column is NOT NULL with a default of 0, so
    // a fixture that omits it is describing a row the database cannot hold, and
    // the picker refuses an angle it cannot recognise rather than guessing.
    screenshotRotation: 0,
    findingTimestamp: "00:35",
    ...over,
  };
}

/**
 * A real, ASYMMETRIC JPEG.
 *
 * A quarter turn is invisible in a square and a half turn is invisible in
 * anything uniform, so this carries a bright block in one corner and the
 * assertions read where it landed.
 */
async function markedJpeg(): Promise<Buffer> {
  return await sharp({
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
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "frames-test-"));
  process.env.DATA_DIR = dataDir;
  stripDir = path.join(
    dataDir,
    "uploads",
    "screenshots",
    "report_a",
    "strip_2",
  );
  fs.mkdirSync(stripDir, { recursive: true });

  const router = (await import("./reports")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    };
    (req as unknown as { user: { id: number } }).user = { id: 99 };
    next();
  });
  app.use("/api/reports", router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  returningResults = [];
  returningIndex = 0;
  builderCalls.length = 0;
  setValues.length = 0;
  // Recreated every time, because the happy path PURGES this directory. Without
  // it, the first choose test leaves every later test writing into a directory
  // that is gone, which reports as an unrelated ENOENT.
  fs.rmSync(path.join(dataDir, "uploads", "screenshots", "report_a"), {
    recursive: true,
    force: true,
  });
  fs.mkdirSync(stripDir, { recursive: true });
  fs.writeFileSync(path.join(stripDir, "strip_003.jpg"), "FULL-FRAME-BYTES");
  fs.writeFileSync(path.join(stripDir, "thumb_003.jpg"), "THUMB");
});

describe("listing a finding's frames", () => {
  it("returns the live rows with both urls", async () => {
    queryResults = [[candidate()]];

    const res = await request(app).get("/api/reports/7/findings/11/frames");

    expect(res.status).toBe(200);
    expect(res.body.frames).toHaveLength(1);
    expect(res.body.frames[0]).toMatchObject({
      frame_index: 3,
      offset_ms: 33_000,
      thumb_url: "/api/reports/7/findings/11/frames/3/thumbnail",
      full_url: "/api/reports/7/findings/11/frames/3/image",
    });
  });

  // THE OFFSET IS RELATIVE TO THE NARRATED MOMENT, and the narrated moment comes
  // from the finding's own timestamp rather than from the middle of the frames.
  // The fixture is deliberately ASYMMETRIC, the way a clamped window is: the
  // frames run from 31s to 36s while the finding is at 35s. A midpoint would
  // call 33.5s "the narrated moment" and be out by a second and a half.
  it("measures offsets from the finding's timestamp, not the window midpoint", async () => {
    queryResults = [
      [
        candidate({ id: 1, frameIndex: 1, offsetMs: 31_000 }),
        candidate({ id: 2, frameIndex: 2, offsetMs: 33_000 }),
        candidate({ id: 3, frameIndex: 3, offsetMs: 36_000 }),
      ],
    ];

    const res = await request(app).get("/api/reports/7/findings/11/frames");

    expect(
      res.body.frames.map((f: { relative_ms: number }) => f.relative_ms),
    ).toEqual([-4000, -2000, 1000]);
  });

  it("falls back to the window midpoint when the timestamp cannot be parsed", async () => {
    queryResults = [
      [
        candidate({
          id: 1,
          frameIndex: 1,
          offsetMs: 10_000,
          findingTimestamp: "aa:bb",
        }),
        candidate({
          id: 2,
          frameIndex: 2,
          offsetMs: 20_000,
          findingTimestamp: "aa:bb",
        }),
      ],
    ];

    const res = await request(app).get("/api/reports/7/findings/11/frames");

    // 15s is the midpoint, so the two frames sit symmetrically about it. The
    // point of the assertion is that nothing is NaN, which would be invalid JSON.
    expect(
      res.body.frames.map((f: { relative_ms: number }) => f.relative_ms),
    ).toEqual([-5000, 5000]);
  });

  it("omits rows that are reclaimed, expired or chosen", async () => {
    queryResults = [
      [
        candidate({ id: 1, frameIndex: 1 }),
        candidate({ id: 2, frameIndex: 2, reclaimedAt: new Date() }),
        candidate({
          id: 3,
          frameIndex: 3,
          expiresAt: new Date(Date.now() - 1),
        }),
        candidate({ id: 4, frameIndex: 4, chosenAt: new Date() }),
      ],
    ];

    const res = await request(app).get("/api/reports/7/findings/11/frames");

    expect(
      res.body.frames.map((f: { frame_index: number }) => f.frame_index),
    ).toEqual([1]);
  });

  it("answers 404 when nothing is live", async () => {
    queryResults = [[]];
    const res = await request(app).get("/api/reports/7/findings/11/frames");
    expect(res.status).toBe(404);
  });

  it("rejects a malformed id before touching the database", async () => {
    const res = await request(app).get("/api/reports/7abc/findings/11/frames");
    expect(res.status).toBe(400);
    expect(builderCalls).toEqual([]);
  });
});

describe("serving one frame", () => {
  it("serves the thumbnail for size thumb", async () => {
    queryResults = [[candidate()]];
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3/thumbnail",
    );
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/jpeg");
    expect(res.body.toString()).toBe("THUMB");
  });

  // The two routes must serve DIFFERENT bytes. Without this, a route that wired
  // both to the thumbnail passes every other assertion here, and the preview a
  // PM makes a permanent decision from would silently be the rail-sized copy.
  it("serves the full frame on the image route", async () => {
    queryResults = [[candidate()]];
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3/image",
    );
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe("FULL-FRAME-BYTES");
  });

  it("marks the bytes immutable, because they are", async () => {
    queryResults = [[candidate()]];
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3/image",
    );
    expect(res.headers["cache-control"]).toContain("immutable");
    expect(res.headers["cache-control"]).toContain("private");
  });

  // THE SAME LIVENESS FILTER AS THE LIST. A withdrawn frame stays on disk until
  // its unlink lands, and the URL is deterministic, so a looser filter here
  // keeps serving what a choice already took away.
  it("refuses a row the list would not show", async () => {
    for (const dead of [
      { reclaimedAt: new Date() },
      { chosenAt: new Date() },
      { expiresAt: new Date(Date.now() - 1) },
    ]) {
      queryIndex = 0;
      queryResults = [[candidate(dead)]];
      const res = await request(app).get(
        "/api/reports/7/findings/11/frames/3/image",
      );
      expect(res.status).toBe(404);
    }
  });

  // A routine race, not a fault: the reclamation sweep runs in this process on
  // its own hour and can remove a strip while a PM is looking at it.
  it("answers 404, never 500, when the file is gone", async () => {
    fs.rmSync(path.join(stripDir, "strip_003.jpg"));
    queryResults = [[candidate()]];
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3/image",
    );
    expect(res.status).toBe(404);
  });

  // The case `containedIn` cannot see, and the reason this route opens with
  // O_NOFOLLOW instead of trusting it.
  it("refuses a stored path whose final component is a symlink", async () => {
    const outside = path.join(dataDir, "outside.txt");
    fs.writeFileSync(outside, "NOT A FRAME");
    const link = path.join(stripDir, "linked.jpg");
    fs.rmSync(link, { force: true });
    fs.symlinkSync(outside, link);

    queryResults = [[candidate({ path: link })]];
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3/image",
    );

    expect(res.status).toBe(404);
    expect(res.text).not.toContain("NOT A FRAME");
  });

  it("refuses a stored path outside the screenshots tree", async () => {
    const outside = path.join(dataDir, "elsewhere.jpg");
    fs.writeFileSync(outside, "NOT A FRAME");
    queryResults = [[candidate({ path: outside })]];
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3/image",
    );
    expect(res.status).toBe(404);
  });

  // 0 is a malformed index, not a missing one. The distinction matters because a
  // 404 sends somebody looking for a frame, and there is no frame zero.
  it("rejects frame index zero as malformed", async () => {
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/0/image",
    );
    expect(res.status).toBe(400);
    expect(builderCalls).toEqual([]);
  });

  it("rejects a non-numeric frame index", async () => {
    const res = await request(app).get(
      "/api/reports/7/findings/11/frames/3abc/image",
    );
    expect(res.status).toBe(400);
  });
});

const reportRow = {
  id: 7,
  projectId: 4,
  walkthroughDate: null,
  summary: "summary",
  overallStatus: "NOT READY",
  actionItemsForGc: [],
  pdfPath: null,
  createdBy: 3,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  revision: 5,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
};

/**
 * The queue the fake serves, in the order the route drains it.
 *
 * Every awaited builder chain takes one slot, including the updates, which
 * resolve through the same `then`. Writing it out rather than padding with
 * blanks is what makes a changed statement ORDER visible here: an extra write
 * slides the report read off the end and this file goes red rather than
 * silently asserting against the wrong rows.
 */
function chooseQueue(claim: unknown[], writes = 2) {
  return [
    // The report lock comes first. Any row will do: the store only asks whether
    // the report exists.
    [{ id: 7 }],
    claim,
    ...Array.from({ length: writes }, () => []),
    [
      {
        report: reportRow,
        ownerName: "Garrett Harman",
        projectName: "Perry's",
      },
    ],
    [], // findings
  ];
}

describe("choosing a frame", () => {
  function happyPath() {
    queryResults = chooseQueue([candidate()]);
    returningResults = [[{ id: 7 }], [{ id: 42 }]];
  }

  it.each([0, -5, 2.5])(
    "refuses frame_index %s the same way the URL does",
    async (bad) => {
      const res = await request(app)
        .post("/api/reports/7/findings/11/frame")
        .send({ frame_index: bad, expected_revision: 4 });
      // 400, not 404. A 1-based index has no zero, so sending one is malformed
      // rather than missing, and /frames/0/image already answers 400.
      expect(res.status).toBe(400);
      expect(setValues).toEqual([]);
    },
  );

  it("refuses a body that asks for both, and one that asks for neither", async () => {
    for (const body of [
      { expected_revision: 4 },
      { expected_revision: 4, frame_index: 3, restore_original: true },
    ]) {
      const res = await request(app)
        .post("/api/reports/7/findings/11/frame")
        .send(body);
      expect(res.status).toBe(400);
      expect(setValues).toEqual([]);
    }
  });

  it("refuses a revision an int4 column cannot hold", async () => {
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 2147483648 });
    expect(res.status).toBe(400);
    expect(setValues).toEqual([]);
  });

  it("refuses a fractional revision", async () => {
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 3.5 });
    expect(res.status).toBe(400);
    expect(setValues).toEqual([]);
  });

  it("maps a missing index to 404 and writes nothing", async () => {
    queryResults = [[{ id: 7 }], [candidate({ frameIndex: 1 })]];
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });
    expect(res.status).toBe(404);
    expect(setValues).toEqual([]);
  });

  it("maps a reclaimed row to 410, which is not a 404", async () => {
    queryResults = [[{ id: 7 }], [candidate({ reclaimedAt: new Date() })]];
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });
    expect(res.status).toBe(410);
    expect(setValues).toEqual([]);
  });

  it("maps a different frame already chosen to 409", async () => {
    queryResults = [
      [{ id: 7 }],
      [
        candidate({ id: 1, frameIndex: 1, chosenAt: new Date() }),
        candidate({ id: 2, frameIndex: 3 }),
      ],
    ];
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });
    expect(res.status).toBe(409);
    expect(setValues).toEqual([]);
  });

  // THE ESCAPED SENTINEL, mapped at the route. This is the assertion that the
  // rollback is real rather than shaped like one: `chooseCandidate` throws when
  // the claim loses its race, and the only thing that turns that into a 409
  // instead of a 500 is the catch being chained onto the transaction rather
  // than living inside its callback. An earlier version caught it inside, so
  // the throw never crossed the boundary and the revision bump committed.
  it("maps a lost claim race to 409 without leaving a file behind", async () => {
    queryResults = chooseQueue([candidate()]);
    // The bump wins, the conditional stamp matches nothing.
    returningResults = [[{ id: 7 }], []];

    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });

    expect(res.status).toBe(409);
    expect(
      fs.readdirSync(path.join(dataDir, "uploads", "screenshots", "report_a")),
    ).toEqual(["strip_2"]);
  });

  it("maps a stale revision to 409 and copies no file", async () => {
    queryResults = [[{ id: 7 }], [candidate()]];
    returningResults = [[]];
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });
    expect(res.status).toBe(409);
    expect(
      fs.readdirSync(path.join(dataDir, "uploads", "screenshots", "report_a")),
    ).toEqual(["strip_2"]);
  });

  // THE HAPPY PATH, and the two things it must leave behind: a NEW file beside
  // the incumbent, and no strip directory.
  it("writes a new screenshot and purges the strip", async () => {
    happyPath();
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });

    expect(res.status).toBe(200);
    const reportDir = path.join(dataDir, "uploads", "screenshots", "report_a");
    const left = fs.readdirSync(reportDir);
    expect(left).toContain("frame_1042.jpg");
    expect(left).not.toContain("strip_2");
    expect(
      fs.readFileSync(path.join(reportDir, "frame_1042.jpg"), "utf8"),
    ).toBe("FULL-FRAME-BYTES");
  });

  // END TO END AT AN ANGLE, through the real reader and the real exclusive
  // write, which is what the unit tests around `chooseCandidate` cannot reach:
  // they inject doubles for both. This is the only place the bytes on disk are
  // the bytes a general contractor would receive.
  it("writes the adopted frame at the angle the finding is already at", async () => {
    // A REAL, ASYMMETRIC JPEG. A quarter turn is invisible in a square, and a
    // half turn is invisible in anything uniform, so the strip frame carries a
    // bright corner and the assertion reads where it landed.
    const marked = await markedJpeg();
    fs.writeFileSync(path.join(stripDir, "strip_003.jpg"), marked);

    queryResults = chooseQueue([candidate({ screenshotRotation: 90 })]);
    returningResults = [[{ id: 7 }], [{ id: 42 }]];

    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });

    expect(res.status).toBe(200);
    const reportDir = path.join(dataDir, "uploads", "screenshots", "report_a");
    const left = fs.readdirSync(reportDir);
    // BOTH files: the untouched copy, which is what a later turn is derived
    // from, and the turned one the finding now points at.
    expect(left).toContain("frame_1042.jpg");
    expect(left).toContain("frame_1042_r90.jpg");

    const pointer = setValues.find((s) => "screenshotPath" in s.values);
    expect(pointer?.values).toMatchObject({
      screenshotPath: path.join(reportDir, "frame_1042_r90.jpg"),
      screenshotRotation: 90,
      unrotatedScreenshotPath: path.join(reportDir, "frame_1042.jpg"),
    });

    // The picture really turned, and it turned CLOCKWISE. Dimensions alone
    // cannot say which way: 90 and 270 swap the axes identically.
    const turned = await sharp(
      fs.readFileSync(path.join(reportDir, "frame_1042_r90.jpg")),
    )
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([turned.info.width, turned.info.height]).toEqual([20, 40]);
    const at = (x: number, y: number) =>
      turned.data[(y * turned.info.width + x) * turned.info.channels] ?? 0;
    // Top-left went to the top-right.
    expect(at(turned.info.width - 3, 2)).toBeGreaterThan(200);
    expect(at(2, 2)).toBeLessThan(60);
  });

  // THE REGRESSION BAR. A finding nobody has turned reaches the disk exactly as
  // it did before the angle was carried: one file, no derived name.
  it("writes only the copy when the finding is not turned", async () => {
    happyPath();
    await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });

    const reportDir = path.join(dataDir, "uploads", "screenshots", "report_a");
    expect(
      fs.readdirSync(reportDir).filter((n) => n.startsWith("frame_1042")),
    ).toEqual(["frame_1042.jpg"]);
  });

  it("moves the pointer and records where the original was", async () => {
    happyPath();
    await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });

    const pointer = setValues.find((s) => "screenshotPath" in s.values);
    expect(pointer?.values.screenshotPath).toContain("frame_1042.jpg");
    expect(pointer).toHaveProperty("values.originalScreenshotPath");
  });

  it("does not purge on a repeated choice, because there is nothing left to purge", async () => {
    // A repeat writes nothing, so it drains no write slots.
    queryResults = chooseQueue([candidate({ chosenAt: new Date() })], 0);
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ frame_index: 3, expected_revision: 4 });
    expect(res.status).toBe(200);
    expect(fs.existsSync(stripDir)).toBe(true);
  });
});

describe("restoring the original", () => {
  it("moves the pointer back and clears the column", async () => {
    // The finding read, one write, then the report response.
    // A REAL FILE, because the route now checks the recorded original is still
    // readable before pointing a delivered report at it.
    const original = path.join(
      dataDir,
      "uploads",
      "screenshots",
      "report_a",
      "frame_2.jpg",
    );
    fs.writeFileSync(original, "THE ORIGINAL");

    // lock, finding read, the pointer write, then the report response.
    queryResults = chooseQueue(
      [{ id: 11, originalScreenshotPath: original, screenshotRotation: 0 }],
      1,
    );
    returningResults = [[{ id: 7 }], [{ id: 42 }]];

    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ restore_original: true, expected_revision: 4 });

    expect(res.status).toBe(200);
    const pointer = setValues.find((s) => "screenshotPath" in s.values);
    expect(pointer?.values).toEqual({
      screenshotPath: original,
      originalScreenshotPath: null,
      // THIS finding was never turned, so putting the original back leaves it
      // untouched. A finding the PM HAS turned keeps its angle, which is the
      // test below rather than this one.
      screenshotRotation: 0,
      unrotatedScreenshotPath: null,
    });
  });

  // RESTORE AT AN ANGLE, through the real reader and the real exclusive write.
  // The unit tests around `restoreOriginal` inject doubles for both, so this is
  // the only place the bytes that reach the disk are the product's own.
  it("puts the original back at the angle the PM is holding", async () => {
    const original = path.join(
      dataDir,
      "uploads",
      "screenshots",
      "report_a",
      "frame_2.jpg",
    );
    fs.writeFileSync(original, await markedJpeg());

    queryResults = chooseQueue(
      [{ id: 11, originalScreenshotPath: original, screenshotRotation: 90 }],
      1,
    );
    returningResults = [[{ id: 7 }], [{ id: 42 }]];

    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ restore_original: true, expected_revision: 4 });

    expect(res.status).toBe(200);
    const turned = original.replace(/\.jpg$/, "_r90.jpg");
    expect(fs.existsSync(turned)).toBe(true);

    const pointer = setValues.find((s) => "screenshotPath" in s.values);
    expect(pointer?.values).toEqual({
      screenshotPath: turned,
      originalScreenshotPath: null,
      screenshotRotation: 90,
      unrotatedScreenshotPath: original,
    });
    // The untouched original is still there, because a later turn is derived
    // from it and the restore never overwrites in place.
    expect(fs.readFileSync(original)).toEqual(await markedJpeg());
  });

  // THE COLLISION, exercised against the real writer rather than a flag on a
  // double. A turned file's name is a pure function of its source and its
  // angle, so restoring at an angle this finding was turned to earlier lands on
  // the name that first turn already wrote. Turn, adopt, restore is three taps,
  // so a writer that refused an existing name would fail on the ordinary path.
  it("accepts a turned file an earlier turn already left there", async () => {
    const original = path.join(
      dataDir,
      "uploads",
      "screenshots",
      "report_a",
      "frame_2.jpg",
    );
    const source = await markedJpeg();
    fs.writeFileSync(original, source);
    // EXACTLY what the product will produce: same source, same angle, same
    // quality. Bytes that merely looked similar would prove nothing, because
    // the writer compares them.
    fs.writeFileSync(
      original.replace(/\.jpg$/, "_r90.jpg"),
      await sharp(source).rotate(90).jpeg({ quality: 85 }).toBuffer(),
    );

    queryResults = chooseQueue(
      [{ id: 11, originalScreenshotPath: original, screenshotRotation: 90 }],
      1,
    );
    returningResults = [[{ id: 7 }], [{ id: 42 }]];

    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ restore_original: true, expected_revision: 4 });

    expect(res.status).toBe(200);
  });

  it("refuses when the recorded original is no longer on disk", async () => {
    queryResults = chooseQueue(
      [
        {
          id: 11,
          screenshotRotation: 0,
          originalScreenshotPath: path.join(
            dataDir,
            "uploads",
            "screenshots",
            "report_a",
            "frame_gone.jpg",
          ),
        },
      ],
      1,
    );

    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ restore_original: true, expected_revision: 4 });

    // 404 and NOT 200. Answering success here points a delivered report at a
    // path whose bytes are gone, which renders as a broken image everywhere it
    // appears including the contractor's PDF.
    expect(res.status).toBe(404);
    expect(setValues).toEqual([]);
  });

  it("answers 404 on a finding that was never changed", async () => {
    queryResults = [[{ id: 7 }], [{ id: 11, originalScreenshotPath: null }]];
    const res = await request(app)
      .post("/api/reports/7/findings/11/frame")
      .send({ restore_original: true, expected_revision: 4 });
    expect(res.status).toBe(404);
    expect(setValues).toEqual([]);
  });
});
