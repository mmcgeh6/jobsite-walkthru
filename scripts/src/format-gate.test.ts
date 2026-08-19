import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Structural assertions that the formatting gate is still a gate.
 *
 * `verify` being a required status check makes `format:check` enforced TODAY.
 * Nothing in that arrangement keeps it enforced tomorrow, and the review of the
 * change that introduced it proved the point: deleting the step from ci.yml, or
 * rewriting the root `format:check` script to `echo ok`, left the entire suite
 * and the gate itself green. The gate could be disarmed by editing a file no
 * check reads.
 *
 * This is the same shape as `check-migrations`: a cheap assertion over an
 * artifact a compiler cannot check, living in the one package with no database
 * and no browser so it always runs.
 *
 * It deliberately reads the files as TEXT rather than importing anything. The
 * thing being defended is the content of a workflow and a manifest, so anything
 * that resolved them through a loader would be testing the loader.
 */

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

interface RootManifest {
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const manifest = (): RootManifest =>
  JSON.parse(read("package.json")) as RootManifest;

/**
 * What prettier itself decides about one path.
 *
 * Shells out rather than importing prettier, because `scripts` does not depend
 * on it and adding a dependency here would rewrite pnpm-workspace.yaml
 * wholesale. The binary is the workspace root's, which is where the only
 * prettier in this repo lives.
 */
function fileInfo(relative: string): { ignored: boolean } {
  const out = execFileSync(
    path.join(repoRoot, "node_modules/.bin/prettier"),
    ["--file-info", relative],
    { cwd: repoRoot, encoding: "utf8" },
  );
  return JSON.parse(out) as { ignored: boolean };
}

/**
 * The commands each step of one job runs, in step order.
 *
 * Hand-rolled rather than a YAML parse because `scripts` has three
 * devDependencies and adding a parser for one assertion would rewrite
 * pnpm-workspace.yaml wholesale (see the header of that file).
 *
 * Reading the structure is what makes this honest. A grep for the string
 * "format:check" passes against a ci.yml where the step is deleted and only the
 * comment above it survives, and that comment mentions the script three times.
 * A line beginning `#` cannot match here.
 *
 * The first version of this matched `- run:` only, which cross-model review
 * pointed out is over-fitted: giving the step a `name:`, quoting the command,
 * or using a `run: |` block are all ordinary YAML that would have failed the
 * test without the gate having changed at all. A guard that cries wolf gets
 * deleted, so it handles all four forms.
 */
function stepCommands(workflow: string, jobName: string): string[][] {
  const lines = workflow.split("\n");
  const start = lines.findIndex((l) =>
    new RegExp(`^  ${jobName}:\\s*$`).test(l),
  );
  if (start === -1) return [];

  const steps: string[][] = [];
  let current: string[] | null = null;

  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // A non-blank line at two-space indent starts the next job.
    if (/^ {2}\S/.test(line)) break;
    if (/^\s*-\s/.test(line)) {
      current = [];
      steps.push(current);
    }
    // `- run: x` and a `run: x` belonging to a named step both land here.
    const m = /^(\s*)(?:-\s*)?run:\s*(.*?)\s*$/.exec(line);
    if (!m || current === null) continue;

    const [, indent, rawValue] = m;
    if (/^[|>]/.test(rawValue)) {
      // Block scalar: every following line indented past the key belongs to it.
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === "") continue;
        const deeper = /^(\s*)/.exec(lines[j])?.[1].length ?? 0;
        if (deeper <= indent.length) break;
        current.push(lines[j].trim());
      }
    } else {
      current.push(rawValue.replace(/^["'](.*)["']$/, "$1"));
    }
  }
  return steps;
}

/** Index of the step that runs `command`, or -1. */
function stepRunning(workflow: string, jobName: string, command: string) {
  return stepCommands(workflow, jobName).findIndex((cmds) =>
    cmds.includes(command),
  );
}

const CI = ".github/workflows/ci.yml";
const FORMAT_CHECK = "pnpm run format:check";

describe("the formatting gate is wired into CI", () => {
  it("runs format:check as a step of the verify job", () => {
    expect(
      stepRunning(read(CI), "verify", FORMAT_CHECK),
    ).toBeGreaterThanOrEqual(0);
  });

  it("keeps it in verify rather than a job of its own", () => {
    // `verify` is the required status check on main. A separate job would be
    // advisory until somebody also registered it in branch protection, which
    // is a step outside this repository and therefore easy to never do.
    const workflow = read(CI);
    const jobNames = workflow
      .split("\n")
      .filter((l) => /^ {2}[\w-]+:\s*$/.test(l))
      .map((l) => l.trim().replace(":", ""));
    expect(jobNames).toContain("verify");
    for (const job of jobNames) {
      if (job === "verify") continue;
      expect(stepRunning(workflow, job, FORMAT_CHECK)).toBe(-1);
    }
  });

  it("runs it before the slower steps, so the cheapest failure reports first", () => {
    const workflow = read(CI);
    const format = stepRunning(workflow, "verify", FORMAT_CHECK);
    const typecheck = stepRunning(workflow, "verify", "pnpm run typecheck");
    const test = stepRunning(workflow, "verify", "pnpm run test");
    expect(format).toBeGreaterThanOrEqual(0);
    expect(typecheck).toBeGreaterThan(format);
    expect(test).toBeGreaterThan(format);
  });
});

describe("the workflow reader itself", () => {
  // Tested against literal YAML rather than only the real file, because the
  // real file uses exactly one of these forms. A reader that silently returns
  // nothing for the other three would make every assertion above vacuous the
  // day somebody gives the step a name.
  const job = (steps: string) =>
    `name: CI\n\njobs:\n  verify:\n${steps}  other:\n    steps:\n      - run: echo hi\n`;

  it("reads a bare `- run:` step", () => {
    const y = job("    steps:\n      - run: pnpm run format:check\n");
    expect(stepRunning(y, "verify", "pnpm run format:check")).toBe(0);
  });

  it("reads a named step whose run: is on its own line", () => {
    const y = job(
      "    steps:\n      - name: Formatting\n        run: pnpm run format:check\n",
    );
    expect(stepRunning(y, "verify", "pnpm run format:check")).toBe(0);
  });

  it("reads a quoted command", () => {
    const y = job(`    steps:\n      - run: "pnpm run format:check"\n`);
    expect(stepRunning(y, "verify", "pnpm run format:check")).toBe(0);
  });

  it("reads a `run: |` block, including a command that is not its first line", () => {
    const y = job(
      "    steps:\n      - run: |\n          echo starting\n          pnpm run format:check\n",
    );
    expect(stepRunning(y, "verify", "pnpm run format:check")).toBe(0);
  });

  it("does not read past the end of the job", () => {
    const y = job("    steps:\n      - run: echo nothing\n");
    // `other` runs `echo hi`; verify must not inherit it.
    expect(stepCommands(y, "verify").flat()).toEqual(["echo nothing"]);
  });

  it("keeps step order so the ordering assertion means something", () => {
    const y = job(
      "    steps:\n      - run: first\n      - name: second step\n        run: second\n",
    );
    expect(stepCommands(y, "verify")).toEqual([["first"], ["second"]]);
  });

  it("ignores a commented-out step", () => {
    const y = job(
      "    steps:\n      # - run: pnpm run format:check\n      - run: echo real\n",
    );
    expect(stepRunning(y, "verify", "pnpm run format:check")).toBe(-1);
  });
});

describe("the formatting gate still checks the whole repository", () => {
  it("checks, rather than writes or echoes", () => {
    const script = manifest().scripts?.["format:check"];
    expect(script).toBeDefined();
    expect(script).toMatch(/(^|\s)prettier(\s|$)/);
    expect(script).toMatch(/(^|\s)--check(\s|$)/);
  });

  it("is scoped to the repository root, not to one directory", () => {
    // `prettier --check lib` exits 0 on a repo whose every other file is
    // unformatted. Narrowing the scope disarms the gate exactly as thoroughly
    // as deleting it, and reads as a harmless tidy-up in a diff.
    const script = manifest().scripts?.["format:check"] ?? "";
    const args = script.trim().split(/\s+/).slice(1);
    const paths = args.filter((a) => !a.startsWith("-"));
    expect(paths).toEqual(["."]);
  });

  it("offers the root-anchored fix command", () => {
    // Prettier resolves .prettierignore from the CWD, and every documented
    // command in this repo runs in a package directory via `pnpm --filter`.
    // A bare `prettier --write .` from artifacts/site-readiness reformats the
    // vendored shadcn tree that .prettierignore exists to protect, while the
    // root check stays green. The remedy has to be a root script.
    const script = manifest().scripts?.format;
    expect(script).toBeDefined();
    expect(script).toMatch(/(^|\s)--write(\s|$)/);
    const paths = (script ?? "")
      .trim()
      .split(/\s+/)
      .slice(1)
      .filter((a) => !a.startsWith("-"));
    expect(paths).toEqual(["."]);
  });
});

describe("the formatting gate is pinned to this repository", () => {
  it("has a prettier config at the root", () => {
    // Prettier's config search does not stop at the git root. Without a config
    // here, a .prettierrc in any parent directory of the checkout redefines the
    // standard for local runs while CI on a clean runner uses the defaults, so
    // a required merge gate would mean different things on different machines.
    const found = fs
      .readdirSync(repoRoot)
      .filter(
        (f) => /^\.prettierrc(\..+)?$/.test(f) || /^prettier\.config\./.test(f),
      );
    expect(found.length).toBeGreaterThan(0);
  });

  it("pins prettier to an exact version", () => {
    // Prettier changes its output in minor releases. Ranged, an unrelated
    // `pnpm add` can re-resolve it, turn this gate red repo-wide, and the fix
    // reformats the PDF renderer's source. That moves PDF_LAYOUT_VERSION, which
    // rebuilds every stored PDF including documents a general contractor is
    // already holding. A formatter bump has to be a deliberate commit.
    const declared = manifest().devDependencies?.prettier;
    expect(declared).toBeDefined();
    expect(declared).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("still has files left to check", () => {
    // The assertion this replaced read .prettierignore as TEXT and checked the
    // expected entries were present. Cross-model review pointed out that says
    // nothing about what is EXCLUDED: appending `**` leaves every one of those
    // entries in place, and `prettier --check .` then reports "All matched
    // files use Prettier code style!" having opened nothing. Measured, before
    // this test existed: the gate went green and the whole suite stayed green.
    //
    // So ask prettier what it actually resolves, rather than reading the file
    // and reasoning about it. Run from the repository root on purpose: prettier
    // resolves .prettierignore from the CWD, which is the same trap the `-w` in
    // `pnpm -w run format` exists for.
    for (const target of [
      "package.json",
      "artifacts/api-server/src/index.ts",
      "artifacts/site-readiness/src/main.tsx",
      "lib/api-spec/openapi.yaml",
      "scripts/src/format-gate.test.ts",
    ]) {
      expect({ target, ...fileInfo(target) }).toMatchObject({ ignored: false });
    }
  });

  it("exempts the files a generator rewrites, so the gate blames the right person", () => {
    // Each of these is rewritten wholesale by a command someone runs on purpose
    // (`db generate`, `pnpm add`, codegen, `shadcn add`). Formatting them means
    // the next person to run that command gets a red check for a file they
    // never opened. Asserted through prettier's own resolution rather than as
    // text, so a renamed or reworded entry that stops matching is caught.
    for (const target of [
      "lib/db/drizzle/meta/_journal.json",
      "pnpm-workspace.yaml",
      "lib/api-zod/src/generated/api.ts",
      "artifacts/site-readiness/src/components/ui/button.tsx",
      // git-cliff rewrites this one. Without it here, deleting the
      // .prettierignore line stays green until somebody regenerates the
      // changelog and CI goes red on format:check for a file they never
      // opened, which is the failure this whole section exists to prevent.
      // (review: maintainability specialist)
      "CHANGELOG.md",
    ]) {
      expect({ target, ...fileInfo(target) }).toMatchObject({ ignored: true });
    }
  });
});
