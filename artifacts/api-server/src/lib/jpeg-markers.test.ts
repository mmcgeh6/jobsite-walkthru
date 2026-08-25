import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { execFileSync } from "child_process";
import { beginsAndEndsLikeJpeg } from "./jpeg-markers";
import { sniffPhotoFormat } from "./photo-normalizer";

/**
 * The predicate the renderer runs before it hands a screenshot to pdfkit.
 *
 * Two properties are load-bearing and neither is obvious from reading it:
 * it must never throw, because it runs outside the try that has always wrapped
 * the draw, and it must refuse a truncation while accepting a whole file that
 * carries trailing bytes. Every test below exists for one of those two.
 */

let tmpDir: string;
let whole: Buffer;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jpeg-markers-"));
  whole = await sharp({
    create: {
      width: 120,
      height: 80,
      channels: 3,
      background: { r: 12, g: 90, b: 200 },
    },
  })
    .jpeg()
    .toBuffer();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(name: string, bytes: Buffer): string {
  const at = path.join(tmpDir, name);
  fs.writeFileSync(at, bytes);
  return at;
}

describe("beginsAndEndsLikeJpeg", () => {
  it("accepts a whole JPEG", () => {
    expect(beginsAndEndsLikeJpeg(write("whole.jpg", whole))).toBe(true);
  });

  /**
   * The population this was written for. A screenshot whose write was
   * interrupted keeps enough header to be measured, so pdfkit opens it, reports
   * its declared size and draws it. Cut at four points rather than one, because
   * a single cut can land anywhere and a check that only happens to work at 50
   * per cent is not a check.
   */
  it.each([20, 40, 60, 90])("refuses a JPEG cut at %i per cent", (pct) => {
    const cut = whole.subarray(0, Math.floor((whole.length * pct) / 100));
    expect(beginsAndEndsLikeJpeg(write(`cut-${pct}.jpg`, cut))).toBe(false);
  });

  /**
   * The assertion that fails if anyone restores an exact-tail comparison.
   *
   * Demanding the marker sit at the very end refuses a whole picture that
   * carries padding, and a refusal costs a general contractor the photograph.
   * Byte stuffing is what makes the window safe: `FF` is written as `FF 00`
   * inside entropy-coded data, so `FF D9` cannot occur inside a scan.
   */
  it("accepts a whole JPEG carrying bytes after its terminal marker", () => {
    const padded = Buffer.concat([whole, Buffer.alloc(6)]);
    expect(beginsAndEndsLikeJpeg(write("padded.jpg", padded))).toBe(true);
  });

  it("refuses padding that pushes the marker out of the window", () => {
    const farPadded = Buffer.concat([whole, Buffer.alloc(64)]);
    expect(beginsAndEndsLikeJpeg(write("far-padded.jpg", farPadded))).toBe(
      false,
    );
  });

  /**
   * Not a JPEG at all.
   *
   * The head test is not redundant with pdfkit choosing its decoder by magic
   * bytes. A PNG whose IDAT payload is corrupt while its chunk framing is
   * intact is decoded by png-js, which rethrows the zlib failure from a
   * callback where no `try` in this process can see it, and that is a process
   * exit rather than a failed render. Requiring a JPEG head is what keeps that
   * unreachable rather than assuming nothing writes a PNG.
   */
  it("refuses a PNG, whole or otherwise", async () => {
    const png = await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 4,
        background: { r: 1, g: 2, b: 3, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    expect(beginsAndEndsLikeJpeg(write("whole.png", png))).toBe(false);
  });

  /**
   * THE CASE THAT DECIDED THE ARCHITECTURE, pinned here as the limit it is.
   *
   * `FF D8 FF D9` carries both markers and is not a picture: pdfkit refuses it
   * for having no start-of-frame marker. This predicate ACCEPTS it, and cannot
   * reasonably do otherwise without reimplementing a JPEG parser, which is the
   * second opinion that started the problem.
   *
   * It is harmless only because nothing acts on this answer except the
   * renderer, one line before it tries the file for real. The rebuild guard
   * asks the render what it dropped rather than asking this. An earlier design
   * had the guard call a predicate like this one directly, and this exact file
   * is what would have made it say "fine" about a picture the render lost, so a
   * renderer-only rebuild would have replaced a good delivered document with a
   * poorer one.
   *
   * If this assertion is ever changed to `false`, the reason had better not be
   * that a caller started trusting this answer on its own.
   */
  it("accepts the shortest string carrying both markers, which pdfkit refuses", () => {
    const marker = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    expect(beginsAndEndsLikeJpeg(write("markers-only.jpg", marker))).toBe(true);
  });

  /**
   * TOTALITY. Every one of these throws from `openSync`, `fstatSync` or
   * `readSync` if the body is not wrapped, and the caller runs before the try
   * that has always wrapped the draw, so a throw here turns one bad screenshot
   * into a failed report. That is worse than the defect being fixed and no
   * fixture using a whole image can see it.
   */
  describe("answers false rather than throwing", () => {
    it("for a file that is not there", () => {
      expect(() =>
        beginsAndEndsLikeJpeg(path.join(tmpDir, "never-written.jpg")),
      ).not.toThrow();
      expect(
        beginsAndEndsLikeJpeg(path.join(tmpDir, "never-written.jpg")),
      ).toBe(false);
    });

    it("for a directory", () => {
      const dir = path.join(tmpDir, "a-directory.jpg");
      fs.mkdirSync(dir, { recursive: true });
      expect(beginsAndEndsLikeJpeg(dir)).toBe(false);
    });

    it("for a symlink, which is refused rather than followed", () => {
      const target = write("link-target.jpg", whole);
      const link = path.join(tmpDir, "link.jpg");
      fs.symlinkSync(target, link);
      // The target is a perfectly good JPEG, so a `true` here would mean the
      // link was followed. `open-regular-file.ts` records measuring exactly
      // that mistake: reading through a link returned the outside file's bytes.
      expect(beginsAndEndsLikeJpeg(link)).toBe(false);
    });

    it.each([0, 1, 2, 3])("for a file of %i bytes", (size) => {
      expect(
        beginsAndEndsLikeJpeg(
          write(`tiny-${size}.jpg`, whole.subarray(0, size)),
        ),
      ).toBe(false);
    });

    /**
     * A NAMED PIPE, WITH A WRITER ATTACHED so this test cannot hang.
     *
     * With a writer present the open returns whatever the flags are, so what
     * this measures is the `isFile` refusal on the far side of it. The flag
     * that stops the WRITERLESS case is asserted separately below, and the
     * reason it is asserted rather than exercised is worth reading.
     */
    it("for a named pipe", () => {
      const fifo = path.join(tmpDir, "a-pipe.jpg");
      try {
        execFileSync("mkfifo", [fifo]);
      } catch {
        // No mkfifo on this machine. Returning here would pass silently, so
        // fail instead: a green result would mean nothing was measured.
        expect.unreachable("mkfifo is required to measure this");
      }
      // O_RDWR, not O_WRONLY. Opening a pipe write-only needs a reader
      // already waiting or it fails ENXIO, and opening it non-blocking
      // write-only fails the same way. Read-write always succeeds at once and
      // keeps a writer attached for as long as the descriptor is held.
      const writer = fs.openSync(fifo, fs.constants.O_RDWR);
      try {
        expect(beginsAndEndsLikeJpeg(fifo)).toBe(false);
      } finally {
        fs.closeSync(writer);
      }
    });

    it("for a file it cannot read", () => {
      const forbidden = write("forbidden.jpg", whole);
      fs.chmodSync(forbidden, 0o000);
      try {
        // Skipped rather than asserted when the test runs as root, where the
        // mode is not enforced and the file opens anyway. Asserting `false`
        // there would fail for a reason that has nothing to do with this code.
        if (process.getuid?.() === 0) return;
        expect(beginsAndEndsLikeJpeg(forbidden)).toBe(false);
      } finally {
        fs.chmodSync(forbidden, 0o600);
      }
    });
  });

  /**
   * Not a guard on this module, a guard on the assumption underneath it: the
   * check is only safe to apply to every screenshot because every producer
   * writes a terminal marker. Two of the three go through sharp, so a sharp
   * bump that changed this would drop every picture from every document, and
   * this is where that goes red instead.
   *
   * It proves nothing about the predicate itself. Deleting `beginsAndEndsLikeJpeg`
   * entirely leaves this test green, which is why it is written as an assumption
   * guard and not counted as coverage.
   */
  it("sharp still ends its JPEG output with the terminal marker", () => {
    expect(whole.subarray(-2).toString("hex")).toBe("ffd9");
  });

  /**
   * THE DESCRIPTOR IS CLOSED, counted rather than assumed.
   *
   * A leak is invisible to every assertion about the return value, so "never
   * close the descriptor" survived the whole suite until this existed. It
   * matters here more than most places: this runs once per finding on every
   * render, so a leak is unbounded rather than one-off, and this module's
   * comment records the renderer having already paid for exactly that once.
   *
   * Counted over a mix of accepted and refused files, because the close sits in
   * a `finally` that every path goes through and a test using only one path
   * would not notice a close moved onto the other.
   */
  it("closes the descriptor on every path", () => {
    const openCount = () => {
      try {
        return fs.readdirSync("/proc/self/fd").length;
      } catch {
        return -1;
      }
    };
    if (openCount() === -1) {
      expect.unreachable("/proc/self/fd is required to count descriptors");
    }

    const good = write("fd-good.jpg", whole);
    const cut = write("fd-cut.jpg", whole.subarray(0, whole.length >> 1));
    const notThere = path.join(tmpDir, "fd-absent.jpg");

    // Warm up first, so a lazily opened file of the runtime's own is not
    // counted as this function's leak.
    beginsAndEndsLikeJpeg(good);
    const before = openCount();
    for (let i = 0; i < 200; i += 1) {
      beginsAndEndsLikeJpeg(good);
      beginsAndEndsLikeJpeg(cut);
      beginsAndEndsLikeJpeg(notThere);
    }
    expect(openCount()).toBe(before);
  });

  /**
   * THE FLAG IS ASSERTED, NOT EXERCISED, and that is deliberate.
   *
   * A behavioural test would open a writerless FIFO, which is exactly what
   * blocks: `open` waits inside the syscall, and because this function is
   * synchronous the event loop never turns, so vitest's own timeout cannot
   * fire. Measured while writing this file: removing the flag did not fail the
   * suite, it HUNG the runner, and a mutation run sat on it for twenty minutes.
   * A test that hangs CI instead of failing it is worse than no test.
   *
   * So the guard reads the source. It is the same shape this repository uses
   * elsewhere for a property whose failure mode cannot be exercised safely.
   */
  it("opens without blocking, so a writerless pipe cannot stall the loop", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "jpeg-markers.ts"),
      "utf8",
    );
    const flags = source.slice(
      source.indexOf("fd = fs.openSync("),
      source.indexOf("} catch {"),
    );
    expect(flags).toContain("O_NONBLOCK");
    expect(flags).toContain("O_NOFOLLOW");
    expect(flags).toContain("O_RDONLY");
  });

  /**
   * NOT A JPEG, BUT IT ENDS LIKE ONE. The tail check alone accepts this, so it
   * is the head check and nothing else that refuses it.
   *
   * Without this fixture, "drop the head check" survives the whole suite: every
   * other non-JPEG here also fails the TAIL test, so the two checks were never
   * told apart. Measured as a survivor before this existed.
   */
  it("refuses a file that ends like a JPEG but does not begin like one", () => {
    const impostor = Buffer.concat([
      Buffer.from("RIFF....WEBPVP8 "),
      Buffer.alloc(32),
      Buffer.from([0xff, 0xd9]),
    ]);
    expect(beginsAndEndsLikeJpeg(write("impostor.jpg", impostor))).toBe(false);
  });

  /**
   * THE THIRD HEAD BYTE, which nothing else in this file needs.
   *
   * A real JPEG is `FF D8` followed by another marker, so the byte after the
   * start-of-image is always `FF`. A file that is `FF D8 00` is not one. With
   * the head shortened to two bytes this passes, which is why "head shortened
   * to two bytes" survived until this fixture existed, and it is also the
   * spelling `sniffPhotoFormat` uses.
   */
  it("refuses a file whose third byte is not part of a marker", () => {
    const twoByteHead = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0x00, 0x11, 0x22]),
      Buffer.alloc(16),
      Buffer.from([0xff, 0xd9]),
    ]);
    expect(beginsAndEndsLikeJpeg(write("two-byte-head.jpg", twoByteHead))).toBe(
      false,
    );
  });

  /**
   * The drift guard the module's own comment asks for and could not add itself.
   *
   * `photo-normalizer.ts` identifies a JPEG by the same three bytes, and that
   * module is deliberately NOT imported by `jpeg-markers.ts`, because doing so
   * would pull it into the renderer's digest closure and make editing an upload
   * error message rebuild every stored PDF. A test is not in that closure, so
   * the two spellings can be pinned together here for free.
   */
  it("agrees with the photo normaliser about what a JPEG head is", () => {
    expect(sniffPhotoFormat(whole)).toBe("jpeg");
    expect(beginsAndEndsLikeJpeg(write("agree.jpg", whole))).toBe(true);
  });
});
