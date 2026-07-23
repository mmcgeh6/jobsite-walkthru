import { describe, it, expect } from "vitest";
import request from "supertest";
import app from "./app";

// app.ts exports the configured Express app without calling listen(), so it can
// be driven directly by supertest with no port binding. /api/healthz has no
// database dependency, which is what makes it safe to hit in CI. The env vars
// that app's transitive imports require at module load (DATABASE_URL,
// GEMINI_API_KEY) are set in vitest.config.ts; no connection is opened here.
describe("GET /api/healthz", () => {
  it("returns 200 with status ok", async () => {
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});
