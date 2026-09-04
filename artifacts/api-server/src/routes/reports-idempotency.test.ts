import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";
import { errorHandler } from "../middlewares/error-handler";

/**
 * The BRANCHING of the resend fence on POST /reports/generate.
 *
 * What this file can and cannot prove, stated first because the distinction is
 * the reason three bugs shipped through a green suite here in one afternoon.
 * The db below is a recording fake: it renders no SQL and enforces no
 * constraint. So this file CANNOT show that the same key twice yields one row,
 * and no assertion here should ever be read that way. It shows what the ROUTE
 * does with each answer the database can give it:
 *
 *   the insert returns a row  -> a fresh job, duplicate false
 *   the insert returns none   -> the fence fired, so look the job up
 *   the lookup agrees         -> 202 duplicate true, the upload deleted
 *   the lookup disagrees      -> 409 naming the jobsite, the upload deleted
 *   the lookup finds nothing  -> insert once more rather than refuse
 *
 * The constraint itself is `scripts/idempotency-fence-gate.mjs`, against a real
 * engine with every migration applied. The rendered conflict target is
 * `reports-idempotency-sql.test.ts`. Three instruments, three questions.
 */

const CREATED_JOB_ID = 91;
const EXISTING_JOB_ID = 55;

/** What the next `.returning()` on an INSERT hands back. */
let insertReturns: Record<string, unknown>[][] = [];
/** What the next awaited SELECT hands back. */
let selectReturns: Record<string, unknown>[][] = [];
const insertedValues: Record<string, unknown>[] = [];

vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const makeChain = () => {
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
      "onConflictDoNothing",
    ]) {
      chain[method] = () => chain;
    }
    chain.values = (...args: unknown[]) => {
      insertedValues.push(args[0] as Record<string, unknown>);
      return chain;
    };
    // Shifted rather than fixed, so one request can be given a different answer
    // for its first and second insert. That is the only way to drive the
    // "conflicted, then the row was gone" path at all.
    chain.returning = () => insertReturns.shift() ?? [];
    chain.then = (resolve: (v: unknown) => void) =>
      resolve(selectReturns.shift() ?? []);
    return chain;
  };
  return {
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable: schema.reportJobsTable,
    projectsTable: schema.projectsTable,
    db: makeChain(),
    reportsTable: {},
    findingsTable: {},
    usersTable: {},
    reportDropboxSyncsTable: {},
  };
});

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "idempotency-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    (req as unknown as { user: { id: number } }).user = { id: 4 };
    next();
  });
  app.use(router);
  app.use(errorHandler);
});

afterAll(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

beforeEach(() => {
  insertReturns = [];
  selectReturns = [];
  insertedValues.length = 0;
});

/**
 * Everything multer wrote for this test, so a leaked upload is visible.
 *
 * `uploads/videos`, NOT `uploads`. The first version of this helper read the
 * parent, which holds a handful of SUBDIRECTORIES whose count never changes, so
 * every "the upload was deleted" assertion in this file compared 4 against 4
 * and passed against a route that deleted nothing. The positive control below
 * is what caught it.
 */
function uploadsOnDisk(): string[] {
  const dir = path.join(tempDataDir, "uploads", "videos");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir);
}

const FRESH_JOB = [{ id: CREATED_JOB_ID, status: "queued" }];

function post(
  key?: string,
  project: { id?: number; name?: string } = { id: 3 },
) {
  let req = request(app)
    .post("/generate")
    .attach("video", Buffer.from([0, 1, 2]), {
      filename: "walkthrough.mov",
      contentType: "video/quicktime",
    });
  if (project.id !== undefined)
    req = req.field("project_id", String(project.id));
  if (project.name !== undefined)
    req = req.field("new_project_name", project.name);
  if (key !== undefined) req = req.field("idempotency_key", key);
  return req;
}

describe("POST /generate, the resend fence", () => {
  it("queues a fresh job and says it is not a duplicate", async () => {
    selectReturns = [[{ id: 3 }]]; // the project lookup
    insertReturns = [FRESH_JOB];

    const res = await post("key-a");

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      job_id: CREATED_JOB_ID,
      status: "queued",
      duplicate: false,
    });
    // The key is what makes the fence work at all. A route that validated it
    // and then dropped it on the floor passes every status assertion here.
    expect(insertedValues.at(-1)).toMatchObject({ idempotencyKey: "key-a" });
  });

  it("POSITIVE CONTROL: an accepted upload really does leave a file behind", async () => {
    // WITHOUT THIS EVERY DISK ASSERTION BELOW IS VACUOUS. They all compare a
    // count before against a count after, and if `uploadsOnDisk()` were looking
    // at the wrong directory both numbers would be zero and every "the upload
    // was deleted" check would pass against a route that deleted nothing. This
    // is the one case where the file is SUPPOSED to survive: the success path
    // keeps it, because the job that was just queued still needs it.
    selectReturns = [[{ id: 3 }]];
    insertReturns = [FRESH_JOB];

    const before = uploadsOnDisk().length;
    const res = await post("key-control");

    expect(res.status).toBe(202);
    expect(uploadsOnDisk().length).toBe(before + 1);
  });

  it("stores no key when the client sent none, so old clients are exempt", async () => {
    selectReturns = [[{ id: 3 }]];
    insertReturns = [FRESH_JOB];

    const res = await post(undefined);

    expect(res.status).toBe(202);
    expect(res.body.duplicate).toBe(false);
    expect(insertedValues.at(-1)).toMatchObject({ idempotencyKey: null });
  });

  it("answers a replay with the EXISTING job and deletes the second upload", async () => {
    selectReturns = [
      [{ id: 3 }], // project lookup
      [
        {
          id: EXISTING_JOB_ID,
          status: "running",
          projectId: 3,
          newProjectName: null,
          originalFilename: "walkthrough.mov",
          mimeType: "video/quicktime",
          projectName: "Perry's - Cypress Wood",
        },
      ],
    ];
    insertReturns = [[]]; // the conflict

    const before = uploadsOnDisk().length;
    const res = await post("key-a");

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      job_id: EXISTING_JOB_ID,
      status: "running",
      duplicate: true,
    });
    // NOT the id the insert would have produced. Answering with a fresh id
    // while claiming duplicate would send the PM to poll a job that does not
    // exist, and the assertion above would still pass on shape alone.
    expect(res.body.job_id).not.toBe(CREATED_JOB_ID);
    // Nothing owns this copy of the video, and the disk is 10GB.
    expect(uploadsOnDisk().length).toBe(before);
  });

  it("reports the existing job's REAL state, not a cheerful queued", async () => {
    // A replay minutes later is likeliest to name a job that has FINISHED, and
    // "queued" would put the screen on "the report is building", pointing at a
    // panel that drops succeeded jobs and renders nothing when empty.
    selectReturns = [
      [{ id: 3 }],
      [
        {
          id: EXISTING_JOB_ID,
          status: "succeeded",
          projectId: 3,
          newProjectName: null,
          originalFilename: "walkthrough.mov",
          mimeType: "video/quicktime",
          projectName: "Perry's",
        },
      ],
    ];
    insertReturns = [[]];

    const res = await post("key-a");
    expect(res.body).toMatchObject({ duplicate: true, status: "succeeded" });
  });

  it("refuses a key replayed against a DIFFERENT jobsite, and names the first", async () => {
    selectReturns = [
      [{ id: 9 }], // this request names project 9
      [
        {
          id: EXISTING_JOB_ID,
          status: "queued",
          projectId: 3, // the key is already bound to project 3
          newProjectName: null,
          originalFilename: "walkthrough.mov",
          mimeType: "video/quicktime",
          projectName: "Perry's - Katy",
        },
      ],
    ];
    insertReturns = [[]];

    const before = uploadsOnDisk().length;
    const res = await post("key-a", { id: 9 });

    // Refused rather than silently answered. A 202 here would file the
    // walkthrough against a jobsite the request did not name and throw the
    // correction away without saying so.
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("Perry's - Katy");
    expect(res.body.error).toMatch(/remove the video and choose it again/i);
    expect(uploadsOnDisk().length).toBe(before);
  });

  it("refuses a key reused for a DIFFERENT video, even to the same jobsite", async () => {
    // The jobsite check alone is not enough. A key replayed with different
    // footage passes it, the newly uploaded video is deleted, and the earlier
    // walkthrough's report is attributed to this submission: a real recording
    // discarded in silence. The client mints a new key when the file changes,
    // so this only fires for a caller that does not, which is exactly why the
    // server has to check rather than trust it.
    selectReturns = [
      [{ id: 3 }],
      [
        {
          id: EXISTING_JOB_ID,
          status: "queued",
          projectId: 3,
          newProjectName: null,
          originalFilename: "a-completely-different-walk.mov",
          mimeType: "video/quicktime",
          projectName: "Perry's",
        },
      ],
    ];
    insertReturns = [[]];

    const before = uploadsOnDisk().length;
    const res = await post("key-a");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/different walkthrough/i);
    // And it must NOT claim a jobsite problem, because the jobsite MATCHES
    // here. Asserting the absence of "jobsite." with a period was useless: the
    // jobsite message reads "to send it to a different jobsite, remove the
    // video", with a comma, so it passed for the exact string it was meant to
    // exclude. Match the distinguishing phrase instead.
    expect(res.body.error).not.toMatch(/already sent to/i);
    expect(uploadsOnDisk().length).toBe(before);
  });

  it("does not print a null jobsite when the project has been deleted", async () => {
    // The leftJoin gives no name for a deleted project, and the row's own
    // new_project_name is null too. A template literal renders "sent to null",
    // which is the silent failure this branch exists to avoid.
    selectReturns = [
      [{ id: 9 }],
      [
        {
          id: EXISTING_JOB_ID,
          status: "queued",
          projectId: 3,
          newProjectName: null,
          originalFilename: "walkthrough.mov",
          mimeType: "video/quicktime",
          projectName: null,
        },
      ],
    ];
    insertReturns = [[]];

    const res = await post("key-a", { id: 9 });
    expect(res.status).toBe(409);
    expect(res.body.error).not.toMatch(/null/);
    expect(res.body.error).toMatch(/a different jobsite/i);
  });

  it("answers a replay for a NEW jobsite, where project_id is null", async () => {
    // THE PATH NO OTHER FIXTURE TAKES. Every other case here goes through
    // `post(key, {id})`. A job created through `new_project_name` carries a
    // NULL project_id, which is what makes the replay lookup's LEFT join
    // load-bearing: an inner join drops the row, the route decides the job is
    // gone, and it queues a SECOND report for the walkthrough.
    selectReturns = [
      [
        {
          id: EXISTING_JOB_ID,
          status: "queued",
          projectId: null,
          newProjectName: "Perry's - Katy",
          originalFilename: "walkthrough.mov",
          mimeType: "video/quicktime",
          projectName: null,
        },
      ],
    ];
    insertReturns = [[]];

    const res = await post("key-a", { name: "Perry's - Katy" });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      job_id: EXISTING_JOB_ID,
      status: "queued",
      duplicate: true,
    });
  });

  it("refuses a key replayed against a DIFFERENT new jobsite name", async () => {
    // The other half of `jobsiteDiffers`, which nothing exercised: dropping the
    // `newProjectName` comparison would answer 202 and file this walkthrough
    // against a jobsite the request did not name.
    selectReturns = [
      [
        {
          id: EXISTING_JOB_ID,
          status: "queued",
          projectId: null,
          newProjectName: "Perry's - Katy",
          originalFilename: "walkthrough.mov",
          mimeType: "video/quicktime",
          projectName: null,
        },
      ],
    ];
    insertReturns = [[]];

    const res = await post("key-a", { name: "Baytown Shell" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already sent to/i);
    expect(res.body.error).toContain("Perry's - Katy");
  });

  it("refuses a key replayed with the same filename but a different type", async () => {
    // The mimeType half of `videoDiffers`. The only other video-differs case
    // differs by filename, so deleting the type comparison survived it. A
    // walkthrough re-encoded to another container is a different recording.
    selectReturns = [
      [{ id: 3 }],
      [
        {
          id: EXISTING_JOB_ID,
          status: "queued",
          projectId: 3,
          newProjectName: null,
          originalFilename: "walkthrough.mov",
          mimeType: "video/mp4",
          projectName: "Perry's",
        },
      ],
    ];
    insertReturns = [[]];

    const res = await post("key-a");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/different walkthrough/i);
  });

  it("inserts again when the conflicting row was deleted in between", async () => {
    // Dismiss, retry and a cascading report delete all remove the row the fence
    // lives on. Refusing here reaches the client as `refused`, whose only
    // control re-sends the whole 500MB body.
    selectReturns = [[{ id: 3 }], []];
    insertReturns = [[], FRESH_JOB];

    const res = await post("key-a");

    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      job_id: CREATED_JOB_ID,
      status: "queued",
      duplicate: false,
    });
  });

  it("gives up after ONE more insert rather than spinning on the disk", async () => {
    selectReturns = [[{ id: 3 }], []];
    insertReturns = [[], []];

    const before = uploadsOnDisk().length;
    const res = await post("key-a");

    expect(res.status).toBe(500);
    expect(uploadsOnDisk().length).toBe(before);
  });

  it.each([
    ["empty", ""],
    ["whitespace", " k "],
    ["out of class", "k.k"],
    ["too long", "a".repeat(201)],
  ])("refuses a %s key and keeps nothing on the disk", async (_label, key) => {
    selectReturns = [[{ id: 3 }]];
    insertReturns = [FRESH_JOB];

    const before = uploadsOnDisk().length;
    const res = await post(key);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/remove the video and choose it again/i);
    // Nothing was queued, so the 500MB must not stay.
    expect(uploadsOnDisk().length).toBe(before);
    expect(insertedValues).toHaveLength(0);
  });

  it("refuses a REPEATED idempotency_key field", async () => {
    // multer turns a repeated multipart field into an array, so the handler's
    // string annotation is a lie a client can trigger at will.
    const before = uploadsOnDisk().length;
    const res = await request(app)
      .post("/generate")
      .attach("video", Buffer.from([0, 1, 2]), {
        filename: "walkthrough.mov",
        contentType: "video/quicktime",
      })
      .field("project_id", "3")
      .field("idempotency_key", "one")
      .field("idempotency_key", "two");

    expect(res.status).toBe(400);
    expect(uploadsOnDisk().length).toBe(before);
    expect(insertedValues).toHaveLength(0);
  });
});
