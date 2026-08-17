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
 * Five checks:
 *
 *   1. ORDER        the journal is strictly increasing by `when`
 *   2. REGRESSION   no newly added entry sits at or below the newest `when`
 *                   already on the base branch
 *   3. MUTATED      no entry already on the base branch has had its `when`
 *                   changed
 *   4. MISSING-FILE every journal entry has the `.sql` file it names
 *   5. IMMUTABLE    no `.sql` file that exists on the base branch is modified,
 *                   deleted, or renamed
 *
 * Check 2 is the one that matters most and is the least obvious. Check 1 alone
 * does not catch the scenario this guard exists for. Two branches each generate
 * a migration; the one created FIRST merges SECOND. If the rebase is resolved by
 * renumbering so the journal still reads in ascending order, check 1 is happy,
 * but production has already applied the higher timestamp and will skip the
 * lower one for ever. Comparing against the base branch is what sees it.
 */

import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./is-main-module.js";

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
  check: "order" | "regression" | "immutable" | "mutated" | "missing-file";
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

/**
 * An entry already on the base branch has been applied in production. Changing
 * its `when` after the fact re-dates history: raise it above the newest applied
 * timestamp and drizzle offers the same `.sql` up for execution a second time.
 *
 * Neither of the other journal checks sees this. `checkRegression` skips the
 * entry because its tag is already on base, and `checkImmutable` deliberately
 * ignores the journal, which is supposed to change on every migration.
 */
export function checkMutated(
  baseEntries: JournalEntry[],
  headEntries: JournalEntry[],
): Violation[] {
  const baseByTag = new Map(baseEntries.map((e) => [e.tag, e]));

  return headEntries
    .filter((e) => {
      const base = baseByTag.get(e.tag);
      return base !== undefined && base.when !== e.when;
    })
    .map((e) => ({
      check: "mutated" as const,
      message:
        `${e.tag} already exists on the base branch, but its timestamp was changed from ` +
        `${baseByTag.get(e.tag)!.when} to ${e.when}.\n` +
        `  A journal timestamp is the record of when a migration was applied, not a value to edit.\n` +
        `  Raising it above the newest applied timestamp makes drizzle offer the same .sql for\n` +
        `  execution a second time, which fails the deploy on anything not idempotent.\n` +
        `  Fix: restore the original 'when' for ${e.tag}. To change what it does, add a NEW migration.`,
    }));
}

/**
 * Every journal entry names a `.sql` file by tag. If the file is not there,
 * `drizzle-kit migrate` dies at Render's preDeploy step, which is the one place
 * a failure costs a deploy window rather than a CI re-run.
 */
export function checkFilesPresent(
  headEntries: JournalEntry[],
  sqlTags: Set<string>,
): Violation[] {
  return headEntries
    .filter((e) => !sqlTags.has(e.tag))
    .map((e) => ({
      check: "missing-file" as const,
      message:
        `the journal lists ${e.tag} but lib/db/drizzle/${e.tag}.sql does not exist.\n` +
        `  'drizzle-kit migrate' resolves migrations by tag, so this fails at Render's preDeploy\n` +
        `  step rather than here, costing a deploy window.\n` +
        `  Fix: restore the file, or remove the journal entry if the migration was never meant to land.`,
    }));
}

/** `0006_unify_status_taxonomy.sql` -> `0006_unify_status_taxonomy`. */
export function sqlTagsFromFilenames(filenames: string[]): Set<string> {
  return new Set(
    filenames
      .filter((n) => n.endsWith(".sql"))
      .map((n) => n.slice(0, -".sql".length)),
  );
}

/**
 * Validates as it parses. A `when` that is not a finite number makes every
 * comparison in this file evaluate to false, so an entry with a missing or
 * malformed timestamp would sail through all of the checks rather than trip
 * them. Duplicate tags do the same to the tag-keyed lookups.
 */
export function parseJournal(text: string): JournalEntry[] {
  const parsed = JSON.parse(text) as Journal;
  if (!Array.isArray(parsed.entries)) {
    throw new Error("journal has no 'entries' array");
  }

  const seen = new Set<string>();
  for (const e of parsed.entries) {
    if (typeof e?.tag !== "string" || e.tag.length === 0) {
      throw new Error(
        `journal entry has no usable 'tag': ${JSON.stringify(e)}`,
      );
    }
    if (typeof e.when !== "number" || !Number.isFinite(e.when)) {
      throw new Error(
        `journal entry '${e.tag}' has a 'when' that is not a finite number: ${JSON.stringify(e.when)}`,
      );
    }
    if (seen.has(e.tag)) {
      throw new Error(`journal lists '${e.tag}' more than once`);
    }
    seen.add(e.tag);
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
export const MIGRATIONS_DIR = "lib/db/drizzle";
export const MIGRATIONS_GLOB = ":(top)lib/db/drizzle/*.sql";

/**
 * Runs every check. Returns all violations rather than the first, so one CI run
 * tells you everything that is wrong instead of one thing per push.
 */
export function checkMigrations(
  headJournalText: string,
  baseRef: string | null,
  git: GitAccess,
  sqlTags: Set<string>,
): Violation[] {
  const headEntries = parseJournal(headJournalText);
  const violations = [
    ...checkOrder(headEntries),
    ...checkFilesPresent(headEntries, sqlTags),
  ];

  if (baseRef === null) return violations;

  const baseJournalText = git.showFile(baseRef, JOURNAL_PATH);
  if (baseJournalText !== null) {
    const baseEntries = parseJournal(baseJournalText);
    violations.push(
      ...checkRegression(baseEntries, headEntries),
      ...checkMutated(baseEntries, headEntries),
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
  // GitHub sends an all-zero SHA for the first push to a branch, and an unset
  // or empty variable is the local case. Both mean "no prior state", so fall
  // back rather than fail: an all-zero ref has no merge base and would exit 1,
  // which is a false red on a required check.
  const configured = process.env.MIGRATION_BASE_REF?.trim();
  const baseRefInput =
    configured && !/^0{40}$/.test(configured) ? configured : "origin/main";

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
  const sqlTags = sqlTagsFromFilenames(
    readdirSync(path.join(repoRoot, MIGRATIONS_DIR)),
  );
  const violations = checkMigrations(journalText, baseRef, git, sqlTags);

  if (violations.length === 0) {
    console.log(
      `check-migrations: order, regression, mutation, missing files and applied-file immutability ` +
        `all OK (base ${baseRefInput}).`,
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

// Only run when invoked directly, so the test file can import the checks. A
// mismatch here skips main() and exits 0 having checked nothing, which is the
// worst outcome a required check has; the version of this comment that stood
// here said exactly that while the comparison below it had the defect. The
// reasoning, and the measurement, live in is-main-module.ts.
if (isMainModule(import.meta.url)) {
  main();
}
