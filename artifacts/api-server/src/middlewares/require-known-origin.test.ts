import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import type { RequestHandler } from "express";
import request from "supertest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  requireKnownOrigin,
  ALLOWED_ORIGINS,
  originFenceBootWarning,
} from "./require-known-origin";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const warnings: unknown[][] = [];

function fenced(middleware: RequestHandler = requireKnownOrigin) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, (...a: unknown[]) => void> }).log =
      {
        info: () => {},
        warn: (...a: unknown[]) => warnings.push(a),
        error: () => {},
      };
    next();
  });
  app.use(middleware);
  app.use(express.json());
  app.all("/probe", (_req, res) => {
    res.json({ reached: true });
  });
  return app;
}

beforeEach(() => {
  warnings.length = 0;
});

describe("requireKnownOrigin", () => {
  it("refuses a state-changing request from a foreign origin", async () => {
    const res = await request(fenced())
      .post("/probe")
      .set("Origin", "https://evil.tmeco.com");

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Request origin not allowed" });
  });

  it("lets each allowed origin through", async () => {
    for (const origin of ALLOWED_ORIGINS) {
      const res = await request(fenced()).post("/probe").set("Origin", origin);
      expect(res.status, origin).toBe(200);
      expect(res.body).toEqual({ reached: true });
    }
  });

  it("refuses the literal Origin: null a sandboxed iframe sends", async () => {
    // new URL("null") throws, so any implementation that parses Origin lands in
    // a catch. If that catch treats the header as absent, this is the bypass
    // that hands away the whole fence.
    const res = await request(fenced()).post("/probe").set("Origin", "null");

    expect(res.status).toBe(403);
  });

  it("refuses a foreign origin on every state-changing method", async () => {
    for (const method of ["post", "put", "patch", "delete"] as const) {
      const res = await request(fenced())
        [method]("/probe")
        .set("Origin", "https://evil.tmeco.com");
      expect(res.status, method).toBe(403);
    }
  });

  it("leaves every exempt method alone, so a PDF link and a preflight keep working", async () => {
    for (const method of ["get", "head", "options"] as const) {
      const res = await request(fenced())
        [method]("/probe")
        .set("Origin", "https://evil.tmeco.com");
      expect(res.status, method).toBe(200);
    }
  });

  it("falls back to Referer when Origin is absent", async () => {
    const allowed = await request(fenced())
      .post("/probe")
      .set("Referer", `${ALLOWED_ORIGINS[0]}/reports/12`);
    expect(allowed.status).toBe(200);

    const foreign = await request(fenced())
      .post("/probe")
      .set("Referer", "https://evil.tmeco.com/page");
    expect(foreign.status).toBe(403);
  });

  it("refuses a Referer on the right host but the wrong port", async () => {
    // The origin is scheme, host AND port. Comparing the hostname alone
    // would accept a page served from another service on the same name.
    const res = await request(fenced())
      .post("/probe")
      .set("Referer", "https://app.tmeco.com:8443/reports/12");

    expect(res.status).toBe(403);
  });

  it("treats a Referer it cannot parse as present and unknown", async () => {
    const res = await request(fenced())
      .post("/probe")
      .set("Referer", "not a url");

    expect(res.status).toBe(403);
  });

  it("refuses a foreign Origin even when the Referer is allowed", async () => {
    // Origin is the header a browser controls; a page can put anything in a
    // Referer-shaped string on a non-browser client, so the stricter of the
    // two has to win rather than either one satisfying the check.
    const res = await request(fenced())
      .post("/probe")
      .set("Origin", "https://evil.tmeco.com")
      .set("Referer", `${ALLOWED_ORIGINS[0]}/reports/12`);

    expect(res.status).toBe(403);
  });

  it("names the refused origin in one log line, truncated to 128 characters", async () => {
    const long = `https://${"a".repeat(400)}.example.com`;
    await request(fenced()).post("/probe").set("Origin", long);

    expect(warnings).toHaveLength(1);
    const logged = (warnings[0][0] as { origin: string }).origin;
    // The exact length, not a range: asserting only that some prefix survived
    // and some suffix did not leaves the limit free to be anything in between.
    expect(logged).toHaveLength(128);
    expect(logged.startsWith("https://aaaa")).toBe(true);
  });

  it("logs a short origin whole, so the truncation is conditional", async () => {
    await request(fenced())
      .post("/probe")
      .set("Origin", "https://evil.tmeco.com");

    expect((warnings[0][0] as { origin: string }).origin).toBe(
      "https://evil.tmeco.com",
    );
  });

  it("allows a request carrying neither header, and says so once", async () => {
    // A browser sends Origin on every state-changing request. Refusing here
    // would only ever refuse a non-browser client, and would refuse the whole
    // product if the hosting rewrite ever stopped forwarding the header.
    vi.resetModules();
    const fresh = (await import("./require-known-origin")).requireKnownOrigin;
    const app = fenced(fresh);

    const first = await request(app).post("/probe");
    const second = await request(app).post("/probe");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(warnings).toHaveLength(1);
  });

  it("is off in explicit local development, where the origin is a vite port", async () => {
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const res = await request(fenced())
        .post("/probe")
        .set("Origin", "http://localhost:5173");
      expect(res.status).toBe(200);
    } finally {
      process.env.NODE_ENV = prior;
    }
  });

  it("reads NODE_ENV per request, so the carve-out cannot be latched at import", async () => {
    const prior = process.env.NODE_ENV;
    let disarmed;
    try {
      process.env.NODE_ENV = "development";
      disarmed = await request(fenced())
        .post("/probe")
        .set("Origin", "https://evil.example");
    } finally {
      process.env.NODE_ENV = prior;
    }
    // The positive control. Without it a rejection in the first request leaks
    // NODE_ENV into every later test in this file, where it disarms the fence
    // and turns each 403 expectation green for the wrong reason.
    expect(disarmed.status).toBe(200);

    const res = await request(fenced())
      .post("/probe")
      .set("Origin", "https://evil.example");
    expect(res.status).toBe(403);
  });
});

describe("originFenceBootWarning", () => {
  const prior = process.env.NODE_ENV;
  const at = (value: string | undefined) => {
    if (value === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = value;
    try {
      return originFenceBootWarning();
    } finally {
      if (prior === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prior;
    }
  };

  it("warns when development has disarmed the fence", () => {
    expect(at("development")).toContain("disarmed");
  });

  it("warns when it is armed with NODE_ENV unset, which is the local trap", () => {
    // Running the API package directly leaves NODE_ENV unset, so the fence is
    // armed and every POST from the vite dev server answers a generic 403.
    expect(at(undefined)).toContain("armed");
  });

  it("says nothing on a deployed environment", () => {
    expect(at("production")).toBeNull();
  });
});

describe("the allowlist against the blueprint", () => {
  // The cost of a committed hostname is drift. render.yaml is where the hosts
  // the product answers on are declared, so the list is read back from it
  // rather than from a second copy of the same strings.
  //
  // Anchored regexes rather than a YAML parse: `yaml` is not a dependency of
  // this package and is not in the workspace catalog, and the two lines this
  // needs are structurally fixed.
  const blueprint = fs.readFileSync(path.join(ROOT, "render.yaml"), "utf8");

  const staticService = (() => {
    const start =
      /^ {2}- name: (\S+)\n {4}type: web\n {4}runtime: static$/m.exec(
        blueprint,
      );
    if (start === null) throw new Error("render.yaml has no static service");
    const rest = blueprint.slice(start.index + start[0].length);
    const end = /^ {2}- name: /m.exec(rest);
    return { name: start[1], block: end ? rest.slice(0, end.index) : rest };
  })();

  const hosts = (() => {
    const domains = /^ {4}domains:\n((?: {6}- \S+\n)+)/m.exec(
      staticService.block,
    );
    if (domains === null)
      throw new Error("the static site declares no domains");
    return domains[1]
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^ {6}- /, ""));
  })();

  it("lists every custom domain the static site is served on", () => {
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) {
      expect(ALLOWED_ORIGINS).toContain(`https://${host}`);
    }
  });

  it("lists the platform hostname the service keeps answering on", () => {
    expect(ALLOWED_ORIGINS).toContain(
      `https://${staticService.name}.onrender.com`,
    );
  });

  it("lists nothing else, so a retired host cannot stay trusted", () => {
    // Derived from the blueprint rather than written as a number, which would
    // be edited by the same person who was expected to forget.
    expect(ALLOWED_ORIGINS).toHaveLength(hosts.length + 1);
  });
});
