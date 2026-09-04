import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import {
  markWalkthroughBody,
  noteWalkthroughBodyAborted,
  reportWalkthroughBodyReceived,
} from "./walkthrough-body";

const receipt = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("../lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/observability")>()),
  reportWalkthroughReceipt: receipt.report,
}));

import { MULTIPART, fakeRequest } from "./walkthrough-body.fake-request";

const res = {} as Response;

beforeEach(() => {
  receipt.report.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("markWalkthroughBody", () => {
  it("accepts a quoted boundary and a bare one", () => {
    for (const type of [
      'multipart/form-data; boundary="abc def"',
      "multipart/form-data; boundary=----x; charset=utf-8",
    ]) {
      const req = fakeRequest({ "content-type": type });
      const next = vi.fn();
      markWalkthroughBody(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.walkthroughBody).toBeDefined();
    }
  });

  it("counts every body chunk that arrives after the mark, in bytes", () => {
    const req = fakeRequest();
    const next = vi.fn();
    markWalkthroughBody(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    req.emit("data", Buffer.alloc(100));
    req.emit("data", "é");
    expect(req.walkthroughBody).toMatchObject({ bytes: 102, reported: false });
  });

  it("answers 400 before multer for multipart that is not a form, or has no boundary", () => {
    // busboy throws on both, which used to reach the generic 500 with the
    // body unread until the total-request bound.
    for (const type of [
      "multipart/mixed; boundary=x",
      "multipart/form-data",
      "multipart/form-data; boundary=",
      "multipart/form-data; boundary=;",
    ]) {
      const req = fakeRequest({ "content-type": type });
      const status = vi.fn().mockReturnThis();
      const json = vi.fn();
      const next = vi.fn();
      markWalkthroughBody(req, { status, json } as unknown as Response, next);
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: "Only multipart/form-data uploads are accepted",
      });
      expect(next).not.toHaveBeenCalled();
      expect(req.walkthroughBody).toBeUndefined();
    }
  });

  it("leaves a request that is not multipart unmarked and unread", () => {
    // multer passes such a request straight through without reading it; a
    // listener here would be the only thing draining an uncapped body.
    const req = fakeRequest({ "content-type": "application/json" });
    const next = vi.fn();
    markWalkthroughBody(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.walkthroughBody).toBeUndefined();
    expect(req.listenerCount("data")).toBe(0);
  });
});

describe("reportWalkthroughBodyReceived", () => {
  it("reports the counted bytes against the declared length, once, logs them, and calls next", () => {
    const req = fakeRequest(
      { "content-type": MULTIPART, "content-length": "500" },
      4,
      { size: 480 },
    );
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
    expect(req.log.info).toHaveBeenCalledWith(
      { bytesReceived: 500, bytesDeclared: 500 },
      "Walkthrough body received",
    );
  });

  it("reports nothing when multer stored no file", () => {
    // A multipart body with no video part reaches here too and is answered
    // 400 by the handler; counting it would put an empty request in the
    // denominator and on the monitoring quota.
    const req = fakeRequest(
      { "content-type": MULTIPART, "content-length": "20" },
      4,
    );
    markWalkthroughBody(req, res, () => {});
    req.emit("data", Buffer.alloc(20));
    const next = vi.fn();
    reportWalkthroughBodyReceived(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(receipt.report).not.toHaveBeenCalled();
    expect(req.walkthroughBody?.reported).toBe(false);
  });

  it("does nothing on a request that was never marked", () => {
    const next = vi.fn();
    reportWalkthroughBodyReceived(fakeRequest({}, 1, { size: 1 }), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(receipt.report).not.toHaveBeenCalled();
  });

  it("measures the elapsed time from the mark on a monotonic clock", () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(10_000);
    const req = fakeRequest(
      { "content-type": MULTIPART, "content-length": "1" },
      1,
      {},
    );
    markWalkthroughBody(req, res, () => {});
    now.mockReturnValue(11_234.4);
    reportWalkthroughBodyReceived(req, res, () => {});
    expect(receipt.report.mock.calls[0][0].elapsedMs).toBe(1234);
  });
});

describe("noteWalkthroughBodyAborted", () => {
  it("is null on an unmarked request and on a request already reported", () => {
    expect(noteWalkthroughBodyAborted(fakeRequest({}))).toBeNull();
    const req = fakeRequest(
      { "content-type": MULTIPART, "content-length": "10" },
      1,
      {},
    );
    markWalkthroughBody(req, res, () => {});
    reportWalkthroughBodyReceived(req, res, () => {});
    expect(noteWalkthroughBodyAborted(req)).toBeNull();
    expect(receipt.report).toHaveBeenCalledTimes(1);
  });

  it("reports the partial count and elapsed time, and returns the counts for the log line", () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(500);
    const req = fakeRequest(
      { "content-type": MULTIPART, "content-length": "1000" },
      2,
    );
    markWalkthroughBody(req, res, () => {});
    req.emit("data", Buffer.alloc(250));
    now.mockReturnValue(12_500);
    expect(noteWalkthroughBodyAborted(req)).toEqual({
      bytesReceived: 250,
      bytesDeclared: 1000,
    });
    expect(receipt.report.mock.calls[0][0]).toMatchObject({
      outcome: "aborted",
      userId: 2,
      bytesReceived: 250,
      bytesDeclared: 1000,
      elapsedMs: 12_000,
    });
  });

  it("treats a missing or malformed Content-Length as undeclared", () => {
    const req = fakeRequest({
      "content-type": MULTIPART,
      "content-length": "12abc",
    });
    markWalkthroughBody(req, res, () => {});
    expect(noteWalkthroughBodyAborted(req)?.bytesDeclared).toBeNull();
    const bare = fakeRequest({ "content-type": MULTIPART });
    markWalkthroughBody(bare, res, () => {});
    expect(noteWalkthroughBodyAborted(bare)?.bytesDeclared).toBeNull();
  });
});
