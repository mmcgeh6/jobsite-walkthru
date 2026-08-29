import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";

// reports.ts (pulled in by routes/index) imports gemini at module load; stub it
// so importing the real router tree never reaches the SDK.
vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));

// /healthz ASKS THE DATABASE NOW, so the probe is stubbed rather than run.
//
// This is not tidiness. `vitest.config.ts` points DATABASE_URL at
// 127.0.0.1:5432, which is refused on a machine with nothing there and
// ANSWERED on a developer's machine running Postgres, so the real probe would
// make this file's result depend on what happens to be listening. The property
// under test here is still "reachable without a session"; `db-health.test.ts`
// is where the probe's own behaviour is driven, and the three outcomes are
// exercised through this route below.
const probe = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock("../lib/db-health", () => ({ probeDatabase: probe }));

// Mounted through the REAL router tree, at the REAL prefix, not by importing
// the health router on its own.
//
// That distinction is the test. Mounting healthRouter directly proves the
// handler exists and nothing about whether it is reachable: routes/index.ts is
// where requireAuth is applied, so moving health behind it would leave a
// direct-mount test green while /api/version started answering 401 in
// production. The property under test is "reachable without a session", and
// only the real mount can show that.
const { default: apiRouter } = await import("./index");
const app = express();
app.use("/api", apiRouter);

describe("GET /healthz", () => {
  it("answers ok without a session", async () => {
    probe.mockResolvedValue("ok");
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  /**
   * THE 503 IS THE WHOLE FEATURE. The host restarts an instance after 60
   * seconds of consecutive failures, and before this the route answered from a
   * literal and could not produce one, so a wedged instance stayed in service
   * until a person redeployed.
   */
  it("reports unhealthy when the database never answers, so the host restarts this instance", async () => {
    probe.mockResolvedValue("no-answer");
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(503);
  });

  /**
   * AND THE 200 ON A REFUSAL IS THE HALF THAT KEEPS IT SAFE. A database that
   * refuses refuses a fresh process too, so failing here would restart the only
   * instance this product has, every minute, for as long as the outage lasted,
   * fixing nothing and interrupting whatever report was running.
   *
   * Asserted as an inequality against the wedge as well as a literal, because
   * the defect is the two arms agreeing, not this arm's particular number.
   */
  it("does not report a refusal the way it reports a wedge", async () => {
    probe.mockResolvedValue("refused");
    const refused = await request(app).get("/api/healthz");
    probe.mockResolvedValue("no-answer");
    const wedged = await request(app).get("/api/healthz");
    expect(refused.status).toBe(200);
    expect(refused.status).not.toBe(wedged.status);
  });

  /**
   * Both unwell answers carry the same word, and that is deliberate rather
   * than incidental: this route takes no session, and the decision that it
   * publishes nothing about the deployment is already recorded against the
   * disk figures in `orphan-artifact-sweep-boot.ts`. The status code is the
   * only thing that differs, because the host is the only reader that acts on
   * the difference.
   */
  it("publishes one word and nothing about why, on either failure", async () => {
    for (const health of ["refused", "no-answer"]) {
      probe.mockResolvedValue(health);
      const res = await request(app).get("/api/healthz");
      expect(Object.keys(res.body)).toEqual(["status"]);
      expect(res.body.status).toBe("degraded");
      expect(JSON.stringify(res.body)).not.toContain(health);
    }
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

  // Scans for VALUES, not for variable names. The first version looked for the
  // strings DATABASE_URL and SENTRY_DSN, which no leak would ever contain: a
  // real leak puts `postgres://user:pass@host` in the body, not the name of the
  // variable it came from. Two reviewers reached that independently, one adding
  // that the assertion had no reachable input at all once the key set was
  // pinned.
  it("echoes no environment VALUE, not merely no variable name", async () => {
    const canary = "postgres://u:p@canary-host:5432/db";
    vi.stubEnv("DATABASE_URL", canary);
    vi.stubEnv("SENTRY_DSN", "https://canary@o1.ingest.sentry.io/2");
    const res = await request(app).get("/api/version");
    expect(JSON.stringify(res.body)).not.toContain("canary");
    expect(Object.keys(res.body).sort()).toEqual(["commit", "started_at"]);
    vi.unstubAllEnvs();
  });
});

// Over the wire, not through the module.
//
// Every assertion above passed with the route body replaced by a literal
// `{ commit: "unknown", started_at: new Date().toISOString() }` — buildInfo()
// deleted entirely. Two named claims were therefore unfalsifiable in CI: the
// 40-hex branch of the commit pattern was never reached, because the variable
// is unset there and the value is always "unknown"; and nothing at the route
// level covered the module's central property, that the start time resolves
// ONCE at import. A per-request clock, which the module comment explicitly
// calls wrong, passed.
describe("GET /api/version serves the shared, once-resolved stamp", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("reports a start time that does not move between requests", async () => {
    const first = await request(app).get("/api/version");
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await request(app).get("/api/version");
    expect(second.body.started_at).toBe(first.body.started_at);
  });

  it("serves the host's commit over the wire, reaching the 40-hex branch", async () => {
    const sha = "d".repeat(40);
    vi.resetModules();
    vi.stubEnv("RENDER_GIT_COMMIT", sha);
    const { default: freshRouter } = await import("./index");
    const freshApp = express();
    freshApp.use("/api", freshRouter);
    const res = await request(freshApp).get("/api/version");
    expect(res.body.commit).toBe(sha);
  });
});
