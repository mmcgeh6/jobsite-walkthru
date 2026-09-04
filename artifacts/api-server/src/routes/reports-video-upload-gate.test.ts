import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import multer from "multer";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { VIDEO_UPLOAD_CASES } from "@workspace/video-upload/test-cases";
import { OVERSIZED_WALKTHROUGH_MESSAGE } from "@workspace/video-upload";
import { errorHandler } from "../middlewares/error-handler";
import {
  markWalkthroughBody,
  reportWalkthroughBodyReceived,
} from "../middlewares/walkthrough-body";

const receipt = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("../lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/observability")>()),
  reportWalkthroughReceipt: receipt.report,
}));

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
      // The generate route's insert carries the resend fence. Without this the
      // chain has no such method, every accept case throws into the route's
      // catch and answers 500, and the file reads as proof the upload gate
      // rejected the video. That is the failure this fake's header already
      // describes for a missing table export.
      "onConflictDoNothing",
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
      receipt.report.mockReset();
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
        // The body count fired once the file was stored, through the REAL
        // route chain, with the whole multipart body against its declared
        // length. This is the denominator the resumable-upload decision reads.
        expect(receipt.report).toHaveBeenCalledTimes(1);
        const reported = receipt.report.mock.calls[0][0];
        expect(reported.outcome).toBe("received");
        expect(reported.bytesDeclared).toBeGreaterThan(0);
        expect(reported.bytesReceived).toBe(reported.bytesDeclared);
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
        // Refused by the type filter before a file was stored: in neither
        // count. The decision record's "a refused full body still counts"
        // is about the HANDLER refusing; multer refusing is not a body that
        // arrived as a walkthrough.
        expect(receipt.report).not.toHaveBeenCalled();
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

/**
 * The boundary the CLIENT copies, proved against the real parser.
 *
 * `isOversizedWalkthrough` refuses at `>=`, and the only justification for
 * that is what busboy does: it counts a part's bytes and emits `limit` when
 * the running total EQUALS the configured limit, so a file whose length is
 * exactly the ceiling is refused rather than accepted. That reading lives in a
 * docblock, over a transitive dependency of a caret-ranged `multer`, and a
 * docblock naming a behaviour is not a test for it.
 *
 * A minor bump flipping that comparison to `>` would make the browser refuse a
 * file the server would have taken: silent, and in the direction that costs a
 * project manager an upload they cannot repeat. This is the only instrument
 * that goes red for it.
 *
 * The limit is eight bytes rather than five hundred megabytes. The shape is
 * what is being measured, not the number, and the number is asserted against
 * MAX_WALKTHROUGH_BYTES where the client reads it.
 */
describe("the size limit multer actually enforces", () => {
  const TINY_LIMIT = 8;
  // One directory for the block, removed after it. Creating one per call is
  // what the rest of this file already avoids: the accepted case makes multer
  // write its upload into dest, so a per-call temp dir leaves a directory and
  // a file behind on every run, local and CI alike.
  let sizeGateDir = "";
  beforeAll(() => {
    sizeGateDir = fs.mkdtempSync(path.join(os.tmpdir(), "tme-size-gate-"));
  });
  afterAll(() => {
    fs.rmSync(sizeGateDir, { recursive: true, force: true });
  });

  function appAtTinyLimit() {
    const upload = multer({
      dest: sizeGateDir,
      limits: { fileSize: TINY_LIMIT },
    });
    const app = express();
    // errorHandler logs before it classifies, so a request with no logger
    // throws inside the handler and every assertion below reads 500.
    app.use((req, _res, next) => {
      (req as unknown as { log: Record<string, () => void> }).log = {
        error: () => {},
        warn: () => {},
        info: () => {},
        debug: () => {},
      };
      next();
    });
    // The same pair the real route mounts around multer, so the receipt
    // assertions in the size cases below measure the running chain rather
    // than an app that could never have called the reporter.
    app.post(
      "/probe",
      markWalkthroughBody,
      upload.single("video"),
      reportWalkthroughBodyReceived,
      (_req, res) => {
        res.status(200).json({ taken: true });
      },
    );
    app.use(errorHandler);
    return app;
  }

  it("refuses a file of EXACTLY the limit, which is why the client uses >=", async () => {
    receipt.report.mockReset();
    const payload = Buffer.alloc(TINY_LIMIT);
    // The payload is pinned to the limit, and that assertion is the test.
    // Without it this case says only "a big file fails", which is true of any
    // size above the limit and cannot tell `>=` from `>`. Paired with the
    // one-byte-under case below, an exact payload is what places the boundary.
    expect(payload.length).toBe(TINY_LIMIT);

    const res = await request(appAtTinyLimit())
      .post("/probe")
      .attach("video", payload, {
        filename: "exact.mp4",
        contentType: "video/mp4",
      });

    expect(res.status).toBe(400);
    // Oversized and refused by multer: not a received walkthrough either.
    expect(receipt.report).not.toHaveBeenCalled();
    // Identity with the shared constant, not a shape match. `/upload limit$/`
    // is satisfied by the PHOTO refusal too, so it would pass against a handler
    // that answered the wrong one, and it would pass against a retyped copy
    // that had drifted from what the upload screen shows.
    expect(res.body.error).toBe(OVERSIZED_WALKTHROUGH_MESSAGE);
  });

  it("takes a file one byte under the limit", async () => {
    receipt.report.mockReset();
    const underByOne = Buffer.alloc(TINY_LIMIT - 1);
    expect(underByOne.length).toBe(TINY_LIMIT - 1);

    const res = await request(appAtTinyLimit())
      .post("/probe")
      .attach("video", underByOne, {
        filename: "under.mp4",
        contentType: "video/mp4",
      });

    expect(res.status).toBe(200);
    // The positive control for the exact-limit case above: through the same
    // chain, a stored file is a received body.
    expect(receipt.report).toHaveBeenCalledTimes(1);
    expect(receipt.report.mock.calls[0][0].outcome).toBe("received");
    expect(res.body).toEqual({ taken: true });
  });
});
