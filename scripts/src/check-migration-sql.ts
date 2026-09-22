/**
 * Reads the migration SQL this branch adds, and refuses the lock-taking shapes
 * the linter recognises, plus one it lets through.
 *
 * WHY A LINTER AND NOT A REVIEW. Migrations run at Render's preDeploy step,
 * against the live database, before the new image serves. A queued
 * `ACCESS EXCLUSIVE` request blocks every later READER as well as every writer,
 * so a statement that takes one for the duration of a rewrite stalls the
 * product rather than slowing the deploy. `lib/db/src/migrate.ts` bounds how
 * long the connection may WAIT for a lock and how long any one statement may
 * run; neither of those can say anything about what the statement then does
 * once it holds the lock. That is what this reads.
 *
 * WHAT IT DOES NOT SEE. The linter's rules are about DDL. It reports nothing
 * for `LOCK TABLE`, an `UPDATE` or `DELETE` over a whole table, `TRUNCATE`, or
 * DDL inside a `DO $$` body, all measured, so a green run says the DDL shapes
 * it knows are absent and nothing more.
 *
 * IT READS THE CHANGE SET, NOT THE DIRECTORY, and that is a requirement rather
 * than an optimisation. Nine of the thirty-two migrations already applied here
 * produce findings, all of them genuine and all of them historical: an applied
 * `.sql` is a record, and editing one is a no-op against every database that
 * ran it. A gate over the directory could never be green, and a gate that can
 * never be green is deleted.
 *
 * THE FILE SET IS NOT "CHANGED .SQL FILES". A `.sql` committed on an earlier
 * branch and ACTIVATED by a journal entry this branch adds changes no SQL at
 * all, and it is exactly as live as one written today. The set is the union.
 *
 * FOUR WAYS THIS COULD REPORT GREEN HAVING READ NOTHING, each closed here and
 * each measured against the real binary rather than assumed:
 *
 *   - a path in the set matching no file. Given one real path and one that
 *     matches nothing, the linter prints "Found 0 issues in 1 file" and exits
 *     0. So each file is linted in its OWN invocation, where a path that
 *     matches nothing is the whole set and the linter says so and exits 1.
 *   - the linter not being installed, or its configuration disarming every
 *     rule. A positive control runs on every invocation, including one whose
 *     file set is empty, and must produce its expected finding.
 *   - an opt-out marker that suppresses more than it says. A bare
 *     `-- squawk-ignore-file` suppresses EVERY rule in the file, measured, and
 *     reads like a narrow exception.
 *   - an undeterminable base. The change set is then unknown, and linting the
 *     whole directory is not available for the reason above, so this exits 2
 *     rather than passing.
 *
 * Exit codes follow the other gates in this directory: 1 is a genuine finding,
 * 2 is "nothing was checked", which must never be readable as a pass.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  JOURNAL_PATH,
  MIGRATIONS_DIR,
  MIGRATIONS_GLOB,
  createGit,
  parseJournal,
  type GitAccess,
} from "./check-migrations.js";
import { isMainModule } from "./is-main-module.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export interface Violation {
  check:
    | "lint"
    | "ignore-without-reason"
    | "ignore-names-no-rule"
    | "ignore-separator"
    | "ignore-placement"
    | "ignore-malformed"
    | "concurrently"
    | "unreadable"
    | "positive-control";
  message: string;
}

/**
 * The checks that mean the gate could not do its job, as opposed to the ones
 * that mean it did and found something. They exit 2, because a gate that
 * checked nothing has to be distinguishable from a clean run.
 */
const BLIND_CHECKS = new Set<Violation["check"]>([
  "unreadable",
  "positive-control",
]);

/**
 * How an exception to a rule states its reason.
 *
 * It mirrors the docs gate's `docs-hygiene-ignore: <reason>`: an opt-out with
 * no stated reason is indistinguishable at review time from a rule somebody
 * quietly switched off, so the reason is required rather than encouraged.
 *
 * IT MUST NOT BEGIN WITH THE LINTER'S OWN MARKER WORD, which is why it is not
 * spelled `squawk-ignore-reason`. Measured: the linter prefix-matches
 * `squawk-ignore` and reads whatever follows as a comma separated list of rule
 * names, so a reason written that way raises `unused-ignore` once per phrase
 * while suppressing nothing.
 */
export const IGNORE_REASON_PREFIX = "-- ignore-reason:";

/** The rule the positive control fixture must trip on every run. */
export const POSITIVE_CONTROL_RULE = "require-concurrent-index-creation";

const POSITIVE_CONTROL_FILE = path.join(
  moduleDir,
  "migration-sql-positive-control.sql",
);

/**
 * Runs the linter. Injected so the checks can be driven without spawning, and
 * so a test can drive the "it produced nothing" case that no fixture can.
 */
export interface SquawkAccess {
  /** Whatever the linter wrote, for ONE file. */
  lint(absolutePath: string): string;
}

/**
 * The real binary, with the repository's own configuration.
 *
 * BOTH PATHS ARE ABSOLUTE AND BOTH ARE RESOLVED FROM THIS FILE. `pnpm --filter`
 * runs a package script with the working directory set to that package, so a
 * relative config path resolves under `scripts/` and the linter silently falls
 * back to its own defaults, which arms the rules this repository has decided
 * against and disarms `assume_in_transaction`.
 */
export function createSquawk(): SquawkAccess {
  const bin = path.join(moduleDir, "..", "node_modules", ".bin", "squawk");
  const config = path.join(moduleDir, "../..", ".squawk.toml");
  return {
    lint(absolutePath) {
      return lintOutput(
        spawnSync(bin, ["--reporter", "json", "-c", config, absolutePath], {
          encoding: "utf8",
          timeout: 60_000,
          // The default is 1MB, and a file with enough findings would overflow
          // it and read as a linter that did not answer.
          maxBuffer: 64 * 1024 * 1024,
        }),
      );
    },
  };
}

/**
 * What one invocation said. Findings come from stdout alone, so a notice a
 * later release prints on stderr cannot make every run unparseable; when stdout
 * is not findings, both streams are carried so the refusal can say why.
 */
export function lintOutput(result: {
  stdout: string;
  stderr: string;
  error?: Error;
  signal: NodeJS.Signals | null;
}): string {
  if (result.error) return `could not run the linter: ${result.error.message}`;
  if (result.signal) return `the linter was killed by ${result.signal}`;
  const stdout = result.stdout.trim();
  return stdout.startsWith("[") ? stdout : `${result.stdout}${result.stderr}`;
}

interface Finding {
  file: string;
  line: number;
  rule_name: string;
  message: string;
}

/**
 * What one invocation said, or null when it did not answer in findings at all.
 *
 * A non-JSON answer is every way the linter can fail to lint: a path matching
 * no file, a missing binary, an unreadable configuration. The caller must treat
 * that as "nothing was checked" rather than as an empty result, which is the
 * whole reason this returns null instead of `[]`.
 */
function parseFindings(output: string): Finding[] | null {
  const trimmed = output.trim();
  if (!trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? (parsed as Finding[]) : null;
  } catch {
    return null;
  }
}

/**
 * Is the linter armed at all?
 *
 * A linter reporting nothing and a repository with nothing wrong produce the
 * same output, and the first is reachable through an uninstalled binary, a
 * configuration that excludes everything, or a rule renamed upstream. The
 * control is a fixture whose single statement must trip a named rule, so an
 * empty answer here is a failure rather than a pass.
 */
export function positiveControl(squawk: SquawkAccess): Violation[] {
  const findings = parseFindings(squawk.lint(POSITIVE_CONTROL_FILE));
  if (findings?.some((f) => f.rule_name === POSITIVE_CONTROL_RULE)) return [];
  return [
    {
      check: "positive-control",
      message:
        `the linter did not report ${POSITIVE_CONTROL_RULE} against its own control fixture.\n` +
        `  NOTHING was checked. This is not a pass: the same silence is what a clean\n` +
        `  repository produces, so the two are told apart here rather than in a log.\n` +
        `  Look at the binary, at .squawk.toml, and at whether that rule still has this name.`,
    },
  ];
}

const MARKER = /^--\s*squawk-ignore(-file)?\b(.*)$/;
const RULE_LIST = /^\s+[a-z0-9-]+(\s*,\s*[a-z0-9-]+)*\s*$/;

/**
 * The rules about opt-out markers, which the linter itself cannot enforce.
 *
 * Most of them are about a marker that suppresses MORE than it appears to.
 * A bare `-- squawk-ignore-file` silences every rule in the file, measured: two
 * violations became zero findings. The colon spelling silences nothing at all
 * while reading like a suppression, also measured: the linter reads the rule
 * name as part of an unparseable list, raises `unused-ignore`, and still raises
 * the rule.
 *
 * ONLY ONE SPELLING IS ACCEPTED: the marker alone on its own `--` line. The
 * linter also honours it inside a block comment, split over the lines of one,
 * and trailing a statement, all measured, and a bare `/* squawk-ignore-file *\/`
 * silences the whole file. Parsing every form the linter reads would be a
 * second parser to keep in step with the first, so any other occurrence of the
 * marker word is refused, including one in prose, which is the safe direction
 * to be wrong in.
 */
export function checkIgnoreMarkers(
  file: string,
  contents: string,
): Violation[] {
  const lines = contents.split("\n");
  const violations: Violation[] = [];

  lines.forEach((line, index) => {
    const where = `${file}:${index + 1}`;
    const match = MARKER.exec(line.trim());
    if (!match) {
      if (line.includes("squawk-ignore")) {
        violations.push({
          check: "ignore-placement",
          message:
            `${where} carries the opt-out marker somewhere other than alone on its own '--' line.\n` +
            `  The linter honours it there too, in a block comment or after a statement, and\n` +
            `  this gate cannot hold that form to a named rule and a stated reason.\n` +
            `  Fix: put '-- squawk-ignore <rule>' on its own line directly above the statement,\n` +
            `  with '${IGNORE_REASON_PREFIX} <why>' on the line above that.`,
        });
      }
      return;
    }

    const [, wholeFile, rest] = match;

    if (rest.startsWith(":")) {
      violations.push({
        check: "ignore-separator",
        message:
          `${where} separates the marker from its rule with a colon, which suppresses nothing.\n` +
          `  The linter reads everything after the marker as rule names, so the colon becomes\n` +
          `  part of the first name: it raises 'unused-ignore' AND raises the rule anyway.\n` +
          `  Fix: a space, as in '-- squawk-ignore ${POSITIVE_CONTROL_RULE}'.`,
      });
      return;
    }

    if (rest.trim().length === 0) {
      violations.push({
        check: "ignore-names-no-rule",
        message:
          `${where} names no rule, so it silences every rule ${wholeFile ? "in this file" : "on the next statement"}.\n` +
          `  That reads as a narrow exception and is not one: what it covers is no longer\n` +
          `  checked for anything, including a rule written after the marker was added.\n` +
          `  Fix: name the rules, as in '-- squawk-ignore ${POSITIVE_CONTROL_RULE}'.`,
      });
      return;
    }

    if (!RULE_LIST.test(rest)) {
      violations.push({
        check: "ignore-malformed",
        message:
          `${where} carries something after the marker that is not a list of rule names.\n` +
          `  The linter cuts a marker at a trailing '--' and reads what is left, so\n` +
          `  '-- squawk-ignore-file -- <rule>' is, to it, the bare marker that silences everything.\n` +
          `  Fix: rule names only, comma separated; the reason goes on the line above.`,
      });
      return;
    }

    const above = index === 0 ? "" : lines[index - 1]!.trim();
    const reason = above.startsWith(IGNORE_REASON_PREFIX)
      ? above.slice(IGNORE_REASON_PREFIX.length).trim()
      : "";
    if (reason.length === 0) {
      violations.push({
        check: "ignore-without-reason",
        message:
          `${where} switches a rule off without saying why.\n` +
          `  A marker with no reason is indistinguishable at review time from a rule somebody\n` +
          `  quietly stopped applying, so it suppresses nothing here.\n` +
          `  Fix: put '${IGNORE_REASON_PREFIX} <why this migration is safe>' on the line directly above it.`,
      });
    }
  });

  return violations;
}

/**
 * CONCURRENTLY, refused here because the linter lets it through.
 *
 * drizzle applies every pending migration inside ONE transaction, and
 * CONCURRENTLY cannot run inside one, so a migration using it fails the deploy
 * at the preDeploy step, every time. Measured against the real binary with
 * `assume_in_transaction` on: a one-statement `CREATE INDEX CONCURRENTLY IF NOT
 * EXISTS` file and any `DROP INDEX CONCURRENTLY` produce no finding at all. It
 * is also the fix the linter's own hint names for a plain CREATE INDEX, which
 * is how somebody would write one.
 *
 * Comments, string literals and quoted identifiers are blanked first, keeping
 * line numbers, because a header saying why CONCURRENTLY is not used is prose
 * rather than SQL. A dollar-quoted body is kept whole: a DO block executes it.
 * REFRESH MATERIALIZED VIEW CONCURRENTLY is the one form Postgres allows in a
 * transaction.
 */
export function checkConcurrently(file: string, contents: string): Violation[] {
  const code = blankNonCode(contents);
  const lines = new Set<number>();
  for (const match of code.matchAll(/\bconcurrently\b/gi)) {
    const before = code.slice(0, match.index);
    if (/\brefresh\s+materialized\s+view\s+$/i.test(before)) continue;
    lines.add(before.split("\n").length);
  }

  const violations: Violation[] = [];
  lines.forEach((line) => {
    const index = line - 1;
    violations.push({
      check: "concurrently",
      message:
        `${file}:${index + 1} uses CONCURRENTLY, which cannot run inside a transaction.\n` +
        `  Every pending migration here runs inside one transaction, so this fails the deploy\n` +
        `  at the preDeploy step. The linter does not report it.\n` +
        `  Fix: the plain statement, with '${IGNORE_REASON_PREFIX} <why the table is small enough>'\n` +
        `  and '-- squawk-ignore <rule>' above it, the way migration 0030 reasons about its index.`,
    });
  });
  return violations;
}

/** Postgres nests block comments, so a depth rather than a regex. */
function blankNonCode(sql: string): string {
  const out = sql.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      blank(i, stop);
      i = stop;
    } else if (rest.startsWith("/*")) {
      let depth = 0;
      let j = i;
      while (j < sql.length) {
        if (sql.startsWith("/*", j)) (depth++, (j += 2));
        else if (sql.startsWith("*/", j)) {
          j += 2;
          if (--depth === 0) break;
        } else j++;
      }
      blank(i, j);
      i = j;
    } else if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i]!;
      const escapes = quote === "'" && /[eE]$/.test(sql.slice(0, i));
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === "\\") j += 2;
        else if (sql[j] === quote && sql[j + 1] === quote) j += 2;
        else if (sql[j] === quote) break;
        else j++;
      }
      blank(i, j + 1);
      i = j + 1;
    } else {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (tag && !/[A-Za-z0-9_$]$/.test(sql.slice(0, i))) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        i = close === -1 ? sql.length : close + tag[0].length;
      } else i++;
    }
  }
  return out.join("");
}

/** The journal tags present on this branch and not on the base branch. */
export function addedJournalTags(
  baseJournalText: string,
  headJournalText: string,
): string[] {
  const baseTags = new Set(parseJournal(baseJournalText).map((e) => e.tag));
  return parseJournal(headJournalText)
    .map((e) => e.tag)
    .filter((tag) => !baseTags.has(tag));
}

/** Changed SQL, plus the SQL those newly journalled tags name. Sorted, unique. */
export function migrationFileSet(
  changedSqlPaths: string[],
  addedTags: string[],
): string[] {
  return [
    ...new Set([
      ...changedSqlPaths,
      ...addedTags.map((tag) => `${MIGRATIONS_DIR}/${tag}.sql`),
    ]),
  ].sort();
}

export interface CheckOptions {
  repoRoot: string;
  baseRef: string;
  git: GitAccess;
  squawk: SquawkAccess;
}

export interface CheckResult {
  violations: Violation[];
  /** The files that were really read, for the report. */
  linted: string[];
}

export function checkMigrationSql(options: CheckOptions): CheckResult {
  const { repoRoot, baseRef, git, squawk } = options;
  const violations = positiveControl(squawk);

  const headJournal = readFileSync(path.join(repoRoot, JOURNAL_PATH), "utf8");
  const baseJournal = git.showFile(baseRef, JOURNAL_PATH);
  // A base with no journal at all leaves no way to say which tags are new, and
  // guessing "all of them" would lint every migration ever applied.
  if (baseJournal === null) {
    return {
      violations: [
        ...violations,
        {
          check: "unreadable",
          message:
            `${JOURNAL_PATH} does not exist at ${baseRef}, so which migrations this branch adds\n` +
            `  cannot be determined. NOTHING was checked. This is not a pass.`,
        },
      ],
      linted: [],
    };
  }

  const files = migrationFileSet(
    git.changedPaths(baseRef, MIGRATIONS_GLOB, "ACMR"),
    addedJournalTags(baseJournal, headJournal),
  );

  const linted: string[] = [];
  for (const file of files) {
    let contents: string;
    try {
      contents = readFileSync(path.join(repoRoot, file), "utf8");
    } catch {
      violations.push({
        check: "unreadable",
        message:
          `${file} is in the change set and is not on disk.\n` +
          `  The journal names it, so the deploy would fail at Render's preDeploy step.\n` +
          `  NOTHING was checked for this file. This is not a pass.`,
      });
      continue;
    }

    violations.push(
      ...checkIgnoreMarkers(file, contents),
      ...checkConcurrently(file, contents),
    );

    // ONE FILE PER INVOCATION. Given several paths the linter drops the ones
    // that match nothing as long as one matches, and reports success; alone, a
    // path that matches nothing is the whole set and it says so.
    const findings = parseFindings(squawk.lint(path.join(repoRoot, file)));
    if (findings === null) {
      violations.push({
        check: "unreadable",
        message:
          `the linter did not answer for ${file}.\n` +
          `  NOTHING was checked for this file. This is not a pass.`,
      });
      continue;
    }

    linted.push(file);
    for (const finding of findings) {
      violations.push({
        check: "lint",
        message:
          `${file}:${finding.line + 1} [${finding.rule_name}] ${finding.message}\n` +
          `  This runs at the preDeploy step against the live database, and the lock it takes\n` +
          `  is held until the whole migration run commits.\n` +
          (/concurrent/.test(finding.rule_name)
            ? `  CONCURRENTLY is not the fix here: every pending migration runs in one transaction,\n` +
              `  where it cannot run.\n`
            : "") +
          `  If it is safe here, say why: put '${IGNORE_REASON_PREFIX} <reason>' above\n` +
          `  '-- squawk-ignore ${finding.rule_name}'.`,
      });
    }
  }

  return { violations, linted };
}

/** 0 clean, 1 a finding, 2 when any part of the set was not checked. */
export function exitCodeFor(violations: readonly Violation[]): number {
  if (violations.length === 0) return 0;
  return violations.some((v) => BLIND_CHECKS.has(v.check)) ? 2 : 1;
}

function refuse(message: string): never {
  console.error(`check-migration-sql: ${message}`);
  process.exit(2);
}

function main(): void {
  // MIGRATION_SQL_ROOT exists so the tests can run this exactly as CI does,
  // against a throwaway repository. Nothing in CI sets it.
  const repoRoot =
    process.env.MIGRATION_SQL_ROOT ?? path.resolve(moduleDir, "../..");

  // The same variable the sibling migration gate reads, because it is the same
  // question: what did this branch change. An all-zero SHA is what GitHub sends
  // for a branch's first push, and it is NOT treated as "compare with the
  // integration branch" here: on a push to that branch, that comparison is HEAD
  // against itself, which finds no changed files and passes having read none.
  const configured = process.env.MIGRATION_BASE_REF?.trim();
  if (configured && /^0{40}$/.test(configured)) {
    refuse(
      "the base is an all-zero SHA, so the change set cannot be determined.\n" +
        "  NOTHING was checked. This is not a pass: linting the whole directory is not\n" +
        "  available, because an applied migration is a record rather than source.",
    );
  }
  const baseRefInput =
    configured && configured.length > 0 ? configured : "origin/main";

  const git = createGit(repoRoot);
  const baseRef = git.mergeBase(baseRefInput);
  if (baseRef === null) {
    refuse(
      `cannot find a merge base with '${baseRefInput}'.\n` +
        `  NOTHING was checked. This is not a pass.\n` +
        `  In CI this means the checkout is shallow: set 'fetch-depth: 0' on actions/checkout.\n` +
        `  Locally, run 'git fetch origin main' or set MIGRATION_BASE_REF to a ref you have.`,
    );
  }

  let result: CheckResult;
  try {
    result = checkMigrationSql({
      repoRoot,
      baseRef,
      git,
      squawk: createSquawk(),
    });
  } catch (err) {
    refuse(
      `${err instanceof Error ? err.message : String(err)}\n` +
        `  NOTHING was checked. This is not a pass.`,
    );
  }

  if (result.violations.length === 0) {
    console.log(
      result.linted.length === 0
        ? `check-migration-sql: no migration SQL changed since ${baseRefInput}.`
        : `check-migration-sql: ${result.linted.join(", ")} OK (base ${baseRefInput}).`,
    );
    return;
  }

  console.error(
    `check-migration-sql: ${result.violations.length} problem(s) found.\n` +
      `A migration in this state deploys green and then holds a lock on a live table.\n`,
  );
  for (const violation of result.violations) {
    console.error(`[${violation.check}] ${violation.message}\n`);
  }
  process.exit(exitCodeFor(result.violations));
}

// Only run when invoked directly, so the test file can import the checks. The
// obvious spelling of this condition skips main() and exits 0 having checked
// nothing; the measurement is in is-main-module.ts.
if (isMainModule(import.meta.url)) {
  main();
}
