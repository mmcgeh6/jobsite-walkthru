import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import { errorHandler, isClientFaultError } from "./error-handler";

function fakeReqRes(headersSent = false) {
  const res = {
    headersSent,
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  const req = { log: { error: vi.fn() } };
  const next = vi.fn();
  return {
    req: req as unknown as Request,
    res: res as unknown as Response,
    resSpies: res,
    next: next as NextFunction,
  };
}

/** Pins the classification Sentry's shouldHandleError leans on (app.ts): a
 * client-fault error answered 400 must never be captured as a server
 * incident. If a 400 branch is added to errorHandler without updating the
 * predicate, uploads start burning quota again — these tests are the
 * tripwire. */

describe("isClientFaultError", () => {
  it("classifies every MulterError as client fault", () => {
    expect(
      isClientFaultError(new MulterError("LIMIT_FILE_SIZE", "video")),
    ).toBe(true);
    expect(isClientFaultError(new MulterError("LIMIT_UNEXPECTED_FILE"))).toBe(
      true,
    );
  });

  it("classifies the non-video rejection as client fault", () => {
    expect(isClientFaultError(new Error("Only video files are accepted"))).toBe(
      true,
    );
  });

  it("classifies body-parser errors as client fault", () => {
    const err = Object.assign(new Error("bad json"), {
      type: "entity.parse.failed",
    });
    expect(isClientFaultError(err)).toBe(true);
  });

  it("leaves real server errors capturable", () => {
    expect(isClientFaultError(new Error("db exploded"))).toBe(false);
    expect(isClientFaultError(null)).toBe(false);
    expect(isClientFaultError(undefined)).toBe(false);
  });
});

/** Response contract of the handler itself, at the seam this card wired
 * Sentry into: 400s for client faults, a fixed generic 500 for the rest,
 * and the headersSent hand-off untouched. (coderabbit) */
describe("errorHandler responses", () => {
  it("answers an oversized video with a 400, not a 500", () => {
    const { req, res, resSpies, next } = fakeReqRes();
    errorHandler(new MulterError("LIMIT_FILE_SIZE", "video"), req, res, next);
    expect(resSpies.status).toHaveBeenCalledWith(400);
    expect(resSpies.json).toHaveBeenCalledWith({
      error: "Video exceeds the 500MB upload limit",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("answers an unexpected error with the fixed generic 500", () => {
    const { req, res, resSpies, next } = fakeReqRes();
    errorHandler(
      new Error("db string with /paths/that/must/not/leak"),
      req,
      res,
      next,
    );
    expect(resSpies.status).toHaveBeenCalledWith(500);
    const body = resSpies.json.mock.calls[0][0];
    expect(JSON.stringify(body)).not.toContain("paths");
    expect(next).not.toHaveBeenCalled();
  });

  it("hands off to next() when headers were already sent", () => {
    const { req, res, resSpies, next } = fakeReqRes(true);
    const err = new Error("late failure");
    errorHandler(err, req, res, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(resSpies.status).not.toHaveBeenCalled();
  });
});
