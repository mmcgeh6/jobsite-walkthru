import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { createRequire } from "module";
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

/**
 * Every relative specifier in one file's source.
 *
 * Separate from the walk so it can be tested against source text this repo does
 * not currently contain. All three quote styles are accepted on purpose: the
 * cross-model review pointed out that a double-quote-only match would silently
 * drop a single-quoted import, and the digest would then keep passing while
 * covering less than it claims. Prettier normalises quotes here, but
 * `format:check` is not a CI gate, so nothing structurally stops one landing.
 */
export function relativeSpecifiersIn(source: string): string[] {
  return [
    ...source.matchAll(/(?:from|import)\s*\(?\s*(['"`])(\.[^'"`]+)\1/g),
  ].map((match) => match[2]);
}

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
    for (const specifier of relativeSpecifiersIn(source)) {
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
function digestOf(files: Map<string, string>, pdfkitVersion: string): string {
  const hash = crypto.createHash("sha256");

  for (const relative of [...files.keys()].sort()) {
    hash.update(relative);
    hash.update("\0");
    hash.update((files.get(relative) as string).replace(/\r\n/g, "\n"));
    hash.update("\0");
  }

  // pdfkit draws every glyph and box in the document, so its version is part of
  // the renderer whether or not it lives in this repo.
  hash.update(`pdfkit@${pdfkitVersion}`);

  return hash.digest("hex").slice(0, 16);
}

/**
 * The pdfkit that is actually installed, not the range in package.json.
 *
 * The range was the first version of this and it left a real hole, raised by
 * the cross-model review: `^0.18.0` covers 0.18.1, so a lockfile-only bump
 * could change how a page is drawn while the digest stood still. That is not
 * caught downstream either, because `.coderabbit.yaml` excludes the lockfile
 * from review.
 *
 * Reading the installed manifest is the same technique `gemini.test.ts` uses to
 * pin the upload path, and it carries the same known cost: a developer whose
 * node_modules is behind the lockfile computes a digest nobody else does. That
 * is loud rather than silent, CI installs `--frozen-lockfile` and is the
 * arbiter, and the failure message says to install first.
 */
function installedPdfkitVersion(): string {
  const manifestPath = createRequire(import.meta.url).resolve(
    "pdfkit/package.json",
  );
  const version = (
    JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { version?: string }
  ).version;
  if (!version) {
    throw new Error(
      `${manifestPath} has no version; the PDF layout digest was covering ` +
        "pdfkit's version and now covers nothing.",
    );
  }
  return version;
}

describe("PDF_LAYOUT_VERSION", () => {
  it("matches the renderer as it stands right now", () => {
    const expected = digestOf(rendererClosure(), installedPdfkitVersion());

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
        "If you changed nothing in the renderer, your node_modules is behind the",
        "lockfile: the installed pdfkit version is part of this digest. Run",
        "pnpm install and try again before pasting anything.",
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
    const pdfkitVersion = installedPdfkitVersion();
    const before = digestOf(files, pdfkitVersion);

    const mutated = new Map(files);
    mutated.set(ENTRY, `${mutated.get(ENTRY) as string}\n// one more line\n`);

    expect(digestOf(mutated, pdfkitVersion)).not.toBe(before);
  });

  it("changes when the installed pdfkit changes, including a patch bump", () => {
    const files = rendererClosure();

    expect(digestOf(files, "0.18.0")).not.toBe(digestOf(files, "0.18.1"));
  });

  // The walk's own unit. These forms do not all appear in this repo today,
  // which is exactly why they are asserted here rather than left to the closure
  // test: the day one lands, it has to be covered on arrival rather than
  // silently dropped while the digest keeps reporting success.
  describe("the import forms the walk has to recognise", () => {
    const cases: Array<[string, string]> = [
      ['import { a } from "./double";', "./double"],
      ["import { a } from './single';", "./single"],
      ["import { a } from `./backtick`;", "./backtick"],
      ['import type { A } from "./type-only";', "./type-only"],
      ['export { a } from "./re-export";', "./re-export"],
      ['const m = await import("./dynamic");', "./dynamic"],
      ['import "./side-effect";', "./side-effect"],
      ['import { a } from "./nested/deep";', "./nested/deep"],
    ];

    for (const [source, expected] of cases) {
      it(source, () => {
        expect(relativeSpecifiersIn(source)).toEqual([expected]);
      });
    }

    it("leaves package specifiers alone", () => {
      expect(
        relativeSpecifiersIn(
          'import PDFDocument from "pdfkit";\nimport { db } from "@workspace/db";',
        ),
      ).toEqual([]);
    });
  });

  // Renaming a file inside the graph changes what runs; the digest has to
  // notice even when the bytes are identical.
  it("changes when a covered file moves", () => {
    const pdfkitVersion = installedPdfkitVersion();
    const files = rendererClosure();
    const moved = new Map(files);
    const body = moved.get("report-dates.ts") as string;
    moved.delete("report-dates.ts");
    moved.set("dates/report-dates.ts", body);

    expect(digestOf(moved, pdfkitVersion)).not.toBe(
      digestOf(files, pdfkitVersion),
    );
  });
});
