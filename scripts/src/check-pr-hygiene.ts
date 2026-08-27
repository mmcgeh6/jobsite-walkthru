/**
 * Hygiene gate for the surfaces `check-docs-hygiene.ts` cannot see.
 *
 * That gate's own note in the workflow says it plainly: "It cannot see commit messages
 * or pull request bodies, which are the two surfaces that outlive a file. Those stay a
 * reading job." This is that reading job, mechanised, plus the third surface it did not
 * name: the branch name, which the merge commit records.
 *
 *   - a COMMIT MESSAGE is in every clone the moment it is pushed,
 *   - a PULL REQUEST BODY, which the pull request page keeps for good,
 *   - a BRANCH NAME is recorded by the merge commit.
 *
 * WHAT A SQUASH MERGE ACTUALLY KEEPS, measured rather than assumed. This repository
 * sets `squash_merge_commit_message = COMMIT_MESSAGES`, so the squash body is built
 * from the branch's COMMIT MESSAGES and the pull request body is NOT copied into it.
 * The usual claim that a squash merge copies the body describes GitHub's `PR_BODY`
 * setting, which is the default and is not what is configured here. The body is
 * still read, for the reason above and because that setting is one click from
 * changing; but the commit messages are the surface that lands in history, so they
 * are the expensive one. The same wrong sentence stood in all three of our
 * repositories until the settings were read.
 *
 * A file is fixed with a commit. These are fixed by rewriting history, which in a
 * repository with automatic deployment is a one-way door and not something this gate
 * can assume anybody is allowed to do. So the only useful moment is before the merge.
 *
 * IT REUSES `violationsIn` RATHER THAN THE PATTERNS. A commit message has no path, so
 * it is handed a pseudo path ending in `.md`: these surfaces are prose, so the doc-only
 * rules apply exactly as they do in a document. Calling the shipped function is what
 * makes it impossible for this gate and the file scan to disagree about what a rule
 * does, which a second copy of the patterns would guarantee within a release.
 *
 * IT FAILS CLOSED IF IT CANNOT LOOK, for the reason the sibling gate gives: a check
 * that exits 0 having read nothing is worse than no check, because it also removes the
 * suspicion. Reading zero surfaces is a failure, and what it read is printed so the
 * scope of a green run is visible rather than assumed.
 *
 * Usage:  pnpm --filter @workspace/scripts run check:pr-hygiene [-- --base <ref>]
 *
 * In CI the title and body arrive through the environment (PR_TITLE / PR_BODY) because
 * they are not in the git history, and the branch through PR_BRANCH.
 *
 * Exit: 0 clean, 1 findings, 2 the gate could not run.
 */

import { execFileSync } from "node:child_process";

import { clamp, violationsIn } from "./check-docs-hygiene.js";
import { isMainModule } from "./is-main-module.js";

const EXIT_CLEAN = 0;
const EXIT_VIOLATIONS = 1;
const EXIT_COULD_NOT_RUN = 2;

/**
 * Separates one commit's record from the next in `git log` output. An ASCII unit
 * separator, because it is a byte a commit message cannot contain. Splitting on a blank
 * line would cut every message with a paragraph break, which is most of them here.
 */
const RECORD_SEPARATOR = "\u001f";

export interface SurfaceRule {
  id: string;
  pattern: RegExp;
  message: string;
}

export interface Finding {
  where: string;
  rule: string;
  message: string;
  excerpt: string;
}

/**
 * A branch name either records our own scheduling or describes the change. The second
 * is useful to whoever reads the history later; the first names a sprint nobody outside
 * this team can look up, and the merge commit keeps it forever.
 *
 * A card id is allowed in a file as traceability and deliberately NOT here: a branch
 * name is one short phrase with no room for the sentence that makes an id mean
 * anything, so all it can be is a pointer into a system this repository will outlive.
 */
export const BRANCH_RULES: readonly SurfaceRule[] = [
  {
    id: "branch-card-id",
    pattern: /(?:^|[/_-])86[a-z0-9]{7}(?:$|[/_-])/i,
    message:
      "a card id in the branch name. Name the defect or the change instead. The id " +
      "belongs in the pull request body, where a sentence can say what it refers to.",
  },
  {
    id: "branch-process-label",
    pattern: /(?:^|[/_-])(?:sprint|batch|round|phase|wave)[-_]?\d+(?:$|[/_-])/i,
    message:
      "a label from our own scheduling in the branch name. The merge commit keeps it " +
      "forever and it means nothing to a reader outside this team.",
  },
];

/**
 * Rules for these surfaces ONLY, because on the file surface they would report ordinary
 * content often enough to get the whole gate deleted.
 *
 * A bare slash-command with no backticks is our pipeline in a pull request body, and a
 * REST path in a source file. On a pull request body the population is different: we
 * wrote it this minute and nothing in it defines a route. The lookbehind still requires
 * whitespace before the slash, so quoting an endpoint stays legal.
 */
export const PROSE_ONLY_RULES: readonly SurfaceRule[] = [
  {
    id: "pipeline-command-in-prose",
    pattern:
      /(?<=^|\s)\/(?:review|codex|qa|autoplan|learn|ship|card-estimate|office-hours|investigate)\b(?![\w/-])/i,
    message:
      "a command from our authoring pipeline. Say what was checked and what it found; " +
      "the pull request page keeps this body for good.",
  },
];

function fail(reason: string): never {
  console.error(`check-pr-hygiene: GATE COULD NOT RUN - ${reason}`);
  console.error(
    "Treated as a failure. A gate that did not look must never report clean.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}

function git(args: readonly string[]): string {
  return execFileSync("git", args as string[], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

export interface CommitRecord {
  sha: string;
  body: string;
}

/**
 * Commit messages on this branch and not on the base.
 *
 * THE MERGE-BASE CALL IS AN EXISTENCE PROBE, NOT A RANGE FIX. `git log A..B` already
 * means "reachable from B and not from A", so `base..HEAD` and `mergeBase..HEAD` return
 * the identical set. What the call earns is the failure path: `git merge-base` against a
 * ref that does not exist fails here, inside a try, so the caller can exit 2 with a
 * sentence instead of letting `git log` throw a stack trace at an operator.
 */
export function commitMessages(base: string): CommitRecord[] | null {
  let mergeBase: string;
  try {
    mergeBase = git(["merge-base", base, "HEAD"]).trim();
  } catch {
    return null;
  }
  return git([
    "log",
    `--format=%H%n%B${RECORD_SEPARATOR}`,
    `${mergeBase}..HEAD`,
  ])
    .split(RECORD_SEPARATOR)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const [sha, ...rest] = block.split("\n");
      return { sha: sha.trim(), body: rest.join("\n") };
    });
}

/**
 * Every finding in one block of prose. The pseudo path ends in `.md` so the doc-only
 * rules apply: these surfaces are prose, and a review-phase heading in a commit body is
 * the same artefact it is in a document.
 */
export function scanProse(label: string, text: string): Finding[] {
  // `clamp` on BOTH paths, not just the prose-only one. `violationsIn` returns the
  // trimmed line unclamped, because the sibling gate bounds it at report time; this
  // gate prints findings itself, so without this an unbounded pull request body line
  // reaches an Actions log that is retained indefinitely. That is the rule the sibling
  // gate states about itself: bound every path content can take, not the obvious one.
  // A test pins it, and it failed before this line existed.
  const found: Finding[] = violationsIn(`${label}.md`, text).map((v) => ({
    where: `${label} line ${v.line}`,
    rule: v.rule,
    message: v.message,
    excerpt: clamp(v.excerpt),
  }));
  text.split("\n").forEach((line, i) => {
    for (const rule of PROSE_ONLY_RULES) {
      if (rule.pattern.test(line)) {
        found.push({
          where: `${label} line ${i + 1}`,
          rule: rule.id,
          message: rule.message,
          excerpt: clamp(line.trim()),
        });
      }
    }
  });
  return found;
}

function main(): number {
  const args = process.argv.slice(2);
  const flag = args.indexOf("--base");
  const base =
    flag !== -1 ? args[flag + 1] : process.env.PR_BASE || "origin/main";

  const findings: Finding[] = [];
  const surfaces: string[] = [];

  const commits = commitMessages(base);
  if (commits === null) {
    fail(
      `could not resolve a merge base against '${base}'. In CI the checkout needs ` +
        "fetch-depth: 0 so the base branch is present. Locally, fetch it first.",
    );
  }
  surfaces.push(`${commits.length} commit message(s)`);
  for (const { sha, body } of commits) {
    findings.push(...scanProse(`commit ${sha.slice(0, 9)}`, body));
  }

  for (const [label, value] of [
    ["pull request title", process.env.PR_TITLE],
    ["pull request body", process.env.PR_BODY],
  ] as const) {
    if (!value) continue;
    surfaces.push(label);
    findings.push(...scanProse(label, value));
  }

  let branch = process.env.PR_BRANCH ?? "";
  if (!branch) {
    try {
      branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    } catch {
      branch = "";
    }
  }
  if (branch && branch !== "HEAD") {
    surfaces.push(`branch name '${branch}'`);
    for (const rule of BRANCH_RULES) {
      if (rule.pattern.test(branch)) {
        findings.push({
          where: "branch name",
          rule: rule.id,
          message: rule.message,
          excerpt: clamp(branch),
        });
      }
    }
  }

  // The guard that makes a green run mean something. Reading nothing is not a pass.
  if (surfaces.length === 0) fail("read none of the three surfaces");

  if (findings.length === 0) {
    console.log(`check-pr-hygiene: clean (${surfaces.join(", ")})`);
    return EXIT_CLEAN;
  }

  console.error(
    `check-pr-hygiene: ${findings.length} finding(s) across ${surfaces.join(", ")}\n`,
  );
  const byRule = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = byRule.get(f.rule) ?? [];
    list.push(f);
    byRule.set(f.rule, list);
  }
  for (const [id, found] of byRule) {
    console.error(`-- ${id} (${found.length})`);
    console.error(`   ${found[0].message}\n`);
    for (const f of found) {
      console.error(`   ${f.where}`);
      console.error(`     ${f.excerpt}`);
    }
    console.error("");
  }
  console.error(
    "These surfaces are not fixed by a later commit. A commit message and a branch\n" +
      "name are only editable before the merge, the squash commit is built from the\n" +
      "commit messages, and the pull request page keeps its body for good. Reword now.\n" +
      "\n" +
      "A genuine false positive takes the same escape as a file, on that line:\n" +
      "  docs-hygiene-ignore: <why this has to stay>",
  );
  return EXIT_VIOLATIONS;
}

export { RECORD_SEPARATOR };

// Only run when invoked as a program. Importing this must not exit the process, or
// every test that imports it dies before its first assertion. The shared helper rather
// than a hand-rolled comparison, for the reason its own header gives: node resolves
// symlinks on one side of the obvious spelling and not the other, so under a symlinked
// checkout the condition is false and a required check silently becomes a no-op.
if (isMainModule(import.meta.url)) {
  process.exit(main());
}
