import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// What this file protects: POST /reports/:id/proofread, card 86bb0vkb3.
//
// The guard itself is tested in lib/proofread.test.ts, where it is a pure
// function. What is only reachable HERE is the wiring: that the report is
// looked up rather than trusted from the path, that an unavailable model is a
// 503 and not a 500, that nothing is written, and that the response is parsed
// through the generated zod on the way out rather than sent raw.
//
// `../lib/proofread` is mocked rather than `@google/genai`, deliberately. This
// file is about the route's behaviour given an answer; substituting a different
// answer is the whole technique, and going through the real module would make
// every test here also a test of the guard.

import { MAX_EDITS_PER_FIELD, PROOFREAD_FIELDS } from "../lib/proofread";
import { MAX_CALLS, resetProofreadBudget } from "../lib/proofread-throttle";

const proofread = vi.hoisted(() => ({ proofreadText: vi.fn() }));

vi.mock("../lib/proofread", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/proofread")>();
  return { ...actual, proofreadText: proofread.proofreadText };
});

// Every db call this route makes, and nothing else. `selectRows` is what the
// report lookup finds.
let selectRows: unknown[] = [];
const writeCalls: string[] = [];

vi.mock("@workspace/db", async () => {
  // The two constants below come from the REAL schema rather than a copy.
  // `@workspace/db` itself throws without a database and opens a pool, which
  // is why this factory exists; its `./schema` subpath does neither, so the
  // values can be imported instead of retyped. A literal here cannot be
  // checked by anything: nothing typechecks a mock factory, and a stale copy
  // does not crash, it just makes every test in this file agree with itself
  // about a threshold the product no longer uses.
  const schema = await import("@workspace/db/schema");
  const table = (name: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", name],
      ...columns.map((c) => [c, { __col: `${name}.${c}` }]),
    ]) as Record<string, never>;

  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(selectRows),
    innerJoin: () => chain,
    leftJoin: () => chain,
    orderBy: () => chain,
  };

  return {
    db: {
      select: () => chain,
      // Present so that a route accidentally writing is a recorded failure
      // rather than a crash that could be mistaken for something else.
      update: () => {
        writeCalls.push("update");
        return {
          set: () => ({ where: () => ({ returning: async () => [] }) }),
        };
      },
      insert: () => {
        writeCalls.push("insert");
        return { values: () => ({ returning: async () => [] }) };
      },
      transaction: async () => {
        writeCalls.push("transaction");
        return [];
      },
    },
    reportsTable: table("reports", ["id", "revision", "updatedAt"]),
    findingsTable: table("findings", ["id", "reportId"]),
    usersTable: table("users", ["id"]),
    projectsTable: table("projects", ["id"]),
    reportDropboxSyncsTable: {},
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
    reportJobsTable: table("report_jobs", ["id"]),
  };
});

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn(), ai: {} }));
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
vi.mock("../lib/job-runner", () => ({ kickJobRunner: vi.fn() }));

const { default: reportsRouter } = await import("./reports");

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { user: unknown }).user = { id: 1, email: "pm@tme.test" };
  // pino-http supplies req.log in app.ts, and every route in reports.ts uses
  // it. Without a stand-in here the route throws on its own logging before it
  // can answer, and a 503 arrives as a 500 for a reason that has nothing to do
  // with the code under test.
  (req as unknown as { log: unknown }).log = {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
  };
  next();
});
app.use("/reports", reportsRouter);

const validEdit = {
  field: "title" as const,
  before: "teh",
  after: "the",
  offset: 0,
  context_before: "",
  context_after: " panel",
};

beforeEach(() => {
  proofread.proofreadText.mockReset();
  selectRows = [{ id: 7 }];
  writeCalls.length = 0;
  // Module state outlives a test file, so without this the second throttle test
  // inherits the first one's counter and 429s on its first request.
  resetProofreadBudget();
});

describe("POST /reports/:reportId/proofread", () => {
  it("returns the guarded edits", async () => {
    proofread.proofreadText.mockResolvedValue({
      edits: [validEdit],
      truncated: false,
    });

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh panel" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ edits: [validEdit], truncated: false });
  });

  it("writes nothing at all", async () => {
    proofread.proofreadText.mockResolvedValue({ edits: [], truncated: false });

    await request(app).post("/reports/7/proofread").send({ title: "fine" });

    // The operation carries no expected_revision precisely because it does not
    // write. If it ever starts writing, that decision has to be made again.
    expect(writeCalls).toEqual([]);
  });

  it("404s when the report does not exist", async () => {
    selectRows = [];
    proofread.proofreadText.mockResolvedValue({ edits: [], truncated: false });

    const res = await request(app)
      .post("/reports/999/proofread")
      .send({ title: "teh panel" });

    expect(res.status).toBe(404);
    // The lookup is the only reason this operation is addressed under a report,
    // so a route that skipped it would make the path parameter decorative.
    expect(proofread.proofreadText).not.toHaveBeenCalled();
  });

  it("400s on a non-numeric report id", async () => {
    const res = await request(app)
      .post("/reports/nope/proofread")
      .send({ title: "teh panel" });
    expect(res.status).toBe(400);
  });

  it("400s on an empty body rather than answering no suggestions", async () => {
    const res = await request(app).post("/reports/7/proofread").send({});
    expect(res.status).toBe(400);
    expect(proofread.proofreadText).not.toHaveBeenCalled();
  });

  it("400s when the body names only fields this operation does not know", async () => {
    // validateBody checks the PARSED body, so an unknown key is stripped and
    // the request is then empty. Without that it would be a cheerful 200 with
    // no suggestions, and the caller would never learn their key was wrong.
    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ summary: "teh panel" });
    expect(res.status).toBe(400);
  });

  it("answers 503, not 500, when the model is unavailable", async () => {
    proofread.proofreadText.mockRejectedValue(new Error("aborted"));

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh panel" });

    // A cellular-day timeout is an expected condition. Reporting it as a server
    // fault would bury real 500s in that noise, and the client has to be able
    // to tell "could not check" from "checked, nothing wrong".
    expect(res.status).toBe(503);
    expect(res.body.error).toBeTruthy();
  });

  it("does not leak the upstream failure to the caller", async () => {
    proofread.proofreadText.mockRejectedValue(
      new Error(
        "api key sk-live-xyz rejected by generativelanguage.googleapis",
      ),
    );

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh panel" });

    expect(JSON.stringify(res.body)).not.toContain("sk-live");
    expect(JSON.stringify(res.body)).not.toContain("googleapis");
  });

  it("refuses to send a response that breaks its own contract", async () => {
    // The generated zod caps `before` at 120. Removing the outgoing parse from
    // the route makes this test go RED, because the server would then happily
    // send something openapi.yaml says it never sends.
    //
    // 503, not 500, and that is the point of the test rather than a detail. The
    // first version let the parse throw outside the try/catch, so ONE
    // non-conforming edit answered 500 and took the other good corrections with
    // it, reported routine model behaviour as a server fault, and burned an
    // error-tracking event. The guard now drops over-long spans itself, so
    // reaching here means a real defect; it still is not the PM's problem, and
    // they still get the fail-open path.
    proofread.proofreadText.mockResolvedValue({
      edits: [{ ...validEdit, before: "x".repeat(121) }],
      truncated: false,
    });

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh panel" });

    expect(res.status).toBe(503);
    expect(res.body.edits).toBeUndefined();
  });

  it("throttles a caller who is burning the shared Gemini quota", async () => {
    // The endpoint shares an API key, a model and therefore a quota with report
    // generation, so an unbounded caller here stops the core product working.
    // Being allowed to write a finding is not the same authority as being
    // allowed to spend unbounded model calls, which is where the card's
    // "a hostile client is out of scope" reasoning does not reach.
    proofread.proofreadText.mockResolvedValue({ edits: [], truncated: false });

    let last = 200;
    for (let i = 0; i < MAX_CALLS + 1; i++) {
      const res = await request(app)
        .post("/reports/7/proofread")
        .send({ title: "fine" });
      last = res.status;
    }

    expect(last).toBe(429);
    // Counted before the model call, so a throttled request costs nothing.
    expect(proofread.proofreadText).toHaveBeenCalledTimes(MAX_CALLS);
  });

  it("counts a failed check against the budget too", async () => {
    // A call that ends in a Gemini timeout still cost a request to a metered
    // API. Counting only successes would give a caller whose calls always fail
    // an unlimited supply of them.
    proofread.proofreadText.mockRejectedValue(new Error("aborted"));

    for (let i = 0; i < MAX_CALLS; i++) {
      await request(app).post("/reports/7/proofread").send({ title: "fine" });
    }
    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "fine" });

    expect(res.status).toBe(429);
  });
  it("accepts the guard's worst case without tripping its own array cap", async () => {
    // EVERY field at the per-field cap, not two of them: the guard's real
    // ceiling is MAX_EDITS_PER_FIELD x PROOFREAD_FIELDS.length, and a fixture
    // below that ceiling leaves the schema free to be set too low. The earlier
    // version used 100 over two fields, and lowering the generated cap to 100
    // kept every test in this file green while a genuine full-capacity result
    // 500d in the outgoing parse: the exact bug the test was written for,
    // re-shipped.
    const edits = PROOFREAD_FIELDS.flatMap((field, f) =>
      Array.from({ length: MAX_EDITS_PER_FIELD }, (_, i) => ({
        ...validEdit,
        field,
        offset: f * 1000 + i * 4,
      })),
    );
    proofread.proofreadText.mockResolvedValue({ edits, truncated: true });

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh", description: "teh" });

    expect(res.status).toBe(200);
    expect(res.body.edits).toHaveLength(
      MAX_EDITS_PER_FIELD * PROOFREAD_FIELDS.length,
    );
  });
});
