import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { SERVABLE_SCREENSHOT_FILENAME } from "./servable-screenshot";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTE = path.join(HERE, "..", "routes", "reports.ts");

/**
 * THE VALIDATOR, AND THE FACT THAT THE ROUTE USES THIS ONE.
 *
 * The second half is the point, and it is here because of a defect that every
 * other check in this repository missed. The pattern had lived as a private
 * constant inside the route. Rotation widened it, moved it here so the writer
 * and its tests could share one object, and a later probe restored an older
 * copy of the route file over that change. The route went back to its own
 * narrower copy and nothing anywhere went red:
 *
 *  - the suite passed, because every test imports this module directly and
 *    therefore never observes which pattern the ROUTE consults
 *  - the type checker passed, because a private constant is a valid definition
 *  - the route test written specifically to catch this passed, for the first
 *    reason
 *
 * Meanwhile every turned screenshot answered 400 in the app while the PDF, which
 * reads the stored path off disk, stayed correct. It took running the product
 * against a real server to see it.
 *
 * So this file asserts the WIRING, not just the rule. A source scan is the only
 * thing that can: importing the route to inspect it would prove the module
 * loads, not which regex the handler closes over.
 */
describe("the pattern itself", () => {
  it("accepts the two shapes the pipeline and manual uploads produce", () => {
    for (const name of [
      "frame_1.jpg",
      "frame_1007.jpg",
      `photo_${"a1b2c3d4".repeat(4)}.jpg`,
    ]) {
      expect({ name, ok: SERVABLE_SCREENSHOT_FILENAME.test(name) }).toEqual({
        name,
        ok: true,
      });
    }
  });

  it("accepts either shape with a quarter turn on the end", () => {
    for (const name of [
      "frame_1_r90.jpg",
      "frame_1007_r180.jpg",
      `photo_${"a1b2c3d4".repeat(4)}_r270.jpg`,
    ]) {
      expect({ name, ok: SERVABLE_SCREENSHOT_FILENAME.test(name) }).toEqual({
        name,
        ok: true,
      });
    }
  });

  it("refuses anything else, including angles nothing writes", () => {
    for (const name of [
      "frame_1_r0.jpg", // zero points back at the source, so it names no file
      "frame_1_r45.jpg",
      "frame_1_r360.jpg",
      "frame_1_r90_r90.jpg",
      "../frame_1.jpg",
      "frame_1.jpg.exe",
      "report.pdf",
      "frame_.jpg",
      "photo_zzzz.jpg",
    ]) {
      expect({ name, ok: SERVABLE_SCREENSHOT_FILENAME.test(name) }).toEqual({
        name,
        ok: false,
      });
    }
  });
});

describe("the route uses THIS one", () => {
  const source = fs.readFileSync(ROUTE, "utf8");

  it("imports it rather than keeping a copy", () => {
    expect(source).toContain('from "../lib/servable-screenshot"');
  });

  it("defines no validator of its own", () => {
    // A private definition is what the route silently fell back to. It is a
    // perfectly valid line of TypeScript, which is exactly why nothing else
    // could see it.
    const ownDefinition =
      /^\s*(?:const|let|var)\s+SERVABLE_SCREENSHOT_FILENAME\s*=/m;
    expect({
      hasItsOwn: ownDefinition.test(source),
    }).toEqual({ hasItsOwn: false });
  });

  it("still actually consults it, so the import is not decoration", () => {
    expect(source).toContain("SERVABLE_SCREENSHOT_FILENAME.test(");
  });
});
