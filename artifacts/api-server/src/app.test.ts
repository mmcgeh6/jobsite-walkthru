import { describe, it, expect, vi } from "vitest";
import { RESTART_GRACE_MS } from "./lib/db-health";
import request from "supertest";

// app.ts exports the configured Express app without calling listen(), so it can
// be driven directly by supertest with no port binding. The env vars that app's
// transitive imports require at module load (DATABASE_URL, GEMINI_API_KEY) are
// set in vitest.config.ts.
//
// /api/healthz USED TO HAVE NO DATABASE DEPENDENCY, and that sentence stood
// here as the reason it was safe to hit in CI. It now asks the pool whether
// this instance can serve, which is the point of it, so the probe is stubbed
// and no connection is opened. Left unstubbed this would resolve against
// whatever is listening on 127.0.0.1:5432, which is nothing in CI and Postgres
// on some developers' machines: a different answer per machine, for a test
// about whether the app wires the route up at all.
const probe = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock("./lib/db-health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/db-health")>()),
  probeDatabase: probe,
}));

const { default: app } = await import("./app");

describe("GET /api/healthz", () => {
  it("returns 200 with status ok", async () => {
    probe.mockResolvedValue("ok");
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  // Through app.ts rather than through the router tree, so the status code the
  // host actually receives is asserted past every layer of middleware between
  // the handler and the socket. A route-level test cannot see an error handler
  // or a wrapper rewriting it.
  it("returns 503 through the whole app when this instance is wedged", async () => {
    probe.mockResolvedValue("wedged");
    // Past the grace, so the restart guard is not the thing answering here.
    vi.spyOn(process, "uptime").mockReturnValue((RESTART_GRACE_MS / 1000) * 2);
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "degraded" });
    vi.restoreAllMocks();
  });
});

describe("the origin fence, where app.ts mounts it", () => {
  // Behavioural rather than a source scan: each of these bodies is one the
  // body parsers themselves refuse, so the status code says which middleware
  // answered. A fence mounted after them never sees the request at all.
  const FOREIGN = "https://evil.tmeco.com";

  it("answers a foreign origin before express.json() reads the body", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Origin", FOREIGN)
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(403);
  });

  it("answers a foreign origin before express.urlencoded() reads the body", async () => {
    // Over body-parser's 1000 parameter ceiling, which is a 413 from the
    // parser. Proving the ordering against json alone would leave the second
    // parser unmeasured.
    const tooManyParams = Array.from(
      { length: 1001 },
      (_v, i) => `k${i}=v`,
    ).join("&");

    const res = await request(app)
      .post("/api/auth/login")
      .set("Origin", FOREIGN)
      .set("Content-Type", "application/x-www-form-urlencoded")
      .send(tooManyParams);

    expect(res.status).toBe(403);
  });

  it("still parses a body normally for an allowed origin", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Origin", "https://app.tmeco.com")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(400);
  });
});
