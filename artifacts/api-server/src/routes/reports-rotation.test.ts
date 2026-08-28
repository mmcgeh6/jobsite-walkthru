import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { SERVABLE_SCREENSHOT_FILENAME } from "../lib/servable-screenshot";

/**
 * THE ROTATION ROUTE, END TO END THROUGH EXPRESS.
 *
 * THIS FILE EXISTS BECAUSE ITS ABSENCE SHIPPED A BROKEN FEATURE. The store was
 * covered against injected fakes and the control was covered against a stubbed
 * fetch, and between them nothing ever asked the running server for a rotated
 * picture. The name the rotation produced was not one the file serve route's
 * allowlist accepted, so every turned screenshot answered 400 in the app while
 * the PDF, which reads the stored path off disk, stayed perfectly correct: the
 * project manager would have watched the picture disappear and the general
 * contractor would have received the right one.
 *
 * What lives here, because the route layer owns it: the path itself, body
 * validation, the status each store outcome maps to, and THE URL THE RESPONSE
 * HANDS BACK, which is the part no other layer can see.
 *
 * What deliberately does not: authorization, which is the report scope inside
 * the statement's WHERE and would pass here with that clause deleted, because
 * the fake returns whatever the fixture says regardless of what was asked. The
 * rendered SQL is pinned in `screenshot-rotation.test.ts` and executed against
 * the real schema in `dropbox-sync-sql-gate.mjs`.
 */

let queryResults: unknown[][] = [];
let queryIndex = 0;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const setValues: Array<Record<string, unknown>> = [];

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", async () => {
  const actual = await vi.importActual<typeof import("../lib/frame-extractor")>(
    "../lib/frame-extractor",
  );
  return {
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

  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...args: unknown[]) => unknown;
      then: (resolve: (v: unknown) => void) => void;
    };
    for (const m of BUILDER_METHODS) {
      c[m] = () => c;
    }
    c.set = (...args: unknown[]) => {
      setValues.push(args[0] as Record<string, unknown>);
      return c;
    };
    c.returning = () => returningResults[returningIndex++] ?? [];
    c.then = (resolve: (v: unknown) => void) =>
      resolve(queryResults[queryIndex++] ?? []);
    return c;
  };

  const c = makeChain();
  const tx = makeChain();

  return {
    db: {
      select: (...a: unknown[]) => c.select(...a),
      selectDistinct: (...a: unknown[]) => c.selectDistinct(...a),
      insert: (...a: unknown[]) => c.insert(...a),
      update: (...a: unknown[]) => c.update(...a),
      transaction: async (fn: (tx: unknown) => unknown) => fn(tx),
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
      "screenshotRotation",
      "unrotatedScreenshotPath",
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
let reportDir: string;
let sourcePath: string;

const ROTATION_URL = "/api/reports/3/findings/7/rotation";

/** A landscape picture, because a square reports the same size at every angle. */
async function writeLandscape(to: string): Promise<void> {
  const bytes = await sharp({
    create: {
      width: 40,
      height: 20,
      channels: 3,
      background: { r: 180, g: 40, b: 40 },
    },
  })
    .jpeg()
    .toBuffer();
  fs.writeFileSync(to, bytes);
}

/** The finding row the store locks, as the fake hands it back. */
function finding(over: Record<string, unknown> = {}) {
  return {
    screenshotPath: sourcePath,
    screenshotRotation: 0,
    unrotatedScreenshotPath: null,
    ...over,
  };
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-test-"));
  process.env.DATA_DIR = dataDir;
  reportDir = path.join(dataDir, "uploads", "screenshots", "report_a");
  fs.mkdirSync(reportDir, { recursive: true });
  sourcePath = path.join(reportDir, "frame_2.jpg");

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

beforeEach(async () => {
  queryResults = [];
  queryIndex = 0;
  returningResults = [];
  returningIndex = 0;
  setValues.length = 0;
  fs.rmSync(reportDir, { recursive: true, force: true });
  fs.mkdirSync(reportDir, { recursive: true });
  await writeLandscape(sourcePath);
});

describe("the route is reachable and validates its body", () => {
  it("refuses an angle that is not a quarter turn", async () => {
    const res = await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 45, expected_revision: 5 });
    // 400, not a 404 from a mistyped path and not a 500 from the CHECK
    // constraint, which drizzle would wrap so that the useful part lands on
    // `.cause` and the caller is told nothing.
    expect(res.status).toBe(400);
  });

  it("refuses a body with no revision", async () => {
    const res = await request(app).post(ROTATION_URL).send({ rotation: 90 });
    expect(res.status).toBe(400);
  });

  it("refuses an unparseable id in the path", async () => {
    const res = await request(app)
      .post("/api/reports/abc/findings/7/rotation")
      .send({ rotation: 90, expected_revision: 5 });
    expect(res.status).toBe(400);
  });
});

describe("what the store's outcomes map to", () => {
  it("404 on a finding with no picture, having written nothing", async () => {
    queryResults = [[{ id: 3 }], [finding({ screenshotPath: null })]];
    const res = await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 90, expected_revision: 5 });
    expect(res.status).toBe(404);
    expect(setValues).toHaveLength(0);
  });

  it("409 when the report moved under the caller", async () => {
    queryResults = [[{ id: 3 }], [finding()]];
    returningResults = [[]]; // the guarded bump matches nothing
    const res = await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 90, expected_revision: 4 });
    expect(res.status).toBe(409);
  });

  it("410 when the file the row names is gone", async () => {
    fs.rmSync(sourcePath);
    queryResults = [[{ id: 3 }], [finding()]];
    returningResults = [[{ id: 3 }]];
    const res = await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 90, expected_revision: 5 });
    // Distinct from 404 because the caller was not wrong: the picture they were
    // looking at was real.
    expect(res.status).toBe(410);
  });
});

describe("the happy path", () => {
  beforeEach(() => {
    queryResults = [[{ id: 3 }], [finding()]];
    returningResults = [[{ id: 3 }], [{ id: 7 }]];
  });

  it("WRITES A TURNED FILE whose name the serve route will accept", async () => {
    const res = await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 90, expected_revision: 5 });

    // A 204 is the documented answer when the write landed and the report could
    // not be read back, which is what the fake produces here: the read-back has
    // no fixture. Either is a success; a 4xx or 5xx is not.
    expect([200, 204]).toContain(res.status);

    const written = setValues.find((v) => "screenshotPath" in v);
    expect(written).toBeDefined();
    const stored = written!.screenshotPath as string;

    // THE ASSERTION THIS FILE EXISTS FOR. A stored name the serve route rejects
    // is a picture that 400s for ever with the row looking perfectly healthy,
    // and it is checked against the validator ITSELF rather than a restatement
    // of it, because two copies of one rule is how the rule stops applying.
    expect({
      name: path.basename(stored),
      servable: SERVABLE_SCREENSHOT_FILENAME.test(path.basename(stored)),
    }).toEqual({ name: "frame_2_r90.jpg", servable: true });

    // And the bytes really are turned, not merely copied.
    expect(fs.existsSync(stored)).toBe(true);
    const meta = await sharp(fs.readFileSync(stored)).metadata();
    expect({ w: meta.width, h: meta.height }).toEqual({ w: 20, h: 40 });

    // THE ROUTE, not the pattern. The assertion above imports the validator
    // directly, which is right for avoiding a second copy of the rule and is
    // exactly why it cannot see WHICH copy the serve route consults. That
    // distinction is not academic: the route did keep a private one, every
    // check in this repository stayed green, and every turned picture answered
    // 400 in the app while the PDF stayed correct. Only a request can tell.
    // The index is reset with the fixture. The fake reads its rows through a
    // running counter, so replacing the array alone leaves the next read
    // pointing past the end and the ownership lookup comes back empty: a 404
    // that looks like a product refusal and is really the harness.
    queryResults = [[{ screenshotPath: stored }]];
    queryIndex = 0;
    const served = await request(app).get(
      `/api/reports/3/screenshots/${path.basename(stored)}`,
    );
    expect({
      name: path.basename(stored),
      status: served.status,
    }).toEqual({ name: "frame_2_r90.jpg", status: 200 });
  });

  it("leaves the source untouched, which is what makes putting it back exact", async () => {
    const before = fs.readFileSync(sourcePath);
    await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 180, expected_revision: 5 });
    expect(fs.readFileSync(sourcePath).equals(before)).toBe(true);
  });

  it("records the angle and the file it came from, together", async () => {
    await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 270, expected_revision: 5 });
    const written = setValues.find((v) => "screenshotRotation" in v);
    expect(written).toMatchObject({
      screenshotRotation: 270,
      unrotatedScreenshotPath: sourcePath,
    });
  });

  it("answers a repeat without writing anything, whatever the revision says", async () => {
    queryResults = [
      [{ id: 3 }],
      [
        finding({
          screenshotRotation: 270,
          unrotatedScreenshotPath: sourcePath,
        }),
      ],
    ];
    returningResults = [[{ id: 3 }], [{ id: 7 }]];
    // A STALE revision, which every other write in this product refuses. On a
    // jobsite the request lands and the response is what gets lost, so the
    // retry carries a revision its own predecessor moved.
    const res = await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 270, expected_revision: 1 });
    expect([200, 204]).toContain(res.status);
    expect(setValues).toHaveLength(0);
  });

  it("moves updated_at, or the corrected report never reaches Dropbox", async () => {
    await request(app)
      .post(ROTATION_URL)
      .send({ rotation: 90, expected_revision: 5 });
    const bump = setValues.find((v) => "revision" in v);
    // Delivery eligibility is anchored on `updated_at`, and the column forbids
    // an automatic touch, so a bump without it rebuilds the PDF on the next
    // download and never re-delivers the corrected report to the contractor.
    expect(bump).toBeDefined();
    expect(Object.keys(bump!)).toContain("updatedAt");
  });
});
