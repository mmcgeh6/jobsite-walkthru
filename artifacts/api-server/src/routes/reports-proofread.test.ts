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

const proofread = vi.hoisted(() => ({ proofreadText: vi.fn() }));

vi.mock("../lib/proofread", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/proofread")>();
  return { ...actual, proofreadText: proofread.proofreadText };
});

// Every db call this route makes, and nothing else. `selectRows` is what the
// report lookup finds.
let selectRows: unknown[] = [];
const writeCalls: string[] = [];

vi.mock("@workspace/db", () => {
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
    reportJobsTable: table("report_jobs", ["id"]),
  };
});

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn(), ai: {} }));
vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(),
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
    // The generated zod caps `before` at 120. This proves the outgoing parse is
    // LIVE: delete the .parse() in the route and this test goes green while the
    // server happily sends something openapi.yaml says it never sends.
    proofread.proofreadText.mockResolvedValue({
      edits: [{ ...validEdit, before: "x".repeat(121) }],
      truncated: false,
    });

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh panel" });

    expect(res.status).toBe(500);
    expect(res.body.edits).toBeUndefined();
  });
  it("accepts a full per-field result without tripping its own array cap", async () => {
    // The guard caps at 50 PER FIELD, so four fields can legitimately produce
    // 200 edits. A response schema capped at 50 made this exact shape throw in
    // the outgoing parse and answer 500, while the per-field-cap unit test
    // stayed green because it calls guardEdits directly and never comes here.
    const many = (field: "title" | "description", n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...validEdit,
        field,
        offset: i * 4,
      }));
    proofread.proofreadText.mockResolvedValue({
      edits: [...many("description", 50), ...many("title", 50)],
      truncated: true,
    });

    const res = await request(app)
      .post("/reports/7/proofread")
      .send({ title: "teh", description: "teh" });

    expect(res.status).toBe(200);
    expect(res.body.edits).toHaveLength(100);
  });
});
