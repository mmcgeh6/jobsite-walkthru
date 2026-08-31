import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * Every write of the report detail cache goes through `useCommitOwnWrite`.
 *
 * ## Why a source rule rather than a type
 *
 * Nothing in the type system connects "wrote the report into the cache" to
 * "announced that write". A new operation that seeds the cache directly
 * compiles, passes its own tests, and silently leaves every open editor on the
 * page refusing the PM's next save, which is the defect the announcement
 * exists to remove. That is the shape this file catches.
 *
 * It was written after a plan for this change counted FOUR write sites and the
 * real number was six: all three picture controls write the same key from the
 * same page, and the plan had counted none of them.
 *
 * ## Both directions, because a negative-only scan is half a guard
 *
 * "Nothing else calls setQueryData" stays green when a call site is DELETED, so
 * the exact count is asserted too. A guard that can only see one kind of drift
 * reports health while the other kind happens.
 *
 * ## Two ways this scan has already been defeated in this repository
 *
 * A comment naming the call reads as the call, so comments are stripped first.
 * And a key held in a local variable defeats a pattern anchored on the key
 * function: `rotate-screenshot.tsx` writes `const queryKey =
 * getGetReportQueryKey(report.id)` on the line before, and matching
 * `setQueryData(getGetReportQueryKey` would have passed over it while changing
 * nothing about the code. So identifiers assigned from the key function are
 * resolved and treated as the key.
 *
 * The scanner carries a POSITIVE CONTROL below. A zero result from a scanner
 * nobody proved can see anything is not evidence of anything.
 *
 * ## What this rule does NOT cover, stated so it is not read as more
 *
 * It guards writes that SEED the detail cache. A mutation that bumps the
 * report's revision and merely INVALIDATES would be invisible to it, because
 * there is no `setQueryData` to find. No such site is left:
 * `RestoreOriginalFrame` was the last one and now announces like the rest. The
 * delete path's no-body branch still cannot advance a listener, and that is
 * carded rather than forgotten, because it needs the event to carry which
 * section the write touched.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "..");

/** The module that owns the write. Everything else is scanned against it. */
const OWNER = path.join(srcRoot, "lib", "own-write.tsx");

const stripComments = (code: string): string =>
  code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const sourceFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      if (!/\.tsx?$/.test(entry.name)) return [];
      if (/\.test\.tsx?$/.test(entry.name)) return [];
      return [full];
    })
    .sort();

/**
 * Every `setQueryData` in this source whose key is the report detail key,
 * including one reached through a local variable.
 */
const detailCacheWrites = (code: string): string[] => {
  const clean = stripComments(code);
  // Identifiers assigned from the key function, so an alias is not a bypass.
  const aliases = new Set(
    [
      ...clean.matchAll(
        /\b(?:const|let|var)\s+(\w+)\s*=\s*getGetReportQueryKey\(/g,
      ),
    ].map((m) => m[1]),
  );
  const named = [
    "getGetReportQueryKey\\s*\\(",
    ...[...aliases].map((a) => `${a}\\b`),
  ].join("|");
  // Both writers, and an OPTIONAL type argument between the name and the paren.
  // `setQueryData<Report>(...)` is the idiomatic v5 spelling and a pattern
  // anchored on `setQueryData(` passes straight over it; `setQueriesData`
  // reaches the same cache entry by a different name. Neither was matched by
  // the first version of this scan, which is the same class as the two ways it
  // had already been defeated.
  const writer = "setQuer(?:y|ies)Data(?:\\s*<[^>]*>)?\\s*\\(";
  const pattern = new RegExp(
    `${writer}\\s*(?:${named}|\\{\\s*queryKey:\\s*(?:${named}))`,
    "g",
  );
  return [...clean.matchAll(pattern)].map((m) => m[0]);
};

describe("only one module writes the report detail cache", () => {
  const files = sourceFiles(srcRoot);

  it("scanned a real population, so a clean result means something", () => {
    // FAILS OPEN. A scan of zero files is a failure, not a pass, and a rename
    // of the directory is exactly how one arrives.
    expect(files.length).toBeGreaterThan(20);
    expect(files).toContain(OWNER);
  });

  it("finds an aliased write, so a zero elsewhere is evidence", () => {
    // THE POSITIVE CONTROL. Both spellings, because only the second one has
    // ever actually appeared in this repository.
    const direct = `queryClient.setQueryData(getGetReportQueryKey(report.id), updated);`;
    const aliased = [
      "const queryKey = getGetReportQueryKey(report.id);",
      "queryClient.setQueryData(queryKey, updated);",
    ].join("\n");
    const commentedOut = `// queryClient.setQueryData(getGetReportQueryKey(report.id), updated);`;

    // The FIXTURE is pinned too, not just the scanner. Measured: making
    // `aliased` a byte-for-byte copy of `direct` left this test green, so a
    // careless "these two fixtures are duplicates" cleanup would disarm the
    // alias branch while the test name went on claiming it was covered.
    expect(aliased).toMatch(/const \w+ = getGetReportQueryKey\(/);
    expect(aliased).toMatch(/setQueryData\(queryKey/);
    expect(commentedOut.trimStart()).toMatch(/^\/\//);

    const generic = `queryClient.setQueryData<Report>(getGetReportQueryKey(report.id), updated);`;
    const plural = `queryClient.setQueriesData({ queryKey: getGetReportQueryKey(report.id) }, updated);`;
    expect(generic).toMatch(/setQueryData<Report>\(/);
    expect(plural).toMatch(/setQueriesData\(/);

    expect(detailCacheWrites(direct)).toHaveLength(1);
    expect(detailCacheWrites(aliased)).toHaveLength(1);
    expect(detailCacheWrites(generic)).toHaveLength(1);
    expect(detailCacheWrites(plural)).toHaveLength(1);
    // And a comment describing the call is not the call.
    expect(detailCacheWrites(commentedOut)).toHaveLength(0);
  });

  it("is the only place that seeds the report detail query", () => {
    const offenders = files
      .filter((f) => f !== OWNER)
      .map((f) => ({ f, hits: detailCacheWrites(fs.readFileSync(f, "utf8")) }))
      .filter(({ hits }) => hits.length > 0)
      .map(({ f }) => path.relative(srcRoot, f));

    expect(offenders).toEqual([]);
  });

  it("still has exactly six call sites, so deleting one is a failure", () => {
    // The population, named. A count alone would be satisfied by moving a call
    // from one file to another, which is a different change than it looks.
    const callers = files
      .filter((f) => f !== OWNER)
      .filter((f) =>
        /\buseCommitOwnWrite\s*\(/.test(
          stripComments(fs.readFileSync(f, "utf8")),
        ),
      )
      .map((f) => path.relative(srcRoot, f))
      .sort();

    expect(callers).toEqual([
      "components/frame-picker.tsx",
      "components/report-editors.tsx",
      "components/rotate-screenshot.tsx",
    ]);

    // Three files, six holders, covering every mutation on this page that moves
    // the report's revision. `useApplyReportUpdate` is one of them and is shared
    // by the three section editors AND the add-finding form, because all four
    // want the list and stats invalidations alongside. The finding editor, the
    // delete button, the frame chooser, the rotation control and the restore
    // control hold their own, because none of them do.
    const sites = files
      .filter((f) => f !== OWNER)
      .flatMap((f) => [
        ...stripComments(fs.readFileSync(f, "utf8")).matchAll(
          /\buseCommitOwnWrite\s*\(/g,
        ),
      ]);
    expect(sites).toHaveLength(6);
  });

  it("subscribes an editor only while it is open", () => {
    // A SOURCE rule because the property is a COST, not an outcome. Measured by
    // mutation: passing a literal `true` here changes no assertion anywhere,
    // because an editor re-anchors its pair synchronously when it opens and so
    // overwrites anything an advance did while it was closed. What it changes
    // is the work: every publish would run a key computation for every closed
    // editor on the page, each a linear scan of the findings plus a stringify
    // of a field capped at 5000 characters, on the phones this runs on.
    //
    // Nothing else can see that, so this is the only thing standing between the
    // gate and a well-meaning simplification.
    const editors = stripComments(
      fs.readFileSync(
        path.join(srcRoot, "components", "report-editors.tsx"),
        "utf8",
      ),
    );
    expect(editors).toMatch(
      /useOwnWriteListener\(\s*\([\s\S]*?\},\s*editing\s*\)/,
    );
    // And the population: one listener, in the shared baseline hook, rather
    // than one hand-wired per editor.
    expect([...editors.matchAll(/\buseOwnWriteListener\s*\(/g)]).toHaveLength(
      1,
    );

    // THE FOUR CALL SITES, which is where the flag is actually decided. The
    // rule above only proves the hook forwards what it is handed; a call site
    // passing a literal is invisible to it and to every behavioural test, which
    // is the drift this exists to catch, one level up from where it was looking.
    // Anchored on the ASSIGNMENT, so the hook's own declaration is not counted
    // as a fifth call site. Measured: without the anchor the declaration's
    // opening brace pairs with the first call's closing one and the count came
    // back 5.
    const calls = [
      ...editors.matchAll(
        /const baseline = useSectionBaseline\(\{([\s\S]*?)\}\);/g,
      ),
    ].map((m) => m[1]);
    expect(calls).toHaveLength(4);
    for (const args of calls) expect(args).toMatch(/\bediting,\s*$/);
    // POSITIVE CONTROL: a literal must not satisfy the matcher.
    expect(/\bediting,\s*$/.test("\n  sectionKey,\n  editing: true,\n")).toBe(
      false,
    );
  });

  it("keeps the provider on the report page", () => {
    // The one assertion a scan of the writers cannot make: the announcement is
    // only heard if a provider is above both halves. `useCommitOwnWrite` throws
    // without one, so this is belt to that brace, and it names the file so a
    // reader knows where to look rather than only that something is missing.
    const page = fs.readFileSync(
      path.join(srcRoot, "pages", "report-detail.tsx"),
      "utf8",
    );
    expect(stripComments(page)).toContain("<OwnWriteProvider>");
  });
});
