#!/usr/bin/env node
/**
 * Run the Dropbox sweeper's SQL against a real Postgres engine.
 *
 * WHY THIS EXISTS
 *
 * `pnpm run test` has no Postgres. `artifacts/api-server/vitest.config.ts`
 * points `DATABASE_URL` at `test_unused` and the route tests stub drizzle
 * wholesale, so not one line of `src/lib/dropbox-sync-store.ts` is executed by
 * the suite. The runner's rules were deliberately moved into TypeScript for
 * exactly that reason, but real guarantees still live in the SQL: that every
 * behind report gets a sync row, that `behind_since` is anchored once and not
 * moved, that the claim excludes a second worker, and the ordering.
 *
 * This is not theoretical. The guard on the marking statement's
 * `ON CONFLICT DO UPDATE` exists because an outside review found that without
 * it a success committing mid-statement leaves a stale anchor that makes the
 * ceiling fire on the first tick of the report's NEXT life, uploading it
 * mid-edit. Section C below reproduces that bug against the unguarded statement
 * and then proves the guarded one refuses it. No unit test in this repo can
 * reach either.
 *
 * MANUAL ON PURPOSE, the same way `artifacts/site-readiness/scripts/
 * mobile-gate.mjs` is. PGlite is not a repo dependency: adding one means
 * `pnpm add`, which rewrites `pnpm-workspace.yaml` wholesale and strips the
 * comment block that says not to lower `minimumReleaseAge`. So this resolves a
 * copy already on the machine and skips loudly when there is none.
 *
 * RUN
 *
 *   npm install --no-save @electric-sql/pglite   # once, anywhere on the machine
 *   node artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs
 *
 * Or point it at an existing copy:
 *
 *   PGLITE_PATH=/path/to/node_modules/@electric-sql/pglite \
 *     node artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs
 *
 * It applies every migration in `lib/db/drizzle/` in journal order, so a
 * migration that does not apply cleanly fails this too.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const DRIZZLE = path.join(REPO, "lib", "db", "drizzle");
const STORE = path.join(
  REPO,
  "artifacts",
  "api-server",
  "src",
  "lib",
  "dropbox-sync-store.ts",
);

// ---------------------------------------------------------------- resolve PGlite
async function loadPGlite() {
  const candidates = [process.env.PGLITE_PATH, "@electric-sql/pglite"].filter(
    Boolean,
  );

  for (const candidate of candidates) {
    try {
      return (await import(candidate)).PGlite;
    } catch {
      // Try the next one.
    }
  }
  // Last resort: a global install.
  try {
    // execFileSync, not execSync: no shell, so nothing here can be a command
    // injection even if npm's output or PATH is odd.
    const { execFileSync } = await import("child_process");
    const root = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
    }).trim();
    return (
      await import(
        path.join(root, "@electric-sql", "pglite", "dist", "index.js")
      )
    ).PGlite;
  } catch {
    return null;
  }
}

const PGlite = await loadPGlite();
if (!PGlite) {
  console.error(
    "SKIPPED: no @electric-sql/pglite on this machine, so the sweeper's SQL was NOT executed.\n" +
      "This is the only thing that ever runs it. Install it and re-run:\n" +
      "  npm install --no-save @electric-sql/pglite\n" +
      "or set PGLITE_PATH to a copy you already have.",
  );
  process.exit(2);
}

// -------------------------------------------------- the statements under test
//
// Copied from dropbox-sync-store.ts rather than imported, because that module
// imports @workspace/db, which opens a real connection pool at module load and
// throws without DATABASE_URL. The drift check below is what keeps the copy
// honest: edit the store without editing this file and the gate fails.

const MARK_UNGUARDED = `
    INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
    SELECT r.id, now(), now()
      FROM reports r
      LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id
     WHERE coalesce(s.synced_revision, -1) <> r.revision
       AND r.updated_at >= $1
       AND (s.report_id IS NULL OR s.behind_since IS NULL)
    ON CONFLICT (report_id) DO UPDATE
       SET behind_since = coalesce(report_dropbox_syncs.behind_since, now()),
           updated_at   = now()`;

const MARK = `${MARK_UNGUARDED}
     WHERE report_dropbox_syncs.behind_since IS NULL
       AND coalesce(report_dropbox_syncs.synced_revision, -1) <> (
             SELECT r2.revision FROM reports r2
              WHERE r2.id = report_dropbox_syncs.report_id)`;

const CANDIDATES = `
    SELECT s.report_id,
           s.behind_since,
           s.dropbox_path,
           s.permanent_failures,
           s.transient_failures,
           r.revision   AS report_revision,
           r.updated_at AS report_updated_at,
           p.name       AS project_name,
           now()        AS db_now
      FROM report_dropbox_syncs s
      JOIN reports  r ON r.id = s.report_id
      JOIN projects p ON p.id = r.project_id
     WHERE coalesce(s.synced_revision, -1) <> r.revision
       AND r.updated_at >= $1
       AND s.permanent_failures < $2
       AND coalesce(s.retry_after, '-infinity'::timestamp) < now()
     ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
     LIMIT $3`;

const CLAIM = `
    UPDATE report_dropbox_syncs
       SET retry_after = now() + make_interval(secs => $2),
           updated_at  = now()
     WHERE report_id = $1
       AND coalesce(retry_after, '-infinity'::timestamp) < now()
    RETURNING report_id`;

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(
    `${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? `  (${detail})` : ""}`,
  );
  if (!ok) failures++;
};
const section = (title) => console.log(`\n${title}`);

// --------------------------------------------------------------- drift check
section("0. the statements here still match the ones the server runs");
{
  const store = fs.readFileSync(STORE, "utf8");
  // One distinctive fragment per statement. Whitespace-insensitive, so
  // reformatting the store does not fail the gate but changing its logic does.
  const squash = (s) => s.replace(/\s+/g, " ").trim();
  const haystack = squash(store);
  const fragments = [
    [
      "marking: the anchor coalesce",
      "SET behind_since = coalesce(report_dropbox_syncs.behind_since, now())",
    ],
    [
      "marking: the DO UPDATE guard",
      "WHERE report_dropbox_syncs.behind_since IS NULL",
    ],
    ["marking: the epoch is on updated_at", "AND r.updated_at >="],
    [
      "candidates: oldest-behind ordering",
      "ORDER BY s.behind_since ASC NULLS LAST, r.id ASC",
    ],
    [
      "claim: the exclusion condition",
      "AND coalesce(retry_after, '-infinity'::timestamp) < now()",
    ],
  ];
  for (const [name, fragment] of fragments) {
    check(name, haystack.includes(squash(fragment)));
  }
}

// ------------------------------------------------------------------ migrate
const db = await new PGlite();
const q = (sql, params) => db.query(sql, params);

section("1. every committed migration applies cleanly, in journal order");
const failuresBeforeMigrations = failures;
{
  const journal = JSON.parse(
    fs.readFileSync(path.join(DRIZZLE, "meta", "_journal.json"), "utf8"),
  );
  const entries = [...journal.entries].sort((a, b) => a.when - b.when);
  for (const entry of entries) {
    const file = path.join(DRIZZLE, `${entry.tag}.sql`);
    const sql = fs
      .readFileSync(file, "utf8")
      .split("--> statement-breakpoint")
      .map((chunk) => chunk.trim())
      .filter(Boolean);
    try {
      for (const statement of sql) await db.exec(statement);
      check(entry.tag, true);
    } catch (err) {
      check(entry.tag, false, err.message);
    }
  }
}

// Only a MIGRATION failure is fatal here. A drift failure in section 0 is worth
// reporting alongside everything else rather than hiding the rest of the run
// behind a message about migrations that did apply perfectly well.
if (failures > failuresBeforeMigrations) {
  console.error(
    "\nmigrations did not apply, so every check below would be meaningless",
  );
  process.exit(1);
}

const EPOCH = new Date(0);
const MAX_PERMANENT = 5;
await q(`INSERT INTO projects (name) VALUES ('Willow Bend')`);

section("2. a report's normal life");
await q(`INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc)
         VALUES (1, 's', 'NOT READY', '[]'::jsonb)`);
await q(MARK, [EPOCH]);
let row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check("a never-synced report is given an anchor", row?.behind_since != null);

const firstAnchor = String(row.behind_since);
await new Promise((r) => setTimeout(r, 20));
await q(MARK, [EPOCH]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "a later tick does not move an anchor that is already set",
  String(row.behind_since) === firstAnchor,
);

await q(
  `UPDATE report_dropbox_syncs SET synced_revision = 1, behind_since = NULL WHERE report_id = 1`,
);
await q(MARK, [EPOCH]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check("an in-sync report is not given an anchor", row.behind_since === null);

await q(`UPDATE reports SET revision = 2, updated_at = now() WHERE id = 1`);
await q(MARK, [EPOCH]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "an edit after a sync re-anchors the report for its second life",
  row.behind_since != null,
);

section("3. a success committing while the marking statement is in flight");
// The racing worker has already computed its row and is about to apply the
// DO UPDATE. In between, the report went in-sync and its anchor was cleared.
// Both halves run here: without the guard this is a real bug, with it the
// write is refused. Deleting the guard must fail this gate.
const staleMarker = (guard) =>
  q(`INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
     VALUES (1, now(), now())
     ON CONFLICT (report_id) DO UPDATE
        SET behind_since = coalesce(report_dropbox_syncs.behind_since, now()),
            updated_at = now()
     ${guard}`);

const GUARD = `WHERE report_dropbox_syncs.behind_since IS NULL
                 AND coalesce(report_dropbox_syncs.synced_revision, -1) <> (
                       SELECT r2.revision FROM reports r2
                        WHERE r2.id = report_dropbox_syncs.report_id)`;

await q(`UPDATE reports SET revision = 5 WHERE id = 1`);
await q(
  `UPDATE report_dropbox_syncs SET synced_revision = 5, behind_since = NULL WHERE report_id = 1`,
);
await staleMarker("");
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "UNGUARDED, the bug reproduces: an in-sync row gets a stale anchor",
  row.behind_since != null,
);

await q(
  `UPDATE report_dropbox_syncs SET behind_since = NULL WHERE report_id = 1`,
);
await staleMarker(GUARD);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check("GUARDED: the same write is refused", row.behind_since === null);

section("4. the epoch filter is on updated_at, not created_at");
await q(`INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, created_at, updated_at)
         VALUES (1, 's', 'NOT READY', '[]'::jsonb, '2020-01-01', '2020-01-01')`);
await q(MARK, [new Date("2025-01-01")]);
check(
  "a report untouched since before the epoch stays out",
  (await q(`SELECT 1 FROM report_dropbox_syncs WHERE report_id = 2`)).rows
    .length === 0,
);
await q(`UPDATE reports SET updated_at = now() WHERE id = 2`);
await q(MARK, [new Date("2025-01-01")]);
check(
  "the same pre-launch report enters the moment a PM edits it",
  (await q(`SELECT 1 FROM report_dropbox_syncs WHERE report_id = 2`)).rows
    .length === 1,
);

section("5. the claim is exclusive, not merely atomic");
check(
  "the first worker claims the row",
  (await q(CLAIM, [2, 300])).rows.length === 1,
);
check(
  "a second worker gets nothing back",
  (await q(CLAIM, [2, 300])).rows.length === 0,
);
await q(
  `UPDATE report_dropbox_syncs SET retry_after = now() - interval '1 second' WHERE report_id = 2`,
);
check(
  "an expired lease returns the row with no reconcile step anywhere",
  (await q(CLAIM, [2, 300])).rows.length === 1,
);

section("6. what the candidate query includes and excludes");
await q(`UPDATE report_dropbox_syncs SET retry_after = NULL`);
await q(
  `UPDATE report_dropbox_syncs SET behind_since = now() - interval '10 minutes' WHERE report_id = 2`,
);
await q(
  `UPDATE report_dropbox_syncs SET behind_since = now() - interval '1 minute', synced_revision = 1 WHERE report_id = 1`,
);
await q(`UPDATE reports SET revision = 9 WHERE id = 1`);

let candidates = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25])).rows;
check(
  "oldest-behind sorts first",
  candidates[0]?.report_id === 2,
  candidates.map((c) => c.report_id).join(","),
);
check(
  "the database clock comes back on every row",
  candidates[0]?.db_now instanceof Date,
);
check(
  "the project name is joined through, for the folder",
  candidates.every((c) => c.project_name === "Willow Bend"),
);

await q(
  `UPDATE report_dropbox_syncs SET permanent_failures = ${MAX_PERMANENT} WHERE report_id = 2`,
);
candidates = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25])).rows;
check(
  "a dead-lettered report is not a candidate",
  !candidates.some((c) => c.report_id === 2),
);

await q(
  `UPDATE report_dropbox_syncs SET permanent_failures = 0, retry_after = now() + interval '5 minutes' WHERE report_id = 2`,
);
candidates = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25])).rows;
check(
  "a report inside its backoff, or under a live lease, is not a candidate",
  !candidates.some((c) => c.report_id === 2),
);

console.log(
  `\n${failures === 0 ? "PASS: the sweeper's SQL does what the runner assumes." : `FAIL: ${failures} check(s)`}`,
);
process.exit(failures === 0 ? 0 : 1);
