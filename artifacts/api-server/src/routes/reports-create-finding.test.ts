import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";

// What this file protects: POST /reports/:id/findings, the first write path in
// this product that CREATES a row rather than correcting one.
//
// The thing it exists for above all others is the ORDER of two statements inside
// the transaction. The guarded revision bump has to run before max(finding_order)
// is read, because the bump is what takes the row lock that serialises two PMs
// adding a finding at the same moment. With the read first, request B can see
// max = 5, block on A's lock, watch A commit as revision 11 holding order 6, and
// then have its own guard against revision 11 succeed and insert a SECOND order
// 6. Same transaction, duplicate position, nothing raised anywhere. Cross-model
// review found that in the design before any of it was written, and a unit test
// that only checked "both statements happened" would not have found it at all.
//
// Two more things here are silent in production if they break: a rejected upload
// that is not deleted (unbounded growth on a 10GB disk, driven by whoever is
// retrying), and a null timestamp or missing source on the inserted row.

let queryResults: unknown[][] = [];
let queryIndex = 0;
let returningResults: unknown[][] = [];
let returningIndex = 0;
const builderCalls: string[] = [];
const insertValues: Array<Record<string, unknown>> = [];
const setValues: Array<{ chain: string; values: Record<string, unknown> }> = [];

// Lifted from reports-patch.test.ts; see the long comment there for why each
// branch exists and which drizzle internals it depends on.
const describeCondition = (condition: unknown): string => {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return "";
  return chunks
    .map((chunk) => {
      if (chunk !== null && typeof chunk === "object") {
        const col = (chunk as { __col?: unknown }).__col;
        if (typeof col === "string") return col;
        const value = (chunk as { value?: unknown }).value;
        if (Array.isArray(value)) return value.join("");
        return describeCondition(chunk);
      }
      return typeof chunk === "string" ? `'${chunk}'` : String(chunk);
    })
    .join("")
    .trim();
};

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(),
  // Returns null: "the file carried no date", which is the pre-card
  // behaviour and keeps these tests asserting what they were written for.
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(),
}));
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

  const reportsTable = fakeTable("reports", [
    "id",
    "createdBy",
    "projectId",
    "createdAt",
    "overallStatus",
    "pdfPath",
    "revision",
    "updatedAt",
    "updatedBy",
  ]);
  const findingsTable = fakeTable("findings", [
    "id",
    "reportId",
    "findingOrder",
  ]);
  const usersTable = fakeTable("users", ["id", "name"]);
  const projectsTable = fakeTable("projects", ["id", "name"]);
  const reportJobsTable = fakeTable("report_jobs", ["id", "status"]);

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
        let tag = `${prefix}${m}`;
        if (target) tag += `:${target}`;
        const conditions = (target ? args.slice(1) : args)
          .map(describeCondition)
          .filter((text) => text !== "");
        if (conditions.length > 0) tag += `:${conditions.join(",")}`;
        else if (m === "where") tag += ":<none>";
        builderCalls.push(tag);
        return c;
      };
    }
    c.insert = (...args: unknown[]) => {
      const target = (args[0] as { __table?: string } | undefined)?.__table;
      builderCalls.push(`${prefix}insert${target ? `:${target}` : ""}`);
      return c;
    };
    // Captured by VALUE. The questions this file answers are which columns the
    // new row carries and what goes into them, and a tag saying "an insert
    // happened" answers none of them.
    c.values = (...args: unknown[]) => {
      builderCalls.push(`${prefix}values`);
      insertValues.push(args[0] as Record<string, unknown>);
      return c;
    };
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
    // The route reads a finding's alternate frames alongside its findings, so a
    // fake without this table makes eq()/inArray() compare undefined and every
    // detail request 500s. Columns only: no test here asserts on frames, and
    // the availability logic is pinned in frame-availability.test.ts against
    // the real function rather than through a fake that would answer whatever
    // its fixture invented.
    findingFrameCandidatesTable: fakeTable("finding_frame_candidates", [
      "findingId",
      "expiresAt",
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
    db: {
      select: (...args: unknown[]) => c.select(...args),
      selectDistinct: (...args: unknown[]) => c.selectDistinct(...args),
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      transaction: async (fn: (tx: unknown) => unknown) => {
        builderCalls.push("transaction");
        return fn(tx);
      },
    },
    reportsTable,
    findingsTable,
    usersTable,
    projectsTable,
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", ["reportId"]),
    // Added when the report read path gained the Dropbox delivery status. The
    // route imports this table, so a mock without it makes eq() compare
    // undefined and every detail request 500s.
    //
    // The cap mirrors the schema's own MAX_PERMANENT_SYNC_FAILURES. No test in
    // this file reaches it: they queue no sync row, so the state derives from a
    // null and the cap is never compared. Its real coverage is
    // dropbox-sync-state.test.ts, which imports the constant rather than
    // repeating it.
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable,
  };
});

let app: express.Express;
let tempDataDir: string;
let stagingDir: string;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-finding-test-"));
  process.env.DATA_DIR = tempDataDir;
  stagingDir = path.join(tempDataDir, "uploads", "photo-staging");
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
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  returningResults = [];
  returningIndex = 0;
  builderCalls.length = 0;
  insertValues.length = 0;
  setValues.length = 0;
});

const reportRow = {
  id: 5,
  projectId: 4,
  walkthroughDate: null,
  summary: "summary",
  overallStatus: "NOT READY",
  actionItemsForGc: [],
  pdfPath: "/data/report-5.pdf",
  createdBy: 3,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  revision: 2,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
  updatedBy: null,
};

/**
 * Wire up a run that succeeds.
 *
 * Consumption order matters and is the whole point of listing it here:
 * returning() is taken by the guarded bump and then by the insert; then() is
 * taken by the max(finding_order) read and then by buildReportResponse's THREE
 * reads: the report row, the findings, and the abandoned copies.
 *
 * The count is written out because the queue overflows SILENTLY:
 * `queryResults[queryIndex++] ?? []` answers `[]` past the end, so a fixture
 * one entry short does not fail, it shifts every later read by one. It only
 * survives here because the abandoned read is last.
 */
const arrangeSuccess = (maxOrder = 3) => {
  returningResults = [[{ id: 5 }], [{ id: 91 }]];
  queryResults = [
    [{ maxOrder }],
    [
      {
        report: reportRow,
        ownerName: "Garrett Harman",
        projectName: "Perry's",
      },
    ],
    [],
  ];
};

const validFields = {
  title: "Missing handrail",
  location: "Mezzanine stair",
  description: "No handrail on the east stair between levels 1 and 2.",
  status: "NOT READY",
  expected_revision: "2",
};

const post = (fields: Record<string, string> = validFields) => {
  const req = request(app).post("/5/findings");
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  return req;
};

const stagedFiles = () =>
  fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];

/** Normalised photos this report has on disk, whether or not a row points at one. */
const storedPhotos = () => {
  const dir = path.join(
    tempDataDir,
    "uploads",
    "screenshots",
    "report_manual_5",
  );
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

/** A real JPEG, so the normaliser runs for real rather than against a stub. */
const jpegFixture = async (width = 80, height = 60) =>
  sharp({
    create: { width, height, channels: 3, background: { r: 9, g: 9, b: 9 } },
  })
    .jpeg()
    .toBuffer();

const indexOfCall = (predicate: (call: string) => boolean) =>
  builderCalls.findIndex(predicate);

describe("POST /:reportId/findings, statement order", () => {
  it("bumps the guarded revision BEFORE reading max(finding_order)", async () => {
    arrangeSuccess();

    const res = await post();
    expect(res.status).toBe(201);

    const bumpAt = indexOfCall((c) => c === "tx:update:reports");
    const maxReadAt = indexOfCall((c) => c === "tx:from:findings");

    expect(bumpAt).toBeGreaterThanOrEqual(0);
    expect(maxReadAt).toBeGreaterThanOrEqual(0);
    // Not "both happened". The order IS the concurrency guarantee: swapping
    // these two lets two concurrent adds compute the same position, and every
    // other assertion in this file still passes when they are swapped.
    expect(bumpAt).toBeLessThan(maxReadAt);
  });

  it("guards the bump on the caller's revision and on the report id together", async () => {
    arrangeSuccess();
    await post();

    const guard = builderCalls.find(
      (c) => c.startsWith("tx:where:") && c.includes("reports.revision"),
    );
    // The VALUES, not just the columns. A guard on `revision = 1` would satisfy
    // a column-name assertion while refusing every legitimate edit.
    expect(guard).toContain("reports.id");
    expect(guard).toContain("5");
    expect(guard).toContain("reports.revision");
    expect(guard).toContain("2");
  });

  it("appends at max + 1 rather than at a fixed position", async () => {
    arrangeSuccess(7);
    await post();
    expect(insertValues[0]?.findingOrder).toBe(8);
  });

  it("starts at 1 on a report that has no findings yet", async () => {
    // coalesce(max(...), 0) is what makes this work. Without it the first
    // manual finding on an empty report lands at NaN.
    arrangeSuccess(0);
    await post();
    expect(insertValues[0]?.findingOrder).toBe(1);
  });
});

describe("POST /:reportId/findings, what the row carries", () => {
  it("stores a null timestamp, never a sentinel", async () => {
    arrangeSuccess();
    await post();

    // Explicitly null rather than absent or "": the PDF heading branches on it
    // to drop the separator, and "N/A" would print on a client deliverable.
    expect(insertValues[0]).toHaveProperty("timestamp", null);
  });

  it("marks the row manual, so the pipeline's 'ai' rows stay distinguishable", async () => {
    arrangeSuccess();
    await post();
    expect(insertValues[0]?.source).toBe("manual");
  });

  it("records who added it and moves the report's updated_at", async () => {
    arrangeSuccess();
    await post();
    const bump = setValues.find((entry) => entry.chain === "tx:")?.values;
    expect(bump).toHaveProperty("updatedBy");
    expect(bump).toHaveProperty("updatedAt");
    expect(bump).toHaveProperty("revision");
  });

  it("answers 201 with the whole report, not just the new finding", async () => {
    arrangeSuccess();
    const res = await post();
    expect(res.status).toBe(201);
    // The caller needs the new revision to make its next edit, and a client
    // that has to reassemble the report from a fragment is one that will
    // eventually disagree with the server about what it is showing.
    expect(res.body).toMatchObject({ id: 5, revision: 2 });
    expect(res.body).toHaveProperty("findings");
  });
});

describe("POST /:reportId/findings, the photo", () => {
  it("stores a normalised JPEG under a name the screenshot route will serve", async () => {
    arrangeSuccess();

    const res = await post()
      .attach("photo", await jpegFixture(), "walkthrough.jpg")
      .expect(201);
    expect(res.status).toBe(201);

    const stored = insertValues[0]?.screenshotPath as string;
    expect(stored).toBeTruthy();
    expect(fs.existsSync(stored)).toBe(true);

    // Pinned against the SERVABLE_SCREENSHOT_FILENAME pattern in reports.ts. A
    // stored file whose name that route rejects is a finding whose photo 400s
    // for ever, with the row looking perfectly healthy.
    expect(path.basename(stored)).toMatch(/^photo_[0-9a-f]{32}\.jpg$/);

    // And the bytes are actually a JPEG, which is the only thing pdfkit checks
    // before it either embeds the image or throws.
    const written = fs.readFileSync(stored);
    expect(written[0]).toBe(0xff);
    expect(written[1]).toBe(0xd8);
  });

  it("deletes the staged upload on success", async () => {
    arrangeSuccess();
    await post().attach("photo", await jpegFixture(), "walkthrough.jpg");
    expect(stagedFiles()).toEqual([]);
  });

  it("rejects a file that is not a photo, names what arrived, and writes nothing", async () => {
    arrangeSuccess();

    const res = await post().attach(
      "photo",
      Buffer.from("PK this is a zip, not a photo"),
      "photo.jpg",
    );

    expect(res.status).toBe(400);
    // The message has to be actionable. "Invalid file" tells a PM standing in a
    // half-built warehouse nothing they can do next.
    //
    // supertest infers `image/jpeg` from the .jpg name, so this is the case
    // card 86bb9ap6n was about: a file CLAIMING a format we accept whose bytes
    // are something else. Reciting the accepted formats at it was the
    // contradiction, so the sentence must explain the file instead.
    expect(res.body.error).toMatch(/did not decode/);
    expect(res.body.error).not.toMatch(/JPEG, PNG and HEIC are accepted/);
    // And the machine-readable half, which is what the web app actually gates
    // on. Without it the app cannot tell this apart from `Invalid report ID` on
    // the same route, and would tell the PM to replace a photo that was never
    // the problem. Nothing else couples the two sides: the app's copy of this
    // string lives in another package, so an assertion on each side is what
    // keeps them honest.
    expect(res.body.code).toBe("photo_not_readable");
    expect(insertValues).toHaveLength(0);
    expect(stagedFiles()).toEqual([]);
  });

  it("DOES name the accepted formats when the file never claimed to be one", async () => {
    arrangeSuccess();

    // The branch the assertion above used to cover. A PM who picked the wrong
    // thing out of the file browser needs the list; only a file claiming to be
    // a photo already gets the other sentence. Both branches reach the route,
    // so neither can be left to the unit test alone.
    const res = await post().attach(
      "photo",
      Buffer.from("PK this is a zip, not a photo"),
      { filename: "site.zip", contentType: "application/zip" },
    );

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("photo_not_readable");
    expect(res.body.error).toMatch(/JPEG, PNG and HEIC are accepted/);
    expect(res.body.error).toContain("application/zip");
    expect(insertValues).toHaveLength(0);
    expect(stagedFiles()).toEqual([]);
  });

  // The other side of the same contract. Every OTHER rejection on this route
  // must stay codeless, because the app renders the server's prose only when a
  // code says the PM can act on it, and a code appearing where it does not
  // belong puts an internal message in front of a client.
  it("gives no code to a rejection the PM cannot act on", async () => {
    arrangeSuccess();

    const res = await post().field("title", "");

    expect(res.status).toBe(400);
    expect(res.body.code).toBeUndefined();
  });

  it("does not trust the declared MIME type over the bytes", async () => {
    arrangeSuccess();
    // A real photo whose content-type is a lie still works, because the check
    // reads the bytes. The video upload trusts file.mimetype; this one must not,
    // because its consumer is doc.image() rather than an API that fails loudly.
    const res = await post().attach("photo", await jpegFixture(), {
      filename: "photo.bin",
      contentType: "application/octet-stream",
    });
    expect(res.status).toBe(201);
    expect(insertValues[0]?.screenshotPath).toBeTruthy();
  });

  it("deletes the written photo when the revision conflicts, leaving no orphan", async () => {
    // Diffed against a snapshot rather than asserted empty. The successful
    // tests above legitimately leave their photos here (a committed row points
    // at each one), so an emptiness check would fail for the wrong reason and,
    // worse, would PASS if this file were ever run alone. Same shape as the
    // multer-leftover check in reports-ownership.test.ts.
    const before = new Set(storedPhotos());

    // Zero rows matched by the guarded bump.
    returningResults = [[]];
    queryResults = [];

    const res = await post().attach("photo", await jpegFixture(), "x.jpg");

    expect(res.status).toBe(409);
    expect(insertValues).toHaveLength(0);
    expect(stagedFiles()).toEqual([]);

    // The normalised file is written before the transaction so that a committed
    // row never points at a missing file. The cost is that a rollback has to
    // clean it up, and nothing else ever will: no row references it, so it
    // would sit on the disk until someone noticed the free space.
    expect(storedPhotos().filter((f) => !before.has(f))).toEqual([]);
  });

  it("accepts a finding with no photo at all", async () => {
    // A PM may want to record something they observed but did not photograph.
    arrangeSuccess();
    const res = await post();
    expect(res.status).toBe(201);
    expect(insertValues[0]).toHaveProperty("screenshotPath", null);
  });
});

describe("POST /:reportId/findings, request validation", () => {
  it("refuses a body missing a required content field", async () => {
    arrangeSuccess();
    const { title: _omitted, ...withoutTitle } = validFields;
    const res = await post(withoutTitle);
    expect(res.status).toBe(400);
    expect(insertValues).toHaveLength(0);
  });

  it("refuses a status outside the agreed vocabulary", async () => {
    arrangeSuccess();
    const res = await post({ ...validFields, status: "NEEDS ATTENTION" });
    expect(res.status).toBe(400);
    expect(insertValues).toHaveLength(0);
  });

  it("refuses an unknown field instead of silently dropping it", async () => {
    // The generated zod object is NOT strict, so without .strict() it STRIPS
    // unknown keys and answers 201. A typo'd field name in a hand-built
    // FormData has no compiler to catch it, so this is the only thing that will.
    arrangeSuccess();
    const res = await post({ ...validFields, titel: "typo" });
    expect(res.status).toBe(400);
    expect(insertValues).toHaveLength(0);
  });

  it.each(["0x10", "1e2", "3.5", " 2", "+2", "Infinity", "", "two"])(
    "refuses expected_revision %j rather than coercing it",
    async (expected_revision) => {
      // z.coerce.number() is Number(), which reads "0x10" as 16 and "1e2" as
      // 100. A revision is a plain decimal counter; the same trap is documented
      // for query parameters in validate-query.ts.
      arrangeSuccess();
      const res = await post({ ...validFields, expected_revision });
      expect(res.status).toBe(400);
      expect(insertValues).toHaveLength(0);
    },
  );

  it("refuses a repeated field, which multipart turns into an array", async () => {
    arrangeSuccess();
    const res = await request(app)
      .post("/5/findings")
      .field("title", "one")
      .field("title", "two")
      .field("location", validFields.location)
      .field("description", validFields.description)
      .field("status", validFields.status)
      .field("expected_revision", "2");
    expect(res.status).toBe(400);
    expect(insertValues).toHaveLength(0);
  });

  it("refuses a report id that is not a plain positive integer", async () => {
    const res = await request(app)
      .post("/5abc/findings")
      .field("title", validFields.title)
      .field("location", validFields.location)
      .field("description", validFields.description)
      .field("status", validFields.status)
      .field("expected_revision", "2");
    expect(res.status).toBe(400);
    expect(insertValues).toHaveLength(0);
  });
});
