/**
 * The migration SQL gate's own tests.
 *
 * Two halves, and they are separate on purpose. The rules about opt-out
 * markers are pure text and are driven directly. Everything about WHICH files
 * are linted, and whether the linter is armed at all, is driven through a
 * throwaway repository and the REAL linter binary, because both of those are
 * places where a gate reports green having read nothing.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  IGNORE_REASON_PREFIX,
  POSITIVE_CONTROL_RULE,
  addedJournalTags,
  checkConcurrently,
  checkIgnoreMarkers,
  checkMigrationSql,
  createSquawk,
  exitCodeFor,
  lintOutput,
  migrationFileSet,
  positiveControl,
  type SquawkAccess,
  type Violation,
} from "./check-migration-sql.js";
import { createGit } from "./check-migrations.js";
import { scrubbedGitEnv, spawnGate, withFixtureRepo } from "./test-support.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const REASON = `${IGNORE_REASON_PREFIX} the table holds nine rows, so the build is microseconds`;

const journalOf = (...tags: string[]) =>
  JSON.stringify(
    {
      version: "7",
      dialect: "postgresql",
      entries: tags.map((tag, idx) => ({
        idx,
        version: "7",
        when: 1784863221672 + idx,
        tag,
        breakpoints: true,
      })),
    },
    null,
    2,
  );

describe("the opt-out marker rules", () => {
  it("accepts a marker that names a rule and carries a reason above it", () => {
    const contents = [
      "-- an ordinary prose header",
      REASON,
      "-- squawk-ignore require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)).toEqual([]);
  });

  it("accepts the whole-file form with a rule and a reason", () => {
    const contents = [
      REASON,
      "-- squawk-ignore-file require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)).toEqual([]);
  });

  it("refuses a whole-file marker that names no rule", () => {
    const contents = [
      REASON,
      "-- squawk-ignore-file",
      "CREATE TABLE x();",
    ].join("\n");
    const violations = checkIgnoreMarkers("0031_x.sql", contents);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("ignore-names-no-rule");
    expect(violations[0]!.message).toContain("every rule");
  });

  it("refuses a statement marker that names no rule", () => {
    const contents = [REASON, "-- squawk-ignore", "CREATE TABLE x();"].join(
      "\n",
    );
    const violations = checkIgnoreMarkers("0031_x.sql", contents);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("ignore-names-no-rule");
    // The statement form covers the next statement, not the file, and the
    // message has to say which one it is looking at.
    expect(violations[0]!.message).toContain("the next statement");
    expect(violations[0]!.message).not.toContain("this file");
  });

  /**
   * The linter cuts a marker at a trailing `--` and reads what is left, so
   * `-- squawk-ignore-file -- <rule>` is the bare whole-file marker to it,
   * measured: two findings became none. Anything after the marker that is not a
   * plain list of rule names is refused rather than guessed at.
   */
  it.each([
    [
      "a trailing comment after the marker",
      "-- squawk-ignore-file -- require-concurrent-index-creation",
    ],
    [
      "prose after the rule",
      "-- squawk-ignore require-concurrent-index-creation because small",
    ],
    [
      "a trailing comment after the rule",
      "-- squawk-ignore require-concurrent-index-creation -- note",
    ],
  ])("refuses %s", (_label, marker) => {
    const contents = [
      REASON,
      marker,
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(
      checkIgnoreMarkers("0031_x.sql", contents).map((v) => v.check),
    ).toEqual(["ignore-malformed"]);
  });

  it("accepts two rule names separated by a comma", () => {
    const contents = [
      REASON,
      "-- squawk-ignore require-concurrent-index-creation, adding-required-field",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)).toEqual([]);
  });

  /**
   * THE LINTER HONOURS MORE SPELLINGS THAN A WHOLE-LINE COMMENT, measured
   * against the real binary: a block comment, a block comment split over
   * lines, and a marker trailing a statement all silence their rules. A bare
   * `/* squawk-ignore-file *\/` silences every rule in the file with no rule
   * named and no reason given, so every other spelling is refused outright
   * rather than parsed: the one this gate can hold to a rule and a reason is
   * the only one it accepts.
   */
  it.each([
    ["a block comment", "/* squawk-ignore-file */"],
    [
      "a block comment naming a rule",
      "/* squawk-ignore require-concurrent-index-creation */",
    ],
    [
      "a marker trailing a statement",
      'CREATE INDEX "x_idx" ON "x" ("y"); -- squawk-ignore require-concurrent-index-creation',
    ],
    ["a block comment split over lines", "/*\n  squawk-ignore-file\n*/"],
  ])("refuses %s, which the linter honours", (_label, marker) => {
    const contents = [
      REASON,
      marker,
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    const checks = checkIgnoreMarkers("0031_x.sql", contents).map(
      (v) => v.check,
    );
    expect(checks).toEqual(["ignore-placement"]);
  });

  /**
   * The colon spelling reads as a suppression to any human and suppresses
   * NOTHING: measured against the real binary, it raises `unused-ignore` for
   * the rule name it could not parse AND still raises the rule itself.
   */
  it("refuses the colon spelling of the marker", () => {
    const contents = [
      REASON,
      "-- squawk-ignore: require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    const violations = checkIgnoreMarkers("0031_x.sql", contents);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("ignore-separator");
  });

  it("refuses a marker whose line above is ordinary prose", () => {
    const contents = [
      "-- this table is small so the lock is brief",
      "-- squawk-ignore require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    const violations = checkIgnoreMarkers("0031_x.sql", contents);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("ignore-without-reason");
    expect(violations[0]!.message).toContain(IGNORE_REASON_PREFIX);
  });

  it("refuses a marker on the first line, which has no line above it", () => {
    const contents = [
      "-- squawk-ignore require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)[0]!.check).toBe(
      "ignore-without-reason",
    );
  });

  it("refuses a reason line separated from its marker by a blank line", () => {
    const contents = [
      REASON,
      "",
      "-- squawk-ignore require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)[0]!.check).toBe(
      "ignore-without-reason",
    );
  });

  it("refuses a reason that says nothing", () => {
    const contents = [
      `${IGNORE_REASON_PREFIX}   `,
      "-- squawk-ignore require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)[0]!.check).toBe(
      "ignore-without-reason",
    );
  });

  it("reports the line number so the file can be found", () => {
    const contents = [
      "-- prose",
      "-- prose",
      "-- squawk-ignore require-concurrent-index-creation",
      'CREATE INDEX "x_idx" ON "x" ("y");',
    ].join("\n");
    expect(checkIgnoreMarkers("0031_x.sql", contents)[0]!.message).toContain(
      "0031_x.sql:3",
    );
  });

  it("says nothing about a file with no markers", () => {
    expect(
      checkIgnoreMarkers("0031_x.sql", 'CREATE TABLE "x" ("a" text);'),
    ).toEqual([]);
  });

  /**
   * The reason keyword must not begin with the linter's own marker word.
   * Measured: `-- squawk-ignore-reason: ...` is parsed as a suppression whose
   * rule names are the prose, which raises `unused-ignore` twice on one line.
   */
  it("uses a reason keyword the linter does not parse as a suppression", () => {
    expect(IGNORE_REASON_PREFIX).not.toContain("squawk-ignore");
  });
});

describe("which files the gate lints", () => {
  it("names the tags this branch added to the journal", () => {
    expect(
      addedJournalTags(
        journalOf("0000_a", "0001_b"),
        journalOf("0000_a", "0001_b", "0002_c"),
      ),
    ).toEqual(["0002_c"]);
  });

  it("names nothing when the journal did not grow", () => {
    expect(addedJournalTags(journalOf("0000_a"), journalOf("0000_a"))).toEqual(
      [],
    );
  });

  /**
   * A `.sql` committed earlier and ACTIVATED by a journal entry this branch
   * adds changes no SQL, so the changed-file list alone would never see it.
   */
  it("unions the changed files with the files those tags name", () => {
    expect(
      migrationFileSet(["lib/db/drizzle/0031_a.sql"], ["0030_b", "0031_a"]),
    ).toEqual(["lib/db/drizzle/0030_b.sql", "lib/db/drizzle/0031_a.sql"]);
  });

  it("lists a file that is both changed and newly journalled only once", () => {
    expect(migrationFileSet(["lib/db/drizzle/0031_a.sql"], ["0031_a"])).toEqual(
      ["lib/db/drizzle/0031_a.sql"],
    );
  });
});

/**
 * drizzle applies every pending migration inside ONE transaction, and
 * CONCURRENTLY cannot run inside one. Measured against the real binary, the
 * linter reports nothing for a one-statement `CREATE INDEX CONCURRENTLY IF NOT
 * EXISTS` file or for any `DROP INDEX CONCURRENTLY`, so without this a green
 * gate would pass exactly the SQL that fails every deploy, and it is the fix
 * the linter's own hint suggests.
 */
describe("CONCURRENTLY, which cannot run in a migration here", () => {
  it.each([
    [
      "an index built concurrently",
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "x_idx" ON "x" ("y");',
    ],
    ["an index dropped concurrently", 'DROP INDEX CONCURRENTLY "x_idx";'],
    ["a reindex run concurrently", 'REINDEX INDEX CONCURRENTLY "x_idx";'],
    ["lower case", 'create index concurrently "x_idx" on "x" ("y");'],
  ])("refuses %s", (_label, sql) => {
    const violations = checkConcurrently("0031_x.sql", `-- header\n${sql}\n`);
    expect(violations.map((v) => v.check)).toEqual(["concurrently"]);
    expect(violations[0]!.message).toContain("0031_x.sql:2");
    expect(violations[0]!.message).toContain("one transaction");
  });

  /**
   * A header explaining why CONCURRENTLY is not used, which is exactly what
   * migration 0030 carries, is prose rather than SQL.
   */
  it.each([
    ["a line comment", "-- CREATE INDEX CONCURRENTLY is not available here"],
    ["a block comment", "/* CONCURRENTLY cannot run in a transaction */"],
    ["a block comment over lines", "/*\n CONCURRENTLY\n*/"],
    ["a nested block comment", "/* outer /* inner */ CONCURRENTLY */"],
  ])("says nothing about %s", (_label, comment) => {
    expect(
      checkConcurrently(
        "0031_x.sql",
        `${comment}\nCREATE TABLE "x" ("a" text);`,
      ),
    ).toEqual([]);
  });

  it("reports the right line after a block comment spanning lines", () => {
    const contents = '/*\n  a header\n*/\nDROP INDEX CONCURRENTLY "x_idx";\n';
    expect(checkConcurrently("0031_x.sql", contents)[0]!.message).toContain(
      "0031_x.sql:4",
    );
  });

  it("does not match a word that merely contains it", () => {
    expect(
      checkConcurrently(
        "0031_x.sql",
        'ALTER TABLE "x" ADD COLUMN "concurrently_seen" text;',
      ),
    ).toEqual([]);
  });

  /**
   * Refusing valid SQL here has no way out: the opt-out markers belong to the
   * linter, and this check is not the linter.
   */
  it.each([
    [
      "a string literal",
      "COMMENT ON TABLE \"x\" IS 'Rows may be edited concurrently';",
    ],
    ["a quoted identifier", 'ALTER TABLE "x" ADD COLUMN "concurrently" text;'],
    [
      "a materialized view refresh, which Postgres runs inside a transaction",
      'REFRESH MATERIALIZED VIEW CONCURRENTLY "x_mv";',
    ],
  ])("says nothing about %s", (_label, sql) => {
    expect(checkConcurrently("0031_x.sql", `${sql}\n`)).toEqual([]);
  });

  it.each([
    [
      "after a string holding a comment marker",
      'SELECT \'--\';\nSELECT \'--\'; CREATE INDEX CONCURRENTLY "x_idx" ON "x" ("y");',
    ],
    [
      "after a string holding a block comment opener",
      "SELECT '/*';\nDROP INDEX CONCURRENTLY \"x_idx\";",
    ],
    [
      "inside a dollar-quoted body, which executes",
      'DO $$\nBEGIN CREATE INDEX CONCURRENTLY "x_idx" ON "x" ("y"); END $$;',
    ],
  ])("still refuses it %s", (_label, sql) => {
    const violations = checkConcurrently("0031_x.sql", `${sql}\n`);
    expect(violations.map((v) => v.check)).toEqual(["concurrently"]);
    expect(violations[0]!.message).toContain("0031_x.sql:2");
  });
});

/**
 * 2 for a run that checked less than it was asked to, 1 for a finding. A run
 * carrying both is still blind for part of its set, and that is the answer
 * that needs a different fix.
 */
describe("exitCodeFor", () => {
  const v = (...checks: Violation["check"][]): Violation[] =>
    checks.map((check) => ({ check, message: "" }));

  it.each<[Violation["check"][], number]>([
    [["positive-control"], 2],
    [["unreadable"], 2],
    [["lint", "unreadable"], 2],
    [["lint"], 1],
    [["concurrently"], 1],
    [["ignore-placement"], 1],
    [["ignore-without-reason"], 1],
  ])("%j exits %i", (checks, code) => {
    expect(exitCodeFor(v(...checks))).toBe(code);
  });

  it("exits 0 when there is nothing to report", () => {
    expect(exitCodeFor([])).toBe(0);
  });
});

/**
 * Only what the linter wrote to stdout is findings. A notice on stderr from a
 * later release would otherwise make every run unparseable, which fails
 * closed but reds every open pull request at once.
 */
describe("lintOutput", () => {
  const ok = { stdout: "[]", stderr: "", error: undefined, signal: null };

  it("reads findings from stdout even with a notice on stderr", () => {
    expect(lintOutput({ ...ok, stderr: "a newer version is available" })).toBe(
      "[]",
    );
  });

  it("carries both streams when stdout is not findings", () => {
    expect(
      lintOutput({ ...ok, stdout: "", stderr: "Failed to find files" }),
    ).toContain("Failed to find files");
  });

  it("says so when the linter could not run or was killed", () => {
    expect(lintOutput({ ...ok, error: new Error("ENOENT") })).toContain(
      "could not run",
    );
    expect(lintOutput({ ...ok, signal: "SIGKILL" })).toContain("SIGKILL");
  });
});

describe("the positive control", () => {
  const armed: SquawkAccess = {
    lint: () =>
      JSON.stringify([
        {
          file: "f.sql",
          line: 0,
          rule_name: POSITIVE_CONTROL_RULE,
          message: "m",
        },
      ]),
  };
  const silent: SquawkAccess = { lint: () => "[]" };

  it("says nothing when the control fires", () => {
    expect(positiveControl(armed)).toEqual([]);
  });

  /**
   * A linter that reports nothing looks exactly like a repository with no
   * problems. The control is what tells those apart, so it runs on every
   * invocation, including one whose file set is empty.
   */
  it("refuses when the control does not fire", () => {
    const violations = positiveControl(silent);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("positive-control");
    expect(violations[0]!.message).toContain(POSITIVE_CONTROL_RULE);
  });

  it("refuses when the control fires some other rule", () => {
    const other: SquawkAccess = {
      lint: () =>
        JSON.stringify([
          { file: "f.sql", line: 0, rule_name: "ban-drop-table", message: "m" },
        ]),
    };
    expect(positiveControl(other)[0]!.check).toBe("positive-control");
  });

  it("refuses when the linter could not run at all", () => {
    const broken: SquawkAccess = {
      lint: () => "Failed to find files for provided patterns: []",
    };
    expect(positiveControl(broken)[0]!.check).toBe("positive-control");
  });

  it("fires against the real binary and the repository's own configuration", () => {
    expect(positiveControl(createSquawk())).toEqual([]);
  });
});

/**
 * The gate against a real repository and the real linter.
 *
 * `base` is committed, then `head` is written and staged, which is the shape
 * `git diff <base>` reads on a pull request.
 */
function withMigrationRepo(
  base: Record<string, string>,
  head: Record<string, string>,
  fn: (root: string, baseRef: string) => void,
): void {
  withFixtureRepo("check-migration-sql", base, (dir) => {
    const env = scrubbedGitEnv();
    execFileSync(
      "git",
      [
        "-c",
        "user.email=gate@example.com",
        "-c",
        "user.name=gate",
        "commit",
        "-q",
        "-m",
        "base",
      ],
      { cwd: dir, env },
    );
    const baseRef = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      env,
    }).trim();

    for (const [name, contents] of Object.entries(head)) {
      const abs = path.join(dir, name);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, contents);
    }
    if (Object.keys(head).length > 0) {
      execFileSync("git", ["add", "-A"], { cwd: dir, env });
    }
    fn(dir, baseRef);
  });
}

const CLEAN_SQL =
  'CREATE TABLE "widgets" (\n\t"id" serial PRIMARY KEY NOT NULL,\n\t"name" text\n);\n';
const INDEX_SQL = 'CREATE INDEX "widgets_name_idx" ON "widgets" ("name");\n';
const REQUIRED_FIELD_SQL =
  'ALTER TABLE "widgets" ADD COLUMN "owner" text NOT NULL;\n';
const CONSTRAINT_SQL =
  'ALTER TABLE "widgets" ADD CONSTRAINT "widgets_name_len" CHECK (length("name") < 80);\n';

function run(root: string, baseRef: string) {
  return checkMigrationSql({
    repoRoot: root,
    baseRef,
    git: createGit(root),
    squawk: createSquawk(),
  });
}

describe("the gate against a real repository", () => {
  it("passes an ordinary new-table migration", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      (root, baseRef) => {
        expect(run(root, baseRef).violations).toEqual([]);
      },
    );
  });

  it("refuses an index created without CONCURRENTLY", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_widgets",
          "0001_idx",
        ),
        "lib/db/drizzle/0001_idx.sql": INDEX_SQL,
      },
      (root, baseRef) => {
        const { violations } = run(root, baseRef);
        expect(violations.map((v) => v.check)).toContain("lint");
        // The linter counts lines from 0; the statement is on line 1.
        expect(violations.map((v) => v.message).join("\n")).toContain(
          "0001_idx.sql:1 [require-concurrent-index-creation]",
        );
      },
    );
  });

  it("refuses a NOT NULL column added without a default", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_widgets",
          "0001_owner",
        ),
        "lib/db/drizzle/0001_owner.sql": REQUIRED_FIELD_SQL,
      },
      (root, baseRef) => {
        expect(
          run(root, baseRef)
            .violations.map((v) => v.message)
            .join("\n"),
        ).toContain("adding-required-field");
      },
    );
  });

  it("refuses a constraint added without NOT VALID", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_widgets",
          "0001_len",
        ),
        "lib/db/drizzle/0001_len.sql": CONSTRAINT_SQL,
      },
      (root, baseRef) => {
        expect(
          run(root, baseRef)
            .violations.map((v) => v.message)
            .join("\n"),
        ).toContain("constraint-missing-not-valid");
      },
    );
  });

  /**
   * The acceptance criterion this repository could not otherwise satisfy: nine of
   * its 32 existing migrations produce findings, so a gate that linted the
   * whole directory could never be green.
   */
  it("does not lint an offending migration this branch did not touch", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_idx"),
        "lib/db/drizzle/0000_idx.sql": INDEX_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_idx",
          "0001_widgets",
        ),
        "lib/db/drizzle/0001_widgets.sql": CLEAN_SQL,
      },
      (root, baseRef) => {
        const { violations, linted } = run(root, baseRef);
        expect(violations).toEqual([]);
        expect(linted).toEqual(["lib/db/drizzle/0001_widgets.sql"]);
      },
    );
  });

  it("lints a file activated by a journal entry this branch added", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(),
        "lib/db/drizzle/0000_idx.sql": INDEX_SQL,
      },
      { "lib/db/drizzle/meta/_journal.json": journalOf("0000_idx") },
      (root, baseRef) => {
        const { violations, linted } = run(root, baseRef);
        expect(linted).toEqual(["lib/db/drizzle/0000_idx.sql"]);
        expect(violations.map((v) => v.message).join("\n")).toContain(
          "require-concurrent-index-creation",
        );
      },
    );
  });

  it("accepts an opt-out that names a rule and states a reason", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_widgets",
          "0001_idx",
        ),
        "lib/db/drizzle/0001_idx.sql": `${REASON}\n-- squawk-ignore require-concurrent-index-creation\n${INDEX_SQL}`,
      },
      (root, baseRef) => {
        expect(run(root, baseRef).violations).toEqual([]);
      },
    );
  });

  it("refuses an opt-out with no reason, before it reaches the linter", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_widgets",
          "0001_idx",
        ),
        "lib/db/drizzle/0001_idx.sql": `-- squawk-ignore require-concurrent-index-creation\n${INDEX_SQL}`,
      },
      (root, baseRef) => {
        expect(run(root, baseRef).violations.map((v) => v.check)).toEqual([
          "ignore-without-reason",
        ]);
      },
    );
  });

  it("refuses a whole-file opt-out that names no rule", () => {
    withMigrationRepo(
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf(
          "0000_widgets",
          "0001_idx",
        ),
        "lib/db/drizzle/0001_idx.sql": `${REASON}\n-- squawk-ignore-file\n${INDEX_SQL}`,
      },
      (root, baseRef) => {
        expect(run(root, baseRef).violations.map((v) => v.check)).toEqual([
          "ignore-names-no-rule",
        ]);
      },
    );
  });

  /**
   * A file on disk the linter gave no findings answer for. Treating that as
   * an empty answer would put the file in the linted list having read nothing.
   */
  it("refuses when the linter does not answer for a file in the set", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      (root, baseRef) => {
        const real = createSquawk();
        const squawk: SquawkAccess = {
          lint: (p) =>
            p.includes("positive-control")
              ? real.lint(p)
              : "Failed to find files for provided patterns",
        };
        const { violations, linted } = checkMigrationSql({
          repoRoot: root,
          baseRef,
          git: createGit(root),
          squawk,
        });
        expect(violations.map((v) => v.check)).toEqual(["unreadable"]);
        expect(violations[0]!.message).toContain("0000_widgets.sql");
        expect(linted).toEqual([]);
      },
    );
  });

  it("refuses a concurrent index the linter itself lets through", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_idx"),
        "lib/db/drizzle/0000_idx.sql":
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS "widgets_name_idx" ON "widgets" ("name");\n',
      },
      (root, baseRef) => {
        expect(run(root, baseRef).violations.map((v) => v.check)).toEqual([
          "concurrently",
        ]);
      },
    );
  });

  it("refuses a block-comment opt-out through the real linter", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_idx"),
        "lib/db/drizzle/0000_idx.sql": `/* squawk-ignore-file */\n${INDEX_SQL}`,
      },
      (root, baseRef) => {
        expect(run(root, baseRef).violations.map((v) => v.check)).toEqual([
          "ignore-placement",
        ]);
      },
    );
  });

  /**
   * A path in the set that matches no file is the gate's worst outcome, and it
   * is silent by default: measured, the real binary given one real path and one
   * that matches nothing reports "Found 0 issues in 1 file" and exits 0.
   */
  it("refuses when a file in the set is not on disk", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      { "lib/db/drizzle/meta/_journal.json": journalOf("0001_gone") },
      (root, baseRef) => {
        const { violations } = run(root, baseRef);
        expect(violations.map((v) => v.check)).toEqual(["unreadable"]);
        expect(violations[0]!.message).toContain("0001_gone.sql");
      },
    );
  });
});

describe("the gate as CI runs it", () => {
  const spawn = (root: string, baseRef?: string) =>
    spawnGate({
      repoRoot: REPO_ROOT,
      script: "scripts/src/check-migration-sql.ts",
      rootVar: "MIGRATION_SQL_ROOT",
      root,
      extraEnv: { MIGRATION_BASE_REF: baseRef ?? "" },
      timeoutMs: 60000,
    });

  it("exits 0 on a clean change set", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets"),
        "lib/db/drizzle/0000_widgets.sql": CLEAN_SQL,
      },
      (root, baseRef) => {
        const result = spawn(root, baseRef);
        expect(result.stdout + result.stderr).toContain("0000_widgets.sql");
        expect(result.status).toBe(0);
      },
    );
  });

  it("exits 1 on a migration that would lock a live table", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      {
        "lib/db/drizzle/meta/_journal.json": journalOf("0000_idx"),
        "lib/db/drizzle/0000_idx.sql": INDEX_SQL,
      },
      (root, baseRef) => {
        const result = spawn(root, baseRef);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("require-concurrent-index-creation");
      },
    );
  });

  /**
   * NOT a pass, and not a 1 either. The repository's other gates use 2 for
   * "nothing was checked" so that a skip can never be read as a clean run, and
   * an undeterminable base is exactly that: the change set is unknown, and
   * linting the whole directory is not available here.
   */
  it("exits 2 when it cannot determine the change set", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      { "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets") },
      (root) => {
        const result = spawn(root, "0000000000000000000000000000000000000000");
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("NOTHING was checked");
      },
    );
  });

  /**
   * A file in the change set that is not on disk means this run checked LESS
   * than it was asked to, so it takes the same exit code as a run that could
   * not start. Without that distinction a blind run and a finding are the same
   * red, and the one that needs a different fix is the blind one.
   */
  it("exits 2, not 1, when a file in the set could not be read", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      { "lib/db/drizzle/meta/_journal.json": journalOf("0001_gone") },
      (root, baseRef) => {
        const result = spawn(root, baseRef);
        expect(result.stderr).toContain("0001_gone.sql");
        expect(result.status).toBe(2);
      },
    );
  });

  /**
   * With no base ref the gate falls back to the integration branch, exactly as
   * the sibling migration gate does, so a developer can run it by hand. When
   * that fallback is not present either, there is still no change set.
   */
  it("exits 2 when the fallback base is not present", () => {
    withMigrationRepo(
      { "lib/db/drizzle/meta/_journal.json": journalOf() },
      { "lib/db/drizzle/meta/_journal.json": journalOf("0000_widgets") },
      (root) => {
        expect(spawn(root).status).toBe(2);
      },
    );
  });
});
