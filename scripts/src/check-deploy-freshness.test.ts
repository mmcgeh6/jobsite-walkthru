import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FETCH_ATTEMPTS,
  UnsupportedPatternError,
  compileIgnorePattern,
  fetchDeployedCommit,
  partitionByIgnore,
  readPathsIgnore,
} from "./check-deploy-freshness.js";
import { spawnGate, withFixtureRepo } from "./test-support.js";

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

  it.each(["!plans/**", "docs/[ab].md", "docs/{a,b}.md", "*.jsx?"])(
    "refuses %s instead of guessing",
    (pattern) => {
      // `?` is refused deliberately: the workflow filter defines it as
      // zero-or-one of the PRECEDING character, not a single-character glob,
      // and a silently wrong reading misjudges whether production is behind.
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

describe("fetchDeployedCommit", () => {
  const sha = "a".repeat(40);
  const respond = (body: unknown, contentLength?: number): Response =>
    ({
      ok: true,
      status: 200,
      headers: new Headers({
        "content-length": String(contentLength ?? JSON.stringify(body).length),
      }),
      text: async () => JSON.stringify(body),
    }) as unknown as Response;

  it("returns a full commit hash, and asks with redirects refused", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return respond({ commit: sha });
    }) as typeof fetch;

    await expect(
      fetchDeployedCommit("https://api.example", { fetchImpl }),
    ).resolves.toBe(sha);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example/api/version");
    // A redirected build stamp is somebody else's build stamp.
    expect(calls[0].init?.redirect).toBe("error");
  });

  it("a build stamp that is not a commit fails once, without retrying", async () => {
    // The version route reports a placeholder word when the host was
    // misconfigured. That is not verifiable and retrying cannot change it, so
    // the failure must surface as "nothing was checked" (the thrown path),
    // never as "known behind" -- and must not burn the retry budget.
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return respond({ commit: "unknown" });
    }) as typeof fetch;

    await expect(
      fetchDeployedCommit("https://api.example", {
        fetchImpl,
        backoffStepMs: 0,
      }),
    ).rejects.toThrow(/not a full commit hash/);
    expect(calls).toBe(1);
  });

  it("a SHORT hash is refused the same way, because it cannot be verified", async () => {
    const fetchImpl = (async () =>
      respond({ commit: "abc1234" })) as typeof fetch;
    await expect(
      fetchDeployedCommit("https://api.example", {
        fetchImpl,
        backoffStepMs: 0,
      }),
    ).rejects.toThrow(/not a full commit hash/);
  });

  it("an erroring endpoint is retried exactly the budget, then fails naming it", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { ok: false, status: 503 } as unknown as Response;
    }) as typeof fetch;

    await expect(
      fetchDeployedCommit("https://api.example", {
        fetchImpl,
        backoffStepMs: 0,
      }),
    ).rejects.toThrow(new RegExp(`after ${FETCH_ATTEMPTS} attempts`));
    expect(calls).toBe(FETCH_ATTEMPTS);
  });

  it("a response too large to be the version payload is refused, not parsed", async () => {
    const fetchImpl = (async () =>
      respond({ commit: sha }, 5_000_000)) as typeof fetch;
    await expect(
      fetchDeployedCommit("https://api.example", {
        fetchImpl,
        backoffStepMs: 0,
      }),
    ).rejects.toThrow(/declared 5000000 bytes/);
  });
});

describe("the red verdicts, as a process against a fixture repository", () => {
  /**
   * The watch exists for its red answers, so each one is pinned through
   * main(): the seams point the gate at a throwaway repository whose history
   * this suite controls, the same way the sibling gates take a root override.
   */
  const FIXTURE_DEPLOY_YAML = [
    "on:",
    "  push:",
    "    branches: [main]",
    "    paths-ignore:",
    '      - "docs/**"',
    '      - "*.md"',
    "",
  ].join("\n");

  const g = (root: string, args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=fixture", "-c", "user.email=fixture@invalid", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  const run = (root: string, deployed: string) =>
    spawnGate({
      repoRoot,
      script: "scripts/src/check-deploy-freshness.ts",
      rootVar: "DEPLOY_FRESHNESS_ROOT",
      root,
      extraEnv: { DEPLOY_FRESHNESS_DEPLOYED: deployed },
    });

  const withHistory = <T>(fn: (root: string) => T): T =>
    withFixtureRepo(
      "deploy-freshness",
      {
        ".github/workflows/deploy.yml": FIXTURE_DEPLOY_YAML,
        "src/app.ts": "export const v = 1;\n",
        "docs/notes.md": "one\n",
      },
      (root) => {
        g(root, ["commit", "-qm", "c1: base"]);
        writeFileSync(path.join(root, "src/app.ts"), "export const v = 2;\n");
        g(root, ["add", "-A"]);
        g(root, ["commit", "-qm", "c2: src change"]);
        writeFileSync(path.join(root, "docs/notes.md"), "two\n");
        g(root, ["add", "-A"]);
        g(root, ["commit", "-qm", "c3: docs change"]);
        return fn(root);
      },
    );

  it("serving the tip is fresh", () => {
    withHistory((root) => {
      const r = run(root, "HEAD");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("fresh");
    });
  }, 20000);

  it("a gap of only ignored paths is a legitimate skip", () => {
    withHistory((root) => {
      const r = run(root, "HEAD~1");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("legitimate skip");
    });
  }, 20000);

  it("a gap with a deployable file is a missed deploy, naming the file", () => {
    withHistory((root) => {
      const r = run(root, "HEAD~2");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("src/app.ts");
      expect(r.stderr).toContain("never fired or never finished");
    });
  }, 20000);

  it("a commit the clone does not contain needs eyes", () => {
    withHistory((root) => {
      const r = run(root, "f".repeat(40));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("does not contain");
    });
  }, 20000);

  it("a commit beside the tip rather than behind it needs eyes", () => {
    withHistory((root) => {
      const base = g(root, ["rev-parse", "HEAD~2"]);
      const tree = g(root, ["rev-parse", "HEAD~2^{tree}"]);
      const side = g(root, ["commit-tree", tree, "-p", base, "-m", "side"]);
      const r = run(root, side);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("not an ancestor");
    });
  }, 20000);

  it("a rename out of a deployable path still shows its deployable side", () => {
    // Rename detection collapses a move to its destination, and a move from
    // src/ into docs/ would then read as a docs-only gap while stale
    // production keeps serving the code the rename removed. --no-renames is
    // what keeps this red, and this test is what keeps --no-renames.
    withHistory((root) => {
      g(root, ["mv", "src/app.ts", "docs/app.md"]);
      g(root, ["commit", "-qm", "c4: moved"]);
      const r = run(root, "HEAD~1");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("src/app.ts");
    });
  }, 20000);
});

describe("the shapes that once lied, pinned as processes", () => {
  const g = (root: string, args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=fixture", "-c", "user.email=fixture@invalid", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  const run = (root: string, deployed: string) =>
    spawnGate({
      repoRoot,
      script: "scripts/src/check-deploy-freshness.ts",
      rootVar: "DEPLOY_FRESHNESS_ROOT",
      root,
      extraEnv: { DEPLOY_FRESHNESS_DEPLOYED: deployed },
    });

  it("a filename with LEADING WHITESPACE keeps it, so its true path is what gets judged", () => {
    // A trim on the diff output once ate the leading space off the first
    // filename, and " docs/x.md" was judged as "docs/x.md": the mangled
    // spelling matches the docs ignore pattern while the true path does not,
    // which turned a missed deploy into a green skip.
    withFixtureRepo(
      "deploy-freshness-ws",
      {
        ".github/workflows/deploy.yml": [
          "on:",
          "  push:",
          "    branches: [main]",
          "    paths-ignore:",
          '      - "docs/**"',
          "",
        ].join("\n"),
        "src/app.ts": "export const v = 1;\n",
      },
      (root) => {
        g(root, ["commit", "-qm", "c1: base"]);
        mkdirSync(path.join(root, " docs"), { recursive: true });
        writeFileSync(path.join(root, " docs/x.md"), "leading space dir\n");
        g(root, ["add", "-A"]);
        g(root, ["commit", "-qm", "c2: file under a leading-space directory"]);
        const r = run(root, "HEAD~1");
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(" docs/x.md");
      },
    );
  }, 20000);

  it("an unreadable filter is exit 2, nothing was checked, never a verdict", () => {
    // The contract the header sells: 1 means production is KNOWN behind, 2
    // means the question went unanswered. Only a process can hold the .catch
    // that draws that line.
    withFixtureRepo(
      "deploy-freshness-e2",
      {
        ".github/workflows/deploy.yml": [
          "on:",
          "  push:",
          "    branches: [main]",
          "    paths-ignore:",
          '      - "docs/[ab].md"',
          "",
        ].join("\n"),
        "src/app.ts": "export const v = 1;\n",
      },
      (root) => {
        g(root, ["commit", "-qm", "c1: base"]);
        writeFileSync(path.join(root, "src/app.ts"), "export const v = 2;\n");
        g(root, ["add", "-A"]);
        g(root, ["commit", "-qm", "c2: src change"]);
        const r = run(root, "HEAD~1");
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("cannot judge paths against");
      },
    );
  }, 20000);
});
