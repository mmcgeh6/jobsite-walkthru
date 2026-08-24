import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import type { ReportDocument } from "./report-document";

vi.mock("./logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const { generatePdf } = await import("./pdf-generator");
const { logger } = await import("./logger");

/**
 * A screenshot that is ABSENT and one that is PRESENT BUT UNREADABLE are two
 * different operator problems, and until card 86bbkcqq6 they could not be, because
 * a file that existed was always at least opened by the draw.
 *
 * Measuring the picture before the page-break reserve introduced a second way
 * for a finding to end up with no image, and the existing warning says the file
 * is missing. Left alone it would say that about a file sitting right there,
 * which sends whoever reads it looking for a frame extraction failure that did
 * not happen. That line also feeds the reasoning about which stored PDFs can be
 * rebuilt, so it is not decoration.
 *
 * This lives in its own file because the pagination suite next door renders 40
 * documents through the real logger, and mocking it there to assert one message
 * would put a mock under every one of them.
 */
const baseDocument: ReportDocument = {
  reportId: 1,
  projectName: "Hudson House - River Oaks",
  walkthroughDate: "2026-07-27",
  summary: "Kitchen walkthrough.",
  overallStatus: "PARTIALLY READY",
  actionItemsForGc: ["Confirm the countertop material."],
  findings: [
    {
      displayOrder: 1,
      timestamp: "00:01:12",
      title: "Countertop material replacement",
      location: "Main kitchen line",
      description: "The specified quartz has been substituted with laminate.",
      status: "NOT READY",
      trade: "Millwork",
      screenshotPath: null,
      addedOn: "2026-07-27",
    },
  ],
  revision: 1,
  updatedAt: new Date("2026-08-05T12:00:00Z"),
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-photo-log-"));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.mocked(logger.warn).mockClear();
});

async function renderWith(screenshotPath: string, name: string) {
  await generatePdf(
    {
      ...baseDocument,
      findings: [{ ...baseDocument.findings[0]!, screenshotPath }],
    },
    path.join(tmpDir, name),
  );
  return vi.mocked(logger.warn).mock.calls.map((call) => String(call[1]));
}

describe("a finding with no picture in the PDF", () => {
  it("says the file is MISSING when the path names nothing", async () => {
    const messages = await renderWith(
      path.join(tmpDir, "no-such-frame.jpg"),
      "absent.pdf",
    );
    expect(messages.some((m) => /missing/.test(m))).toBe(true);
    expect(messages.some((m) => /could not be read/.test(m))).toBe(false);
  });

  /**
   * The only assertion in the repository that can see the dimension guard.
   *
   * A picture whose width or height is zero is refused at the measurement. Take
   * that guard away and pdfkit treats the opened object as a path, `image()`
   * throws ERR_INVALID_ARG_TYPE, and the draw's own catch logs "Failed to embed
   * screenshot" instead. NOTHING about the rendered PDF differs between the
   * two: the cursor advance sits inside the try after `image()` so it is
   * skipped either way, and the page-break reserve only decides whether a break
   * fires. A mutant deleting the guard survives every layout assertion in the
   * pagination suite, which is why this lives here.
   */
  it("says COULD NOT BE READ for a zero dimension, not a failed embed", async () => {
    const zeroHeight = path.join(tmpDir, "zero.jpg");
    const whole = await sharp({
      create: {
        width: 320,
        height: 180,
        channels: 3,
        background: { r: 200, g: 30, b: 30 },
      },
    })
      .jpeg()
      .toBuffer();
    const buf = Buffer.from(whole);
    for (let i = 0; i < buf.length - 9; i += 1) {
      // Start-of-frame marker; the two bytes after length and precision are the
      // height.
      if (buf[i] === 0xff && buf[i + 1] === 0xc0) {
        buf.writeUInt16BE(0, i + 5);
        break;
      }
    }
    fs.writeFileSync(zeroHeight, buf);

    const messages = await renderWith(zeroHeight, "zero-dimension.pdf");
    expect(messages.some((m) => /could not be read/.test(m))).toBe(true);
    expect(messages.some((m) => /Failed to embed/.test(m))).toBe(false);
  });

  it("says the file COULD NOT BE READ when it is there and undecodable", async () => {
    const truncated = path.join(tmpDir, "truncated.jpg");
    const whole = await sharp({
      create: {
        width: 320,
        height: 180,
        channels: 3,
        background: { r: 200, g: 30, b: 30 },
      },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(truncated, whole.subarray(0, 20));

    const messages = await renderWith(truncated, "unreadable.pdf");
    expect(messages.some((m) => /could not be read/.test(m))).toBe(true);
    expect(messages.some((m) => /missing/.test(m))).toBe(false);
  });
});
