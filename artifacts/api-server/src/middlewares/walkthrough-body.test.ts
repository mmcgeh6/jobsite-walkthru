import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import {
  markWalkthroughBody,
  noteWalkthroughBodyAborted,
  reportWalkthroughBodyReceived,
} from "./walkthrough-body";

const receipt = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("../lib/observability", () => ({
  reportWalkthroughReceipt: receipt.report,
}));

function fakeRequest(headers: Record<string, string> = {}, userId?: number) {
  const req = Object.assign(new EventEmitter(), {
    headers,
    user:
      userId === undefined ? undefined : { id: userId, email: "", name: "" },
  });
  return req as unknown as Request & EventEmitter;
}
const res = {} as Response;

describe("markWalkthroughBody", () => {
  it("counts every body chunk that arrives after the mark", () => {
    const req = fakeRequest();
    const next = vi.fn();
    markWalkthroughBody(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    req.emit("data", Buffer.alloc(100));
    req.emit("data", "abc");
    expect(req.walkthroughBody).toMatchObject({ bytes: 103, reported: false });
  });
});

describe("reportWalkthroughBodyReceived", () => {
  it("reports the counted bytes against the declared length, once, and calls next", () => {
    receipt.report.mockReset();
    const req = fakeRequest({ "content-length": "500" }, 4);
    markWalkthroughBody(req, res, () => {});
    req.emit("data", Buffer.alloc(500));
    const next = vi.fn();
    reportWalkthroughBodyReceived(req, res, next);
    reportWalkthroughBodyReceived(req, res, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(receipt.report).toHaveBeenCalledTimes(1);
    expect(receipt.report.mock.calls[0][0]).toMatchObject({
      outcome: "received",
      userId: 4,
      bytesReceived: 500,
      bytesDeclared: 500,
    });
    expect(typeof receipt.report.mock.calls[0][0].elapsedMs).toBe("number");
  });

  it("does nothing on a request that was never marked", () => {
    receipt.report.mockReset();
    const next = vi.fn();
    reportWalkthroughBodyReceived(fakeRequest(), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(receipt.report).not.toHaveBeenCalled();
  });
});

describe("noteWalkthroughBodyAborted", () => {
  it("is null on an unmarked request and on a request already reported", () => {
    receipt.report.mockReset();
    expect(noteWalkthroughBodyAborted(fakeRequest())).toBeNull();
    const req = fakeRequest({ "content-length": "10" });
    markWalkthroughBody(req, res, () => {});
    reportWalkthroughBodyReceived(req, res, () => {});
    expect(noteWalkthroughBodyAborted(req)).toBeNull();
    expect(receipt.report).toHaveBeenCalledTimes(1);
  });

  it("reports the partial count and returns it for the log line", () => {
    receipt.report.mockReset();
    const req = fakeRequest({ "content-length": "1000" }, 2);
    markWalkthroughBody(req, res, () => {});
    req.emit("data", Buffer.alloc(250));
    expect(noteWalkthroughBodyAborted(req)).toEqual({
      bytesReceived: 250,
      bytesDeclared: 1000,
    });
    expect(receipt.report.mock.calls[0][0]).toMatchObject({
      outcome: "aborted",
      userId: 2,
      bytesReceived: 250,
      bytesDeclared: 1000,
    });
  });

  it("treats a missing or malformed Content-Length as undeclared", () => {
    receipt.report.mockReset();
    const req = fakeRequest({ "content-length": "12abc" });
    markWalkthroughBody(req, res, () => {});
    expect(noteWalkthroughBodyAborted(req)?.bytesDeclared).toBeNull();
    const bare = fakeRequest();
    markWalkthroughBody(bare, res, () => {});
    expect(noteWalkthroughBodyAborted(bare)?.bytesDeclared).toBeNull();
  });
});
