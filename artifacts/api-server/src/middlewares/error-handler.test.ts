import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import { MAX_WALKTHROUGH_LABEL } from "@workspace/video-upload";
import { MAX_PHOTO_BYTES } from "../lib/photo-normalizer";
import {
  ClientAbortError,
  errorHandler,
  isClientFaultError,
} from "./error-handler";
import { markWalkthroughBody } from "./walkthrough-body";
import { fakeRequest } from "./walkthrough-body.fake-request";

const receipt = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("../lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/observability")>()),
  reportWalkthroughReceipt: receipt.report,
}));

function fakeReqRes(headersSent = false) {
  const res = {
    headersSent,
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    end: vi.fn(),
  };
  const req = { log: { error: vi.fn(), info: vi.fn() } };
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

describe("errorHandler on a client abort", () => {
  it("ends the response and reports nothing on a request that was never a walkthrough", () => {
    // The fake carries no socket, no headers and no marker: the shape the
    // handler meets for an abort on any other route. Throwing here would turn
    // every cancelled request into an unhandled error inside the error
    // handler, which is the one failure that pages at 2am.
    receipt.report.mockReset();
    const { req, res, resSpies, next } = fakeReqRes();
    errorHandler(
      new ClientAbortError(new Error("Request aborted")),
      req,
      res,
      next,
    );
    expect(resSpies.end).toHaveBeenCalledTimes(1);
    expect(resSpies.status).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(receipt.report).not.toHaveBeenCalled();
    expect(
      (req as unknown as { log: { info: ReturnType<typeof vi.fn> } }).log.info,
    ).toHaveBeenCalledTimes(1);
  });

  it("reports an aborted walkthrough body once, with the counts on the log line", () => {
    receipt.report.mockReset();
    const { res, next } = fakeReqRes();
    const marked = fakeRequest(
      {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": "1000",
      },
      9,
    );
    markWalkthroughBody(marked, res, () => {});
    marked.emit("data", Buffer.alloc(300));
    errorHandler(
      new ClientAbortError(new Error("Request closed")),
      marked,
      res,
      next,
    );
    errorHandler(
      new ClientAbortError(new Error("Request closed")),
      marked,
      res,
      next,
    );
    expect(receipt.report).toHaveBeenCalledTimes(1);
    expect(receipt.report.mock.calls[0][0]).toMatchObject({
      outcome: "aborted",
      userId: 9,
      bytesReceived: 300,
      bytesDeclared: 1000,
    });
    expect(marked.log.info.mock.calls[0][0]).toMatchObject({
      bytesReceived: 300,
      bytesDeclared: 1000,
    });
  });

  it("does not count a body the server had already refused", () => {
    // multer drains a refused body before it errors; a client that hangs up
    // during the drain is re-typed as an abort with the refusal as its cause.
    receipt.report.mockReset();
    const { res, next } = fakeReqRes();
    const marked = fakeRequest(
      {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": "1000",
      },
      9,
    );
    markWalkthroughBody(marked, res, () => {});
    marked.emit("data", Buffer.alloc(900));
    errorHandler(
      new ClientAbortError(new MulterError("LIMIT_FILE_SIZE", "video")),
      marked,
      res,
      next,
    );
    expect(receipt.report).not.toHaveBeenCalled();
    expect(marked.log.info).toHaveBeenCalledTimes(1);
  });

  it("does not count a body the server failed to store", () => {
    // A full disk mid-write is a system error with a code; the client
    // hanging up during the drain that follows is not a dropped link.
    receipt.report.mockReset();
    const { res, next } = fakeReqRes();
    const marked = fakeRequest(
      {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": "1000",
      },
      9,
    );
    markWalkthroughBody(marked, res, () => {});
    marked.emit("data", Buffer.alloc(500));
    const enospc = Object.assign(new Error("ENOSPC: no space left on device"), {
      code: "ENOSPC",
    });
    errorHandler(new ClientAbortError(enospc), marked, res, next);
    expect(receipt.report).not.toHaveBeenCalled();
  });

  it("counts a body whose socket was reset, which also carries a code", () => {
    // A link drop can surface as a socket error rather than a bare
    // "Request aborted"; excluding every coded error would undercount the
    // one thing the count exists for.
    receipt.report.mockReset();
    const { res, next } = fakeReqRes();
    const marked = fakeRequest(
      {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": "1000",
      },
      9,
    );
    markWalkthroughBody(marked, res, () => {});
    marked.emit("data", Buffer.alloc(500));
    const reset = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    });
    errorHandler(new ClientAbortError(reset), marked, res, next);
    expect(receipt.report).toHaveBeenCalledTimes(1);
    expect(receipt.report.mock.calls[0][0]).toMatchObject({
      outcome: "aborted",
      bytesReceived: 500,
    });
  });
});
