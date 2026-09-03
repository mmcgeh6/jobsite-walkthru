import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import multer from "multer";
import {
  ClientAbortError,
  isClientFaultError,
  tagClientAbort,
  errorHandler,
} from "./error-handler";

/**
 * What this file protects: pressing Stop on an upload must not read like a
 * server incident.
 *
 * The screen gained a Stop control, so a request that ends early went from rare
 * to routine on the most used write path in the product. Untagged, every one is
 * logged at ERROR level as "Unhandled error" and handed to Sentry as a 500.
 *
 * THE REASON THIS DRIVES A REAL SOCKET. multer raises three different plain
 * `Error`s here depending on how the connection died, and a test that
 * constructs `new Error("Request aborted")` proves only that a string matches
 * itself. It would pass while the production path, where a body is cut short at
 * a proxy rather than at a socket, produced one of the other two and fell
 * straight through the guard.
 */

describe("isClientFaultError", () => {
  it("accepts a client abort", () => {
    expect(isClientFaultError(new ClientAbortError(new Error("x")))).toBe(true);
  });

  it("stays narrow: an ordinary error is still a server fault", () => {
    // Without this the predicate could be widened to `err instanceof Error`
    // and every test above would still pass while Sentry went silent.
    expect(isClientFaultError(new Error("Request aborted"))).toBe(false);
    expect(isClientFaultError(new Error("boom"))).toBe(false);
  });
});

describe("tagClientAbort", () => {
  const run = (req: { destroyed: boolean; readableEnded: boolean }) => {
    const next = vi.fn();
    tagClientAbort(
      new Error("Request aborted"),
      req as never,
      {} as never,
      next,
    );
    return next.mock.calls[0][0];
  };

  it("tags a failure on a request whose body never finished arriving", () => {
    expect(run({ destroyed: true, readableEnded: false })).toBeInstanceOf(
      ClientAbortError,
    );
  });

  it("leaves a failure on a COMPLETE request alone", () => {
    // The narrowing that stops this being a way for any client to make a class
    // of server error invisible by hanging up after the body arrived.
    expect(run({ destroyed: true, readableEnded: true })).not.toBeInstanceOf(
      ClientAbortError,
    );
  });

  it("leaves a failure on a live request alone", () => {
    expect(run({ destroyed: false, readableEnded: false })).not.toBeInstanceOf(
      ClientAbortError,
    );
  });

  it("keeps the original error as the cause", () => {
    const original = new Error("Request closed");
    const next = vi.fn();
    tagClientAbort(
      original,
      { destroyed: true, readableEnded: false } as never,
      {} as never,
      next,
    );
    expect((next.mock.calls[0][0] as ClientAbortError).cause).toBe(original);
  });
});

describe("a genuinely destroyed upload, through real multer", () => {
  let server: http.Server;
  let port: number;
  let uploadDir: string;
  const seen: { err: unknown; level: string }[] = [];

  beforeAll(async () => {
    uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "abort-gate-"));
    const app = express();
    const upload = multer({ dest: uploadDir });

    // BEFORE the route: errorHandler reads `req.log`, and a middleware
    // registered after the route never runs for a request the route errored on.
    app.use((req, _res, next) => {
      (req as unknown as { log: unknown }).log = {
        error: (o: { err: unknown }) =>
          seen.push({ err: o.err, level: "error" }),
        info: (o: { err: unknown }) => seen.push({ err: o.err, level: "info" }),
      };
      next();
    });

    app.post("/upload", upload.single("video"), (_req, res) => {
      res.status(202).json({ ok: true });
    });

    app.use(tagClientAbort);
    app.use(errorHandler);

    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  it("is classified as a client fault, logged as info, and leaves no file behind", async () => {
    seen.length = 0;
    const boundary = "----abortprobe";
    const head =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="video"; filename="w.mov"\r\n` +
      `Content-Type: video/quicktime\r\n\r\n`;

    await new Promise<void>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        // A content-length far larger than what will actually be sent, so the
        // server is still reading the body when the socket dies.
        socket.write(
          `POST /upload HTTP/1.1\r\nHost: localhost\r\n` +
            `Content-Type: multipart/form-data; boundary=${boundary}\r\n` +
            `Content-Length: 5000000\r\n\r\n`,
        );
        socket.write(head);
        socket.write(Buffer.alloc(64 * 1024, 1));
        setTimeout(() => {
          socket.destroy();
          setTimeout(resolve, 250);
        }, 60);
      });
      socket.on("error", () => resolve());
    });

    expect(seen.length).toBeGreaterThan(0);
    const record = seen[0];
    expect(record.err).toBeInstanceOf(ClientAbortError);
    expect(isClientFaultError(record.err)).toBe(true);
    expect(record.level).toBe("info");

    // multer unlinks what it had written; a cancelled upload must not leave the
    // 10GB disk carrying a partial video nothing will ever claim.
    expect(fs.readdirSync(uploadDir)).toEqual([]);
  });
});
