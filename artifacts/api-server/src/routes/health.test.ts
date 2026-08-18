import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";

// reports.ts (pulled in by routes/index) imports gemini at module load; stub it
// so importing the real router tree never reaches the SDK.
vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));

// Mounted through the REAL router tree, at the REAL prefix, not by importing
// the health router on its own.
//
// That distinction is the test. Mounting healthRouter directly proves the
// handler exists and nothing about whether it is reachable: routes/index.ts is
// where requireAuth is applied, so moving health behind it would leave a
// direct-mount test green while /api/version started answering 401 in
// production. The property under test is "reachable without a session", and
// only the real mount can show that. (review: codex)
const { default: apiRouter } = await import("./index");
const app = express();
app.use("/api", apiRouter);

describe("GET /healthz", () => {
  it("answers ok without a session", async () => {
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("GET /version", () => {
  it("answers without a session, which is the point of it", async () => {
    const res = await request(app).get("/api/version");
    expect(res.status).toBe(200);
  });

  // The three deliberate omissions, enforced rather than described: no version
  // field, no release tag, nothing about the environment. This is the test that
  // fails when somebody helpfully adds one.
  it("carries exactly the commit and the process start time", async () => {
    const res = await request(app).get("/api/version");
    expect(Object.keys(res.body).sort()).toEqual(["commit", "started_at"]);
  });

  it("reports a full SHA or the honest unknown, never a partial value", async () => {
    const res = await request(app).get("/api/version");
    expect(res.body.commit).toMatch(/^([0-9a-f]{40}|unknown)$/);
  });

  // A report behind requireAuth, asked for without a session, to prove this
  // harness can still tell an authenticated route from a public one. Without
  // it, every assertion above would pass just as happily against a router tree
  // with no auth wired in at all.
  it("still refuses a route that is behind the session gate", async () => {
    const res = await request(app).get("/api/reports");
    expect(res.status).toBe(401);
  });

  // A build stamp served from a cache is a wrong build stamp, and the moment
  // anybody asks this question is the moment a stale answer costs most.
  it("forbids caching", async () => {
    const res = await request(app).get("/api/version");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("says nothing about the environment it is running in", async () => {
    const res = await request(app).get("/api/version");
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(
      /DATABASE_URL|SENTRY_DSN|DROPBOX|GEMINI|password|secret/i,
    );
  });
});
