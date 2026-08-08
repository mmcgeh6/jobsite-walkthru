import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";

// The forcing function behind pdf_layout_version.
//
// The column on its own records which renderer built a stored PDF; it does not
// make anyone remember to change the value. That is the actual defect, and it
// has now shipped four times: #45, #46, #47 and #53 each changed how a report
// is drawn and each left every previously rendered PDF alone, repaired
// afterwards by a hand-written UPDATE. A hand-bumped integer would be the same
// request for the same act of memory.
//
// So the value is a digest of the renderer's own bytes, and this file is what
// compares the two. The failure it produces has to be actionable on its own,
// because the person reading it is mid-way through a change to page geometry
// and has no reason to be thinking about files rendered months ago.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = "pdf-generator.ts";
const API_SERVER_PACKAGE_JSON = path.join(HERE, "..", "..", "package.json");

/**
 * Everything the renderer pulls in, transitively, within this directory.
 *
 * Type-only imports count, and that is not an oversight. `pdf-generator.ts`
 * imports `ReportDocument` as a type, but the module behind that type is what
 * decides the order findings are printed in and which calendar day their dates
 * fall on. PR #47 changed the rendering by editing `finding-order.ts` and
 * touched the drawing code not at all; a walk that skipped type imports would
 * have let exactly that change through.
 *
 * The walk stops at anything non-relative, so `@workspace/db`, `pdfkit` and the
 * node builtins are out of the graph. The dependency that actually draws is
 * folded into the digest separately, below.
 */
function rendererClosure(): Map<string, string> {
  const files = new Map<string, string>();
  const queue = [ENTRY];

  while (queue.length > 0) {
    const relative = queue.pop() as string;
    if (files.has(relative)) continue;

    const source = fs.readFileSync(path.join(HERE, relative), "utf8");
    files.set(relative, source);

    // `from "./x"`, `export … from "./x"` and `import("./x")` all reach the
    // same module and all have to be followed.
    const specifiers = [
      ...source.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g),
    ].map((match) => match[1]);

    for (const specifier of specifiers) {
      queue.push(resolveWithin(relative, specifier));
    }
  }

  return files;
}

/**
 * Turn one relative specifier into a path relative to this directory.
 *
 * Throws rather than skipping. A resolver that quietly drops what it cannot
 * find is the failure mode that matters here: the digest would still compute,
 * the test would still pass, and it would be covering a shrinking set of files
 * with nothing to say so.
 */
function resolveWithin(fromFile: string, specifier: string): string {
  const base = path
    .join(path.dirname(fromFile), specifier)
    .replace(/\.js$/, "");
  const candidates = [`${base}.ts`, path.join(base, "index.ts"), base];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(HERE, candidate))) {
      return candidate;
    }
  }

  throw new Error(
    `pdf-layout-version.test.ts cannot resolve "${specifier}" from ${fromFile}. ` +
      `Teach resolveWithin about it rather than letting the digest cover less than it claims.`,
  );
}

/**
 * The value that has to end up in PDF_LAYOUT_VERSION.
 *
 * Line endings are normalised so a checkout with autocrlf does not invalidate
 * every stored PDF for reasons that have nothing to do with rendering. Paths go
 * into the hash alongside contents, so moving a file counts as a change.
 *
 * Takes its inputs rather than reading them, so the control test below can feed
 * it a modified file and prove the digest actually responds to content. A
 * digest test that only ever hashes the real tree cannot tell a working hash
 * from a constant.
 */
function digestOf(files: Map<string, string>, pdfkitRange: string): string {
  const hash = crypto.createHash("sha256");

  for (const relative of [...files.keys()].sort()) {
    hash.update(relative);
    hash.update("\0");
    hash.update((files.get(relative) as string).replace(/\r\n/g, "\n"));
    hash.update("\0");
  }

  // pdfkit draws every glyph and box in the document, so its version is part of
  // the renderer whether or not it lives in this repo. Only the declared range
  // is covered; see the module's own comment for what that leaves open.
  hash.update(`pdfkit@${pdfkitRange}`);

  return hash.digest("hex").slice(0, 16);
}

function declaredPdfkitRange(): string {
  const manifest = JSON.parse(
    fs.readFileSync(API_SERVER_PACKAGE_JSON, "utf8"),
  ) as { dependencies?: Record<string, string> };
  const range = manifest.dependencies?.pdfkit;
  if (!range) {
    throw new Error(
      "pdfkit is no longer a declared dependency of @workspace/api-server; " +
        "the PDF layout digest was covering its version and now covers nothing.",
    );
  }
  return range;
}

describe("PDF_LAYOUT_VERSION", () => {
  it("matches the renderer as it stands right now", () => {
    const expected = digestOf(rendererClosure(), declaredPdfkitRange());

    // The message is the whole point of this test. Someone reads it while
    // holding a change to page geometry, months after the last time anyone
    // thought about stored PDFs.
    expect(
      PDF_LAYOUT_VERSION,
      [
        "",
        "The PDF renderer changed and PDF_LAYOUT_VERSION did not.",
        "",
        "Every PDF already on disk keeps being served exactly as it is until this",
        "value moves, so the app would show your change and the client's download",
        "would not. Set PDF_LAYOUT_VERSION in pdf-layout-version.ts to:",
        "",
        `  ${expected}`,
        "",
        "That single edit is the whole fix: it marks every stored PDF as built by",
        "an older renderer, and each rebuilds itself on the next download.",
        "",
      ].join("\n"),
    ).toBe(expected);
  });

  // Without this the previous test could become unsatisfiable in a way that
  // reads as a hash bug: writing the new constant would change the bytes being
  // hashed, which would change the value the test demands, for ever.
  it("is declared outside the graph it digests", () => {
    expect([...rendererClosure().keys()]).not.toContain(
      "pdf-layout-version.ts",
    );
  });

  // The walk is the part that can silently cover less than it claims. These are
  // the two files that reach the renderer only through a TYPE import, which is
  // the edge a reasonable-looking simplification would drop.
  it("covers the modules that decide order and dates, not just the drawing", () => {
    const covered = [...rendererClosure().keys()];

    expect(covered).toContain("pdf-generator.ts");
    expect(covered).toContain("report-document.ts");
    expect(covered).toContain("finding-order.ts");
    expect(covered).toContain("report-dates.ts");
  });

  // A control for the digest itself. If this passed against a function that
  // ignored its input, every other assertion in this file would be theatre.
  it("changes when any covered file changes", () => {
    const files = rendererClosure();
    const range = declaredPdfkitRange();
    const before = digestOf(files, range);

    const mutated = new Map(files);
    mutated.set(ENTRY, `${mutated.get(ENTRY) as string}\n// one more line\n`);

    expect(digestOf(mutated, range)).not.toBe(before);
  });

  it("changes when the pdfkit range changes", () => {
    const files = rendererClosure();

    expect(digestOf(files, "^0.18.0")).not.toBe(digestOf(files, "^0.19.0"));
  });

  // Renaming a file inside the graph changes what runs; the digest has to
  // notice even when the bytes are identical.
  it("changes when a covered file moves", () => {
    const range = declaredPdfkitRange();
    const files = rendererClosure();
    const moved = new Map(files);
    const body = moved.get("report-dates.ts") as string;
    moved.delete("report-dates.ts");
    moved.set("dates/report-dates.ts", body);

    expect(digestOf(moved, range)).not.toBe(digestOf(files, range));
  });
});
