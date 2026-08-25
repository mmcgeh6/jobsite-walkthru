import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every test file in the two front-end packages is inside its package's
 * typecheck program.
 *
 * This exists because it was not true, silently, for months. Both packages
 * excluded a pattern that matched `.test.ts` and did not match `.test.tsx`, so
 * component tests were checked and library tests were not, and nothing anywhere
 * announced the split. What it cost was measured rather than imagined: changing
 * an exported signature left the calling test file on the old one with
 * `typecheck` green, and a fixture annotated as the generated `Finding` type
 * sat three required fields short through three releases because the annotation
 * was never read by a compiler. Widening `exclude` is not the only way back in:
 * one package reached the same state through `include`, which covered `src`
 * alone while two test files sat in a sibling directory.
 *
 * IT ASKS TYPESCRIPT, RATHER THAN READING THE CONFIG. `tsc --showConfig`
 * resolves a project the way a real run does and prints the file list it
 * arrived at, so this measures what is in the program. A scan of the `exclude`
 * array would only measure spelling, and spelling is not the defect: any of a
 * narrowed `include`, a new pattern, a moved directory or a renamed extension
 * produces the same hole with the old text still in place.
 *
 * The control below is load-bearing for the same reason. An assertion that
 * every discovered file is in the program passes trivially if the discovery
 * walks nothing, and a guard that cannot fail is the exact shape of the problem
 * it was written about. So each package is also resolved through a config
 * carrying the historical exclusion, and the run fails unless that one really
 * does drop the files this one keeps.
 */

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Resolved from the repo root rather than spawned as `npx tsc`, which costs
 * about half a second per call against eighty milliseconds. This file makes six
 * of them, and the `scripts` package is deliberately left on vitest's default
 * timeouts.
 */
const tscBin = createRequire(path.join(repoRoot, "package.json")).resolve(
  "typescript/bin/tsc",
);

interface ShownConfig {
  files?: string[];
  include?: string[];
  exclude?: string[];
}

/** The absolute path of every file the project actually resolves to. */
function programFiles(configPath: string): string[] {
  const shown = execFileSync(
    process.execPath,
    [tscBin, "-p", configPath, "--showConfig"],
    { encoding: "utf8", cwd: repoRoot },
  );
  const parsed = JSON.parse(shown) as ShownConfig;
  const base = path.dirname(configPath);
  return (parsed.files ?? []).map((f) => path.resolve(base, f));
}

/** Every `.test.ts` / `.test.tsx` on disk under a package, build output aside. */
function testFilesOnDisk(pkgDir: string): string[] {
  const found: string[] = [];
  const skip = new Set(["node_modules", "dist", "build", ".git"]);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.test\.tsx?$/.test(entry.name)) found.push(full);
    }
  };
  walk(pkgDir);
  return found.sort();
}

/**
 * The package's own config with `**\/*.test.ts` put back into `exclude`, which
 * is the state this guard exists to refuse. Written beside the real one so that
 * every relative path in it, `extends` included, resolves identically.
 */
function withHistoricalExclusion<T>(
  pkgDir: string,
  run: (cfg: string) => T,
): T {
  const realPath = path.join(pkgDir, "tsconfig.json");
  const controlPath = path.join(pkgDir, "tsconfig.coverage-control.json");
  const real = JSON.parse(fs.readFileSync(realPath, "utf8")) as ShownConfig;
  real.exclude = [...(real.exclude ?? []), "**/*.test.ts"];
  fs.writeFileSync(controlPath, JSON.stringify(real, null, 2));
  try {
    return run(controlPath);
  } finally {
    fs.rmSync(controlPath, { force: true });
  }
}

const PACKAGES = [
  "artifacts/site-readiness",
  "artifacts/mockup-sandbox",
] as const;

describe("every front-end test file is typechecked", () => {
  for (const pkg of PACKAGES) {
    const pkgDir = path.join(repoRoot, pkg);
    const configPath = path.join(pkgDir, "tsconfig.json");

    it(`${pkg}: the config leaves no test file out of the program`, () => {
      const inProgram = new Set(programFiles(configPath));
      const missing = testFilesOnDisk(pkgDir).filter((f) => !inProgram.has(f));

      expect(
        missing.map((f) => path.relative(repoRoot, f)),
        `${pkg}/tsconfig.json resolves to a program that leaves these test ` +
          "files out, so nothing typechecks them. Check `exclude` for a " +
          "pattern that matches them and `include` for a root that does not " +
          "cover them.",
      ).toEqual([]);
    });

    /**
     * The discovery half, proven separately. `toEqual([])` above is also what a
     * walk that found nothing produces, so without this the guard would report
     * clean on a package it never opened.
     */
    it(`${pkg}: the control config really does drop a test file`, () => {
      // THE TWO BASENAMES MUST DIFFER. A wildcard `include` keeps only the
      // highest-priority extension when one basename has several, so a pair
      // named `probe.test.ts` and `probe.test.tsx` resolves to the `.ts` alone
      // and the `.tsx` half of this check reports a hole that is not there.
      const probes = [
        path.join(pkgDir, "src", "__coverage-probe-library.test.ts"),
        path.join(pkgDir, "src", "__coverage-probe-component.test.tsx"),
      ];
      // Named as tests and containing none, deliberately. Only the NAME is
      // what an exclusion pattern keys on, and a body importing a test runner
      // would tie this to whichever one each package happens to have.
      for (const probe of probes) {
        fs.writeFileSync(probe, "export const probe: number = 1;\n");
      }
      try {
        const kept = new Set(programFiles(configPath));
        const dropped = withHistoricalExclusion(pkgDir, (cfg) => {
          const files = new Set(programFiles(cfg));
          return probes.filter((p) => !files.has(p));
        });

        // The real config keeps BOTH, which is the fix.
        expect(probes.filter((p) => !kept.has(p))).toEqual([]);
        // The historical one keeps the `.tsx` and drops the `.ts`, which is
        // both halves of the original defect: it fired, and it fired only on
        // one of two extensions that sit in the same directories.
        expect(dropped).toEqual([probes[0]]);
      } finally {
        for (const probe of probes) fs.rmSync(probe, { force: true });
      }
    });
  }

  /**
   * `mockup-sandbox` carries no tests today, so its assertions above run
   * against the probes alone. This one is about the package that has them, and
   * it fails if the walk stops finding either extension: the whole defect was
   * one extension being covered and the other not, so a run that saw only
   * `.test.tsx` files would report clean while measuring nothing.
   */
  it("site-readiness is discovered with both extensions present", () => {
    const found = testFilesOnDisk(
      path.join(repoRoot, "artifacts/site-readiness"),
    );
    expect(found.filter((f) => f.endsWith(".test.ts")).length).toBeGreaterThan(
      0,
    );
    expect(found.filter((f) => f.endsWith(".test.tsx")).length).toBeGreaterThan(
      0,
    );
  });
});
