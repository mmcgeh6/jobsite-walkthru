import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import { MAX_WALKTHROUGH_LABEL } from "@workspace/video-upload";
import { MAX_PHOTO_BYTES } from "../lib/photo-normalizer";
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
 * and the headersSent hand-off untouched. */
describe("errorHandler responses", () => {
  it("answers an oversized video with a 400, not a 500", () => {
    // Derived rather than the literal "500MB", and that is the point of the
    // change this pins: the ceiling is one constant, and the message a PM
    // reads at refusal time has to move with it. Pinning the literal here
    // would fail the day the ceiling is retuned, which is the day the message
    // is finally correct. What the derivation cannot check is the label's own
    // spelling, so `video-upload.test.ts` bounds that separately.
    const { req, res, resSpies, next } = fakeReqRes();
    errorHandler(new MulterError("LIMIT_FILE_SIZE", "video"), req, res, next);
    expect(resSpies.status).toHaveBeenCalledWith(400);
    expect(resSpies.json).toHaveBeenCalledWith({
      error: `Video exceeds the ${MAX_WALKTHROUGH_LABEL} upload limit`,
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("answers an oversized photo with the photo's own limit", () => {
    // The other arm of the same ternary, and until now nothing drove it. The
    // branch is on the multipart field name, so both arms have to be exercised
    // or half of it can be mangled in silence: before that branch existed, a
    // PM whose photo was refused was told the video limit, which was wrong
    // about the file, wrong about the number and unactionable.
    const { req, res, resSpies, next } = fakeReqRes();
    errorHandler(new MulterError("LIMIT_FILE_SIZE", "photo"), req, res, next);
    expect(resSpies.status).toHaveBeenCalledWith(400);
    expect(resSpies.json).toHaveBeenCalledWith({
      error: `Photo exceeds the ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))}MB upload limit`,
    });
    // Names the photo, not the walkthrough. Derived expectations on both arms
    // would otherwise be satisfied by a branch that always took one of them.
    expect(resSpies.json).toHaveBeenCalledWith({
      error: expect.stringMatching(/^Photo /),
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
