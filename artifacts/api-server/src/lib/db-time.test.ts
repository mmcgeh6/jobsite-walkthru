import { readFileSync, readdirSync } from "fs";
import { basename, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { DB_NOW_NAIVE } from "@workspace/db/schema";
import { PgDialect } from "drizzle-orm/pg-core";
// The compiler itself, rather than a hand-rolled tokenizer. It is not a
// declared dependency of this package, which already relies on the same
// hoisting for the `tsc` in its own typecheck script.
import * as ts from "typescript";

/**
 * ONE CONVENTION FOR THE DATABASE CLOCK, HELD BY READING THE SOURCE.
 *
 * Every timestamp column in this schema is naive, thirteen of them and not one
 * `timestamptz`, so "which zone is this wall clock reading in" is answered by
 * convention rather than by the type. The convention is UTC and the whole of it
 * is: never write a bare `now()`.
 *
 * A bare `now()` is a `timestamptz`; assigning one to a naive column converts
 * it through the SESSION time zone, while `epochMs` reads the same column back
 * as UTC. The two agree only while the session is UTC, and nothing in this
 * repository pins that. It is a server setting, a role setting or a `PGTZ`, the
 * client is in Houston, and `America/Chicago` is a specific thing somebody
 * eventually sets. The column it matters most for is `reports.updated_at`,
 * which is how the sweeper decides a project manager has stopped editing: a
 * disagreement there is silent in BOTH directions, either delivering half
 * corrected reports to the general contractor or never delivering them at all.
 *
 * WHY A SOURCE SCAN AND NOT A RUNTIME CHECK. After this there is nothing at
 * runtime left to check. Writing the value correctly removes the session from
 * the answer, so the only route back to the fault is somebody typing `now()`
 * into a new statement, which is a property of the text. Pinning the session
 * instead, the other candidate, would have asserted the coupling rather than
 * removed it, and would not have reached a column DEFAULT at all: those are
 * evaluated in the session of whoever inserts, which includes `drizzle-kit`, a
 * migration and anybody at a `psql` prompt, none of them the application pool.
 *
 * A scan also reaches the two places no test can execute. `dropbox-sync-store.ts`
 * and the schema both pull in `@workspace/db`, which opens a Postgres pool at
 * module load, and a `.sql` migration is not code at all.
 *
 * It lives in this package rather than in `lib/db` because this is the package
 * whose tests CI runs, and it scans both trees plus the migrations.
 */

const HERE = fileURLToPath(new URL(".", import.meta.url));
const API_SRC = join(HERE, "..");
const DB_SRC = join(HERE, "../../../../lib/db/src");
const SCHEMA_DIR = join(DB_SRC, "schema");
const MIGRATIONS = join(HERE, "../../../../lib/db/drizzle");

/**
 * Every piece of SQL TEXT this source hands to drizzle.
 *
 * PARSED BY THE TYPESCRIPT COMPILER, not by a tokenizer written here. The first
 * version was written here, and review broke it in both directions within
 * minutes, which is the honest argument against hand-rolling one:
 * `total / /'/.test(s)` is a regular expression after a division, and a
 * hand-rolled reader takes that quote as a string and swallows the rest of the
 * file along with every violation in it; `/sql`now()/` is a regular expression
 * that the same reader takes as a SQL template and reports; and `\x6eow()` is
 * `now()` after an escape only a real scanner resolves. The compiler gets all
 * three right, and it is already what this package's own typecheck script runs.
 *
 * SCOPED TO SQL, because a bare `now()` is only wrong there. An earlier version
 * scanned whole files and reported eight offenders on its first run, every one
 * of them a JavaScript function named `now`: the monotonic clock in
 * `db-health.ts` and the injectable clock in `dropbox-folder-link.ts`. A guard
 * that fires on correct code is deleted rather than obeyed, which is how a rule
 * quietly stops applying, so all eight are kept as cases below.
 *
 * FOUR WAYS SQL REACHES DRIZZLE, and all four are collected:
 *
 *  - a tagged template, `` sql`...` ``;
 *  - `sql.raw(...)`, whose argument is a plain STRING and so is invisible to
 *    anything that only looks at templates;
 *  - either of those reached through an import alias, `import { sql as q }`,
 *    resolved from the import declaration rather than assumed;
 *  - a string handed to `sql.join` or `sql.append`.
 *
 * Interpolations are not collected, because `${now()}` is a JavaScript call. A
 * `${}` containing its own `sql` template still is, since the walk reaches that
 * template as a node in its own right.
 */
export function sqlTexts(source: string): { text: string; line: number }[] {
  const file = ts.createSourceFile(
    "scanned.ts",
    source,
    ts.ScriptTarget.ESNext,
    true,
  );

  // Drizzle's `sql` under whatever local name it was imported as. Seeded with
  // the usual spelling so a fragment carrying no import still scans.
  const tags = new Set<string>(["sql"]);
  const collectAliases = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          if ((el.propertyName ?? el.name).text === "sql")
            tags.add(el.name.text);
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(file);

  const isTag = (node: ts.Node): boolean =>
    ts.isIdentifier(node) && tags.has(node.text);
  const isTagMember = (node: ts.Node): boolean =>
    ts.isPropertyAccessExpression(node) &&
    isTag(node.expression) &&
    ["raw", "join", "append"].includes(node.name.text);

  const found: { text: string; line: number }[] = [];
  const lineOf = (node: ts.Node) =>
    file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  const visit = (node: ts.Node): void => {
    if (
      ts.isTaggedTemplateExpression(node) &&
      (isTag(node.tag) || isTagMember(node.tag))
    ) {
      const t = node.template;
      // The COOKED text, so `\x6eow()` is read as the `now()` it becomes. The
      // spans are joined with a space rather than concatenated, so two halves
      // of an interpolation cannot spell a `now()` neither of them contains.
      found.push({
        text: ts.isNoSubstitutionTemplateLiteral(t)
          ? t.text
          : [t.head.text, ...t.templateSpans.map((s) => s.literal.text)].join(
              " ",
            ),
        line: lineOf(node),
      });
    }
    if (ts.isCallExpression(node) && isTagMember(node.expression)) {
      for (const arg of node.arguments) {
        if (ts.isStringLiteralLike(arg)) {
          found.push({ text: arg.text, line: lineOf(arg) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * SQL with its own comments removed, and its string literals emptied.
 *
 * Postgres has two comment forms and prose in either of them is not a
 * statement, so reporting one would be a false positive of exactly the kind
 * that gets a guard deleted.
 *
 * LITERAL-AWARE, and that half is a false NEGATIVE this had until review found
 * it. A comment marker can sit inside a string: `select '--x', now()` begins no
 * comment at all, and a line-wise strip took everything after the quote,
 * carrying a real violation away with it and reporting clean. So a marker only
 * opens a comment outside a literal, and a doubled quote is Postgres escaping
 * one rather than closing it.
 *
 * A literal's content is KEPT and its RANGE returned, rather than blanked,
 * because the permitted spelling contains one: blanking turned
 * `(now() AT TIME ZONE 'UTC')` into `(now() AT TIME ZONE '')`, which stopped
 * matching, so every correct write in the repository was reported. The caller
 * drops a match that falls inside a range instead, which closes the mirror
 * case at no such cost: `select 'now()'` is a string rather than a call.
 *
 * Dollar quoting is not handled. `contains no dollar-quoted string` below is
 * what keeps that a statement about this repository rather than a hope.
 */
export function stripSqlComments(text: string): {
  text: string;
  literals: [number, number][];
} {
  let out = "";
  const literals: [number, number][] = [];
  let literalStart = -1;
  let i = 0;
  let mode: "code" | "line" | "block" | "'" | '"' = "code";
  const blank = (c: string) => (c === "\n" ? "\n" : " ");

  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (mode === "code") {
      if (c === "-" && next === "-") {
        mode = "line";
        out += "  ";
        i += 2;
        continue;
      }
      if (c === "/" && next === "*") {
        mode = "block";
        out += "  ";
        i += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        mode = c;
        literalStart = i + 1;
      }
      out += c;
      i += 1;
      continue;
    }
    if (mode === "line") {
      if (c === "\n") mode = "code";
      out += blank(c);
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (c === "*" && next === "/") {
        mode = "code";
        out += "  ";
        i += 2;
        continue;
      }
      out += blank(c);
      i += 1;
      continue;
    }
    // Inside a literal. Postgres escapes a quote by doubling it, so `''` stays
    // inside rather than closing and reopening.
    if (c === mode && next === mode) {
      out += c + c;
      i += 2;
      continue;
    }
    if (c === mode) {
      literals.push([literalStart, i]);
      mode = "code";
    }
    out += c;
    i += 1;
  }
  // An unterminated literal still covers everything after it.
  if (mode === "'" || mode === '"') literals.push([literalStart, text.length]);
  return { text: out, literals };
}

/**
 * The two spellings of `now()` this schema permits, and nothing else.
 *
 * REQUIRED, NOT SEARCHED FOR. Every `now()` inside a SQL statement must sit in
 * one of these exact shapes; anything else is reported with its line. Adding a
 * third is a deliberate edit to this list rather than something a new statement
 * can do on its own.
 *
 *  - `(now() AT TIME ZONE 'UTC')` WRITES the clock into a naive column.
 *  - `EXTRACT(EPOCH FROM now())` READS it as a number, where `now()` being a
 *    `timestamptz` is exactly right and no cast is wanted.
 *
 * `clock_timestamp()` is a different function and is not matched: `now()` is
 * the TRANSACTION timestamp, which migration 0020 already relies on knowing.
 *
 * ALL OF IT CASE-INSENSITIVE, because SQL is. `NOW()` is the same function and
 * the same defect, and `AT TIME ZONE 'utc'` is the same permitted spelling; a
 * case-sensitive version missed the first and reported the second.
 */
const ALLOWED = [
  /\(now\(\)\s+AT TIME ZONE\s+'UTC'\)/gi,
  /EXTRACT\(EPOCH FROM now\(\)\)/gi,
];
/**
 * A `now()` that is not part of a longer identifier.
 *
 * The lookbehind stops `snow()` matching, and it deliberately does NOT exclude
 * a preceding dot: `pg_catalog.now()` is the same function and the same defect,
 * and an earlier version excluded it along with `snow()`, which mutation
 * testing found. `Date.now()` is not a concern here even though it would now
 * match, because this only ever runs over SQL: `sqlTexts` returns template
 * bodies and `sql.raw` strings, and an interpolation is dropped rather than
 * collected, so no JavaScript call reaches it.
 */
const BARE_NOW = /(?<![A-Za-z0-9_$])now\s*\(\s*\)/gi;

function scanText(text: string, literals: [number, number][] = []): number[] {
  const allowed = new Set<number>();
  for (const pattern of ALLOWED) {
    for (const m of text.matchAll(pattern)) {
      // Case-insensitively, since the patterns are: `NOW()` is the same
      // function and `indexOf` on the raw text would miss it and record the
      // wrong offset, which un-allows a correct write.
      allowed.add(m.index + m[0].toLowerCase().indexOf("now("));
    }
  }
  // LITERAL RANGES ARE IN THE ORIGINAL TEXT'S COORDINATES and match offsets
  // are in the stripped text's, so this comparison is only sound because the
  // strip is LENGTH PRESERVING: a comment's characters become spaces and its
  // delimiters become two spaces each. Emitting nothing instead shifts every
  // later offset left and makes this compare two different coordinate systems,
  // which mutation testing showed turns a quoted `now()` after a comment into
  // a reported violation. If the strip ever stops preserving length, this has
  // to take original-text offsets instead.
  const inLiteral = (at: number) =>
    literals.some(([from, to]) => at >= from && at < to);
  return [...text.matchAll(BARE_NOW)]
    .map((m) => m.index)
    .filter((at) => !allowed.has(at) && !inLiteral(at));
}

/** Bare `now()` inside a SQL template, with the line it is on. */
export function bareNowInSql(source: string): number[] {
  const lines: number[] = [];
  for (const chunk of sqlTexts(source)) {
    const stripped = stripSqlComments(chunk.text);
    for (const _ of scanText(stripped.text, stripped.literals)) {
      lines.push(chunk.line);
    }
  }
  return lines;
}

/** Bare `now()` in a migration, whose only comment syntax is `--`. */
export function bareNowInMigration(source: string): number[] {
  const stripped = stripSqlComments(source);
  return scanText(stripped.text, stripped.literals).map(
    (at) => stripped.text.slice(0, at).split("\n").length,
  );
}

/**
 * Every column default declared on a `timestamp(...)` column, as source text.
 *
 * ON THE AST, because the text version could be walked past. Review found that
 * `timestamp("created_at").defaultNow /* session clock *' + '/ ().notNull()` is
 * valid TypeScript in which the substring `.defaultNow(` never appears, so the
 * prohibition missed it, and the two counts it was paired against BOTH fell by
 * one together and still agreed. The compiler sees a call to `defaultNow`
 * whatever is written between the name and the parenthesis.
 */
export function timestampDefaults(
  source: string,
): { helper: string; argument: string | null; line: number }[] {
  const file = ts.createSourceFile(
    "schema.ts",
    source,
    ts.ScriptTarget.ESNext,
    true,
  );
  const out: { helper: string; argument: string | null; line: number }[] = [];

  /** Whether a builder chain starts at `timestamp(...)`. */
  const startsAtTimestamp = (node: ts.Expression): boolean => {
    let cur: ts.Expression = node;
    for (;;) {
      if (ts.isCallExpression(cur)) {
        if (
          ts.isIdentifier(cur.expression) &&
          cur.expression.text === "timestamp"
        ) {
          return true;
        }
        cur = cur.expression;
        continue;
      }
      if (ts.isPropertyAccessExpression(cur)) {
        cur = cur.expression;
        continue;
      }
      return false;
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "default" ||
        node.expression.name.text === "defaultNow") &&
      startsAtTimestamp(node.expression.expression)
    ) {
      const arg = node.arguments[0];
      out.push({
        helper: node.expression.name.text,
        argument: arg ? arg.getText(file) : null,
        line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...tsFilesUnder(full));
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    // Test files are excluded, and that is a stated hole rather than a
    // tidy-up: the positive controls below write the disallowed spelling on
    // purpose. What it costs is that a bare `now()` a test sends to a real
    // database is invisible here; the PGlite gates' own drift anchors are what
    // cover that, not this file.
    if (entry.name.endsWith(".test.ts")) continue;
    out.push(full);
  }
  return out;
}

const SCANNED = [...tsFilesUnder(API_SRC), ...tsFilesUnder(DB_SRC)];

/**
 * Migrations written before the convention existed, which are immutable.
 *
 * NAMED RATHER THAN COUNTED, and the list never grows. A new migration is not
 * on it, so a hand written `DEFAULT now()` fails here even though `db generate`
 * could not have produced one. Every column these created is corrected by
 * `0027`, which is why they are safe to leave alone as well as impossible to
 * change: editing a migration that is already on `main` is its own rule.
 */
const GRANDFATHERED = new Set([
  "0000_fluffy_nova.sql",
  "0001_odd_whizzer.sql",
  "0003_petite_jetstream.sql",
  "0005_oval_gravity.sql",
  "0007_report_revision.sql",
  "0010_report_dropbox_syncs.sql",
  "0011_finding_created_at.sql",
  "0014_finding_frame_candidates.sql",
  "0020_report_job_heartbeat.sql",
  "0021_report_job_failed_holds_no_report.sql",
  "0022_dropbox_active_renderer.sql",
  "0024_report_abandoned_deliveries.sql",
  "0025_walkthrough_archives.sql",
]);

describe("the database clock is written one way", () => {
  /**
   * A SCAN THAT READ NOTHING PASSES EVERY ASSERTION BELOW. Both halves are
   * pinned: enough files to be the real tree, and the things that must be in
   * it actually present, so a path resolving to an empty or wrong directory is
   * a failure rather than a clean run.
   */
  it("actually read both trees and the migrations", () => {
    expect(SCANNED.length).toBeGreaterThan(80);
    expect(SCANNED.some((f) => f.includes("/lib/db/src/"))).toBe(true);
    expect(SCANNED.some((f) => f.includes("/routes/"))).toBe(true);
    expect(
      readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).length,
    ).toBeGreaterThan(20);
  });

  it("writes no bare now() in any SQL in either package", () => {
    const offenders: string[] = [];
    for (const file of SCANNED) {
      for (const line of bareNowInSql(readFileSync(file, "utf8"))) {
        offenders.push(`${file}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("writes no bare now() in a migration added since the convention", () => {
    const offenders: string[] = [];
    for (const name of readdirSync(MIGRATIONS)) {
      if (!name.endsWith(".sql") || GRANDFATHERED.has(name)) continue;
      const source = readFileSync(join(MIGRATIONS, name), "utf8");
      for (const line of bareNowInMigration(source)) {
        offenders.push(`${name}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Every grandfathered name must still exist. A rename or a deletion would
  // otherwise silently keep a file exempt that is no longer the file exempted.
  it("grandfathers only migrations that are still there", () => {
    const present = new Set(readdirSync(MIGRATIONS));
    expect([...GRANDFATHERED].filter((n) => !present.has(n))).toEqual([]);
  });

  /**
   * THE OTHER DIRECTION, and it is the one a text scan cannot cover at all.
   * `defaultNow()` emits the bare `DEFAULT now()` without the string `now()`
   * ever appearing in the source, so no amount of scanning `.ts` for `now()`
   * would see it. Deleting the import and reaching for drizzle's helper again
   * is the shortest route back to this bug.
   */
  it("gives every timestamp default the shared constant, and nothing else", () => {
    const wrong: string[] = [];
    for (const file of tsFilesUnder(SCHEMA_DIR)) {
      for (const d of timestampDefaults(readFileSync(file, "utf8"))) {
        if (d.helper !== "default" || d.argument !== "DB_NOW_NAIVE") {
          wrong.push(`${basename(file)}:${d.line} .${d.helper}(${d.argument})`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  /**
   * AND THE POPULATION IS NOT EMPTY. Every assertion here expects an absence,
   * which a walk that matched no columns satisfies perfectly. Thirteen is the
   * count today; the assertion is that the walk found the columns at all, and
   * found one in each of the eight files that declares any.
   */
  it("found the timestamp defaults it is asserting about", () => {
    const perFile = tsFilesUnder(SCHEMA_DIR).map(
      (f) => timestampDefaults(readFileSync(f, "utf8")).length,
    );
    expect(perFile.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(13);
    // A FLOOR, not a pin. A new schema file with a timestamp default is
    // correct code, and failing on it is the mode this file argues against two
    // hundred lines above.
    expect(perFile.filter((n) => n > 0).length).toBeGreaterThanOrEqual(8);
  });

  it("renders the constant as the UTC-cast clock", () => {
    const { sql: text, params } = new PgDialect().sqlToQuery(DB_NOW_NAIVE);
    expect(text).toBe("(now() AT TIME ZONE 'UTC')");
    expect(params).toEqual([]);
  });
});

/**
 * POSITIVE CONTROLS.
 *
 * Every assertion above expects an ABSENCE, which a scanner that matches
 * nothing satisfies perfectly. These drive it over text that MUST be reported,
 * and over the near misses that made an earlier version of it useless.
 */
describe("the scanner reports what it is supposed to", () => {
  it.each([
    ["a write", "db.update(t).set({ updatedAt: sql`now()` });"],
    ["a raw default", "sql`alter table t alter column c set default now()`;"],
    ["spaced out", "sql`now (  )`;"],
    ["the wrong zone", "sql`(now() AT TIME ZONE 'America/Chicago')`;"],
    ["a raw fragment", "sql.raw(`select now()`);"],
    [
      "one of two in a statement",
      "sql`select (now() AT TIME ZONE 'UTC'), now()`;",
    ],
  ])("reports %s", (_why, source) => {
    expect(bareNowInSql(source)).toHaveLength(1);
  });

  it.each([
    ["the write constant", "sql`(now() AT TIME ZONE 'UTC')`;"],
    ["the epoch read", "sql`(EXTRACT(EPOCH FROM now()) * 1000)`;"],
  ])("allows %s", (_why, source) => {
    expect(bareNowInSql(source)).toEqual([]);
  });

  /**
   * THE EIGHT FALSE POSITIVES THAT SCOPING FIXED, kept as cases because they
   * are what a whole-file scan reported and they are all correct code. A guard
   * that fails closed on correct code is worse than none: it gets removed, and
   * then it catches nothing at all.
   */
  it.each([
    [
      "a monotonic clock helper",
      "const now = () => performance.now();\nconst at = now();",
    ],
    ["an injected clock", "if (hit && now() < hit.expiresAt) return hit.url;"],
    ["arithmetic on one", "const entry = { expiresAt: now() + ttlMs };"],
    ["one inside an interpolation", "sql`select ${now()}`;"],
    ["a plain template", "const s = `select now()`;"],
    [
      "prose in a docblock",
      "/** A bare `now()` is a timestamptz. */\nconst a = 1;",
    ],
    ["prose in a line comment", "// never sql`now()` here\nconst a = 1;"],
    ["a quoted string", 'const doc = "select now()";'],
  ])("does not report %s", (_why, source) => {
    expect(bareNowInSql(source)).toEqual([]);
  });

  /**
   * A COMMENT MARKER INSIDE A SQL STRING LITERAL, which is the false negative
   * review found: `--` there opens no comment, and stripping line-wise carried
   * the violation after it away and reported clean.
   */
  it.each([
    ["a quoted line marker", "sql`select '--x', now()`;"],
    ["a quoted block marker", "sql`select '/*', now()`;"],
    ["a doubled quote inside one", "sql`select 'it''s --x', now()`;"],
  ])("does not let %s hide a following violation", (_why, source) => {
    expect(bareNowInSql(source)).toHaveLength(1);
  });

  // And the mirror: a literal's content is dropped, so a quoted `now()` is a
  // string rather than a call.
  it("does not report now() inside a string literal", () => {
    expect(bareNowInSql("sql`select 'now()' as label`;")).toEqual([]);
  });

  /**
   * A VIOLATION AFTER A COMMENT LINE, which nothing proved was still seen.
   *
   * Mutation found it: a line comment that never ends at the newline blinds
   * the scanner for the rest of the text, and 27 of the 28 migrations contain
   * a `--`, with `0027` alone carrying twelve statement-breakpoint lines. The
   * corpus assertions stayed green while the migration half of the guard was
   * switched off.
   */
  it.each([
    ["in a template", "sql`-- a note\nselect now()`;"],
    [
      "after a block comment on its own line",
      "sql`/* a note */\nselect now()`;",
    ],
  ])("reports a violation following a comment %s", (_why, source) => {
    expect(bareNowInSql(source)).toHaveLength(1);
  });

  it("reports a violation on a line after a comment in a migration", () => {
    expect(bareNowInMigration("-- a note\nselect 1;\nselect now();")).toEqual([
      3,
    ]);
  });

  /**
   * A COMMENT BEFORE A LITERAL, which is where the length-preserving strip is
   * load bearing. Literal ranges are in the original text's coordinates and
   * match offsets are in the stripped text's; they agree only because nothing
   * shortens. Mutation showed a strip that emits nothing for its delimiters
   * turns this into a reported violation on correct code.
   */
  it("does not report a quoted now() that follows a comment", () => {
    expect(bareNowInSql("sql`select 1 /* c */, 'now()'`;")).toEqual([]);
  });

  // An unterminated literal covers what follows it, so the `now()` inside one
  // is still a string rather than a call.
  it("does not report a now() inside an unterminated literal", () => {
    expect(bareNowInSql("sql`select 'now()`;")).toEqual([]);
  });

  /**
   * A QUALIFIED call is the same function and the same defect. The lookbehind
   * used to exclude a preceding dot, which caught `snow()` and
   * `pg_catalog.now()` in the same breath; only the first of those should be
   * excluded.
   */
  it.each([
    ["schema qualified", "sql`select pg_catalog.now()`;"],
    [
      "qualified in a migration write",
      "sql`update t set c = pg_catalog.now()`;",
    ],
  ])("reports a %s call", (_why, source) => {
    expect(bareNowInSql(source)).toHaveLength(1);
  });

  /**
   * SQL IS CASE-INSENSITIVE and these patterns were not. An uppercase call was
   * invisible, and a lowercase permitted spelling was reported, so the same
   * oversight failed in both directions at once.
   */
  it.each([
    ["an uppercase call", "sql`select NOW()`;"],
    ["a mixed-case call", "sql`select Now()`;"],
    ["an uppercase call in an update", "sql`update t set c = NOW()`;"],
  ])("reports %s", (_why, source) => {
    expect(bareNowInSql(source)).toHaveLength(1);
  });

  it.each([
    ["an uppercase permitted spelling", "sql`(NOW() AT TIME ZONE 'UTC')`;"],
    ["a lowercase one", "sql`(now() at time zone 'utc')`;"],
    ["a mixed-case epoch read", "sql`(extract(epoch from NOW()) * 1000)`;"],
  ])("allows %s", (_why, source) => {
    expect(bareNowInSql(source)).toEqual([]);
  });

  it.each([
    ["a longer identifier ending in it", "sql`select snow()`;"],
    ["one with an underscore", "sql`select last_now()`;"],
  ])("does not report %s", (_why, source) => {
    expect(bareNowInSql(source)).toEqual([]);
  });

  /**
   * TWO SQL STRING FORMS THE STRIPPER DOES NOT UNDERSTAND, rejected rather than
   * handled.
   *
   * A dollar-quoted body (`$$...$$` or `$tag$...$tag$`) and an escape string
   * (`E'...\\'...'`) both delimit differently, so a `--` inside one would open
   * a comment that is not there and carry a real violation away. Implementing
   * them would be two more states nothing in this repository exercises.
   *
   * So the guard refuses them instead, over the whole corpus AND the
   * migrations, on every run. Adding one is a failure that names the file and
   * says the scanner cannot read it, which is the point: this stays a fact
   * about the repository rather than a hope about it.
   *
   * A plain literal needs no such care. With `standard_conforming_strings` on,
   * which has been the default since Postgres 9.1, a backslash in an ordinary
   * literal is just a backslash, and a quote is escaped by doubling it, which
   * the stripper does handle.
   */
  // Case-insensitive for the same reason the scanner is, and this was missed
  // one line from where that was fixed: `e'...'` is the same escape string.
  const UNREADABLE = /\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$|\bE'/i;

  it("scans a corpus with no dollar-quoted or escape string in its SQL", () => {
    const offenders = SCANNED.filter((f) =>
      sqlTexts(readFileSync(f, "utf8")).some((c) => UNREADABLE.test(c.text)),
    );
    expect(offenders).toEqual([]);
  });

  it("applies the same refusal to the migrations", () => {
    const offenders = readdirSync(MIGRATIONS)
      .filter((n) => n.endsWith(".sql"))
      .filter((n) =>
        UNREADABLE.test(readFileSync(join(MIGRATIONS, n), "utf8")),
      );
    expect(offenders).toEqual([]);
  });

  // And the refusal itself is driven, so it cannot pass by matching nothing.
  it.each([
    ["an anonymous dollar quote", "sql`select $$ -- x $$`;"],
    ["a tagged dollar quote", "sql`select $body$ -- x $body$`;"],
    ["an escape string", "sql`select E'a\\'b'`;"],
    ["a lowercase escape string", "sql`select e'a\\'b -- x', now()`;"],
  ])("recognises %s as unreadable", (_why, source) => {
    expect(sqlTexts(source).some((c) => UNREADABLE.test(c.text))).toBe(true);
  });

  // A `//` inside a TypeScript string is the compiler's problem, not this
  // file's, and it gets it right. Kept as a case because a hand-rolled reader
  // did not, and this is the shape that made it swallow whole files.
  it("does not let a URL in a string hide a following violation", () => {
    expect(
      bareNowInSql('const d = "https://example.com/x"; sql`now()`;'),
    ).toHaveLength(1);
  });

  /**
   * THE ESCAPES REVIEW FOUND IN THE HAND-ROLLED VERSION, every one of which is
   * a real bare `now()` reaching the database while the guard said clean. They
   * are cases rather than a note because each is a way the rule stops applying
   * silently, and the compiler is what closes them rather than a longer regex.
   */
  it.each([
    [
      "an import alias",
      'import { sql as q } from "drizzle-orm";\nq`update reports set updated_at = now()`;',
    ],
    [
      "a raw string, not a template",
      'sql.raw("update reports set updated_at = now()");',
    ],
    ["a string handed to join", 'sql.join([sql.raw("select now()")]);'],
    [
      "a string handed to append",
      'sql.empty().append(sql.raw("select now()"));',
    ],
    [
      "a hex escape spelling it",
      "sql`update reports set updated_at = \\x6eow()`;",
    ],
    [
      "a violation after a regex that follows a division",
      "const ratio = total / /'/.source.length;\nsql`select now()`;",
    ],
  ])("reports %s", (_why, source) => {
    expect(bareNowInSql(source)).toHaveLength(1);
  });

  /**
   * AND THE FALSE POSITIVES IT FOUND, which matter more. A guard that fires on
   * correct code is removed, and then it catches nothing at all.
   */
  it.each([
    ["a SQL block comment", "sql`select 1 /* now() */`;"],
    ["a SQL line comment", "sql`select 1 -- now()\n`;"],
    [
      "a regular expression that looks like a tag",
      "const r = /sql`now()/;\nconst s = `ok`;",
    ],
    ["two spans that only together spell it", "sql`select n${x}ow()`;"],
  ])("does not report %s", (_why, source) => {
    expect(bareNowInSql(source)).toEqual([]);
  });

  it("reports the line the violation is on", () => {
    const source = "/* one\n * two\n */\nconst a = 1;\nsql`now()`;\n";
    expect(bareNowInSql(source)).toEqual([5]);
  });

  /**
   * THE COLUMN WALK ITSELF, driven over fixtures.
   *
   * Found by mutation: dropping `"defaultNow"` from the accepted helper names
   * left the whole suite green, and stayed green with a NEW
   * `timestamp("last_seen_at").defaultNow()` column added on top, which emits a
   * bare `DEFAULT now()` into the database. The population check above is a
   * floor, so it catches a column leaving the count and is blind to one that
   * was never in it. Nothing else drives this function directly, so this is
   * where that gap closes.
   */
  it("collects drizzle's bare helper, not only .default", () => {
    expect(
      timestampDefaults('const c = timestamp("a").defaultNow().notNull();'),
    ).toEqual([{ helper: "defaultNow", argument: null, line: 1 }]);
  });

  it("collects .default with the argument it was given", () => {
    expect(
      timestampDefaults('const c = timestamp("a").default(DB_NOW_NAIVE);'),
    ).toEqual([{ helper: "default", argument: "DB_NOW_NAIVE", line: 1 }]);
  });

  // Through a longer builder chain, and after the default rather than before,
  // since either order is valid and both appear in this schema.
  it("finds it wherever it sits in the chain", () => {
    expect(
      timestampDefaults('const c = timestamp("a").notNull().defaultNow();'),
    ).toHaveLength(1);
  });

  // And does not collect defaults on columns that are not timestamps, which is
  // what made an earlier line-based version report `integer(...).default(0)`.
  it.each([
    ["an integer", 'const c = integer("a").default(0);'],
    ["a text column", 'const c = text("a").default("queued");'],
    ["a bare call to a function of the same name", "const c = defaultNow();"],
  ])("does not collect %s", (_why, source) => {
    expect(timestampDefaults(source)).toEqual([]);
  });

  it.each([
    ["a bare default", "alter table t alter column c set default now();"],
    ["a backfill", "update t set c = now();"],
  ])("reports %s in a migration", (_why, source) => {
    expect(bareNowInMigration(source)).toHaveLength(1);
  });

  it.each([
    [
      "the cast default",
      "alter table t alter column c set default (now() AT TIME ZONE 'UTC');",
    ],
    ["prose about it", "-- a bare now() is wrong here\nselect 1;"],
  ])("allows %s in a migration", (_why, source) => {
    expect(bareNowInMigration(source)).toEqual([]);
  });
});
