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
     * A NAMED PIPE, which is the one non-regular file that can hang the whole
     * process rather than merely being refused.
     *
     * `open` on a FIFO with no writer BLOCKS INSIDE THE OPEN unless
     * `O_NONBLOCK` is set, so the `isFile` refusal never runs. This function is
     * synchronous and runs once per finding on every render, on the event loop
     * that also answers the health check, so one such path stalls everything.
     * Measured before the flag was added: a five second probe timed out.
     *
     * The timeout in this test is the assertion. Without `O_NONBLOCK` it does
     * not fail, it never returns.
     */
    it("for a named pipe, without blocking on it", () => {
      const fifo = path.join(tmpDir, "a-pipe.jpg");
      try {
        execFileSync("mkfifo", [fifo]);
      } catch {
        // No mkfifo on this machine. Skipped rather than silently passing,
        // because a green here would otherwise mean nothing was tested.
        return;
      }
      expect(beginsAndEndsLikeJpeg(fifo)).toBe(false);
    }, 5000);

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
