import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { MulterError } from "multer";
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
});
