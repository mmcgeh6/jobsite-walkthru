import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express from "express";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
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
import {
  markWalkthroughBody,
  reportWalkthroughBodyReceived,
} from "./walkthrough-body";

const receipt = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("../lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/observability")>()),
  reportWalkthroughReceipt: receipt.report,
}));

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

const HAS_PROC_FD = fs.existsSync("/proc/self/fd");
if (!HAS_PROC_FD) {
  console.warn(
    "client-abort.test.ts: /proc/self/fd is absent, the descriptor-leak case is skipped here and runs in CI",
  );
}

describe("a genuinely destroyed upload, through real multer", () => {
  let server: http.Server;
  let port: number;
  let uploadDir: string;
  const seen: { err: unknown; level: string; probe?: string }[] = [];

  beforeAll(async () => {
    uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "abort-gate-"));
    const app = express();
    const upload = multer({ dest: uploadDir });

    // BEFORE the route: errorHandler reads `req.log`, and a middleware
    // registered after the route never runs for a request the route errored on.
    app.use((req, _res, next) => {
      const probe = req.get("x-probe");
      (req as unknown as { log: unknown }).log = {
        error: (o: { err: unknown }) =>
          seen.push({ err: o.err, level: "error", probe }),
        info: (o: { err: unknown }) =>
          seen.push({ err: o.err, level: "info", probe }),
      };
      next();
    });

    app.post(
      "/upload",
      markWalkthroughBody,
      upload.single("video"),
      reportWalkthroughBodyReceived,
      (_req, res) => {
        res.status(202).json({ ok: true });
      },
    );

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

  afterEach(() => {
    // A completed upload is stored, as it should be; the leftover check in
    // the aborted case must not inherit it from a case that failed earlier.
    for (const f of fs.readdirSync(uploadDir)) {
      fs.unlinkSync(path.join(uploadDir, f));
    }
  });

  const boundary = "----abortprobe";
  const partHead =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="video"; filename="w.mov"\r\n` +
    `Content-Type: video/quicktime\r\n\r\n`;
  const requestHead = (contentLength: number) =>
    `POST /upload HTTP/1.1\r\nHost: localhost\r\n` +
    `Content-Type: multipart/form-data; boundary=${boundary}\r\n` +
    `Content-Length: ${contentLength}\r\n\r\n`;
  /** A complete, well-formed body of one small video part. */
  const completeBody = () =>
    Buffer.concat([
      Buffer.from(partHead),
      Buffer.alloc(2048, 7),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

  it("counts exactly the body bytes the API consumed before the socket died", async () => {
    // The instrument the resumable-upload decision reads. Bytes are counted
    // on the request, not the socket, so this must equal what was written
    // AFTER the request head and nothing else.
    receipt.report.mockReset();
    const sent = Buffer.concat([
      Buffer.from(partHead),
      Buffer.alloc(64 * 1024, 1),
    ]);
    await new Promise<void>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(requestHead(5_000_000));
        socket.write(sent);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 60);
      });
      socket.on("error", () => resolve());
    });
    await vi.waitFor(() => expect(receipt.report).toHaveBeenCalledTimes(1));
    const reported = receipt.report.mock.calls[0][0];
    expect(reported).toMatchObject({
      outcome: "aborted",
      bytesReceived: sent.length,
      bytesDeclared: 5_000_000,
    });
    expect(typeof reported.elapsedMs).toBe("number");
  });

  it("attributes the count to the request it belongs to on a reused connection", async () => {
    // The host's proxy carries many requests over one upstream connection.
    // A socket-level count would hand the second request the first one's
    // bytes; the per-request count must not.
    receipt.report.mockReset();
    const first = completeBody();
    const secondPartial = Buffer.concat([
      Buffer.from(partHead),
      Buffer.alloc(4096, 2),
    ]);
    await new Promise<void>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(requestHead(first.length));
        socket.write(first);
        socket.once("data", () => {
          // The 202 for the first request has arrived; the connection is
          // still open. Start the second and kill it part way.
          socket.write(requestHead(9_000_000));
          socket.write(secondPartial);
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 60);
        });
      });
      socket.on("error", () => resolve());
    });
    await vi.waitFor(() => expect(receipt.report).toHaveBeenCalledTimes(2));
    expect(receipt.report.mock.calls[0][0]).toMatchObject({
      outcome: "received",
      bytesReceived: first.length,
      bytesDeclared: first.length,
    });
    expect(receipt.report.mock.calls[1][0]).toMatchObject({
      outcome: "aborted",
      bytesReceived: secondPartial.length,
      bytesDeclared: 9_000_000,
    });
  });

  it("is classified as a client fault, logged as info, and leaves no file behind", async () => {
    seen.length = 0;

    await new Promise<void>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        // A content-length far larger than what will actually be sent, so the
        // server is still reading the body when the socket dies.
        socket.write(requestHead(5_000_000));
        socket.write(partHead);
        socket.write(Buffer.alloc(64 * 1024, 1));
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 60);
      });
      socket.on("error", () => resolve());
    });

    // Waited for rather than slept on: multer reports the abort only once the
    // partial file's write stream has closed.
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0), {
      timeout: 5000,
    });
    const record = seen[0];
    expect(record.err).toBeInstanceOf(ClientAbortError);
    expect(isClientFaultError(record.err)).toBe(true);
    expect(record.level).toBe("info");

    // multer unlinks what it had written; a cancelled upload must not leave the
    // 10GB disk carrying a partial video nothing will ever claim.
    expect(fs.readdirSync(uploadDir)).toEqual([]);
  });

  /**
   * GHSA-qfvm-cv95-jqjf. multer 2.2.0 unlinked an interrupted upload's partial
   * file but never closed the stream writing it, so every Stop left a
   * descriptor holding that file's disk space until the API restarted. The
   * directory reads empty either way; only the process's descriptor table
   * tells the two apart. Linux only, and CI is Linux.
   */
  it.skipIf(!HAS_PROC_FD && !process.env.CI)(
    "releases the descriptor of every interrupted upload",
    async () => {
      const dir = fs.realpathSync(uploadDir);
      const heldDeleted = () =>
        fs.readdirSync("/proc/self/fd").filter((fd) => {
          try {
            const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
            return target.startsWith(dir) && target.endsWith("(deleted)");
          } catch {
            return false;
          }
        }).length;
      const baseline = heldDeleted();

      for (let i = 0; i < 5; i += 1) {
        const socket = net.connect(port, "127.0.0.1");
        socket.on("error", () => {});
        await new Promise<void>((r) => socket.once("connect", () => r()));
        socket.write(requestHead(5_000_000));
        socket.write(partHead);
        socket.write(Buffer.alloc(64 * 1024, 1));
        // An abort that lands before multer has opened the file cannot leak
        // anything, and would read green; wait for bytes on disk first.
        await vi.waitFor(
          () =>
            expect(
              fs
                .readdirSync(uploadDir)
                .some((f) => fs.statSync(path.join(uploadDir, f)).size > 0),
            ).toBe(true),
          { timeout: 5000 },
        );
        socket.destroy();
        await vi.waitFor(() => expect(fs.readdirSync(uploadDir)).toEqual([]), {
          timeout: 5000,
        });
      }

      await vi.waitFor(() => expect(heldDeleted()).toBe(baseline), {
        timeout: 5000,
      });
      expect(fs.readdirSync(uploadDir)).toEqual([]);
    },
  );

  /**
   * GHSA-3pph-fpjx-jg34. The disk engine names a file with an async
   * randomBytes, and before multer 2.4 an abort landing in that gap cleaned up
   * only files that already had a path, so the file was written in full
   * afterwards with nothing left to remove it. Holding randomBytes open is what
   * makes the gap wide enough to hit on every run.
   */
  it("removes a file whose name was still being chosen when the upload was interrupted", async () => {
    const realRandomBytes = crypto.randomBytes;
    const held: (() => void)[] = [];
    const naming = vi.spyOn(crypto, "randomBytes").mockImplementation(((
      size: number,
      cb?: unknown,
    ) => {
      if (typeof cb !== "function") return realRandomBytes(size);
      held.push(() =>
        realRandomBytes(size, cb as Parameters<typeof realRandomBytes>[1]),
      );
      return undefined;
    }) as typeof crypto.randomBytes);
    const realCreateWriteStream = fs.createWriteStream;
    const written: fs.WriteStream[] = [];
    const writes = vi.spyOn(fs, "createWriteStream").mockImplementation(((
      ...args: Parameters<typeof fs.createWriteStream>
    ) => {
      const stream = realCreateWriteStream(...args);
      written.push(stream);
      return stream;
    }) as typeof fs.createWriteStream);
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});

    try {
      await new Promise<void>((r) => socket.once("connect", () => r()));
      // The video part is complete, so its stream is ended rather than
      // destroyed; the request is not, so the abort still has work to clean.
      socket.write(
        requestHead(5_000_000).replace(
          "\r\n\r\n",
          "\r\nX-Probe: naming\r\n\r\n",
        ),
      );
      socket.write(
        Buffer.concat([
          Buffer.from(partHead),
          Buffer.alloc(2048, 7),
          Buffer.from(
            `\r\n--${boundary}\r\n` +
              `Content-Disposition: form-data; name="note"\r\n\r\n`,
          ),
        ]),
      );
      await vi.waitFor(() => expect(held.length).toBe(1), { timeout: 5000 });
      socket.destroy();
      await vi.waitFor(
        () => expect(seen.some((r) => r.probe === "naming")).toBe(true),
        { timeout: 5000 },
      );
      // The abort has finished its cleanup and no file has a path yet: the
      // window the advisory describes.
      expect(written).toHaveLength(0);

      held.shift()!();
      await vi.waitFor(() => expect(written).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(() => expect(written[0].closed).toBe(true), {
        timeout: 5000,
      });
      await vi.waitFor(() => expect(fs.readdirSync(uploadDir)).toEqual([]), {
        timeout: 2000,
      });
    } finally {
      socket.destroy();
      while (held.length > 0) held.shift()!();
      naming.mockRestore();
      writes.mockRestore();
    }
  });
});
