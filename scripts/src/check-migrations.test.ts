import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkOrder,
  checkRegression,
  checkImmutable,
  checkMutated,
  checkFilesPresent,
  checkMigrations,
  parseJournal,
  sqlTagsFromFilenames,
  createGit,
  JOURNAL_PATH,
  MIGRATIONS_DIR,
  MIGRATIONS_GLOB,
  type GitAccess,
  type JournalEntry,
} from "./check-migrations";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const entry = (idx: number, when: number, tag: string): JournalEntry => ({
  idx,
  when,
  tag,
});

// A GitAccess that answers from literals. Every method is recorded so a test
// can assert WHICH ref and pathspec were asked for, not just what came back.
function fakeGit(answers: {
  files?: Record<string, string>;
  changed?: string[];
}): GitAccess & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    showFile(ref, filePath) {
      calls.push(`showFile:${ref}:${filePath}`);
      return answers.files?.[filePath] ?? null;
    },
    changedPaths(ref, pathspec, filters) {
      calls.push(`changedPaths:${ref}:${pathspec}:${filters}`);
      return answers.changed ?? [];
    },
    mergeBase(ref) {
      calls.push(`mergeBase:${ref}`);
      return "BASE";
    },
  };
}

const journalOf = (entries: JournalEntry[]) =>
  JSON.stringify({
    version: "7",
    dialect: "postgresql",
    entries: entries.map((e) => ({ ...e, version: "7", breakpoints: true })),
  });

describe("checkOrder", () => {
  // The acceptance criterion "passes on the current journal" is only worth
  // anything if it reads the real file. A fixture copied from it would keep
  // passing after the real one went bad.
  it("passes on the journal actually committed to this repo", () => {
    const text = fs.readFileSync(path.join(repoRoot, JOURNAL_PATH), "utf8");
    const entries = parseJournal(text);

    expect(entries.length).toBeGreaterThan(0);
    expect(checkOrder(entries)).toEqual([]);
  });

  it("fails when an entry's timestamp drops below its predecessor", () => {
    const violations = checkOrder([
      entry(0, 1000, "0000_first"),
      entry(1, 3000, "0001_second"),
      entry(2, 2000, "0002_third"),
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("order");
    // Names both sides, so the message says what to delete without a second look.
    expect(violations[0]!.message).toContain("0002_third");
    expect(violations[0]!.message).toContain("0001_second");
    // Says what to do, not just what is wrong (acceptance criterion).
    expect(violations[0]!.message).toContain("run generate");
  });

  // Equal is as broken as lower: drizzle's gate is `<`, so a migration whose
  // timestamp merely EQUALS the newest applied one is skipped too. A check
  // written with `<` instead of `<=` would pass this journal and ship the bug.
  it("fails when two entries share the same timestamp", () => {
    const violations = checkOrder([
      entry(0, 1000, "0000_first"),
      entry(1, 1000, "0001_second"),
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]!.message).toContain("0001_second");
  });

  it("reports every out-of-order entry, not only the first", () => {
    const violations = checkOrder([
      entry(0, 5000, "0000_a"),
      entry(1, 1000, "0001_b"),
      entry(2, 900, "0002_c"),
    ]);

    expect(violations.map((v) => v.check)).toEqual(["order", "order"]);
  });

  it("passes on a single entry and on an empty journal", () => {
    expect(checkOrder([entry(0, 1000, "0000_a")])).toEqual([]);
    expect(checkOrder([])).toEqual([]);
  });
});

describe("checkRegression", () => {
  // The scenario the whole guard exists for, and the one checkOrder cannot see.
  // Two branches generate a migration; the OLDER one merges second. Renumbered
  // on rebase, the journal reads in ascending order and checkOrder is happy,
  // but production already applied when=3000 and will never run when=2000.
  it("fails a newly added entry whose timestamp is below the base high-water mark", () => {
    // Their migration merged first, so main carries 0001_theirs at when=3000.
    // Mine was generated EARLIER (when=2000) but lands later. Resolving the
    // journal conflict by putting mine ahead of theirs renumbers idx but keeps
    // the tags, because the tag is baked into the .sql filename and nobody
    // renames those by hand.
    const base = [entry(0, 1000, "0000_a"), entry(1, 3000, "0001_theirs")];
    const head = [
      entry(0, 1000, "0000_a"),
      entry(1, 2000, "0001_mine"),
      entry(2, 3000, "0001_theirs"),
    ];

    // The journal now reads in ascending order, so the order check sees nothing.
    expect(checkOrder(head)).toEqual([]);

    const violations = checkRegression(base, head);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("regression");
    expect(violations[0]!.message).toContain("0001_mine");
    expect(violations[0]!.message).toContain("3000");
  });

  // The tag carries the index, so renaming an applied migration's file makes it
  // read as brand new. That is the right answer rather than a false positive:
  // the journal would then name a tag no database has a row for, and drizzle
  // would re-run it. The immutability check catches the same act from the file
  // side; this is the journal side of it.
  it("fails an entry that was renamed rather than added, because the tag is the identity", () => {
    const base = [entry(0, 3000, "0001_theirs")];
    const head = [entry(0, 3000, "0002_theirs_renamed")];

    const violations = checkRegression(base, head);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.message).toContain("0002_theirs_renamed");
  });

  // Matching by tag rather than by idx is load-bearing: a rebase renumbers idx,
  // which is precisely the situation this check has to survive. Here every tag
  // from base is still present, just renumbered, so nothing is "new".
  it("ignores entries already on the base branch even when they were renumbered", () => {
    const base = [entry(0, 1000, "0000_a"), entry(1, 3000, "0001_b")];
    const head = [entry(5, 1000, "0000_a"), entry(9, 3000, "0001_b")];

    expect(checkRegression(base, head)).toEqual([]);
  });

  it("passes a newly added entry above the base high-water mark", () => {
    const base = [entry(0, 1000, "0000_a"), entry(1, 3000, "0001_b")];
    const head = [...base, entry(2, 4000, "0002_new")];

    expect(checkRegression(base, head)).toEqual([]);
  });

  // Equality again: drizzle's gate is `<`, so when==high-water is skipped.
  it("fails a newly added entry whose timestamp equals the base high-water mark", () => {
    const base = [entry(0, 3000, "0000_a")];
    const head = [...base, entry(1, 3000, "0001_new")];

    expect(checkRegression(base, head)).toHaveLength(1);
  });

  it("passes when the base branch has no migrations at all", () => {
    expect(checkRegression([], [entry(0, 1, "0000_a")])).toEqual([]);
  });

  // The high-water mark is the MAXIMUM, not the last element and not the first.
  // If base itself is out of order (already merged that way), reading either end
  // of the array lets a regression through. 5000 sits in the MIDDLE here, so
  // baseEntries[0].when (1000) and baseEntries.at(-1).when (2000) both let the
  // new 3000 entry pass, and only Math.max flags it.
  it("uses the highest base timestamp, not the first or last in the array", () => {
    const base = [
      entry(0, 1000, "0000_low"),
      entry(1, 5000, "0001_high"),
      entry(2, 2000, "0002_mid"),
    ];
    const head = [...base, entry(3, 3000, "0003_new")];

    expect(checkRegression(base, head)).toHaveLength(1);
  });
});

describe("checkMutated", () => {
  // The hole the other journal checks leave open. checkRegression skips this
  // entry because its tag is already on base, and checkImmutable ignores the
  // journal on purpose, so without this check a PR can re-date an applied
  // migration and everything stays green.
  it("fails when an entry already on base has had its timestamp changed", () => {
    const base = [entry(0, 1000, "0000_a"), entry(1, 2000, "0001_b")];
    const head = [entry(0, 1000, "0000_a"), entry(1, 9000, "0001_b")];

    // Neither of the other two sees it.
    expect(checkOrder(head)).toEqual([]);
    expect(checkRegression(base, head)).toEqual([]);

    const violations = checkMutated(base, head);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("mutated");
    expect(violations[0]!.message).toContain("0001_b");
    // Names both the original and the new value, so the fix is copy-pasteable.
    expect(violations[0]!.message).toContain("2000");
    expect(violations[0]!.message).toContain("9000");
  });

  it("passes when every shared entry keeps its timestamp", () => {
    const base = [entry(0, 1000, "0000_a")];
    const head = [entry(0, 1000, "0000_a"), entry(1, 2000, "0001_new")];

    expect(checkMutated(base, head)).toEqual([]);
  });

  it("reports each mutated entry, not just the first", () => {
    const base = [entry(0, 1000, "0000_a"), entry(1, 2000, "0001_b")];
    const head = [entry(0, 1100, "0000_a"), entry(1, 2200, "0001_b")];

    const violations = checkMutated(base, head);
    expect(violations).toHaveLength(2);
    expect(violations[1]!.message).toContain("0001_b");
  });
});

describe("checkFilesPresent", () => {
  it("fails when the journal names a tag with no .sql file", () => {
    const violations = checkFilesPresent(
      [entry(0, 1000, "0000_a"), entry(1, 2000, "0001_gone")],
      new Set(["0000_a"]),
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]!.check).toBe("missing-file");
    expect(violations[0]!.message).toContain("0001_gone.sql");
  });

  it("passes when every entry has its file", () => {
    expect(
      checkFilesPresent([entry(0, 1000, "0000_a")], new Set(["0000_a"])),
    ).toEqual([]);
  });

  // An extra .sql with no journal entry is not an error: drizzle resolves by
  // tag from the journal and simply never looks at the orphan.
  it("ignores a .sql file the journal does not name", () => {
    expect(
      checkFilesPresent(
        [entry(0, 1000, "0000_a")],
        new Set(["0000_a", "0001_orphan"]),
      ),
    ).toEqual([]);
  });
});

describe("sqlTagsFromFilenames", () => {
  it("strips the .sql suffix and drops everything else", () => {
    expect(
      sqlTagsFromFilenames([
        "0000_a.sql",
        "0001_b.sql",
        "meta",
        "README.md",
        "0002_c.sql.bak",
      ]),
    ).toEqual(new Set(["0000_a", "0001_b"]));
  });

  it("derives tags that match the real migration directory", () => {
    const tags = sqlTagsFromFilenames(
      fs.readdirSync(path.join(repoRoot, MIGRATIONS_DIR)),
    );
    const journal = parseJournal(
      fs.readFileSync(path.join(repoRoot, JOURNAL_PATH), "utf8"),
    );

    // The real repo must satisfy the check it is about to enforce on everyone.
    expect(checkFilesPresent(journal, tags)).toEqual([]);
  });
});

describe("parseJournal validation", () => {
  // A non-finite `when` makes every comparison in this file evaluate to false,
  // so an entry like this would pass ALL the checks instead of tripping them.
  // Failing to parse is the only safe answer.
  it("throws when an entry's when is not a finite number", () => {
    const bad = JSON.stringify({
      entries: [{ idx: 0, tag: "0000_a", when: "1000" }],
    });
    expect(() => parseJournal(bad)).toThrow(/finite number/);
  });

  it("throws when an entry has no tag", () => {
    const bad = JSON.stringify({ entries: [{ idx: 0, when: 1000 }] });
    expect(() => parseJournal(bad)).toThrow(/tag/);
  });

  // Duplicate tags break the tag-keyed lookups in checkRegression and
  // checkMutated, so one of the two entries would be invisible to both.
  it("throws when a tag appears twice", () => {
    const bad = JSON.stringify({
      entries: [
        { idx: 0, tag: "0000_a", when: 1000 },
        { idx: 1, tag: "0000_a", when: 2000 },
      ],
    });
    expect(() => parseJournal(bad)).toThrow(/more than once/);
  });

  it("accepts the journal committed to this repo", () => {
    expect(() =>
      parseJournal(fs.readFileSync(path.join(repoRoot, JOURNAL_PATH), "utf8")),
    ).not.toThrow();
  });
});

describe("checkImmutable", () => {
  it("reports one violation per changed file and names it", () => {
    const violations = checkImmutable([
      "lib/db/drizzle/0002_lazy_tigra.sql",
      "lib/db/drizzle/0003_petite_jetstream.sql",
    ]);

    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.check)).toEqual(["immutable", "immutable"]);
    // Each violation must name ITS OWN file. Asserting only violations[0]
    // leaves a version that puts changedSqlPaths[0] in every message passing,
    // and the second file would never be named in the CI output.
    expect(violations[0]!.message).toContain("0002_lazy_tigra.sql");
    expect(violations[1]!.message).toContain("0003_petite_jetstream.sql");
    expect(violations[1]!.message).not.toContain("0002_lazy_tigra.sql");
    expect(violations[0]!.message).toContain("NEW migration");
  });

  it("reports nothing when no applied file changed", () => {
    expect(checkImmutable([])).toEqual([]);
  });
});

describe("checkMigrations", () => {
  // Tags for the fixtures below, so checkFilesPresent never fires by accident
  // and mask what a test is actually about.
  const allTags = new Set([
    "0000_a",
    "0001_b",
    "0002_c",
    "0001_theirs",
    "0003_new",
  ]);

  it("asks git for the journal and the sql files at the base ref, filtering M, D and R", () => {
    const git = fakeGit({});
    checkMigrations(
      journalOf([entry(0, 1000, "0000_a")]),
      "BASE",
      git,
      allTags,
    );

    // Asserted as an exact ordered tape rather than with toContain: the
    // pathspec and the filter set are the whole behaviour here. A guard that
    // diffed the wrong glob, or dropped D and R so a DELETED migration slipped
    // through, would still satisfy a loose "was git called" assertion.
    expect(git.calls).toEqual([
      `showFile:BASE:${JOURNAL_PATH}`,
      `changedPaths:BASE:${MIGRATIONS_GLOB}:MDR`,
    ]);
  });

  it("runs only the base-independent checks when there is no base ref", () => {
    const git = fakeGit({ changed: ["lib/db/drizzle/0000_a.sql"] });
    const violations = checkMigrations(
      journalOf([entry(0, 3000, "0000_a"), entry(1, 1000, "0001_b")]),
      null,
      git,
      allTags,
    );

    expect(violations.map((v) => v.check)).toEqual(["order"]);
    expect(git.calls).toEqual([]);
  });

  // Every check must be reachable through checkMigrations, which is the only
  // entry point main() uses. An earlier version of this test expected two
  // violations under a name promising all of them, so deleting an entire check
  // from the wiring would have left it green.
  it("collects a violation from every check in one run", () => {
    const base = journalOf([
      entry(0, 5000, "0000_a"),
      entry(1, 6000, "0001_b"),
    ]);
    const head = journalOf([
      entry(0, 5000, "0000_a"), // unchanged
      entry(1, 7000, "0001_b"), // mutated: was 6000 on base
      entry(2, 4000, "0002_c"), // regression: new, below the 6000 high-water
      entry(3, 3000, "0003_new"), // order: below its predecessor 0002_c
    ]);
    const git = fakeGit({
      files: { [JOURNAL_PATH]: base },
      changed: ["lib/db/drizzle/0000_a.sql"], // immutable
    });

    // 0003_new has no .sql file in this set, so missing-file fires too.
    const violations = checkMigrations(
      head,
      "BASE",
      git,
      new Set(["0000_a", "0001_b", "0002_c"]),
    );

    expect([...new Set(violations.map((v) => v.check))].sort()).toEqual([
      "immutable",
      "missing-file",
      "mutated",
      "order",
      "regression",
    ]);
  });

  it("skips the base-dependent journal checks when the base branch has no journal yet", () => {
    const git = fakeGit({ files: {} });
    const violations = checkMigrations(
      journalOf([entry(0, 1000, "0000_a")]),
      "BASE",
      git,
      allTags,
    );

    expect(violations).toEqual([]);
  });

  it("throws rather than passing when the journal is not the expected shape", () => {
    const git = fakeGit({});
    expect(() => checkMigrations("{}", null, git, allTags)).toThrow(/entries/);
  });
});

// Everything above runs against a fake. These run against real git, because the
// diff flags are the part most likely to be wrong and a fake cannot tell me
// whether '--diff-filter=MDR' with that pathspec actually catches a delete.
describe("createGit against a real repository", () => {
  let repo: string;
  let git: GitAccess;

  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" });

  const writeSql = (name: string, body: string) => {
    fs.mkdirSync(path.join(repo, "lib/db/drizzle"), { recursive: true });
    fs.writeFileSync(path.join(repo, "lib/db/drizzle", name), body);
  };

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "check-migrations-"));
    git = createGit(repo);

    g("init", "-q", "-b", "main");
    g("config", "user.email", "test@example.com");
    g("config", "user.name", "Test");

    writeSql("0000_a.sql", "CREATE TABLE a (id int);\n");
    writeSql("0001_b.sql", "CREATE TABLE b (id int);\n");
    fs.mkdirSync(path.join(repo, "lib/db/drizzle/meta"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, JOURNAL_PATH),
      journalOf([entry(0, 1000, "0000_a"), entry(1, 2000, "0001_b")]),
    );
    g("add", "-A");
    g("commit", "-qm", "base");

    g("checkout", "-qb", "feature");
  });

  afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("reads a file's content at a ref, and returns null when it is absent there", () => {
    expect(git.showFile("main", JOURNAL_PATH)).toContain("0001_b");
    expect(git.showFile("main", "lib/db/drizzle/9999_nope.sql")).toBeNull();
  });

  it("does not flag a NEW migration added on the branch", () => {
    writeSql("0002_c.sql", "CREATE TABLE c (id int);\n");
    g("add", "-A");
    g("commit", "-qm", "add 0002");

    expect(git.changedPaths("main", MIGRATIONS_GLOB, "MDR")).toEqual([]);
  });

  it("flags an applied migration that was edited", () => {
    writeSql("0000_a.sql", "CREATE TABLE a (id bigint);\n");
    g("add", "-A");
    g("commit", "-qm", "edit 0000");

    expect(git.changedPaths("main", MIGRATIONS_GLOB, "MDR")).toEqual([
      "lib/db/drizzle/0000_a.sql",
    ]);
  });

  // A delete is the failure the M-only filter would miss entirely, and it is
  // worse than an edit: drizzle-kit migrate cannot find a file the journal
  // still names, so the deploy dies rather than quietly doing nothing.
  it("flags an applied migration that was deleted", () => {
    g("rm", "-q", "lib/db/drizzle/0001_b.sql");
    g("commit", "-qm", "delete 0001");

    expect(git.changedPaths("main", MIGRATIONS_GLOB, "MDR")).toContain(
      "lib/db/drizzle/0001_b.sql",
    );
  });

  // The pathspec must not drag in the journal or the snapshots, which are
  // SUPPOSED to change on every migration. If it did, every legitimate PR
  // adding a migration would go red and the gate would be turned off.
  it("ignores changes to the journal itself", () => {
    fs.writeFileSync(
      path.join(repo, JOURNAL_PATH),
      journalOf([
        entry(0, 1000, "0000_a"),
        entry(1, 2000, "0001_b"),
        entry(2, 3000, "0002_c"),
      ]),
    );
    g("add", "-A");
    g("commit", "-qm", "update journal");

    expect(git.changedPaths("main", MIGRATIONS_GLOB, "MDR")).not.toContain(
      JOURNAL_PATH,
    );
  });

  // The regression test for the bug a mutation caught: git resolves a pathspec
  // relative to its cwd, and `pnpm --filter @workspace/scripts run ...` sets the
  // cwd to `scripts/`. A bare 'lib/db/drizzle/*.sql' therefore looked for
  // 'scripts/lib/db/drizzle/*.sql', matched nothing, and the immutability check
  // passed on a migration that HAD been edited. Same assertion as the edit test
  // above, run from a subdirectory: it fails unless the pathspec is anchored.
  it("finds the same edited file when git runs from a subdirectory", () => {
    const subdir = path.join(repo, "scripts");
    fs.mkdirSync(subdir, { recursive: true });

    const fromSubdir = createGit(subdir).changedPaths(
      "main",
      MIGRATIONS_GLOB,
      "MDR",
    );

    expect(fromSubdir).toContain("lib/db/drizzle/0000_a.sql");
    expect(fromSubdir).toEqual(
      git.changedPaths("main", MIGRATIONS_GLOB, "MDR"),
    );
  });

  it("finds a merge base with a shared branch and returns null for an unknown ref", () => {
    expect(git.mergeBase("main")).toMatch(/^[0-9a-f]{40}$/);
    expect(git.mergeBase("origin/does-not-exist")).toBeNull();
  });
});
