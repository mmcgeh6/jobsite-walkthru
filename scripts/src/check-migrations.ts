/**
 * Guards the two ways a Drizzle migration can be silently ignored.
 *
 * Drizzle decides what to apply by TIMESTAMP, not by hash. In drizzle-orm
 * 0.45.2 (`pg-core/dialect.js`) a migration runs only when
 * `Number(lastDbMigration.created_at) < migration.folderMillis`, where
 * `lastDbMigration` is the single newest applied row. The `hash` column is
 * written to `__drizzle_migrations` and never read back for comparison.
 *
 * So a migration whose `when` sits below one already applied is skipped
 * forever, and editing an already-applied `.sql` file changes nothing on the
 * next deploy. Neither produces an error, a ledger row, or a warning. The
 * column just never exists and the app fails at runtime instead of at deploy.
 *
 * Three checks, in the order they catch things:
 *
 *   1. ORDER      the journal is strictly increasing by `when`
 *   2. REGRESSION no newly added entry sits at or below the newest `when`
 *                 already on the base branch
 *   3. IMMUTABLE  no `.sql` file that exists on the base branch is modified,
 *                 deleted, or renamed
 *
 * Check 2 is the one that matters most and is the least obvious. Check 1 alone
 * does not catch the scenario this guard exists for. Two branches each generate
 * a migration; the one created FIRST merges SECOND. If the rebase is resolved by
 * renumbering so the journal still reads in ascending order, check 1 is happy,
 * but production has already applied the higher timestamp and will skip the
 * lower one for ever. Comparing against the base branch is what sees it.
 */

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

export interface Journal {
  entries: JournalEntry[];
}

/** Reads git. Injected so the checks can be tested without a repository. */
export interface GitAccess {
  /** File content at a ref, or null when the file does not exist there. */
  showFile(ref: string, filePath: string): string | null;
  /** Paths under `pathspec` changed between `ref` and the working tree, by status. */
  changedPaths(ref: string, pathspec: string, filters: string): string[];
  /** Common ancestor of `ref` and HEAD, or null when there is no shared history. */
  mergeBase(ref: string): string | null;
}

export interface Violation {
  check: "order" | "regression" | "immutable";
  message: string;
}

/**
 * The journal is a plain JSON array and drizzle appends to it, so a bad merge
 * shows up here as a lower `when` after a higher one. Compares each entry to
 * its predecessor rather than sorting, because the ORDER of the array is what
 * a human reads and what a conflict resolution rewrites.
 */
export function checkOrder(entries: JournalEntry[]): Violation[] {
  const violations: Violation[] = [];
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!;
    const curr = entries[i]!;
    if (curr.when <= prev.when) {
      violations.push({
        check: "order",
        message:
          `${curr.tag} has when=${curr.when}, which is not above ${prev.tag} (when=${prev.when}).\n` +
          `  Drizzle applies a migration only when its timestamp is above the newest one already applied,\n` +
          `  so ${curr.tag} would be skipped silently on deploy.\n` +
          `  Fix: delete ${curr.tag} and re-run 'pnpm --filter @workspace/db run generate' so it gets a fresh\n` +
          `  timestamp. Never hand-merge a reordered journal.`,
      });
    }
  }
  return violations;
}

/**
 * Every entry this branch ADDS must sit above every entry the base branch
 * already has. The base branch is what production has applied, so an added
 * entry at or below its high-water mark is one production will never run.
 *
 * Keyed by tag, not by idx: a rebase renumbers idx, which is exactly the case
 * where this check has to still work.
 */
export function checkRegression(
  baseEntries: JournalEntry[],
  headEntries: JournalEntry[],
): Violation[] {
  if (baseEntries.length === 0) return [];

  const baseTags = new Set(baseEntries.map((e) => e.tag));
  const baseHighWater = Math.max(...baseEntries.map((e) => e.when));
  const baseNewest = baseEntries.find((e) => e.when === baseHighWater)!;

  return headEntries
    .filter((e) => !baseTags.has(e.tag) && e.when <= baseHighWater)
    .map((e) => ({
      check: "regression" as const,
      message:
        `${e.tag} is new on this branch with when=${e.when}, but the base branch already carries\n` +
        `  ${baseNewest.tag} at when=${baseHighWater}. Production has applied that one, so ${e.tag}\n` +
        `  would be skipped silently and its columns would never exist.\n` +
        `  This is what a rebase does when two branches generate a migration and the older one merges last.\n` +
        `  Fix: delete ${e.tag} and re-run 'pnpm --filter @workspace/db run generate' after rebasing.`,
    }));
}

/**
 * An applied `.sql` file is a historical record, not source. Editing one is a
 * no-op against any database that already ran it, so the edit reaches fresh
 * databases and never reaches production. Deleting or renaming is worse: the
 * journal still names the tag and `drizzle-kit migrate` cannot find the file.
 */
export function checkImmutable(changedSqlPaths: string[]): Violation[] {
  return changedSqlPaths.map((p) => ({
    check: "immutable" as const,
    message:
      `${p} already exists on the base branch and has been modified, deleted, or renamed.\n` +
      `  Every database that already ran it will never see the change, because drizzle compares\n` +
      `  timestamps and never re-reads an applied file. The edit would reach only fresh databases.\n` +
      `  Fix: restore the file and put the change in a NEW migration\n` +
      `  ('pnpm --filter @workspace/db run generate').`,
  }));
}

export function parseJournal(text: string): JournalEntry[] {
  const parsed = JSON.parse(text) as Journal;
  if (!Array.isArray(parsed.entries)) {
    throw new Error("journal has no 'entries' array");
  }
  return parsed.entries;
}

export const JOURNAL_PATH = "lib/db/drizzle/meta/_journal.json";

/**
 * The `:(top)` pathspec magic anchors this at the repository root no matter
 * which directory git is invoked from. Without it the pathspec is relative to
 * the cwd, and `pnpm --filter @workspace/scripts run ...` runs with the cwd set
 * to `scripts/`, so the glob resolves to `scripts/lib/db/drizzle/*.sql`, which
 * matches nothing. The immutability check then finds no changed files and
 * passes on a migration that was in fact edited.
 *
 * That is not hypothetical. It is what this script did until a mutation test
 * edited an applied migration and the check stayed green. `main()` now also
 * runs git at the repository root, which fixes it on its own; the magic prefix
 * stays so that a future caller with a different cwd cannot reintroduce it.
 */
export const MIGRATIONS_GLOB = ":(top)lib/db/drizzle/*.sql";

/**
 * Runs all three checks. Returns every violation rather than the first, so one
 * CI run tells you everything that is wrong.
 */
export function checkMigrations(
  headJournalText: string,
  baseRef: string | null,
  git: GitAccess,
): Violation[] {
  const headEntries = parseJournal(headJournalText);
  const violations = checkOrder(headEntries);

  if (baseRef === null) return violations;

  const baseJournalText = git.showFile(baseRef, JOURNAL_PATH);
  if (baseJournalText !== null) {
    violations.push(
      ...checkRegression(parseJournal(baseJournalText), headEntries),
    );
  }

  violations.push(
    ...checkImmutable(git.changedPaths(baseRef, MIGRATIONS_GLOB, "MDR")),
  );

  return violations;
}

/**
 * `cwd` exists so the integration test can drive these against a throwaway
 * repository. Nothing in production passes it.
 */
export function createGit(cwd?: string): GitAccess {
  return {
    showFile(ref, filePath) {
      try {
        return execFileSync("git", ["show", `${ref}:${filePath}`], {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        return null;
      }
    },
    changedPaths(ref, pathspec, filters) {
      const out = execFileSync(
        "git",
        [
          "diff",
          `--diff-filter=${filters}`,
          "--name-only",
          "--find-renames",
          ref,
          "--",
          pathspec,
        ],
        { cwd, encoding: "utf8" },
      );
      return out.split("\n").filter((line) => line.length > 0);
    },
    mergeBase(ref) {
      try {
        return execFileSync("git", ["merge-base", ref, "HEAD"], {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return null;
      }
    },
  };
}

export const realGit: GitAccess = createGit();

function main(): void {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
  const baseRefInput = process.env.MIGRATION_BASE_REF ?? "origin/main";

  // Every git call runs at the repository root. pnpm runs a package script with
  // the cwd set to that package's directory, so leaving this to inherit
  // process.cwd() silently scopes the pathspec to `scripts/`.
  const git = createGit(repoRoot);

  // No shared history means there is nothing to compare against, which happens
  // on the very first commit and in a shallow clone. Say so loudly instead of
  // passing quietly: a guard that silently degrades to "order only" is worse
  // than no guard, because the green check reads as full coverage.
  const baseRef = git.mergeBase(baseRefInput);
  if (baseRef === null) {
    console.error(
      `check-migrations: cannot find a merge base with '${baseRefInput}'.\n` +
        `  The order check can still run, but the regression and immutability checks cannot.\n` +
        `  In CI this means the checkout is shallow: set 'fetch-depth: 0' on actions/checkout.\n` +
        `  Locally, run 'git fetch origin main' or set MIGRATION_BASE_REF to a ref you have.`,
    );
    process.exit(1);
  }

  const journalText = readFileSync(path.join(repoRoot, JOURNAL_PATH), "utf8");
  const violations = checkMigrations(journalText, baseRef, git);

  if (violations.length === 0) {
    console.log(
      `check-migrations: journal order, timestamp regression, and applied-file immutability all OK ` +
        `(base ${baseRefInput}).`,
    );
    return;
  }

  console.error(
    `check-migrations: ${violations.length} problem(s) found.\n` +
      `A migration in this state is not a build error. It deploys green and then does nothing,\n` +
      `and the column it was supposed to add never exists.\n`,
  );
  for (const v of violations) {
    console.error(`[${v.check}] ${v.message}\n`);
  }
  process.exit(1);
}

// Only run when invoked directly, so the test file can import the checks.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
