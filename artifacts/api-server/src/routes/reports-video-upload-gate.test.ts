import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { VIDEO_UPLOAD_CASES } from "@workspace/video-upload/test-cases";
import { errorHandler } from "../middlewares/error-handler";

/**
 * The API half of "the two ends agree".
 *
 * Before this file the multer fileFilter at reports.ts had NO coverage at all:
 * grep found only error-handler.test.ts asserting the rejection message string,
 * which is a different question. So a change relaxing the front end alone, or
 * relaxing this end alone, was invisible.
 *
 * It drives the SHARED case table through the REAL router and the REAL multer.
 * The front end drives the same table through its own picker in
 * home-video-upload-gate.test.tsx. Each end is pinned to the shared rule by its
 * own suite, and both packages run in one CI job.
 *
 * The table is hand-written in @workspace/video-upload/test-cases, deliberately not
 * derived from the allowlist: a generated table would grow a matching case for
 * anything added to the list and every assertion here would stay green.
 */

// Every object the route inserts, so an accepted upload can be proved to have
// been QUEUED under its own filename.
//
// An earlier version of this file mocked ../lib/gemini and asserted that an
// accepted case produced a 500. That was hollow twice over: reports.ts does not
// import gemini at all, so the mock was inert, and the 500 it asserted actually
// came from `db: {}` making the insert throw. "Some 500 happened somewhere" is
// not proof the file was taken.
const insertedValues: Record<string, unknown>[] = [];
const CREATED_JOB_ID = 91;

// reports.ts imports `db` at module load and @workspace/db opens a real pool.
vi.mock("@workspace/db", async () => ({
  ...(await (async () => {
    const schema = await import("@workspace/db/schema");
    return {
      MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
      SYNC_FAILURES_BEFORE_NOT_RECOVERING:
        schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
      // The REAL table, not an empty stub. The route inserts into it, and a
      // missing export throws only at the line that reads it, which is how the
      // first version of this file turned every accept case into a 500 and read
      // that as proof the file had been taken.
      reportJobsTable: schema.reportJobsTable,
    };
  })()),
  db: (() => {
    const chain: Record<string, unknown> = {};
    for (const method of [
      "insert",
      "select",
      "update",
      "delete",
      "from",
      "where",
      "limit",
      "orderBy",
      "leftJoin",
      "innerJoin",
      "set",
      "transaction",
    ]) {
      chain[method] = (...args: unknown[]) => {
        if (method === "transaction") {
          return (args[0] as (tx: unknown) => unknown)(chain);
        }
        return chain;
      };
    }
    chain.values = (...args: unknown[]) => {
      insertedValues.push(args[0] as Record<string, unknown>);
      return chain;
    };
    chain.returning = () => [{ id: CREATED_JOB_ID, status: "queued" }];
    chain.then = (resolve: (v: unknown) => void) => resolve([]);
    return chain;
  })(),
  reportsTable: {},
  findingsTable: {},
  usersTable: {},
  projectsTable: {},
  reportDropboxSyncsTable: {},
}));

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "video-gate-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    next();
  });
  app.use(router);
  // Mounted LAST and on purpose: a fileFilter rejection is not caught by the
  // route, it escapes to Express. Without this middleware the refusal arrives as
  // Express's default HTML 500, so the 400 every refuse case asserts is
  // produced by this handler matching the filter's exact message.
  app.use(errorHandler);
});

afterAll(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

const REJECTION = { error: "Only video files are accepted" };

/**
 * How many of the shared cases this end actually runs.
 *
 * Pinned as BOTH a derived count and a literal. Without it the skip below is
 * unbounded: widening it to `if (!testCase.accept) continue` would delete every
 * refusal check here and the file would stay green while still looking like it
 * drives the whole table. Count the checks, not the exit code.
 */
let executed = 0;

describe("POST /generate — the upload gate, driven through real multer", () => {
  for (const testCase of VIDEO_UPLOAD_CASES) {
    // A case whose label is "" cannot be reproduced here and is not skipped
    // silently: supertest must send SOME Content-Type for the part, and a
    // browser substitutes application/octet-stream for a blank File.type in
    // FormData anyway, so "" is genuinely unreachable at this end. It is the
    // front end's case, asserted there. busboy's own default for a part with no
    // header is text/plain, which IS in the table as its own case.
    if (testCase.label === "") continue;
    executed += 1;

    const verb = testCase.accept ? "accepts" : "refuses";
    it(`${verb} ${testCase.filename} labelled "${testCase.label}" — ${testCase.why}`, async () => {
      insertedValues.length = 0;
      const res = await request(app)
        .post("/generate")
        .field("new_project_name", "Austin Cafe")
        .attach("video", Buffer.from("not a real video"), {
          filename: testCase.filename,
          contentType: testCase.label,
        });

      if (testCase.accept) {
        // Queued, under its own name. That is the positive proof: the file got
        // past the filter, through the route, and into a job row carrying the
        // filename the analysis will later read the extension from.
        expect(res.body).not.toEqual(REJECTION);
        expect(res.status).toBe(202);
        const queued = insertedValues.find((v) => "videoPath" in v);
        expect(queued).toBeDefined();
        expect(queued!.originalFilename).toBe(testCase.filename);
        // The parameter suffix is gone by the time the route sees it: busboy
        // parses the part's Content-Type and hands multer the type/subtype
        // alone. So this end persists "application/octet-stream" for a case the
        // front end sees as "application/octet-stream; charset=binary". Written
        // out rather than run through the shared normalizer, so that this
        // asserts what BUSBOY does rather than agreeing with our own function.
        expect(queued!.mimeType).toBe(testCase.label.split(";")[0]);
      } else {
        expect(res.status).toBe(400);
        expect(res.body).toEqual(REJECTION);
      }
    });
  }

  it("ran every case this end can reach, and no fewer", async () => {
    expect(executed).toBe(
      VIDEO_UPLOAD_CASES.filter((c) => c.label !== "").length,
    );
    expect(executed).toBe(14);
  });

  it("refuses before anything reaches the disk, and accepts onto it", async () => {
    const videosDir = path.join(tempDataDir, "uploads", "videos");
    const listing = () =>
      fs.existsSync(videosDir) ? fs.readdirSync(videosDir) : [];

    const beforeRefusal = listing();
    await request(app)
      .post("/generate")
      .field("new_project_name", "Austin Cafe")
      .attach("video", Buffer.from("not a real video"), {
        filename: "notes.txt",
        contentType: "text/plain",
      });
    // multer runs fileFilter before storage._handleFile. This is the property
    // the 500MB cap rests on, so it is asserted rather than assumed.
    expect(listing()).toEqual(beforeRefusal);

    // The positive control, without which the assertion above cannot tell
    // "multer refused" from "multer wrote somewhere this test is not looking".
    await request(app)
      .post("/generate")
      .field("new_project_name", "Austin Cafe")
      .attach("video", Buffer.from("not a real video"), {
        filename: "walkthrough.mov",
        contentType: "application/octet-stream",
      });
    expect(listing().length).toBe(beforeRefusal.length + 1);
  });
});
