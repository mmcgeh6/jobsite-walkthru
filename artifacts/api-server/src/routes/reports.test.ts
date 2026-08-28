import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// The /generate handler awaits analyzeVideo first inside its try, so throwing
// here drives the route straight into its catch. The message is deliberately
// shaped like a leaked internal detail (a connection string with a secret) so
// the assertion below proves that detail never reaches the client.
const SECRET = "connection to db-internal-99 refused: password=hunter2";
vi.mock("../lib/gemini", () => ({
  analyzeVideo: vi.fn(async () => {
    throw new Error(SECRET);
  }),
}));

// reports.ts imports `db` at module load; @workspace/db opens a real pool and
// throws without DATABASE_URL. The failure under test happens before any db
// call, so a bare stub is all the route needs to import cleanly.
vi.mock("@workspace/db", () => ({
  db: {},
  reportsTable: {},
  findingsTable: {},
  usersTable: {},
  projectsTable: {},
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
  MAX_PERMANENT_SYNC_FAILURES: 5,
  SYNC_FAILURES_BEFORE_NOT_RECOVERING: 6,
}));

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  // reports.ts creates uploads/screenshots/pdfs under DATA_DIR at import time.
  // Point it at a throwaway tmp dir so importing the route never writes into
  // the repo working tree.
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reports-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  // pino-http attaches req.log in production; the route's catch logs through it,
  // so stub it the same way the errorHandler test does.
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    next();
  });
  app.use(router);
});

afterAll(() => {
  // Leave no scratch dir behind and restore the env exactly as we found it.
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

describe("POST /generate — 500 error contract", () => {
  it("returns a generic 500 and never leaks the underlying error message", async () => {
    // new_project_name rather than project_id: the project-id branch queries the
    // database up front to check the project exists, and the bare `db: {}` stub
    // above cannot serve that. This path reaches analyzeVideo, which is the
    // throw under test.
    const res = await request(app)
      .post("/generate")
      .field("new_project_name", "Austin Cafe")
      .attach("video", Buffer.from("not a real video"), {
        filename: "walk.mp4",
        contentType: "video/mp4",
      });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Failed to generate report" });
    // The point of the card: the thrown message (a db/connection detail) must
    // not cross the wire, matching every sibling route's fixed generic 500.
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("password");
    expect(body).not.toContain("db-internal-99");
    expect(body).not.toContain("hunter2");
  });
});
