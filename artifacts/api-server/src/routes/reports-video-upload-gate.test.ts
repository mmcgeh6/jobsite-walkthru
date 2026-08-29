import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { VIDEO_UPLOAD_CASES } from "@workspace/video-upload/cases";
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
 * home-dropzone.test.tsx. Relaxing one end alone turns the other package's suite
 * red, and both packages run in one CI job.
 *
 * The table is hand-written in @workspace/video-upload/cases, deliberately not
 * derived from the allowlist: a generated table would grow a matching case for
 * anything added to the list and every assertion here would stay green.
 */

// Reached only by a file the filter ACCEPTED, which is what makes the accept
// cases a positive assertion rather than "did not 400". The route awaits this
// first inside its try, so throwing lands on the documented generic 500.
vi.mock("../lib/gemini", () => ({
  analyzeVideo: vi.fn(async () => {
    throw new Error("stand-in for the analysis this test never runs");
  }),
}));

// reports.ts imports `db` at module load and @workspace/db opens a real pool.
// Nothing here reaches a query: a refused upload never enters the route, and an
// accepted one throws at analyzeVideo first.
vi.mock("@workspace/db", async () => ({
  ...(await (async () => {
    const schema = await import("@workspace/db/schema");
    return {
      MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
      SYNC_FAILURES_BEFORE_NOT_RECOVERING:
        schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    };
  })()),
  db: {},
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

describe("POST /generate — the upload gate, driven through real multer", () => {
  for (const testCase of VIDEO_UPLOAD_CASES) {
    // A case whose label is "" cannot be reproduced here and is not skipped
    // silently: supertest must send SOME Content-Type for the part, and a
    // browser substitutes application/octet-stream for a blank File.type in
    // FormData anyway, so "" is genuinely unreachable at this end. It is the
    // front end's case, asserted there. busboy's own default for a part with no
    // header is text/plain, which IS in the table as its own case.
    if (testCase.label === "") continue;

    const verb = testCase.accept ? "accepts" : "refuses";
    it(`${verb} ${testCase.filename} labelled "${testCase.label}" — ${testCase.why}`, async () => {
      const res = await request(app)
        .post("/generate")
        .field("new_project_name", "Austin Cafe")
        .attach("video", Buffer.from("not a real video"), {
          filename: testCase.filename,
          contentType: testCase.label,
        });

      if (testCase.accept) {
        // Got past the filter and into the route, where the stubbed analysis
        // throws. Asserting the 500 rather than "not a 400" is what makes this
        // a positive proof the file was taken.
        expect(res.body).not.toEqual(REJECTION);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Failed to generate report" });
      } else {
        expect(res.status).toBe(400);
        expect(res.body).toEqual(REJECTION);
      }
    });
  }

  it("refuses before anything reaches the disk", async () => {
    const videosDir = path.join(tempDataDir, "uploads", "videos");
    const before = fs.existsSync(videosDir) ? fs.readdirSync(videosDir) : [];

    await request(app)
      .post("/generate")
      .field("new_project_name", "Austin Cafe")
      .attach("video", Buffer.from("not a real video"), {
        filename: "notes.txt",
        contentType: "text/plain",
      });

    const after = fs.existsSync(videosDir) ? fs.readdirSync(videosDir) : [];
    // multer runs fileFilter before storage._handleFile. This is the property
    // the 500MB cap rests on, so it is asserted rather than assumed.
    expect(after).toEqual(before);
  });
});
