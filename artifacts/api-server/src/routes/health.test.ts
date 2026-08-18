import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import healthRouter from "./health";

// Mounted the way routes/index.ts mounts it: bare, with no requireAuth in
// front. That is the property under test for /version as much as the body is,
// so the harness must not quietly add a session the real mount does not have.
const app = express();
app.use(healthRouter);

describe("GET /healthz", () => {
  it("answers ok without a session", async () => {
    const res = await request(app).get("/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("GET /version", () => {
  it("answers without a session, which is the point of it", async () => {
    const res = await request(app).get("/version");
    expect(res.status).toBe(200);
  });

  // The three deliberate omissions, enforced rather than described: no version
  // field, no release tag, nothing about the environment. This is the test that
  // fails when somebody helpfully adds one.
  it("carries exactly the commit and the process start time", async () => {
    const res = await request(app).get("/version");
    expect(Object.keys(res.body).sort()).toEqual(["commit", "started_at"]);
  });

  it("reports a commit that is either a hex SHA or the honest unknown", async () => {
    const res = await request(app).get("/version");
    expect(res.body.commit).toMatch(/^([0-9a-f]{7,40}|unknown)$/);
  });

  // A build stamp served from a cache is a wrong build stamp, and the moment
  // anybody asks this question is the moment a stale answer costs most.
  it("forbids caching", async () => {
    const res = await request(app).get("/version");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("says nothing about the environment it is running in", async () => {
    const res = await request(app).get("/version");
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(
      /DATABASE_URL|SENTRY_DSN|DROPBOX|GEMINI|password|secret/i,
    );
  });
});
