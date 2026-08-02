import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import { MulterError } from "multer";
import type { Request, Response, NextFunction } from "express";
import { errorHandler } from "./error-handler";

// A hermetic app: one route that throws the error under test, with the real
// errorHandler underneath. Express 5 forwards a route's sync throw to the
// four-arg error middleware. pino-http attaches req.log in production, so we
// stub it the same way here — the handler logs through it.
function appThatThrows(thrown: unknown) {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: { error: () => void } }).log = {
      error: () => {},
    };
    next();
  });
  app.get("/boom", () => {
    throw thrown;
  });
  app.use(errorHandler);
  return app;
}

/**
 * A real express.json() in front of the handler, so body-parser produces its own
 * errors rather than a hand-made stand-in. That matters: the branch under test
 * matches on body-parser's `type` tag, which only a real one carries.
 */
function appWithJsonBody() {
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: { error: () => void } }).log = {
      error: () => {},
    };
    next();
  });
  app.use(express.json({ limit: "1kb" }));
  app.post("/echo", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return app;
}

describe("errorHandler, malformed request bodies", () => {
  // Added with the PATCH routes, which document a 400 for a body the server
  // cannot read. Without this branch every one of them landed on the generic
  // 500 below, telling a client the server broke when in fact their request
  // did.

  it("answers 400 for JSON that does not parse", async () => {
    const res = await request(appWithJsonBody())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send('{"summary":');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Malformed request body" });
  });

  it("answers 400 rather than 413 for a body over the limit", async () => {
    // A deliberate choice, pinned so it is not "corrected" by accident: every
    // body-parser failure means the same thing to a caller, 400 is documented
    // on every route in this API that takes a body, and the real 10MB limit is
    // unreachable from a UI whose longest field is capped at 5000 characters.
    const res = await request(appWithJsonBody())
      .post("/echo")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ summary: "x".repeat(4000) }));

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Malformed request body" });
  });

  it("still 500s an unrelated error that merely carries a 4xx status", async () => {
    // The reason the matcher reads `type` and not `err.status`. Plenty of
    // libraries attach a status to an error, and a "has a 4xx status" check
    // would quietly start swallowing those into a 400 as dependencies change.
    const res = await request(
      appThatThrows(
        Object.assign(new Error("upstream said no"), { status: 400 }),
      ),
    ).get("/boom");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
  });
});

describe("errorHandler", () => {
  it("maps a multer LIMIT_FILE_SIZE error to 400 with the friendly limit message", async () => {
    const res = await request(
      appThatThrows(new MulterError("LIMIT_FILE_SIZE")),
    ).get("/boom");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Video exceeds the 500MB upload limit" });
    // The bug being fixed is that these responses were HTML.
    expect(res.headers["content-type"]).toMatch(/application\/json/);
  });

  it("maps the fileFilter rejection to 400 with its own message", async () => {
    const res = await request(
      appThatThrows(new Error("Only video files are accepted")),
    ).get("/boom");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Only video files are accepted" });
  });

  it("maps an unexpected error to a generic 500 that does not leak the detail", async () => {
    const res = await request(
      appThatThrows(new Error("connection terminated unexpectedly")),
    ).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    // The whole point of the generic 500: the original message must not leak.
    expect(JSON.stringify(res.body)).not.toContain("connection terminated");
  });

  it("still logs, then delegates to Express, when headers were already sent", () => {
    // A stream (e.g. a PDF) failed mid-flight: we can't own the response, but the
    // error must not vanish. Drive the handler directly to observe both effects.
    const error = vi.fn();
    const next = vi.fn();
    const res = { headersSent: true } as unknown as Response;
    const req = { log: { error } } as unknown as Request;
    const err = new Error("stream broke mid-flight");

    errorHandler(err, req, res, next as NextFunction);

    expect(error).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(err);
  });
});
