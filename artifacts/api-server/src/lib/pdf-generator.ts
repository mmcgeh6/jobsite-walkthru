import PDFDocument from "pdfkit";
import fs from "fs";
import path from "path";
import { logger } from "./logger";
import type { GeminiReportResult, GeminiFinding } from "./gemini";
import type { SiteStatus } from "./status-vocabulary";

// The GC reads this page, so red has to jump off it.
//
// Record<SiteStatus, ...> and not Record<string, ...>: the lookup below is a
// string index with a grey fallback, so a mistyped key is neither a type error
// nor a crash, it is a client-facing PDF that silently renders every COMPLETE
// finding grey. Binding the key set to the vocabulary makes the compiler own it,
// the same way status-badge.tsx binds to the generated client. Exported so the
// test can assert the key set without a PDF rendering harness.
export const STATUS_COLORS: Record<SiteStatus, [number, number, number]> = {
  "NOT READY": [220, 38, 38],
  "PARTIALLY READY": [217, 119, 6],
  COMPLETE: [22, 163, 74],
};

interface FindingWithScreenshot extends GeminiFinding {
  screenshotPath?: string | null;
}

export async function generatePdf(
  report: GeminiReportResult,
  findingsWithScreenshots: FindingWithScreenshot[],
  projectName: string,
  outputPath: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "LETTER",
      margins: { top: 60, bottom: 60, left: 60, right: 60 },
      bufferPages: true,
    });

    const stream = fs.createWriteStream(outputPath);
    doc.pipe(stream);

    const pageWidth = doc.page.width - 120;
    const primaryColor: [number, number, number] = [30, 30, 30];
    const silverColor: [number, number, number] = [160, 160, 168];
    const lightGray: [number, number, number] = [245, 245, 247];
    const borderGray: [number, number, number] = [210, 210, 215];

    const drawStatusBadge = (
      x: number,
      y: number,
      status: SiteStatus,
      width = 120,
      height = 20
    ) => {
      // The `??` looks unreachable to the compiler now that both the parameter
      // and the map are keyed by SiteStatus, and for anything this image writes
      // it is: Gemini output passes a Zod enum before it ever gets here. It stays
      // because the value ultimately comes from a plain `text` column, and a
      // grey badge is a far better failure than a crash inside PDF generation,
      // which would lose the whole report rather than one colour.
      const color = STATUS_COLORS[status] ?? [100, 100, 100];
      doc.roundedRect(x, y, width, height, 4).fill(color);
      doc
        .fontSize(9)
        .fillColor("white")
        .font("Helvetica-Bold")
        .text(status, x, y + 5, { width, align: "center" });
    };

    const drawDivider = (y: number) => {
      doc
        .moveTo(60, y)
        .lineTo(60 + pageWidth, y)
        .strokeColor(borderGray)
        .lineWidth(0.5)
        .stroke();
    };

    // ─── Page 1 Header ───────────────────────────────────────────────
    // TME header bar
    doc.rect(0, 0, doc.page.width, 8).fill(primaryColor);

    doc
      .fontSize(20)
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .text("SITE READINESS REPORT", 60, 30, { align: "left" });

    doc
      .fontSize(10)
      .fillColor(silverColor)
      .font("Helvetica")
      .text("Texas Metal Equipment", 60, 55);

    // Project name & date
    doc.fontSize(13).fillColor(primaryColor).font("Helvetica-Bold");
    // The project is mandatory, its name is NOT NULL, and the generate route
    // trims and rejects a blank one, so nothing reachable through the API lands
    // here empty. The fallback is for a name written straight into the database,
    // which is the only remaining way to get one.
    const displayName = projectName.trim() || "Unnamed Project";
    doc.text(displayName, 60, 80);

    if (report.walkthrough_date) {
      doc
        .fontSize(10)
        .fillColor([100, 100, 100])
        .font("Helvetica")
        .text(`Walkthrough Date: ${report.walkthrough_date}`, 60, 98);
    }

    const dateText = `Report Generated: ${new Date().toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    })}`;
    doc
      .fontSize(10)
      .fillColor([100, 100, 100])
      .font("Helvetica")
      .text(dateText, 60, 112);

    // Overall status badge
    drawStatusBadge(60, 132, report.overall_status, 160, 24);

    drawDivider(168);

    // Summary
    doc
      .fontSize(11)
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .text("SUMMARY", 60, 180);

    doc
      .fontSize(10)
      .fillColor([50, 50, 50])
      .font("Helvetica")
      .text(report.summary, 60, 196, { width: pageWidth, lineGap: 3 });

    drawDivider(doc.y + 16);

    // ─── Findings ────────────────────────────────────────────────────
    doc
      .fontSize(14)
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .text("FINDINGS", 60, doc.y + 20);

    doc.moveDown(0.5);

    for (const finding of findingsWithScreenshots) {
      const blockTopY = doc.y + 8;

      if (blockTopY > doc.page.height - 200) {
        doc.addPage();
      }

      const cardY = doc.y + 8;

      // Card background
      doc.rect(60, cardY, pageWidth, 12).fill(primaryColor);

      // Finding header
      doc
        .fontSize(10)
        .fillColor("white")
        .font("Helvetica-Bold")
        .text(
          `#${finding.id}  ${finding.timestamp}  |  ${finding.title.toUpperCase()}`,
          66,
          cardY + 2,
          { width: pageWidth - 12 }
        );

      doc.y = cardY + 18;

      // Screenshot
      if (finding.screenshotPath && fs.existsSync(finding.screenshotPath)) {
        try {
          const imgWidth = Math.min(pageWidth * 0.6, 320);
          const imgX = 60;
          const imgY = doc.y + 4;

          if (imgY + 180 > doc.page.height - 80) {
            doc.addPage();
          }

          doc.image(finding.screenshotPath, imgX, doc.y + 4, {
            fit: [imgWidth, 180],
          });
          doc.y = doc.y + 188;
        } catch (err) {
          logger.warn({ err, path: finding.screenshotPath }, "Failed to embed screenshot");
        }
      }

      // Status badge
      drawStatusBadge(60, doc.y + 4, finding.status, 140, 20);
      doc.y = doc.y + 28;

      // Finding details
      const detailStartY = doc.y;

      doc
        .fontSize(9)
        .fillColor([80, 80, 80])
        .font("Helvetica-Bold")
        .text("LOCATION", 60, detailStartY);
      doc
        .fontSize(9)
        .fillColor([50, 50, 50])
        .font("Helvetica")
        .text(finding.location, 110, detailStartY);

      if (finding.trade) {
        doc
          .fontSize(9)
          .fillColor([80, 80, 80])
          .font("Helvetica-Bold")
          .text("TRADE", 60, doc.y + 4);
        doc
          .fontSize(9)
          .fillColor([50, 50, 50])
          .font("Helvetica")
          .text(finding.trade, 110, doc.y);
      }

      doc
        .fontSize(9)
        .fillColor([80, 80, 80])
        .font("Helvetica-Bold")
        .text("DEFICIENCY", 60, doc.y + 6);
      doc.moveDown(0.3);
      doc
        .fontSize(10)
        .fillColor([30, 30, 30])
        .font("Helvetica")
        .text(finding.description, 60, doc.y, { width: pageWidth, lineGap: 2 });

      drawDivider(doc.y + 12);
      doc.y = doc.y + 20;
    }

    // ─── Action Items ─────────────────────────────────────────────────
    if (doc.y > doc.page.height - 160) {
      doc.addPage();
    }

    doc
      .fontSize(14)
      .fillColor(primaryColor)
      .font("Helvetica-Bold")
      .text("ACTION ITEMS FOR GC SUPERINTENDENT", 60, doc.y + 12);

    doc.moveDown(0.5);

    report.action_items_for_gc.forEach((item, idx) => {
      if (doc.y > doc.page.height - 80) {
        doc.addPage();
      }
      doc
        .fontSize(10)
        .fillColor([30, 30, 30])
        .font("Helvetica")
        .text(`${idx + 1}.  ${item}`, 60, doc.y + 2, {
          width: pageWidth,
          lineGap: 2,
        });
      doc.moveDown(0.4);
    });

    // ─── Footer on every page ─────────────────────────────────────────
    const pageCount = doc.bufferedPageRange().count;
    for (let i = 0; i < pageCount; i++) {
      doc.switchToPage(i);
      doc.rect(0, doc.page.height - 28, doc.page.width, 28).fill(primaryColor);
      doc
        .fontSize(8)
        .fillColor(silverColor)
        .font("Helvetica")
        .text(
          `Texas Metal Equipment  |  Site Readiness Report  |  Page ${i + 1} of ${pageCount}`,
          60,
          doc.page.height - 18,
          { align: "center", width: pageWidth }
        );
    }

    doc.flushPages();
    doc.end();

    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}
