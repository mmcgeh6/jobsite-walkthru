import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * No test file in the two front-end packages is outside its package's
 * typecheck program, and none of them is opted out of checking once inside.
 *
 * This exists because the first half was false, silently, for a long time.
 * Both packages excluded a pattern matching `.test.ts` that does not match
 * `.test.tsx`, so component tests were checked and library tests were not, and
 * nothing announced the split. What it cost is measurable: a fixture annotated
 * as the generated `Finding` type sat three required fields short across at
 * least seven tagged releases, because no compiler ever read the annotation.
 * One package reached the same state a second way, through an `include` that
 * covered `src` alone while two test files sat in a sibling directory.
 *
 * MEMBERSHIP AND CHECKING ARE DIFFERENT QUESTIONS, and an earlier version of
 * this file asked only the first while its name promised both. `--showConfig`
 * answers which files a project resolves to; it cannot say whether a resolved
 * file is actually checked. Probed: `@ts-nocheck` on one line of a `.test.ts`
 * leaves `tsc --noEmit` at exit 0 over a deliberate type error while the file
 * is still listed in the program. So membership is asserted from the resolved
 * file list, and checking is asserted separately, per file.
 *
 * IT ASKS TYPESCRIPT ABOUT MEMBERSHIP RATHER THAN READING THE CONFIG TEXT. A
 * scan of the `exclude` array measures spelling, and spelling is not the
 * defect: a narrowed `include`, a new pattern, a moved directory or a renamed
 * extension all reopen this with the old text still in place.
 *
 * WHY ONE PACKAGE GETS PROBE FILES AND THE OTHER DOES NOT. The control needs a
 * file the historical exclusion would drop. `site-readiness` has forty of its
 * own, so it is measured entirely against real files and nothing is written
 * into it. That is not tidiness: its vitest `include` is
 * `src/**\/*.test.{ts,tsx}`, the root script runs packages concurrently, and a
 * probe written there is collected by that suite as a test file containing no
 * tests. Measured on a real root run with a filesystem watcher, an earlier
 * version of this file left probes in that tree for 470ms, 370ms and 680ms,
 * and running the suite while they existed failed with "No test suite found in
 * file" on both. `mockup-sandbox` has no tests of its own, so it needs probes,
 * and it can have them safely for one reason only: it declares no `test`
 * script, so no runner ever scans it. That precondition is asserted below
 * rather than assumed, because it is the whole safety argument.
 */

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Resolved from the repo root rather than spawned through `npx`, which costs
 * roughly 700ms per call against roughly 200ms. This file makes six of them,
 * so about 1.4s, which is why the `scripts` package can stay on vitest's
 * default 5s budget.
 */
const tscBin = createRequire(path.join(repoRoot, "package.json")).resolve(
  "typescript/bin/tsc",
);

interface ShownConfig {
  files?: string[];
  include?: string[];
  exclude?: string[];
  compilerOptions?: Record<string, unknown>;
}

/**
 * The resolved project: which files are in it, and the options it ended up
 * with. Bounded, because `execFileSync` blocks the event loop and vitest's own
 * timeout therefore cannot interrupt it; without this a hung compiler would
 * consume the CI job budget instead of failing readably.
 */
function resolveProject(configPath: string): {
  files: string[];
  options: Record<string, unknown>;
} {
  const shown = execFileSync(
    process.execPath,
    [tscBin, "-p", configPath, "--showConfig"],
    { encoding: "utf8", cwd: repoRoot, timeout: 60_000 },
  );
  let parsed: ShownConfig;
  try {
    parsed = JSON.parse(shown) as ShownConfig;
  } catch (cause) {
    throw new Error(
      `could not read the resolved project for ${configPath}. ` +
        "`tsc --showConfig` did not return JSON.",
      { cause },
    );
  }
  const base = path.dirname(configPath);
  return {
    files: (parsed.files ?? []).map((f) => path.resolve(base, f)),
    options: parsed.compilerOptions ?? {},
  };
}

const programFiles = (configPath: string) => resolveProject(configPath).files;

/**
 * Every test file on disk under a package.
 *
 * The pattern is deliberately WIDER than what the runners glob today. A guard
 * that only knows the spellings currently in use goes quiet the day someone
 * adds the first `.spec.ts`, and over-requiring is the safe direction: the
 * worst it can do is demand that a file nobody runs is still typechecked.
 */
function testFilesOnDisk(pkgDir: string): string[] {
  const found: string[] = [];
  const skip = new Set(["node_modules", "dist", "build", ".git"]);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(test|spec)\.(ts|tsx|mts|cts)$/.test(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(pkgDir);
  return found.sort();
}

/**
 * TypeScript honours `@ts-nocheck` only in the leading comment block, so only
 * that region is read. Anything further down is prose about the directive
 * rather than the directive itself, and failing on prose would make this rule
 * unusable in exactly the files that need to discuss it.
 */
function optsOutOfChecking(file: string): boolean {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    if (!/^(\/\/|\/\*|\*)/.test(text)) return false;
    if (/@ts-nocheck\b/.test(text)) return true;
  }
  return false;
}

/**
 * A path this file owns: safe to create, and safe to delete afterwards.
 *
 * Something already at one of these names is almost always a leftover from a
 * run that died before its `finally`, and clearing it is what makes the next
 * run self-heal instead of inheriting the failure. Almost always is not always:
 * `.gitignore` reserves these names but does not make them untrackable, since
 * `git add -f` overrides it. So the one case where deleting would destroy
 * somebody's work is separated out and refused rather than assumed away.
 */
function claimScratchPath(target: string): void {
  if (!fs.existsSync(target)) return;
  const tracked = execFileSync("git", ["ls-files", "--", target], {
    encoding: "utf8",
    cwd: repoRoot,
    timeout: 30_000,
  }).trim();
  if (tracked !== "") {
    throw new Error(
      `${path.relative(repoRoot, target)} is tracked, and this test uses that ` +
        "path as scratch space it deletes. Rename the tracked file: the name " +
        "is reserved in .gitignore for exactly this reason.",
    );
  }
  fs.rmSync(target);
}

/**
 * The package's own config with `**\/*.test.ts` put back into `exclude`, which
 * is the state this guard refuses. It has to sit beside the real one so that
 * `extends` and every relative path resolve identically.
 */
function withHistoricalExclusion<T>(
  pkgDir: string,
  run: (cfg: string) => T,
): T {
  const realPath = path.join(pkgDir, "tsconfig.json");
  const controlPath = path.join(pkgDir, "tsconfig.coverage-control.json");
  const text = fs.readFileSync(realPath, "utf8");
  let real: ShownConfig;
  try {
    real = JSON.parse(text) as ShownConfig;
  } catch (cause) {
    throw new Error(
      `${realPath} is not strict JSON. TypeScript accepts comments and ` +
        "trailing commas in a tsconfig; this control has to re-serialise the " +
        "file, so it does not.",
      { cause },
    );
  }
  real.exclude = [...(real.exclude ?? []), "**/*.test.ts"];
  claimScratchPath(controlPath);
  fs.writeFileSync(controlPath, JSON.stringify(real, null, 2));
  try {
    return run(controlPath);
  } finally {
    fs.rmSync(controlPath, { force: true });
  }
}

/** What restoring the historical exclusion removes from the program. */
function droppedByHistoricalExclusion(pkgDir: string): string[] {
  const configPath = path.join(pkgDir, "tsconfig.json");
  const real = programFiles(configPath);
  const control = new Set(
    withHistoricalExclusion(pkgDir, (cfg) => programFiles(cfg)),
  );
  return real.filter((f) => !control.has(f));
}

const SITE = path.join(repoRoot, "artifacts/site-readiness");
const SANDBOX = path.join(repoRoot, "artifacts/mockup-sandbox");

describe("no front-end test file is outside its typecheck program", () => {
  describe("site-readiness, measured against its own test files", () => {
    it("leaves no test file out of the program", () => {
      const inProgram = new Set(programFiles(path.join(SITE, "tsconfig.json")));
      const missing = testFilesOnDisk(SITE).filter((f) => !inProgram.has(f));

      expect(
        missing.map((f) => path.relative(repoRoot, f)),
        "these test files are outside the resolved program, so nothing " +
          "typechecks them. Check `exclude` for a pattern that matches them " +
          "and `include` for a root that does not cover them.",
      ).toEqual([]);
    });

    /**
     * The floor under the assertion above. `toEqual([])` is also what a walk
     * that found nothing produces, so without this the guard would report
     * clean on a directory it never opened. Both extensions are required
     * because the original defect was precisely that one was covered and the
     * other was not.
     */
    it("actually finds test files, of both extensions", () => {
      const found = testFilesOnDisk(SITE);
      expect(
        found.filter((f) => f.endsWith(".test.ts")).length,
      ).toBeGreaterThan(0);
      expect(
        found.filter((f) => f.endsWith(".test.tsx")).length,
      ).toBeGreaterThan(0);
    });

    /**
     * The instrument can see the defect it exists to catch. Without this, a
     * `resolveProject` that reported every file on disk would satisfy
     * everything above while measuring nothing.
     */
    it("restoring the historical exclusion really drops files, and only .ts ones", () => {
      const dropped = droppedByHistoricalExclusion(SITE);

      expect(
        dropped.filter((f) => f.endsWith(".test.ts")).length,
        "restoring `**/*.test.ts` to `exclude` removed nothing, so this " +
          "comparison cannot detect the very state it exists to refuse.",
      ).toBeGreaterThan(0);
      // The other half of the original defect: it fired on one of two
      // extensions that sit in the same directories.
      expect(dropped.filter((f) => f.endsWith(".test.tsx"))).toEqual([]);
    });
  });

  /**
   * `mockup-sandbox` carries no tests, so its control needs files that do not
   * exist. Writing them is safe here and nowhere else, for the reason asserted
   * first.
   */
  describe("mockup-sandbox, measured against probes", () => {
    it("declares no test script, which is what makes the probes below safe", () => {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(SANDBOX, "package.json"), "utf8"),
      ) as { scripts?: Record<string, string> };

      expect(
        manifest.scripts?.test,
        "this package has gained a test runner, so writing probe files into " +
          "its source tree can now race that runner the way it already did " +
          "in site-readiness. Measure this package against its own real test " +
          "files instead, the way site-readiness is measured above.",
      ).toBeUndefined();
    });

    it("covers a test file of either extension, and drops only the .ts one under the historical exclusion", () => {
      // THE TWO BASENAMES MUST DIFFER. A wildcard `include` keeps only the
      // highest-priority extension when one basename has several, so a pair
      // named `probe.test.ts` and `probe.test.tsx` resolves to the `.ts`
      // alone, and the `.tsx` half then reports a hole that is not there.
      const library = path.join(
        SANDBOX,
        "src",
        "__coverage-probe-library.test.ts",
      );
      const component = path.join(
        SANDBOX,
        "src",
        "__coverage-probe-component.test.tsx",
      );
      // Named as tests and containing none, deliberately: only the NAME is
      // what an exclusion pattern keys on, and a body importing a test runner
      // would tie this to one this package does not have.
      for (const probe of [library, component]) {
        claimScratchPath(probe);
        fs.writeFileSync(probe, "export const probe: number = 1;\n");
      }
      try {
        // The walk and the program are compared against the SAME two files,
        // so a walk that found nothing fails here rather than passing quietly.
        const found = new Set(testFilesOnDisk(SANDBOX));
        expect([library, component].filter((p) => !found.has(p))).toEqual([]);

        const inProgram = new Set(
          programFiles(path.join(SANDBOX, "tsconfig.json")),
        );
        expect([library, component].filter((p) => !inProgram.has(p))).toEqual(
          [],
        );

        expect(droppedByHistoricalExclusion(SANDBOX)).toEqual([library]);
      } finally {
        for (const probe of [library, component]) {
          fs.rmSync(probe, { force: true });
        }
      }
    });
  });

  /**
   * Being in the program is not being checked. This is the half an earlier
   * version of this file claimed in its title and never asserted.
   */
  describe("and every test file in the program is actually checked", () => {
    /**
     * The control for the half below, and it is not redundant: measured, the
     * per-file scan is the ONLY thing that catches a `@ts-nocheck`, so
     * blinding this function to `false` restores the defect with the rest of
     * this file green. It writes to a temp directory rather than the repo,
     * because unlike the membership checks this one resolves no project and so
     * has no relative-path constraint tying it to a package.
     */
    it("the opt-out detector separates the directive from prose about it", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nocheck-control-"));
      try {
        const write = (name: string, body: string) => {
          const file = path.join(dir, name);
          fs.writeFileSync(file, body);
          return file;
        };
        const directive = write(
          "a.ts",
          "// @ts-nocheck\nexport const a = 1;\n",
        );
        const inBlock = write(
          "b.ts",
          "/**\n * @ts-nocheck\n */\nexport const b = 1;\n",
        );
        const clean = write("c.ts", "export const c = 1;\n");
        // The case that makes the rule usable in the files that have to
        // explain it: TypeScript only honours the directive in the leading
        // comment block, so a mention below the first statement is prose.
        const prose = write(
          "d.ts",
          "export const d = 1;\n// never write @ts-nocheck here\n",
        );

        expect(optsOutOfChecking(directive)).toBe(true);
        expect(optsOutOfChecking(inBlock)).toBe(true);
        expect(optsOutOfChecking(clean)).toBe(false);
        expect(optsOutOfChecking(prose)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    for (const [name, pkgDir] of [
      ["site-readiness", SITE],
      ["mockup-sandbox", SANDBOX],
    ] as const) {
      it(`${name}: no test file opts out with @ts-nocheck`, () => {
        const optedOut = testFilesOnDisk(pkgDir).filter(optsOutOfChecking);
        expect(
          optedOut.map((f) => path.relative(repoRoot, f)),
          "these test files are inside the typecheck program and exempt " +
            "themselves from it, which is the same outcome as being excluded " +
            "and is harder to see.",
        ).toEqual([]);
      });

      it(`${name}: the project does not disable checking wholesale`, () => {
        const { options } = resolveProject(path.join(pkgDir, "tsconfig.json"));
        expect(options.noCheck ?? false).toBe(false);
      });
    }
  });
});
