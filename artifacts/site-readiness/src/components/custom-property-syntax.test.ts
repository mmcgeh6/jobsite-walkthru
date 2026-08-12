import { describe, it, expect, beforeAll } from "vitest";
import { compile } from "tailwindcss";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A Tailwind arbitrary value that names a custom property MUST wrap it.
 *
 * WHY THIS FILE EXISTS. Tailwind v3.3 accepted a bare custom property inside
 * square brackets as shorthand for a var() reference. Tailwind v4, which this
 * project is on, removed that shorthand and replaced it with a parenthesised
 * form. The old spelling did not become an error: it became a declaration whose
 * value is the bare property name, which is not a value, so the browser drops
 * the declaration and the rule silently does nothing. No build error, no
 * warning, and the class is still there in the markup.
 *
 * Twenty-three of them were sitting in the vendored components when this was
 * written, across nine files, and the only one anybody had noticed was a
 * missing max-height on a popover that could then grow off the bottom of a
 * phone screen. That one was found by reading the built stylesheet by hand.
 *
 * WHY THE SOURCE SCAN IS NOT ENOUGH ON ITS OWN. A scan for a forbidden string
 * is only as true as the reason behind it, and that reason lives in a
 * dependency. If a future Tailwind made the bracket form valid again, the scan
 * would keep failing builds over a spelling that had stopped mattering, and
 * nothing would say so. The compiler cases below pin the behaviour the scan
 * exists to protect, so the day it changes, THEY go red and name the reason.
 *
 * A NOTE ON WRITING THE BROKEN FORM DOWN. Tailwind v4 scans source files as
 * plain text, comments and test files included, so spelling the broken
 * candidate as a single string literal anywhere under src/ would emit it into
 * the shipped stylesheet as a real (and dead) rule. Every occurrence below is
 * therefore assembled from pieces at run time, and this file's own scan would
 * catch it if someone later simplified that away.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "../..");
const srcRoot = path.join(pkgRoot, "src");

/** Assembled, never written as one literal. See the note above. */
const OPEN = "[";
const CLOSE = "]";
const brokenCandidate = (prop: string, util = "origin") =>
  `${util}-${OPEN}${prop}${CLOSE}`;
const parenCandidate = (prop: string, util = "origin") => `${util}-(${prop})`;
const wrappedCandidate = (prop: string, util = "origin") =>
  `${util}-${OPEN}var(${prop})${CLOSE}`;

/**
 * The shape this file forbids: an opening bracket immediately followed by two
 * dashes, closed without a var() in between.
 *
 * `[\w-]` rather than `[a-zA-Z0-9-]`, because an underscore is legal in a CSS
 * custom property name and in a Tailwind arbitrary value. The narrower class
 * was measured to miss it: an underscored property in the broken form passed
 * every case in this file while a hyphenated one correctly failed and named
 * the file and line. The self-proving cases below now pin both spellings, so
 * the character class is asserted rather than assumed.
 *
 * The global flag is required: `matchAll` refuses a non-global regex. Sharing
 * one instance across the assertions below is SAFE HERE, and that was measured
 * rather than assumed, because a review flagged it as a `lastIndex` leak. It is
 * not one: `expect(...).toMatch(re)` runs `String.prototype.match`, which
 * resets `lastIndex` on a global regex, so repeated calls on the same object
 * and the same string all agree. Probed directly: `lastIndex` is 0 after a
 * `toMatch`.
 *
 * A bare `FORBIDDEN.test(x)` would NOT be safe, because `test` advances
 * `lastIndex` and then wraps, so identical calls return true, false, true. If
 * you ever swap an assertion here for `.test`, give it its own instance.
 */
const FORBIDDEN = /\[--[\w-]+\]/g;

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(tsx?|css)$/.test(entry.name) ? [full] : [];
  });
}

const sourceFiles = walk(srcRoot);

describe("no source file names a custom property without wrapping it", () => {
  it("scans a source tree that actually contains files, including this one", () => {
    // The negative assertion below is worthless if the walker returned nothing:
    // a broken glob and a clean repository produce the same green. Pin both the
    // floor and one file known to be in range.
    expect(sourceFiles.length).toBeGreaterThan(50);
    expect(sourceFiles).toContain(
      path.join(here, "custom-property-syntax.test.ts"),
    );
    expect(sourceFiles).toContain(
      path.join(pkgRoot, "src", "components", "ui", "popover.tsx"),
    );
  });

  it("finds no occurrence anywhere under src", () => {
    const offenders = sourceFiles.flatMap((file) => {
      const text = fs.readFileSync(file, "utf8");
      return [...text.matchAll(FORBIDDEN)].map((m) => ({
        file: path.relative(pkgRoot, file),
        // The line number, so the failure is navigable rather than a count.
        line: text.slice(0, m.index).split("\n").length,
        found: m[0],
      }));
    });

    expect(
      offenders,
      offenders.length
        ? `Wrap these in var(), or use the parenthesis form:\n${offenders
            .map((o) => `  ${o.file}:${o.line}  ${o.found}`)
            .join("\n")}`
        : "",
    ).toEqual([]);
  });

  it.each([
    ["hyphenated", "--radix-popover-content-transform-origin"],
    ["underscored", "--my_custom_prop"],
    ["mixed", "--brand_color-2"],
  ])("would catch the %s shape if it came back", (_label, prop) => {
    // The scan proving itself against strings it is meant to reject. Without
    // this, a regex that matched nothing at all would pass the case above on an
    // empty result and read exactly like a clean tree. The underscore case is
    // here because the original character class excluded it, so an underscored
    // property could be reintroduced with the whole file green.
    expect(brokenCandidate(prop)).toMatch(FORBIDDEN);
    expect(parenCandidate(prop)).not.toMatch(FORBIDDEN);
    expect(wrappedCandidate(prop)).not.toMatch(FORBIDDEN);
  });
});

/**
 * Compile candidates with the project's real Tailwind, in process.
 *
 * Candidates are handed over explicitly rather than letting Tailwind scan the
 * source tree, so the input is fixed by this test. The stylesheet resolver
 * reads each package's manifest instead of using require.resolve, for the same
 * reason interaction-feedback.test.ts does: some packages declare only a
 * `style` condition on their export, which Node refuses to resolve.
 */
async function compileCandidates(candidates: string[]): Promise<string> {
  const compiled = await compile(`@import "tailwindcss";`, {
    base: pkgRoot,
    loadStylesheet: async (id: string, base: string) => {
      if (id.startsWith(".")) {
        const file = path.resolve(base, id);
        return {
          path: file,
          base: path.dirname(file),
          content: fs.readFileSync(file, "utf8"),
        };
      }
      const dir = path.join(pkgRoot, "node_modules", id);
      const pkg = JSON.parse(
        fs.readFileSync(path.join(dir, "package.json"), "utf8"),
      ) as {
        exports?: { "."?: { style?: string } };
        style?: string;
        main?: string;
      };
      const entry = pkg.exports?.["."]?.style ?? pkg.style ?? pkg.main;
      if (!entry) throw new Error(`${id} ships no stylesheet`);
      const file = path.join(dir, entry);
      return {
        path: file,
        base: path.dirname(file),
        content: fs.readFileSync(file, "utf8"),
      };
    },
  });
  return compiled.build(candidates);
}

describe("why the scan exists: what each form compiles to", () => {
  const PROP = "--radix-popover-content-transform-origin";
  let css = "";

  beforeAll(async () => {
    css = await compileCandidates([
      brokenCandidate(PROP),
      parenCandidate(PROP),
      wrappedCandidate(PROP),
      brokenCandidate("--cell-size", "h"),
    ]);
  });

  /** The declaration value Tailwind emitted for a given candidate. */
  const valueFor = (candidate: string, property: string) => {
    // Escape the candidate the way Tailwind escapes it into a selector, then
    // read the one declaration inside that rule.
    const selector = `.${candidate.replace(/[[\]().]/g, (c) => `\\${c}`)}`;
    const rule = css
      .split("}")
      .find((chunk) => chunk.includes(`${selector} {`));
    if (!rule) throw new Error(`no rule emitted for ${candidate}`);
    const match = rule.match(new RegExp(`${property}:\\s*([^;]+)`));
    return match?.[1].trim();
  };

  it("emits a bare property name for the bracket form, which is not a value", () => {
    // This is the whole defect, stated as an assertion instead of as prose.
    expect(valueFor(brokenCandidate(PROP), "transform-origin")).toBe(PROP);
    expect(valueFor(brokenCandidate(PROP), "transform-origin")).not.toContain(
      "var(",
    );
  });

  it("emits a var() reference for the parenthesis form", () => {
    expect(valueFor(parenCandidate(PROP), "transform-origin")).toBe(
      `var(${PROP})`,
    );
  });

  it("emits a var() reference for the explicitly wrapped bracket form", () => {
    expect(valueFor(wrappedCandidate(PROP), "transform-origin")).toBe(
      `var(${PROP})`,
    );
  });

  it("breaks the same way on a utility that is not transform-origin", () => {
    // The defect is in how Tailwind parses the arbitrary value, not in one
    // utility, so it is asserted on a second one. The calendar component
    // carried ten of these on height and width.
    expect(valueFor(brokenCandidate("--cell-size", "h"), "height")).toBe(
      "--cell-size",
    );
  });
});
