import { readFileSync, readdirSync } from "fs";
import { basename, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { DB_NOW_NAIVE } from "@workspace/db/schema";
import { PgDialect } from "drizzle-orm/pg-core";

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
 * The `sql` template literals in a TypeScript source, and nothing else.
 *
 * SCOPED, because a bare `now()` is only wrong in SQL. An earlier version of
 * this scanned whole files and reported eight offenders on its first run, every
 * one of them a JavaScript function named `now`: the monotonic clock in
 * `db-health.ts` and the injectable clock in `dropbox-folder-link.ts`. A guard
 * that fires on correct code is deleted rather than obeyed, which is how a rule
 * stops applying.
 *
 * `${...}` interpolations drop back to code, so a `now()` inside one is a
 * JavaScript call and is not reported. Comments and ordinary strings are
 * skipped, and a `//` is only a comment when it is not inside one: it also
 * begins the authority of every `https://` URL in this tree, and a regex for
 * `//.*$` would eat the rest of those lines, hiding a violation rather than
 * reporting it.
 */
export function sqlRegions(source: string): { start: number; text: string }[] {
  interface Frame {
    kind: "sql" | "plain";
    start: number;
    text: string;
    /** True while inside a `${...}`, where the content is code, not SQL. */
    interpolating: boolean;
    /** Nesting of plain braces inside that interpolation. */
    depth: number;
  }
  const regions: { start: number; text: string }[] = [];
  const stack: Frame[] = [];
  let i = 0;
  let mode: "code" | "line" | "block" | "'" | '"' = "code";

  const isSqlTagged = (at: number): boolean =>
    /(?:^|[^A-Za-z0-9_$.])sql(?:\.raw\()?\s*$/.test(source.slice(0, at));

  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    const top = stack[stack.length - 1];

    if (mode === "line") {
      if (c === "\n") mode = "code";
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (c === "*" && next === "/") {
        mode = "code";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "'" || mode === '"') {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === mode) mode = "code";
      i += 1;
      continue;
    }

    // Inside a template literal, unless an interpolation put us back in code.
    if (top && !top.interpolating) {
      if (c === "\\") {
        top.text += "  ";
        i += 2;
        continue;
      }
      if (c === "$" && next === "{") {
        top.interpolating = true;
        top.depth = 0;
        top.text += "  ";
        i += 2;
        continue;
      }
      if (c === "`") {
        const done = stack.pop()!;
        if (done.kind === "sql") {
          regions.push({ start: done.start, text: done.text });
        }
        i += 1;
        continue;
      }
      top.text += c;
      i += 1;
      continue;
    }

    // Ordinary code, which is also where an interpolation's body lives.
    if (c === "/" && next === "/") {
      mode = "line";
      i += 2;
      continue;
    }
    if (c === "/" && next === "*") {
      mode = "block";
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      mode = c;
      i += 1;
      continue;
    }
    if (c === "`") {
      stack.push({
        kind: isSqlTagged(i) ? "sql" : "plain",
        start: i + 1,
        text: "",
        interpolating: false,
        depth: 0,
      });
      i += 1;
      continue;
    }
    if (top?.interpolating) {
      if (c === "{") top.depth += 1;
      else if (c === "}") {
        if (top.depth === 0) {
          top.interpolating = false;
        } else top.depth -= 1;
      }
    }
    i += 1;
  }
  return regions;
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
 */
const ALLOWED = [
  /\(now\(\)\s+AT TIME ZONE\s+'UTC'\)/g,
  /EXTRACT\(EPOCH FROM now\(\)\)/g,
];
const BARE_NOW = /(?<![A-Za-z0-9_$.])now\s*\(\s*\)/g;

function scanText(text: string): number[] {
  const allowed = new Set<number>();
  for (const pattern of ALLOWED) {
    for (const m of text.matchAll(pattern)) {
      allowed.add(m.index + m[0].indexOf("now("));
    }
  }
  return [...text.matchAll(BARE_NOW)]
    .map((m) => m.index)
    .filter((at) => !allowed.has(at));
}

/** Bare `now()` inside a SQL template, with the line it is on. */
export function bareNowInSql(source: string): number[] {
  const lines: number[] = [];
  for (const region of sqlRegions(source)) {
    for (const at of scanText(region.text)) {
      lines.push(source.slice(0, region.start + at).split("\n").length);
    }
  }
  return lines;
}

/** Bare `now()` in a migration, whose only comment syntax is `--`. */
export function bareNowInMigration(source: string): number[] {
  const stripped = source
    .split("\n")
    .map((l) => (l.trimStart().startsWith("--") ? "" : l))
    .join("\n");
  return scanText(stripped).map(
    (at) => stripped.slice(0, at).split("\n").length,
  );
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

  // The other direction. `defaultNow()` is drizzle's own helper and it emits a
  // bare `DEFAULT now()`, which no scan of `.ts` for `now()` would ever see:
  // the string never appears in the source. Deleting the import and reaching
  // for the helper again is the shortest route back to this bug.
  it("declares no column default with drizzle's bare helper", () => {
    const offenders = tsFilesUnder(SCHEMA_DIR)
      .filter((f) => readFileSync(f, "utf8").includes(".defaultNow("))
      .map((f) => basename(f));
    expect(offenders).toEqual([]);
  });

  it("gives every timestamp default the shared constant", () => {
    const sources = tsFilesUnder(SCHEMA_DIR).map((f) =>
      readFileSync(f, "utf8"),
    );
    const timestampDefaults = sources
      .flatMap((s) => s.split("\n"))
      .filter((l) => /timestamp\(\s*"/.test(l) && l.includes(".default("));
    const constantUses =
      sources.join("\n").split(".default(DB_NOW_NAIVE)").length - 1;

    expect(constantUses).toBeGreaterThan(0);
    expect(
      timestampDefaults.filter((l) => !l.includes(".default(DB_NOW_NAIVE)")),
    ).toEqual([]);
    // The line matcher goes blind if prettier ever wraps a declaration, and a
    // blind matcher reports zero offenders. Pairing the two counts is what
    // makes that a failure instead of a pass.
    expect(timestampDefaults).toHaveLength(constantUses);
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

  // The reason comment stripping is a character scanner rather than a regex:
  // `//` also opens the authority of a URL, and `//.*$` would eat the rest of
  // this line, taking the violation with it and passing.
  it("does not let a URL in a string hide a following violation", () => {
    expect(
      bareNowInSql('const d = "https://example.com/x"; sql`now()`;'),
    ).toHaveLength(1);
  });

  it("reports the line the violation is on", () => {
    const source = "/* one\n * two\n */\nconst a = 1;\nsql`now()`;\n";
    expect(bareNowInSql(source)).toEqual([5]);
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
