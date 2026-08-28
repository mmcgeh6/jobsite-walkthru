import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  UnsupportedPatternError,
  compileIgnorePattern,
  partitionByIgnore,
  readPathsIgnore,
} from "./check-deploy-freshness.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const deployYaml = readFileSync(
  path.join(repoRoot, ".github/workflows/deploy.yml"),
  "utf8",
);

describe("compileIgnorePattern", () => {
  /**
   * One row per pattern SHAPE the live filter uses, with the paths that decide
   * each shape's semantics. `matches` and `misses` are both load-bearing: a
   * matcher that says yes to everything passes a matches-only table.
   */
  const table: Array<{ pattern: string; matches: string[]; misses: string[] }> =
    [
      {
        pattern: "**/*.md",
        // The leading **/ also matches a path with no directory part; the filter
        // carries `*.md` as a belt for exactly that case, and the two must agree.
        matches: ["README.md", "docs/GOTCHAS.md", "docs/adr/0001.md"],
        misses: ["README.mdx", "docs/notes.md.bak", "md"],
      },
      {
        pattern: "*.md",
        matches: ["CHANGELOG.md"],
        misses: ["docs/CHANGELOG.md", "CHANGELOG.mdx"],
      },
      {
        pattern: "plans/**",
        matches: ["plans/a.md", "plans/deep/nested/file.ts"],
        misses: ["plans", "myplans/a.md", "artifacts/plans/a.md"],
      },
      {
        pattern: ".github/**",
        matches: [".github/workflows/deploy.yml", ".github/CODEOWNERS"],
        misses: ["artifacts/.github/x", ".githubby/x"],
      },
      {
        pattern: ".prettierrc*",
        matches: [".prettierrc", ".prettierrc.json"],
        misses: ["x.prettierrc", "artifacts/.prettierrc"],
      },
      {
        pattern: "prettier.config.*",
        matches: ["prettier.config.js", "prettier.config.mjs"],
        misses: ["prettierxconfig.js", "artifacts/prettier.config.js"],
      },
      {
        // A literal: the dot must stay a dot, not a wildcard.
        pattern: "render.yaml",
        matches: ["render.yaml"],
        misses: ["renderxyaml", "config/render.yaml"],
      },
    ];

  it.each(table)(
    "$pattern matches what the filter means",
    ({ pattern, matches, misses }) => {
      const re = compileIgnorePattern(pattern);
      for (const m of matches)
        expect(m, `${pattern} should match ${m}`).toMatch(re);
      for (const m of misses)
        expect(re.test(m), `${pattern} should NOT match ${m}`).toBe(false);
    },
  );

  it.each(["!plans/**", "docs/[ab].md", "docs/{a,b}.md"])(
    "refuses %s instead of guessing",
    (pattern) => {
      expect(() => compileIgnorePattern(pattern)).toThrow(
        UnsupportedPatternError,
      );
    },
  );
});

describe("readPathsIgnore", () => {
  it("reads the LIVE deploy filter, so the list is never a copy", () => {
    const patterns = readPathsIgnore(deployYaml);
    expect(patterns.length).toBeGreaterThanOrEqual(10);
    expect(patterns).toContain("docs/**");
    // scripts/ ships inside the production image, so it is deliberately NOT
    // ignored; a filter that starts ignoring it changes what a deploy means and
    // this check's caller should hear about that through a red test, not drift.
    expect(patterns).not.toContain("scripts/**");
  });

  it("every live pattern compiles, so a new shape fails the PR that adds it, not the scheduled run", () => {
    for (const pattern of readPathsIgnore(deployYaml)) {
      expect(() => compileIgnorePattern(pattern), pattern).not.toThrow();
    }
  });

  it("a workflow without the list is a loud failure, not an empty list", () => {
    expect(() =>
      readPathsIgnore("on:\n  push:\n    branches: [main]\n"),
    ).toThrow(/paths-ignore/);
    expect(() =>
      readPathsIgnore("on:\n  push:\n    paths-ignore: []\n"),
    ).toThrow(/paths-ignore/);
  });
});

describe("partitionByIgnore", () => {
  const patterns = readPathsIgnore(deployYaml);

  it("a docs-only gap is a legitimate skip", () => {
    const { ignored, deployable } = partitionByIgnore(
      ["docs/GOTCHAS.md", "CHANGELOG.md", "plans/x.md"],
      patterns,
    );
    expect(deployable).toEqual([]);
    expect(ignored).toHaveLength(3);
  });

  it("one product file in the gap makes it a missed deploy", () => {
    const { deployable } = partitionByIgnore(
      ["docs/GOTCHAS.md", "artifacts/api-server/src/index.ts"],
      patterns,
    );
    expect(deployable).toEqual(["artifacts/api-server/src/index.ts"]);
  });

  it("scripts/ counts as deployable, because the image carries it", () => {
    const { deployable } = partitionByIgnore(
      ["scripts/src/check-deploy-freshness.ts"],
      patterns,
    );
    expect(deployable).toHaveLength(1);
  });
});
