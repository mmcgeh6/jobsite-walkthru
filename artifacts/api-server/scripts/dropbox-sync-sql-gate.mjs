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
 * mid-edit.
 *
 * Section 3 isolates that guard, and its own comment is explicit about what it
 * does NOT do: the interleaving needs two connections and PGlite is one
 * embedded backend. An earlier version claimed to reproduce the race and was
 * running a hand-written stand-in to do it. Read that section before quoting
 * this script as coverage of concurrency.
 *
 * MANUAL ON PURPOSE, the same way `artifacts/site-readiness/scripts/
 * mobile-gate.mjs` is. PGlite is not a repo dependency: adding one means
 * `pnpm add`, which rewrites `pnpm-workspace.yaml` wholesale and strips the
 * comment block that says not to lower `minimumReleaseAge`. So this resolves a
 * copy already on the machine and skips loudly when there is none.
 *
 * RUN
 *
 * Do NOT `npm install` inside this repository. The root `preinstall` hook
 * DELETES package-lock.json and yarn.lock before it refuses npm, so following an
 * npm instruction here costs a lockfile, not just an error message. Install
 * PGlite anywhere else on the machine and point this at the ENTRY FILE:
 *
 *   PGLITE_PATH=/path/to/node_modules/@electric-sql/pglite/dist/index.js \
 *     node artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs
 *
 * The entry file, not the package directory: ESM `import()` of a directory
 * fails with ERR_UNSUPPORTED_DIR_IMPORT, and the loader below reports that
 * rather than pretending PGlite is absent.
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
const LIB = path.join(REPO, "artifacts", "api-server", "src", "lib");
const STORE = path.join(LIB, "dropbox-sync-store.ts");
/**
 * The store's SQL is assembled from two files, so the drift check reads two.
 *
 * `dropbox-sync-sql.ts` holds the expressions that name the database clock. It
 * is a separate module because the vitest suite can import it and cannot import
 * the store, which opens a Postgres pool at load. Checking only the store would
 * mean the clock expressions this gate copies could change with nothing here
 * noticing, which is the exact failure the fragment list exists to prevent.
 */
const SQL_HELPERS = path.join(LIB, "dropbox-sync-sql.ts");
/**
 * The picker's store, read by the drift check for the same reason the Dropbox
 * store is. Section 11 copies its statements, so without this the gate would
 * happily go on measuring a claim, a lock and a stamp the product had stopped
 * issuing, and report green about code that is not running.
 */
const FRAME_CANDIDATES = path.join(LIB, "frame-candidates.ts");
/**
 * The orphan sweep's keep set, read by the drift check for the same reason.
 * Section 14 copies three statements out of it, and those statements decide
 * which of a client's jobsite pictures the sweep is about to delete, so a copy
 * that has drifted is a gate reporting green about code that is not running.
 * Its fragments are searched in THIS FILE ALONE, never in the shared pile: the
 * regexp expression also appears in `frame-strip-boot.ts`, so a shared haystack
 * could not tell which module it had found it in.
 */
const ORPHAN_SWEEP_BOOT = path.join(LIB, "orphan-artifact-sweep-boot.ts");
const PURGE_STORE = path.join(LIB, "walkthrough-purge-store.ts");
// The clock helper, which is NOT in this package. It moved beside the columns
// it is written into when the convention stopped being the sweeper's alone:
// the report edit routes, the frame picker and all thirteen column defaults
// write through it now. This gate copies its text, so it reads it where it
// lives, and it went RED on the move rather than quietly stopping checking it,
// which is the whole reason the fragment is anchored at all.
const SQL_TIME = path.join(LIB, "../../../../lib/db/src/schema/sql-time.ts");
// Not a sweeper file. Section 10 holds a copy of the delete route's
// "is this artifact still somebody else's" predicate, so it is subject to the
// same staleness this file's section 0 exists to catch.
const REPORTS_ROUTE = path.join(
  REPO,
  "artifacts",
  "api-server",
  "src",
  "routes",
  "reports.ts",
);

// ---------------------------------------------------------------- resolve PGlite
async function loadPGlite() {
  const candidates = [process.env.PGLITE_PATH, "@electric-sql/pglite"].filter(
    Boolean,
  );

  for (const candidate of candidates) {
    try {
      return (await import(candidate)).PGlite;
    } catch (err) {
      // An EXPLICITLY configured PGLITE_PATH that fails is a different event
      // from "not installed", and reporting it as the latter sends the operator
      // to install something they already have. The likeliest cause is pointing
      // at the package directory instead of its entry file.
      if (candidate === process.env.PGLITE_PATH) {
        console.error(
          `PGLITE_PATH is set to ${candidate} but could not be imported: ` +
            `${err.code ?? err.message}` +
            (err.code === "ERR_UNSUPPORTED_DIR_IMPORT"
              ? "\nPoint it at the entry file, e.g. .../pglite/dist/index.js"
              : ""),
        );
      }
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
      "This is the only thing that ever runs it. Do NOT npm install inside this\n" +
      "repository: the root preinstall hook deletes lockfiles before refusing npm.\n" +
      "Install it elsewhere on the machine, then point at the entry FILE:\n" +
      "  PGLITE_PATH=/path/to/node_modules/@electric-sql/pglite/dist/index.js",
  );
  process.exit(2);
}

// -------------------------------------------------- the statements under test
//
// Copied from dropbox-sync-store.ts AND dropbox-sync-sql.ts rather than
// imported, for two different reasons. The store imports @workspace/db, which
// opens a real connection pool at module load and throws without DATABASE_URL.
// dropbox-sync-sql.ts has no such dependency and would be perfectly safe to
// import, except that this is a .mjs script and that is a .ts module, so there
// is no loader here to read it. Do not conclude from its innocence that it can
// be half-migrated out of the copies below.
//
// The drift check is what keeps both copies honest: edit either file without
// editing this one and the gate fails.

const DB_NOW = `(now() AT TIME ZONE 'UTC')`;

// The renderer digest, as this gate's fixtures see it. A literal rather than the
// product's own constant, and not for want of a loader: what these statements
// compare is one string against another, and keying the fixtures on a digest
// that moves whenever anything in the renderer's import graph is edited would
// make every assertion here depend on a value this file has no opinion about.
const BUILD = "build-under-test";

// The one predicate that decides what reaches the client, copied here the same
// way the statements are. Parameterised on THREE aliases, sync, report and
// project, because the marking statement asks it twice under different names.
// The project alias is the one the whole rename clause turns on, and it is why
// both arms of that statement had to gain a join.
// Parameterised on FIVE things now: the three row aliases, the active-renderer
// alias, and the PLACEHOLDER the process constant is bound at ("$2" and so on,
// per statement). The placeholder is what lets this copy execute with the
// fixture's own build strings, which is precisely what the two-constant
// scenario in section 17 needs.
const behindOn = (
  syncAlias,
  reportAlias,
  projectAlias,
  activeAlias,
  constRef,
) => `(
       coalesce(${syncAlias}.synced_revision, -1) <> ${reportAlias}.revision
    OR (CASE WHEN (${syncAlias}.synced_layout_version_at IS NOT DISTINCT FROM ${syncAlias}.synced_at) THEN ${syncAlias}.synced_layout_version END) IS DISTINCT FROM ${reportAlias}.pdf_layout_version
    OR (CASE WHEN (${syncAlias}.synced_project_name_at IS NOT DISTINCT FROM ${syncAlias}.synced_at) THEN ${syncAlias}.synced_project_name END) IS DISTINCT FROM ${projectAlias}.name
    OR (${activeAlias}.layout_version = ${constRef}
        AND ${reportAlias}.pdf_layout_version IS NOT NULL
        AND ${reportAlias}.pdf_layout_version IS DISTINCT FROM ${activeAlias}.layout_version
        AND ${syncAlias}.declined_layout_version IS DISTINCT FROM ${activeAlias}.layout_version)
  )`;

const MARK_UNGUARDED = `
    INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
    SELECT r.id, ${DB_NOW}, ${DB_NOW}
      FROM reports r
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id
      LEFT JOIN dropbox_active_renderer a ON a.id = 1
     WHERE ${behindOn("s", "r", "p", "a", "$2")}
       AND r.updated_at >= ($1::timestamptz AT TIME ZONE 'UTC')
       AND (s.report_id IS NULL OR s.behind_since IS NULL)
    ON CONFLICT (report_id) DO UPDATE
       SET behind_since = coalesce(report_dropbox_syncs.behind_since, ${DB_NOW}),
           updated_at   = ${DB_NOW}`;

const MARK = `${MARK_UNGUARDED}
     WHERE report_dropbox_syncs.behind_since IS NULL
       AND EXISTS (
             SELECT 1 FROM reports r2
              JOIN projects p2 ON p2.id = r2.project_id
              LEFT JOIN dropbox_active_renderer a2 ON a2.id = 1
              WHERE r2.id = report_dropbox_syncs.report_id
                AND ${behindOn("report_dropbox_syncs", "r2", "p2", "a2", "$2")})`;

const CANDIDATES = `
    SELECT s.report_id,
           (EXTRACT(EPOCH FROM (s.behind_since AT TIME ZONE 'UTC')) * 1000) AS behind_since_ms,
           s.dropbox_path,
           s.permanent_failures,
           s.transient_failures,
           r.revision   AS report_revision,
           r.project_id AS project_id,
           (EXTRACT(EPOCH FROM (r.updated_at AT TIME ZONE 'UTC')) * 1000)   AS report_updated_at_ms,
           p.name       AS project_name,
           s.synced_revision                     AS synced_revision,
           s.synced_layout_version               AS synced_layout_version,
           s.synced_project_name                 AS synced_project_name,
           (s.synced_at IS NOT NULL
            AND (s.synced_layout_version_at IS NOT DISTINCT FROM s.synced_at)
            AND (s.synced_project_name_at IS NOT DISTINCT FROM s.synced_at)) AS delivery_description_vouched,
           (EXTRACT(EPOCH FROM now()) * 1000)                               AS db_now_ms
      FROM report_dropbox_syncs s
      JOIN reports  r ON r.id = s.report_id
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN dropbox_active_renderer a ON a.id = 1
     WHERE ${behindOn("s", "r", "p", "a", "$4")}
       AND r.updated_at >= ($1::timestamptz AT TIME ZONE 'UTC')
       AND s.permanent_failures < $2
       AND coalesce(s.retry_after, '-infinity'::timestamp) < ${DB_NOW}
     ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
     LIMIT $3`;

// The queue watchdog's read, copied like the rest. `$1` is the epoch, `$2` the
// permanent-failure cap.
//
// The shape is the assertion here as much as the WHERE clauses are. It returns
// exactly ONE row always, including when nothing is behind, because the
// ordinary production state is an empty queue and the mapper it feeds throws on
// a missing row by contract. A plain `ORDER BY ... LIMIT 1` returns none there,
// and the watchdog swallows its own failures, so that throw would kill the
// monitor silently on the most common state there is.
// The two shared predicates, copied like everything else here. They are the
// SAME expressions `listCandidates` now interpolates, which is what makes the
// watchdog's population and the sweeper's provably one population.
const mayServe = (a) => `(
       coalesce(${a}.permanent_failures, 0) < $2
   AND coalesce(${a}.retry_after, '-infinity'::timestamp) < ${DB_NOW}
  )`;
const terminal = (a) => `(
    coalesce(${a}.permanent_failures, 0) >= $2
  )`;

const queueScope = `
      FROM reports r
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id
      LEFT JOIN dropbox_active_renderer a ON a.id = 1
     WHERE ${behindOn("s", "r", "p", "a", "$3")}
       AND r.updated_at >= ($1::timestamptz AT TIME ZONE 'UTC')`;

const QUEUE_HEALTH = `
    SELECT counts.serviceable_count              AS serviceable_count,
           counts.undeliverable_count            AS undeliverable_count,
           counts.behind_count                   AS behind_count,
           head.report_id                        AS head_report_id,
           head.behind_since_ms                  AS head_behind_since_ms,
           head.synced_at_ms                     AS head_synced_at_ms,
           oldest.report_id                      AS oldest_report_id,
           oldest.synced_at_ms                   AS oldest_synced_at_ms,
           (EXTRACT(EPOCH FROM now()) * 1000)    AS now_ms
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE ${mayServe("s")})  AS serviceable_count,
               count(*) FILTER (WHERE ${terminal("s")})  AS undeliverable_count,
               count(*)                                  AS behind_count
          ${queueScope}
      ) AS counts ON true
      LEFT JOIN LATERAL (
        SELECT r.id                                                             AS report_id,
               (EXTRACT(EPOCH FROM (s.behind_since AT TIME ZONE 'UTC')) * 1000) AS behind_since_ms,
               (EXTRACT(EPOCH FROM (s.synced_at AT TIME ZONE 'UTC')) * 1000)    AS synced_at_ms
          ${queueScope}
           AND ${mayServe("s")}
         ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
         LIMIT 1
      ) AS head ON true
      LEFT JOIN LATERAL (
        SELECT r.id                                                          AS report_id,
               (EXTRACT(EPOCH FROM (s.synced_at AT TIME ZONE 'UTC')) * 1000) AS synced_at_ms
          ${queueScope}
         ORDER BY s.behind_since ASC NULLS LAST, r.id ASC
         LIMIT 1
      ) AS oldest ON true`;

const CLAIM = `
    UPDATE report_dropbox_syncs
       SET retry_after = ${DB_NOW} + make_interval(secs => $2),
           updated_at  = ${DB_NOW}
     WHERE report_id = $1
       AND coalesce(retry_after, '-infinity'::timestamp) < ${DB_NOW}
    RETURNING report_id`;

// The boot-time active-renderer upsert, copied like everything else here. The
// product's call is fire-and-forget with a catch that only logs, so a defect
// in this statement is swallowed at every boot and the fence simply never
// opens: renderer improvements stop being delivered with nothing red anywhere.
// That makes THIS the one statement whose only execution is this gate.
const ACTIVE_RENDERER_UPSERT = `
    INSERT INTO dropbox_active_renderer (id, layout_version, activated_at)
    VALUES (1, $1, ${DB_NOW})
    ON CONFLICT (id) DO UPDATE
       SET layout_version = EXCLUDED.layout_version,
           activated_at   = ${DB_NOW}`;

let failures = 0;
let checksRun = 0;
// ------------------------------------------- the retention purge's statements
//
// Copied the same way and for the same reason as the sweeper's above, and with
// the same drift anchors in section 0. These three decide which files are
// removed from the CLIENT'S OWN Dropbox account, which is why executing them
// rather than only rendering them is worth a gate: walkthrough-purge-sql.test.ts
// asserts every clause is present, and only Postgres can say what
// `IS NOT DISTINCT FROM $2` does when `$2` is null. That is not a hypothetical
// corner: null is what the root resolves to on a personal account, and `= NULL`
// would silently match nothing, which reads as "no walkthrough has expired".

const PURGE_EXPIRED = `
  select "id", "dropbox_path", "dropbox_id", "dropbox_rev", "dropbox_path_root"
    from "walkthrough_archives"
   where ("walkthrough_archives"."archived_at" < $1
     and "walkthrough_archives"."purged_at" is null
     and "walkthrough_archives"."dropbox_id" like 'id:%'
     and "walkthrough_archives"."dropbox_rev" is not null
     and "walkthrough_archives"."dropbox_rev" ~ '^[[:alnum:]]+$'
     and "walkthrough_archives"."dropbox_path_root" is not distinct from $2)
   order by "walkthrough_archives"."archived_at"
   limit $3`;

const PURGE_UNFENCED = `
  select count(*)
    from "walkthrough_archives"
   where ("walkthrough_archives"."archived_at" < $1
     and "walkthrough_archives"."purged_at" is null
     and ("walkthrough_archives"."dropbox_id" is null
       or "walkthrough_archives"."dropbox_id" not like 'id:%'
       or "walkthrough_archives"."dropbox_rev" is null
       or "walkthrough_archives"."dropbox_rev" !~ '^[[:alnum:]]+$'
       or "walkthrough_archives"."dropbox_path_root" is distinct from $2))`;

const PURGE_MARK = `
  update "walkthrough_archives" set "purged_at" = $1
   where ("walkthrough_archives"."id" = $2
     and "walkthrough_archives"."dropbox_path" = $3
     and "walkthrough_archives"."dropbox_id" = $4
     and "walkthrough_archives"."dropbox_rev" = $5
     and "walkthrough_archives"."dropbox_path_root" is not distinct from $6
     and "walkthrough_archives"."purged_at" is null)
   returning "id"`;

const check = (name, ok, detail = "") => {
  checksRun += 1;
  console.log(
    `${ok ? "  ok  " : "  FAIL"}  ${name}${detail ? `  (${detail})` : ""}`,
  );
  if (!ok) failures++;
};
const section = (title) => console.log(`\n${title}`);

// COUNT ROWS WITH `.rows.length`, NEVER `.rowCount`.
//
// PGlite's result object carries `rows`, `fields` and `affectedRows`. It has
// never carried `rowCount`, which is node-postgres' spelling, so every check
// written that way compared `undefined` against a number and could not pass.
// Seven of them sat red for exactly that reason, and a gate that is always red
// is a gate nobody reads: the failures were indistinguishable from a real
// defect in the frame picker's claim. Measured against PGlite 0.3.11 before
// the change and after it.
//
// `.rows.length` is right for both shapes used here, a SELECT and an
// UPDATE ... RETURNING, which is why it is preferred to `affectedRows`: a
// statement that stops RETURNING would then go quietly to zero rather than
// reporting what it actually touched.

// --------------------------------------------------------------- drift check
section("0. the statements here still match the ones the server runs");
{
  const store = fs.readFileSync(STORE, "utf8");
  const helpers = fs.readFileSync(SQL_HELPERS, "utf8");
  // One distinctive fragment per statement. Whitespace-insensitive, so
  // reformatting the store does not fail the gate but changing its logic does.
  const squash = (s) => s.replace(/\s+/g, " ").trim();
  const route = fs.readFileSync(REPORTS_ROUTE, "utf8");
  // The purge's own module, searched on its own for the reason the picker's is:
  // a shared pile cannot say WHICH file a fragment was found in, and these
  // clauses decide what gets deleted from the client's account.
  const purgeHaystack = squash(fs.readFileSync(PURGE_STORE, "utf8"));
  const clock = fs.readFileSync(SQL_TIME, "utf8");
  const haystack = squash(`${store}\n${helpers}\n${route}\n${clock}`);
  // THE PICKER'S FRAGMENTS ARE SEARCHED IN ITS OWN MODULE, not in the pile.
  //
  // Measured, after writing them the other way first: deleting the report scope
  // from `frame-candidates.ts` left this section GREEN, because the same
  // expression appears several times in `reports.ts` for unrelated reads and the
  // shared haystack could not tell which file it had found it in. A drift check
  // that answers about the wrong file is worse than none, because it is quoted
  // as coverage. Same shape as the source scan this repository has already
  // shipped a note about.
  const pickerHaystack = squash(fs.readFileSync(FRAME_CANDIDATES, "utf8"));
  //
  // The list is deliberately long. An earlier version checked five fragments
  // and CLAUDE.md claimed on that basis that editing the store without editing
  // the gate fails the gate. That was true for five substrings and false for
  // the rest of the SQL: flipping `permanent_failures <` to `<=`, or `LIMIT` to
  // a constant, or `<>` to `<`, all passed section 0 while sections 5 and 6
  // went on testing the gate's own unmutated copy. A drift check that covers
  // part of a statement is worse than none, because it is quoted as coverage.
  const fragments = [
    [
      "marking: the anchor coalesce",
      "SET behind_since = coalesce(report_dropbox_syncs.behind_since,",
    ],
    [
      "marking: the DO UPDATE guard",
      "WHERE report_dropbox_syncs.behind_since IS NULL",
    ],
    [
      // The ON CONFLICT arm must ask the SAME question as the INSERT arm, about
      // the row it is updating. It used to compare one scalar against a
      // correlated subquery; with three clauses that shape would be three
      // subqueries drifting independently, so it became an EXISTS over the same
      // joined row and both arms now interpolate one fragment.
      "marking: the guard re-checks under the lock, over the same joined row",
      'AND EXISTS ( SELECT 1 FROM reports r2 JOIN projects p2 ON p2.id = r2.project_id LEFT JOIN dropbox_active_renderer a2 ON a2.id = 1 WHERE r2.id = report_dropbox_syncs.report_id AND ${reportIsBehind(sql.raw("report_dropbox_syncs"), sql.raw("r2"), sql.raw("p2"), sql.raw("a2"), PDF_LAYOUT_VERSION)})',
    ],
    [
      // ONE FRAGMENT PER STATEMENT, WITH THE JOIN THAT DISTINGUISHES THEM.
      //
      // The predicate is interpolated identically into `markReportsBehind` and
      // `listCandidates`, so a single fragment searched with `includes` is
      // satisfied by EITHER site: reverting the candidate query alone to the
      // old content-only test left this section green while reports were
      // anchored on the renderer axis and then never selected, which is silent
      // starvation of a client deliverable. Same failure this file already
      // records for the picker fragments, one level down: there the haystack
      // could not tell which FILE it had found a match in, here it could not
      // tell which STATEMENT.
      //
      // The preceding join line is what makes each one unique, so each fragment
      // now fails on its own.
      "marking: behind is the shared predicate, over the outer-joined row",
      'LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id LEFT JOIN dropbox_active_renderer a ON a.id = 1 WHERE ${reportIsBehind(sql.raw("s"), sql.raw("r"), sql.raw("p"), sql.raw("a"), PDF_LAYOUT_VERSION)}',
    ],
    [
      "candidates: the same predicate, over the inner-joined row",
      'JOIN projects p ON p.id = r.project_id LEFT JOIN dropbox_active_renderer a ON a.id = 1 WHERE ${reportIsBehind(sql.raw("s"), sql.raw("r"), sql.raw("p"), sql.raw("a"), PDF_LAYOUT_VERSION)}',
    ],
    [
      // THE JOIN THE THIRD CLAUSE REQUIRES, pinned in the marking statement on
      // its own. Nothing else in that statement names `projects`, so deleting
      // this line does not merely narrow the predicate: it makes both arms
      // reference an alias that no longer exists, and every tick throws. That
      // is loud, which is why the fragment is here for DRIFT rather than for
      // safety. What it actually guards is the quiet version, someone
      // "simplifying" the marking statement back to its pre-rename shape by
      // dropping the join and the clause together, which restores exactly the
      // defect this column was added to fix and looks like a tidy-up.
      "marking: the projects join the name clause reads from",
      "FROM reports r JOIN projects p ON p.id = r.project_id",
    ],
    [
      // The READ that turns a stored column into "what drew the delivered
      // file". Dropping `pdf_layout_version` from this SELECT would make the
      // runner compare a real value against `undefined` for ever, and nothing
      // in the suite executes this statement.
      "post-render read: every part of the delivered set comes from the row",
      "SELECT pdf_revision, pdf_layout_version, pdf_project_name FROM reports WHERE id = ${reportId}",
    ],
    // THE THREE CLAUSES OF THAT PREDICATE, searched in the helpers file where
    // it now lives. They are listed one per entry rather than as one block
    // because each answers a different question and each has its own way of
    // going wrong, and because a single long fragment would report "the
    // predicate changed" without saying which part of the client deliverable it
    // broke.
    [
      "behind: the content moved",
      "coalesce(${syncAlias}.synced_revision, -1) <> ${reportAlias}.revision",
    ],
    [
      // IS DISTINCT FROM, not <>. Every column here is nullable and
      // `NULL <> 'x'` is UNKNOWN, which a WHERE clause treats as false, so
      // plain inequality misses every transition into or out of null. That is
      // the entire existing population on the deploy that adds these columns.
      "behind: our file is not the file they have",
      'OR ${vouchedText(syncAlias, sql.raw("synced_layout_version"), sql.raw("synced_layout_version_at"))} IS DISTINCT FROM ${reportAlias}.pdf_layout_version',
    ],
    [
      // ONE FRAGMENT PER SUB-CONDITION of the vouching CASE, not one for the
      // whole thing, and the reason is that this file HAND-TYPES its own copy
      // of the predicate above. A single coarse fragment matching
      // "vouchedText(...)" would still match while this copy said `=` instead
      // of `IS NOT DISTINCT FROM`, or read the layout stamp for the name axis,
      // and then every section below would report green about SQL that
      // production does not run. Each of these is a spelling that can go
      // wrong on its own.
      "vouching: the stamp is compared to synced_at on the same row",
      "sql`(${syncAlias}.${stampColumn} IS NOT DISTINCT FROM ${syncAlias}.synced_at)`",
    ],
    [
      "vouching: an unvouchable value is nulled, never defaulted",
      "sql`(CASE WHEN ${describedBySameWriter(syncAlias, stampColumn)} THEN ${syncAlias}.${valueColumn} END)`",
    ],
    [
      // The flag the runner's settle branch requires. AND, never OR: either
      // axis being unvouchable makes the whole description untrustworthy.
      // `synced_at IS NOT NULL` is also what keeps the expression TOTAL, so
      // the row mapper never sees a null boolean.
      "vouching: the flag requires a delivery and BOTH stamps",
      'sql`(${syncAlias}.synced_at IS NOT NULL AND ${describedBySameWriter(syncAlias, sql.raw("synced_layout_version_at"))} AND ${describedBySameWriter(syncAlias, sql.raw("synced_project_name_at"))})`',
    ],
    [
      // THE ONE CLAUSE THAT READS OUTSIDE THE REPORT ROW, and the alias is the
      // whole point. Rewritten as `${reportAlias}.pdf_project_name` it still
      // compiles, still runs, and asks whether the file we hold matches the
      // file they hold, which after a rename is true because both are wrong.
      // Nothing else in this gate or in the suite can tell those two spellings
      // apart from the outside, because the statement is valid either way and
      // the only difference is which report never reaches the client.
      "behind: the jobsite has been renamed since we last sent it",
      'OR ${vouchedText(syncAlias, sql.raw("synced_project_name"), sql.raw("synced_project_name_at"))} IS DISTINCT FROM ${projectAlias}.name',
    ],
    [
      // THE FENCE, whole. Each sub-condition has its own way of going quietly
      // wrong: dropping the equality restores the two-build alternating
      // overwrite, dropping IS NOT NULL re-uploads a legacy declined report
      // every thirty seconds for ever, and dropping the decline settle burns a
      // render per tick on every declined rebuild. Searched as one block
      // because the three only mean anything together.
      "behind: the renderer moved, fenced to the active build, scoped, settled",
      "OR (${activeAlias}.layout_version = ${processLayoutVersion} AND ${reportAlias}.pdf_layout_version IS NOT NULL AND ${reportAlias}.pdf_layout_version IS DISTINCT FROM ${activeAlias}.layout_version AND ${syncAlias}.declined_layout_version IS DISTINCT FROM ${activeAlias}.layout_version)",
    ],
    [
      // The boot upsert. Fire-and-forget in the product, so this fragment plus
      // the executed copy in section 17 are the only things standing between a
      // typo here and a fence that never opens.
      "active renderer: the boot upsert, last boot wins",
      "INSERT INTO dropbox_active_renderer (id, layout_version, activated_at) VALUES (1, ${layoutVersion}, ${DB_NOW_NAIVE}) ON CONFLICT (id) DO UPDATE SET layout_version = EXCLUDED.layout_version, activated_at = ${DB_NOW_NAIVE}",
    ],
    [
      // The decline settle's write set, because section 17 SIMULATES it with a
      // hand UPDATE: this fragment is what refuses to run the gate when the
      // simulation no longer matches the store.
      "decline settle: the stamp plus the full behind-life close",
      "declinedLayoutVersion, retryAfter: null, behindSince: null, transientFailures: 0,",
    ],
    [
      // The stamp derivation inside recordSuccess, simulated the same way in
      // section 17's delivered-improvement step.
      "delivery: the stamp clears on own-render bytes and sets on anything else",
      "syncedLayoutVersion === PDF_LAYOUT_VERSION ? null : PDF_LAYOUT_VERSION",
    ],
    [
      "candidates: the delivered set the runner compares against",
      "s.synced_revision AS synced_revision, s.synced_layout_version AS synced_layout_version, s.synced_project_name AS synced_project_name,",
    ],
    [
      // The RAW values are selected, and trustworthiness travels as its own
      // named column. The runner requires this flag before it will settle, so
      // a statement that stops producing it makes the mapper throw on every
      // batch rather than silently reading an absent alias as false.
      "candidates: the vouched flag the runner's settle branch requires",
      '${deliveryDescriptionVouched(sql.raw("s"))} AS ${sql.raw(DELIVERY_DESCRIPTION_VOUCHED)},',
    ],
    [
      // Written in the SAME statement as the delivery, from ONE bound Date.
      // Separate clock reads can straddle a millisecond, and a stamp one
      // millisecond from its own synced_at is permanently unvouched.
      "delivery: synced_at and both stamps come from one bound Date",
      "syncedLayoutVersionAt: deliveredAt, syncedProjectNameAt: deliveredAt, syncedAt: deliveredAt,",
    ],
    [
      "marking: the epoch is on updated_at, never created_at",
      "AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')",
    ],
    [
      "marking: only unanchored rows are offered",
      "AND (s.report_id IS NULL OR s.behind_since IS NULL)",
    ],
    [
      // Added after this exact clause drifted: the store started selecting the
      // project id, the copy below did not, and section 0 passed anyway while
      // the later sections tested a stale statement. Which is the failure the
      // fragment list exists to prevent, so the list gained an entry rather
      // than the copy being quietly fixed.
      "candidates: the project id the folder name is built from",
      "r.project_id AS project_id,",
    ],
    [
      "candidates: oldest-behind ordering",
      "ORDER BY s.behind_since ASC NULLS LAST, r.id ASC",
    ],
    [
      // THE CALL, not the spelling. The cap and the backoff clause moved into
      // `sweeperMayServe` so the candidate read and the queue watchdog cannot
      // answer differently. Two hand-written copies were what allowed that, and
      // a docblock in this branch claimed they were already shared when they
      // were not.
      "candidates: the population comes from the shared fragment",
      'AND ${sweeperMayServe(sql.raw("s"))}',
    ],
    ["candidates: the window is bounded by the caller", "LIMIT ${limit}"],
    // These three are epoch MILLISECONDS, not instants, and the change was a
    // production incident rather than a preference. drizzle's node-postgres
    // driver returns every temporal column from `db.execute()` as a raw
    // string, so the old spelling handed the runner text under an `as Date`
    // cast and the sweeper threw on its first candidate for a day. A number
    // has nothing to parse and carries no timezone.
    //
    // `AT TIME ZONE 'UTC'` stays inside the extraction and is still the thing
    // section 7 below is about: EXTRACT on a naive timestamp reads it in the
    // session timezone.
    [
      "candidates: behind_since is read as epoch milliseconds",
      '${epochMs(sql.raw("s.behind_since"))} AS behind_since_ms',
    ],
    [
      "candidates: updated_at is read as epoch milliseconds",
      '${epochMs(sql.raw("r.updated_at"))} AS report_updated_at_ms',
    ],
    [
      "candidates: the clock is the database clock",
      "${DB_NOW_EPOCH_MS} AS db_now_ms",
    ],
    [
      "the epoch helper still casts before extracting",
      "export const epochMs = (column: ReturnType<typeof sql.raw>) => sql`(EXTRACT(EPOCH FROM (${column} AT TIME ZONE 'UTC')) * 1000)`",
    ],
    // The JS half of the same statement. It is only two fragments because the
    // mapping itself was moved to `dropbox-sync-row.ts`, where the vitest suite
    // reaches it: while it lived inline here, restoring `as Date` reproduced
    // the outage with all 900 api-server tests green, and only this gate caught
    // it. A manual gate is not a gate on a Tuesday, so what these two protect
    // is the DELEGATION rather than the conversion.
    [
      "candidates: rows go through the tested mapper, never an inline cast",
      "candidates: rows.map(mapCandidateRow),",
    ],
    [
      "candidates: the clock goes through the tested mapper too",
      "now: candidateBatchNow(rows),",
    ],
    [
      "the database clock helper still means what this gate copies",
      "export const DB_NOW_EPOCH_MS = sql`(EXTRACT(EPOCH FROM now()) * 1000)`",
    ],
    [
      "claim: the lease is the exclusion",
      "AND coalesce(retry_after, '-infinity'::timestamp) < ${DB_NOW_NAIVE}",
    ],
    [
      "claim: the lease is set from the UTC clock",
      "SET retry_after = ${DB_NOW_NAIVE} + make_interval(secs => ${leaseSeconds})",
    ],
    [
      "the UTC clock helper still means what this gate copies",
      "export const DB_NOW_NAIVE = sql`(now() AT TIME ZONE 'UTC')`",
    ],
    // The retry clock, which is what section 8 executes. These three say the
    // same thing from a different side, because the defect they replaced was
    // invisible in every one of them individually: the value written was
    // correct, the column was correct, and the anchor was two minutes stale.
    [
      "the retry helper anchors on the database clock and adds a duration",
      "return sql`${DB_NOW_NAIVE} + make_interval(secs => ${retryAfterMs / 1000})`;",
    ],
    [
      "transient failure: the wait is a duration, never an instant",
      "retryAfter: retryAfterFromDbNow(retryAfterMs),",
    ],
    [
      "release: the render-race nudge is a duration too",
      "async function release(reportId: number, retryAfterMs: number)",
    ],
    // The recovery statement, which section 9 executes. SEVEN fragments, one
    // per clause, and the count is not padding: section 9 runs the gate's OWN
    // copy of this statement, so any clause without a fragment can change in
    // the store with section 9 still green and still testing the old shape.
    // An earlier version had four and its comment claimed to cover "every
    // clause"; two reviewers independently found that the missing one was
    // `ctid`, which is the clause with the largest blast radius in the file.
    // That is the failure this list's own header calls worse than none.
    [
      "recovery: only rows FURTHER OUT than a lease can be, which is the discriminator",
      "WHERE retry_after > ${DB_NOW_NAIVE} + make_interval(secs => ${leaseSeconds})",
    ],
    [
      "recovery: only rows that actually carry a transient backoff",
      "AND transient_failures > 0",
    ],
    [
      "recovery: a report with its own permanent fault is never un-parked",
      "AND permanent_failures = 0",
    ],
    [
      // The one the store spends a paragraph on. Swapping it for `report_id`
      // makes the UPDATE wait on a concurrent `claim` and then clear the lease
      // of a report being uploaded, instead of skipping it.
      "recovery: bounded by ctid, so a concurrently claimed row is skipped rather than clobbered",
      "WHERE ctid IN ( SELECT ctid FROM report_dropbox_syncs",
    ],
    [
      "recovery: the wait is cleared outright, not rescheduled",
      "SET retry_after = NULL, updated_at = ${DB_NOW_NAIVE}",
    ],
    [
      // The CALL, not the function. `dropbox-sync-sql.test.ts` proves the guard
      // throws; nothing proved the store still invokes it, and deleting the
      // call left the suite, typecheck and this gate green while a lease of
      // zero would reduce the comparison to `retry_after > now()`.
      "recovery: the bounds are asserted before the statement runs",
      "assertRecoveryBounds(leaseSeconds, limit);",
    ],
    [
      "recovery: the deepest-parked rows get the limit, not the shallowest",
      "ORDER BY retry_after DESC LIMIT ${limit}",
    ],
    // M7: the one scheduler that stays hand-rolled, because its interval is a
    // multiple of a COLUMN and there is no JS number for the helper to take.
    // Without a fragment it was the only retry_after writer that could drift
    // silently.
    [
      "permanent failure: the spacing is also anchored on the database clock",
      "retryAfter: sql`${DB_NOW_NAIVE} + make_interval(mins => 5 * (${reportDropboxSyncsTable.permanentFailures} + 1))`",
    ],
  ];
  // Section 10's copies. Same rule as everything above: the gate holds a
  // hand-written duplicate of a predicate the route runs, so without a fragment
  // the route can change and section 10 goes on measuring the old shape and
  // reporting green.
  fragments.push(
    [
      "delete route: a directory is held by anything inside it",
      "starts_with(${findingsTable.screenshotPath}, ${directory + path.sep})",
    ],
    [
      "delete route: and by a path that IS the directory",
      "OR ${findingsTable.screenshotPath} = ${directory}",
    ],
    [
      "delete route: an exact file is held by a surviving finding",
      "eq(findingsTable.screenshotPath, file),",
    ],
    [
      // Added with the picker. After a choice this is the ONLY column naming
      // the frame the pipeline picked, so a guard that reads one path column
      // and not the other stops being the guard it was written to be.
      "delete route: and by the original a picker choice replaced",
      "eq(findingsTable.originalScreenshotPath, file),",
    ],
    [
      "delete route: the directory check reads the original path too",
      "OR ${findingsTable.originalScreenshotPath} = ${directory}",
    ],
    [
      // The third path column, added when a PM could first turn a picture the
      // right way up. `screenshot_path` then names the TURNED copy and this one
      // names the picture it was derived from, so a reclamation that did not
      // read it would delete the only file the rotation can be undone to, and
      // the undo would answer "no longer available" on a report nobody touched.
      "delete route: an exact file is held as the source of a rotation",
      "eq(findingsTable.unrotatedScreenshotPath, file),",
    ],
    [
      "delete route: the directory check reads the rotation source too",
      "OR ${findingsTable.unrotatedScreenshotPath} = ${directory})",
    ],
    [
      "delete route: and by a surviving report's stored PDF",
      "where(eq(reportsTable.pdfPath, file))",
    ],
    [
      // The ordering the whole route rests on. Reversed, the cascade removes
      // the rows holding the only pointers to the screenshot directory.
      "delete route: the paths are read from findings before the delete runs",
      ".select({ screenshotPath: findingsTable.screenshotPath })",
    ],
  );

  // NOT listed here: the three guards inside `retryAfterFromDbNow`. They need no
  // database, so `dropbox-sync-sql.test.ts` owns them and CI runs it on every
  // push. A fragment for a JS guard this script never reproduces would fail with
  // a message implying the gate holds a stale copy of something, when it holds
  // no copy at all.
  // The purge's clauses, checked against ITS module. Each of these is a refusal
  // that lives in the WHERE rather than in the pass's loop, deliberately: a row
  // refused after the ordered, limited window is drawn occupies a slot in that
  // window on every tick for ever. Deleting one does not fail a type or a route
  // test, it silently widens what gets deleted from the client's account.
  const purgeFragments = [
    [
      "purge: the id SHAPE is in the WHERE, so a malformed one cannot wedge the window",
      "dropboxId} like 'id:%'",
    ],
    [
      "purge: the namespace, so a file id is only used where it was created",
      "dropboxPathRoot} is not distinct from ${pathRoot}",
    ],
    [
      "purge: already-purged rows are not re-read",
      "isNull(walkthroughArchivesTable.purgedAt)",
    ],
    ["purge: oldest first", ".orderBy(walkthroughArchivesTable.archivedAt)"],
    // ONE ANCHOR PER ARM, not one contiguous string across all five.
    //
    // This was a single fragment spanning the whole OR, and adding a clause in
    // the MIDDLE of it failed the gate for a product change that was correct:
    // the executed half agreed, and only the anchor had not caught up. A
    // contiguous anchor over a list asserts the list's ORDER and its
    // ADJACENCY, neither of which anyone means to pin, and it breaks on every
    // insertion. Per-arm anchors say what each is actually for and survive a
    // sixth arm being added beside them.
    ["purge: unreachable counts a row with no id", "dropboxId} is null"],
    [
      "purge: unreachable counts a row whose id is the wrong shape",
      "dropboxId} not like 'id:%'",
    ],
    ["purge: unreachable counts a row with no revision", "dropboxRev} is null"],
    [
      "purge: unreachable counts a row whose revision is not alphanumeric",
      "dropboxRev} !~ '^[[:alnum:]]+$'",
    ],
    [
      "purge: unreachable counts a row from another namespace",
      "dropboxPathRoot} is distinct from ${pathRoot}",
    ],
    [
      "purge: the mark is fenced on the frozen path as well as the id",
      "eq(walkthroughArchivesTable.dropboxPath, row.dropboxPath),",
    ],
    [
      "purge: the mark is fenced on the fence itself",
      "eq(walkthroughArchivesTable.dropboxId, row.dropboxId),",
    ],
    [
      "purge: the revision is required, so a delete always sends parent_rev",
      "isNotNull(walkthroughArchivesTable.dropboxRev)",
    ],
    [
      "purge: the revision's shape is refused in the window, not just a null one",
      "dropboxRev} ~ '^[[:alnum:]]+$'",
    ],
    [
      "purge: the mark is fenced on the revision too",
      "eq(walkthroughArchivesTable.dropboxRev, row.dropboxRev),",
    ],
    [
      "purge: the mark reports what it changed, so a lost mark is visible",
      ".returning({ id: walkthroughArchivesTable.id })",
    ],
    [
      "purge: a row count of exactly one is what counts as stamped",
      "return stamped.length === 1;",
    ],
  ];
  for (const [name, fragment] of purgeFragments) {
    // THE DETAIL ONLY ON FAILURE. `check` prints it either way, so a
    // failure-phrased string made eleven PASSING lines read as
    // "ok ... (not found in ...)", which is exactly the shape a reader scores
    // as a red gate. The message is worth keeping for a real failure, where the
    // fragment is the thing you need; the loop above passes none at all and is
    // harder to act on when it does fail.
    const found = purgeHaystack.includes(squash(fragment));
    check(
      name,
      found,
      found ? "" : `not found in walkthrough-purge-store.ts: ${fragment}`,
    );
  }

  for (const [name, fragment] of fragments) {
    check(name, haystack.includes(squash(fragment)));
  }

  const pickerFragments = [
    [
      "picker: the claim is scoped by the REPORT, not only the finding",
      "eq(findingsTable.reportId, reportId)",
    ],
    [
      "picker: the claim takes a row lock on the candidate",
      'for("update", { of: findingFrameCandidatesTable })',
    ],
    [
      "picker: the stamp is keyed on the candidate row's own id",
      "eq(findingFrameCandidatesTable.id, target.id)",
    ],
    [
      "picker: the stamp refuses a row already chosen",
      "isNull(findingFrameCandidatesTable.chosenAt)",
    ],
    [
      "picker: the stamp refuses a row already reclaimed",
      "isNull(findingFrameCandidatesTable.reclaimedAt)",
    ],
    [
      "picker: the report is locked before anything under it",
      '.from(reportsTable) .where(eq(reportsTable.id, reportId)) .for("update")',
    ],
    [
      "picker: the bump is guarded on the revision the caller saw",
      "eq(reportsTable.revision, args.expectedRevision)",
    ],
    [
      // Through the helper now, not a bare `now()`. The column is naive, so a
      // bare one is stored through the SESSION time zone while delivery reads
      // it back as UTC; naming the helper is what stops the picker drifting
      // back to the spelling that made the two disagree.
      "picker: the bump moves updated_at, which Dropbox delivery anchors on",
      "updatedAt: DB_NOW_NAIVE",
    ],
    [
      // The pointer moves to the picture this call actually wrote, and the
      // CHOICE RECORD STAYS. Clearing that made the finding report `expired`,
      // apologising for frames released after seven days one tap after the PM
      // released them, and destroyed the only record that a choice was made.
      "picker: a restore moves the pointer to what it wrote, and clears only the original",
      "screenshotPath: turn.screenshotPath, originalScreenshotPath: null,",
    ],
    [
      // BOTH PICKER WRITES CARRY THE PM'S ANGLE, and the three columns come from
      // one turn rather than being set apart from each other: the schema refuses
      // an angle without the source it was derived from, and the file the path
      // names has to be the one the angle describes.
      //
      // These two fragments are ANCHORED ON THEIR OWN CALL SITE rather than
      // written once, because the two writers differ only in how they spell the
      // finding id. One fragment would be satisfied by either, so deleting the
      // carry from one of them would measure green.
      "picker: adopting a frame carries the turn the finding was already at",
      "screenshotRotation: turn.screenshotRotation, unrotatedScreenshotPath: turn.unrotatedScreenshotPath, }) .where(eq(findingsTable.id, findingId));",
    ],
    [
      "picker: restoring the original carries it too",
      "screenshotRotation: turn.screenshotRotation, unrotatedScreenshotPath: turn.unrotatedScreenshotPath, }) .where(eq(findingsTable.id, args.findingId));",
    ],
    [
      // ZERO RETURNS BEFORE THE DESTINATION IS DERIVED. Continuing would write a
      // name ending `_r0.jpg`, which the screenshot route's alternation refuses,
      // so a finding nobody has turned would stop being able to serve its own
      // picture. This is also the fragment the OLD clear-the-turn check would
      // have matched by accident once the behaviour changed: it searched for the
      // same two assignments, which now live here, in a different function,
      // meaning that check went on passing while asserting something false.
      "picker: a finding nobody turned takes the early return",
      "if (rotation === 0) { return { screenshotPath: unturnedPath, screenshotRotation: 0, unrotatedScreenshotPath: null,",
    ],
    [
      // And the original it remembers is the UNTURNED picture, never a derived
      // one, or a later restore hands back turned bytes labelled untouched and
      // the next turn turns them a second time.
      "picker: the remembered original is the unturned picture",
      "${findingsTable.originalScreenshotPath}, ${target.unrotatedScreenshotPath ?? target.screenshotPath})",
    ],
  ];
  for (const [name, fragment] of pickerFragments) {
    check(name, pickerHaystack.includes(squash(fragment)));
  }

  const sweepHaystack = squash(fs.readFileSync(ORPHAN_SWEEP_BOOT, "utf8"));
  const sweepFragments = [
    [
      // The anchor is the whole pattern. Without the `$` it strips the FIRST
      // slash-delimited run instead of the last, every keep-set entry collapses
      // towards the root, and the next pass reclaims every live report
      // directory. Section 14 carries the control that proves the difference.
      "orphan sweep: the directory expression is anchored to the end",
      "regexp_replace(${column}, '/[^/]*$', '')",
    ],
    [
      // Skipping the nulls, so a finding with no screenshot contributes nothing
      // rather than an expression over NULL.
      // ALL THREE columns, and NO where. Reading one is what the first version
      // did; the delete route already treats the three as load-bearing
      // together, because omitting one reclaims the only file a rotation can be
      // undone to. The filter had to go with it: a row whose `screenshot_path`
      // is null can carry a non-null original.
      "orphan sweep: all three finding path columns, unfiltered",
      "dir: dirExpr(findingsTable.screenshotPath), originalDir: dirExpr(findingsTable.originalScreenshotPath), unrotatedDir: dirExpr(findingsTable.unrotatedScreenshotPath), }) .from(findingsTable);",
    ],
    [
      // BOTH candidate columns, and NO where clause. Reading only `path`
      // assumes the frame and its thumbnail share a directory, which nothing
      // enforces; filtering on `expires_at` or `reclaimed_at` drops the report
      // directory of a report whose strips expired but whose screenshots live.
      "orphan sweep: both candidate columns, unfiltered",
      "dir: dirExpr(findingFrameCandidatesTable.path), thumbDir: dirExpr(findingFrameCandidatesTable.thumbPath), }) .from(findingFrameCandidatesTable);",
    ],
    [
      // No WHERE at all, deliberately: `report_manual_<id>` is derivable, so it
      // is held by the report EXISTING. Deleting one finding leaves its picture
      // behind on purpose, so a live report can own a manual folder nothing
      // points into, and any filter here deletes a PM's photographs.
      "orphan sweep: every surviving report id, unconditionally",
      "db.select({ id: reportsTable.id }).from(reportsTable);",
    ],
  ];
  for (const [name, fragment] of sweepFragments) {
    check(name, sweepHaystack.includes(squash(fragment)));
  }
}

// THE QUEUE WATCHDOG'S FRAGMENTS ARE SEARCHED IN ITS OWN STATEMENT, not in the
// pile above. Measured, after writing them the other way first: changing the
// watchdog's ORDER BY left this section GREEN, because `listCandidates` carries
// a byte-identical ordering line and the shared haystack cannot tell which
// statement it found it in. Removing the population filter from the head
// subquery also passed, because the same fragment appears again in the count
// subquery beside it. That is the same failure this file already records for
// the frame picker, and a drift check that answers about the wrong statement is
// worse than none, because it gets quoted as coverage.
// THE CANDIDATE READ'S SHARED-FRAGMENT USE, IN ITS OWN SLICE.
//
// Section 0's copy of this check is in the shared haystack, and a mutation
// proved it blind: reverting `listCandidates` to two hand-written clauses left
// it GREEN, because `readQueueHealth` in the same file still contains the
// identical fragment call and the pile cannot tell which statement it found it
// in. That is the same failure this file already records for the frame picker,
// reproduced here, and it matters more than it looks: two hand-written copies
// of that predicate are two chances for the sweeper and its watchdog to
// disagree about which reports the client is owed.
section("0a. the candidate read still asks the shared population fragment");
{
  const store = fs.readFileSync(STORE, "utf8");
  const squash = (s) => s.replace(/\s+/g, " ").trim();
  const from = store.indexOf("async function listCandidates");
  const to = store.indexOf("async function claim", from);
  // COMMENTS STRIPPED FIRST, and the negative checks below are why. This
  // function's body explains in prose why the backoff clause has to live in
  // this statement, so a scan of the raw text finds the words it is looking for
  // inside the sentence that says where they should be. Measured: the check
  // failed on correct code for exactly that reason. Same lesson this repository
  // has recorded once already about a scan counting its own documentation.
  const code = squash(
    store
      .slice(from, to)
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " "),
  );
  check(
    "the candidate read is where this gate expects to find it",
    from !== -1 && to > from,
    `from=${from} to=${to}`,
  );
  // AND THE STRIPPER LEFT REAL CODE BEHIND. A stripper that ate everything
  // would satisfy both negative checks below and prove nothing at all.
  check(
    "and stripping its comments left the statement itself",
    code.length > 400 && code.includes("FROM report_dropbox_syncs s"),
    `length=${code.length}`,
  );
  check(
    "it filters on the shared fragment, not a hand-written copy",
    code.includes(squash('AND ${sweeperMayServe(sql.raw("s"))}')),
  );
  check(
    "and carries no second spelling of the cap beside it",
    !code.includes("permanent_failures <"),
  );
  check("nor of the backoff", !code.includes("retry_after, '-infinity'"));
}

section("0b. the queue watchdog's own statement has not drifted");
{
  const store = fs.readFileSync(STORE, "utf8");
  const squash = (s) => s.replace(/\s+/g, " ").trim();
  const from = store.indexOf("async function readQueueHealth");
  const to = store.indexOf("export const dropboxSyncStore", from);
  check(
    "the statement is where this gate expects to find it",
    from !== -1 && to > from,
    `from=${from} to=${to}`,
  );
  const statement = squash(store.slice(from, to));
  // A FLOOR ON THE SLICE. An indexOf that moved would hand the checks below an
  // empty string, every `includes` would fail, and the section would look like
  // a drift it is not. Too small is a broken gate, not a broken product.
  check(
    "and the slice actually contains a statement",
    statement.length > 400,
    `length=${statement.length}`,
  );

  for (const [name, fragment] of [
    [
      "queue watch: the head is filtered by the population fragment the sweeper shares",
      'AND ${sweeperMayServe(sql.raw("s"))} ORDER BY',
    ],
    [
      "queue watch: the terminal count is a separate question, not a negation",
      'count(*) FILTER (WHERE ${undeliverable(sql.raw("s"))}) AS undeliverable_count',
    ],
    [
      // NULLS FIRST would put a report whose anchor has not been re-stamped yet
      // at the head, which is normal for up to one tick after every delivery,
      // and cannot be served by this table's only index. The tiebreak is not
      // defensive: the marking statement stamps ONE now() per run, so ties are
      // the common case and without it the head flaps between healthy reports.
      "queue watch: ordering, nulls last and the id tiebreak",
      "ORDER BY s.behind_since ASC NULLS LAST, r.id ASC LIMIT 1",
    ],
    [
      // Without it the statement returns no rows on an empty queue, the mapper
      // throws by contract, and the watchdog's own catch swallows it: a dead
      // monitor on the most common state there is.
      "queue watch: totality, so an empty queue still returns one row",
      "FROM (SELECT 1) AS one LEFT JOIN LATERAL",
    ],
    [
      // A report with no sync row at all is what a broken marking statement
      // leaves, and an inner join cannot see the one state with no other
      // signal anywhere.
      "queue watch: left joined from reports, so a missing sync row is visible",
      "LEFT JOIN report_dropbox_syncs s ON s.report_id = r.id",
    ],
    [
      // The fence's join, in the watchdog too. Without it the watchdog's
      // population silently diverges from the sweeper's on exactly the
      // renderer axis, and the one alarm built for starvation-on-any-cause
      // cannot see a report parked behind the fence.
      "queue watch: the active-renderer join the fence reads from",
      "LEFT JOIN dropbox_active_renderer a ON a.id = 1",
    ],
    [
      // The lateral's join predicate. `ON true` becoming `ON false` makes every
      // production reading report a null head beside a positive count, and this
      // gate runs its own copy so section 16 would stay green through it.
      "queue watch: the lateral is joined ON true, so the head is not discarded",
      ") AS head ON true",
    ],
    [
      // The second head, over the unfiltered population. It is the only thing
      // that can see a queue parked entirely behind backoffs, which is what a
      // revoked token or a Dropbox outage looks like.
      "queue watch: a second head over the unfiltered population",
      ") AS oldest ON true",
    ],
    [
      "queue watch: the counts come off one scan, with FILTER",
      "count(*) FILTER (WHERE",
    ],
    [
      // Deleting this makes the oldest untouched pre-launch report a permanent
      // head, and the alarm never stops.
      "queue watch: scoped by the epoch, on updated_at",
      "AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')",
    ],
    [
      "queue watch: the population is the behind predicate itself",
      '${reportIsBehind(sql.raw("s"), sql.raw("r"), sql.raw("p"), sql.raw("a"), PDF_LAYOUT_VERSION)}',
    ],
    [
      // The mapper delegation. Restoring an inline cast here is invisible to
      // typecheck and to the suite, and would put `as Date` back on the path
      // that took delivery down for a day.
      "queue watch: the row goes through the tested mapper, never an inline cast",
      "return mapQueueHealthRow(",
    ],
    // ONE PER PROJECTED ALIAS, mirroring what section 0 does for the candidate
    // read. Without these the list covered clauses only, and it PASSED while
    // the statement grew three new columns this gate's copy did not have:
    // section 16 went on executing a statement the product no longer issued,
    // which is the failure a drift check exists to prevent. Measured, in this
    // branch, not imagined.
    ...[
      "counts.serviceable_count AS serviceable_count",
      "counts.undeliverable_count AS undeliverable_count",
      "counts.behind_count AS behind_count",
      "head.report_id AS head_report_id",
      "head.behind_since_ms AS head_behind_since_ms",
      "head.synced_at_ms AS head_synced_at_ms",
      "oldest.report_id AS oldest_report_id",
      "oldest.synced_at_ms AS oldest_synced_at_ms",
    ].map((alias) => [`queue watch: projects ${alias}`, alias]),
  ]) {
    check(name, statement.includes(squash(fragment)));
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
  // EACH FILE INSIDE A TRANSACTION, because production applies them inside one.
  //
  // drizzle's migrator wraps the whole pending set in a single
  // `session.transaction`, and this loop used to apply statements bare. That is
  // not a smaller version of the same thing: `SET LOCAL` is scoped to a
  // transaction and `LOCK TABLE` REFUSES outside one, so a migration using
  // either applied fine on Render and failed here, and the gate reported the
  // migration broken when what was broken was the gate. It also failed open in
  // the other direction, which is worse: a migration whose statements only work
  // because they share a transaction would have passed here by accident.
  //
  // Per file rather than one transaction over all of them, which is the one
  // place this deliberately differs from drizzle. A single transaction makes
  // every earlier migration's locks and settings outlive their own file, so one
  // bad file fails every check after it for a reason that names the wrong file.
  // What matters here is that each migration is exercised under the transaction
  // semantics it will really meet.
  for (const entry of entries) {
    const file = path.join(DRIZZLE, `${entry.tag}.sql`);
    const sql = fs
      .readFileSync(file, "utf8")
      .split("--> statement-breakpoint")
      .map((chunk) => chunk.trim())
      .filter(Boolean);
    try {
      await db.exec("BEGIN");
      for (const statement of sql) await db.exec(statement);
      await db.exec("COMMIT");
      check(entry.tag, true);
    } catch (err) {
      try {
        await db.exec("ROLLBACK");
      } catch {
        // A failed rollback would mean no transaction was open, which the
        // failure below already reports.
      }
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
// Read out of the schema rather than duplicated. A literal here would let
// somebody lower MAX_PERMANENT_SYNC_FAILURES while this gate went on asserting
// the old boundary and still printed PASS, which is the "silently testing a
// stale copy" failure section 0 exists to prevent.
const SCHEMA = fs.readFileSync(
  path.join(REPO, "lib", "db", "src", "schema", "report-dropbox-syncs.ts"),
  "utf8",
);
const capMatch = SCHEMA.match(/MAX_PERMANENT_SYNC_FAILURES = (\d+)/);
if (!capMatch) {
  console.error("could not read MAX_PERMANENT_SYNC_FAILURES from the schema");
  process.exit(1);
}
const MAX_PERMANENT = Number(capMatch[1]);
await q(`INSERT INTO projects (name) VALUES ('Willow Bend')`);

section("2. a report's normal life");
await q(`INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc)
         VALUES (1, 's', 'NOT READY', '[]'::jsonb)`);
await q(MARK, [EPOCH, BUILD]);
let row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check("a never-synced report is given an anchor", row?.behind_since != null);

const firstAnchor = String(row.behind_since);
await new Promise((r) => setTimeout(r, 20));
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "a later tick does not move an anchor that is already set",
  String(row.behind_since) === firstAnchor,
);

// IN SYNC IS NOW A SET, NOT A REVISION, and the fixture has to say so.
// Recording only the revision leaves the renderer and the name columns null
// against a non-null build and a real jobsite name, so the later clauses fire
// and the report is correctly still behind. That is the feature working, and
// the renderer half is exactly the state report 25 was found in on 2026-08-25:
// content current, drawn by a superseded renderer, invisible to the old
// content-only test.
await q(
  `UPDATE report_dropbox_syncs
      SET synced_revision = 1,
          synced_layout_version = $1,
          synced_project_name = 'Willow Bend',
          behind_since = NULL
    WHERE report_id = 1`,
  [BUILD],
);
await q(`UPDATE reports SET pdf_layout_version = $1 WHERE id = 1`, [BUILD]);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check("an in-sync report is not given an anchor", row.behind_since === null);

// The control the check above needs to mean anything. Move ONLY the file's
// renderer, leaving both revisions alone, and the same statement must anchor
// the report. Without this, an implementation that lost the delivery clause
// passes every assertion in this section. This is the shape a download-driven
// rebuild leaves behind, which is the case the content test could never see.
await q(
  `UPDATE reports SET pdf_layout_version = 'a-newer-renderer' WHERE id = 1`,
);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "a report whose FILE was redrawn is anchored, with its revision standing still",
  row.behind_since !== null,
);

// And it settles once a delivery records the renderer that actually went out.
await q(
  `UPDATE report_dropbox_syncs
      SET behind_since = NULL,
          synced_layout_version = 'a-newer-renderer'
    WHERE report_id = 1`,
);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "and once the delivery records what drew it, it stays unanchored",
  row.behind_since === null,
);

// AN UPLOAD THAT PREDATES THE COLUMN MUST BE ANCHORED, and this check is the
// only thing in the repository that measures it. Null on one side against a
// real jobsite name on the other is the state of EVERY already-delivered report
// on the deploy that adds the column, so it is the population the migration's
// "null reads as not in sync and heals on the first tick" claim is about.
//
// It is here because `<>` in place of `IS DISTINCT FROM` survives every other
// check in this section: `NULL <> 'Willow Bend'` is UNKNOWN, a WHERE clause
// treats that as false, and the row is silently never anchored. Measured, by
// mutation: with the fragment updated in lockstep so the drift scan could not
// mask it, that spelling passed all 149 other checks.
await q(
  `UPDATE report_dropbox_syncs
      SET synced_project_name = NULL, behind_since = NULL
    WHERE report_id = 1`,
);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "a delivery that predates the name column is anchored, not read as in sync",
  row.behind_since !== null,
);
await q(
  `UPDATE report_dropbox_syncs
      SET synced_project_name = 'Willow Bend', behind_since = NULL
    WHERE report_id = 1`,
);

// THE NAME AXIS, and its control, in the same shape as the renderer above.
//
// This is the whole card: `routes/projects.ts` renames the jobsite and moves
// nothing on the report row, on purpose, because the revision is an open
// editor's locking token. So the two clauses above are both false and only a
// clause reading `projects.name` can ever notice. Nothing under `pnpm test`
// executes this statement, and the wrong spelling of it,
// `r.pdf_project_name` instead of `p.name`, is valid SQL that runs clean and
// silently never anchors.
await q(`UPDATE projects SET name = 'Willow Bend East' WHERE id = 1`);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "a report under a RENAMED jobsite is anchored, with revision and renderer standing still",
  row.behind_since !== null,
);

// THE STORED NAME MUST NOT SATISFY IT. This is the control that separates the
// two spellings, and it is the only check in this file that can. The file on
// disk still carries the old name at this point, exactly as it does in
// production before anything re-renders it, so an implementation comparing the
// sync row against `reports.pdf_project_name` sees two equal values and leaves
// the row alone. Both implementations pass the check above; only this one
// fails the wrong one.
await q(
  `UPDATE report_dropbox_syncs SET behind_since = NULL WHERE report_id = 1`,
);
await q(`UPDATE reports SET pdf_project_name = 'Willow Bend' WHERE id = 1`);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "and the name on the FILE does not satisfy it; only the live jobsite name does",
  row.behind_since !== null,
);

// And it settles once a delivery records the name that actually went out. One
// upload per rename, not one per tick: without this the sweeper rewrites the
// general contractor's file every thirty seconds for ever.
await q(
  `UPDATE report_dropbox_syncs
      SET behind_since = NULL,
          synced_project_name = 'Willow Bend East'
    WHERE report_id = 1`,
);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "one rename anchors once: recording the delivered name settles the row",
  row.behind_since === null,
);

// RESTORE THE FIXTURE. Every later section in this file was written against a
// jobsite called 'Willow Bend' and one of them asserts that name comes through
// the candidate query, so leaving the rename in place fails a check about the
// folder for a reason that has nothing to do with folders. Both columns go
// back together: putting the project back without the sync row would leave this
// report legitimately behind and quietly change what the later sections are
// measuring.
await q(`UPDATE projects SET name = 'Willow Bend' WHERE id = 1`);
await q(
  `UPDATE report_dropbox_syncs
      SET synced_project_name = 'Willow Bend', behind_since = NULL
    WHERE report_id = 1`,
);
await q(`UPDATE reports SET pdf_project_name = 'Willow Bend' WHERE id = 1`);

// TWO UNKNOWNS ARE READ AS IN SYNC HERE, deliberately. Both sides null makes
// `IS DISTINCT FROM` false, so this statement leaves such a row alone. The
// RUNNER is what refuses to act on that equality: it requires both halves to be
// known before deciding the client already holds the file, so an unknown falls
// through to an upload rather than to a silent withhold.
await q(
  `UPDATE report_dropbox_syncs
      SET behind_since = NULL, synced_layout_version = NULL
    WHERE report_id = 1`,
);
await q(`UPDATE reports SET pdf_layout_version = NULL WHERE id = 1`);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "two unknown renderers do not anchor the row; the runner decides that case",
  row.behind_since === null,
);

await q(`UPDATE reports SET revision = 2, updated_at = ${DB_NOW} WHERE id = 1`);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "an edit after a sync re-anchors the report for its second life",
  row.behind_since != null,
);

section(
  "3. the DO UPDATE guard, isolated from the interleaving it defends against",
);
// WHAT THIS SECTION CAN AND CANNOT DO, because the first version of it lied.
//
// The defect: worker A's marking statement selects a report that is behind with
// no anchor; worker B commits a success in between; A's ON CONFLICT DO UPDATE
// then takes the row lock, re-reads a row that is now IN SYNC, and stamps
// behind_since on it anyway. The stray timestamp is not the damage. The SELECT
// only ever anchors rows whose behind_since IS NULL, so on that report's NEXT
// edit it keeps the stale anchor, and if that anchor is older than the ceiling
// the report is uploaded mid-edit on the first tick.
//
// That sequence needs two connections. PGlite is one embedded backend, so it is
// out of reach here, and the earlier version of this section pretended
// otherwise: it ran a hand-written INSERT ... VALUES and called the result "the
// bug reproduces". Running the REAL statement against the same arranged state
// proves nothing at all, because its SELECT correctly finds no behind row and
// the DO UPDATE never fires. The check went red and was right to.
//
// So this isolates the CLAUSE instead, honestly labelled. The VALUES form below
// forces the conflict that the interleaving would have produced, which is the
// only part reachable from one connection. The full race still wants a real
// two-connection test.
const forceConflict = (guard) =>
  q(`INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
     VALUES (1, ${DB_NOW}, ${DB_NOW})
     ON CONFLICT (report_id) DO UPDATE
        SET behind_since = coalesce(report_dropbox_syncs.behind_since, ${DB_NOW}),
            updated_at = ${DB_NOW}
     ${guard}`);

// The guard as the product now spells it: an EXISTS over the same joined row,
// asking the identical question the INSERT arm asks.
const GUARD = `WHERE report_dropbox_syncs.behind_since IS NULL
                 AND EXISTS (
                       SELECT 1 FROM reports r2
                        JOIN projects p2 ON p2.id = r2.project_id
                        LEFT JOIN dropbox_active_renderer a2 ON a2.id = 1
                        WHERE r2.id = report_dropbox_syncs.report_id
                          AND ${behindOn("report_dropbox_syncs", "r2", "p2", "a2", `'${BUILD}'`)})`;

await q(`UPDATE reports SET revision = 5 WHERE id = 1`);
// IN SYNC ON EVERY AXIS, not just the revision. The delivered renderer has to
// match the file's, and the delivered name the project's, or this row is
// legitimately behind and the guard below would be refusing for the wrong
// reason while still looking green.
await q(
  `UPDATE report_dropbox_syncs
      SET synced_revision = 5,
          synced_layout_version = $1,
          synced_project_name = (SELECT p.name FROM projects p
                                   JOIN reports r ON r.project_id = p.id
                                  WHERE r.id = 1),
          behind_since = NULL
    WHERE report_id = 1`,
  [BUILD],
);
await q(`UPDATE reports SET pdf_layout_version = $1 WHERE id = 1`, [BUILD]);

await forceConflict("");
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "WITHOUT the guard, a conflicting write anchors a row that is in sync",
  row.behind_since != null,
);

await q(
  `UPDATE report_dropbox_syncs SET behind_since = NULL WHERE report_id = 1`,
);
await forceConflict(GUARD);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check("WITH the guard, the same write is refused", row.behind_since === null);

// And the real statement, on the real state, still does the right thing.
await forceConflict(GUARD);
await q(MARK, [EPOCH, BUILD]);
row = (await q(`SELECT * FROM report_dropbox_syncs WHERE report_id = 1`))
  .rows[0];
check(
  "the real marking statement leaves an in-sync report unanchored",
  row.behind_since === null,
);

section("4. the epoch filter is on updated_at, not created_at");
await q(`INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, created_at, updated_at)
         VALUES (1, 's', 'NOT READY', '[]'::jsonb, '2020-01-01', '2020-01-01')`);
await q(MARK, [new Date("2025-01-01"), BUILD]);
check(
  "a report untouched since before the epoch stays out",
  (await q(`SELECT 1 FROM report_dropbox_syncs WHERE report_id = 2`)).rows
    .length === 0,
);
await q(`UPDATE reports SET updated_at = ${DB_NOW} WHERE id = 2`);
await q(MARK, [new Date("2025-01-01"), BUILD]);
check(
  "the same pre-launch report enters the moment a PM edits it",
  (await q(`SELECT 1 FROM report_dropbox_syncs WHERE report_id = 2`)).rows
    .length === 1,
);

section("5. a claimed row is not claimable again until its lease expires");
// NOT proof of the interleaved case, and the title says so deliberately.
// PGlite is a single embedded backend, so these calls run strictly one after
// the other against committed state. The property the lease exists for, two
// workers resolving the same row as claimable before either writes, is out of
// reach here and needs a real two-connection test. Saying it plainly is what
// stops the section being read later as evidence it was covered.
check(
  "the first worker claims the row",
  (await q(CLAIM, [2, 300])).rows.length === 1,
);
check(
  "a second worker gets nothing back",
  (await q(CLAIM, [2, 300])).rows.length === 0,
);
await q(
  `UPDATE report_dropbox_syncs SET retry_after = ${DB_NOW} - interval '1 second' WHERE report_id = 2`,
);
check(
  "an expired lease returns the row with no reconcile step anywhere",
  (await q(CLAIM, [2, 300])).rows.length === 1,
);

section("6. what the candidate query includes and excludes");
await q(`UPDATE report_dropbox_syncs SET retry_after = NULL`);
await q(
  `UPDATE report_dropbox_syncs SET behind_since = ${DB_NOW} - interval '10 minutes' WHERE report_id = 2`,
);
await q(
  `UPDATE report_dropbox_syncs SET behind_since = ${DB_NOW} - interval '1 minute', synced_revision = 1 WHERE report_id = 1`,
);
await q(`UPDATE reports SET revision = 9 WHERE id = 1`);

let candidates = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25, BUILD])).rows;
check(
  "oldest-behind sorts first",
  candidates[0]?.report_id === 2,
  candidates.map((c) => c.report_id).join(","),
);
check(
  // A number, not an instant, and the assertion has to say so. The previous
  // version of this line read `c.db_now instanceof Date` and passed here for a
  // year while production received a string, because PGlite's own client
  // parses what drizzle's driver refuses to. Assert the shape the store now
  // converts, and that it converts to the right moment.
  "the database clock comes back on every row, as epoch milliseconds",
  candidates.length > 0 &&
    candidates.every((c) => {
      const ms = Number(c.db_now_ms);
      return (
        c.db_now_ms !== null &&
        Number.isFinite(ms) &&
        Math.abs(ms - Date.now()) < 60_000
      );
    }),
  `db_now_ms=${candidates[0]?.db_now_ms}`,
);
check(
  "the project name is joined through, for the folder",
  candidates.every((c) => c.project_name === "Willow Bend"),
);

await q(
  `UPDATE report_dropbox_syncs SET permanent_failures = ${MAX_PERMANENT} WHERE report_id = 2`,
);
candidates = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25, BUILD])).rows;
check(
  "a dead-lettered report is not a candidate",
  !candidates.some((c) => c.report_id === 2),
);

await q(
  `UPDATE report_dropbox_syncs SET permanent_failures = 0, retry_after = ${DB_NOW} + interval '5 minutes' WHERE report_id = 2`,
);
candidates = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25, BUILD])).rows;
check(
  "a report inside its backoff, or under a live lease, is not a candidate",
  !candidates.some((c) => c.report_id === 2),
);

section("7. the SQL-side timezone boundary (NOT the driver, see below)");
{
  // WHAT THIS SECTION PROVES, and what it does not, stated before the checks
  // rather than after them. An earlier version opened by asserting that
  // node-postgres parses a naive `timestamp` with the process timezone and
  // that the sweeper's arithmetic therefore depends on the process being UTC.
  // That is true of pg-types in isolation and false of the path the store
  // takes: drizzle replaces the parser and hands back raw text, so between
  // 2026-08-11 and 2026-08-12 the sweeper crashed every thirty seconds while
  // THIS SECTION PASSED, under a heading that claimed to cover the driver.
  //
  // What survives, and what the checks below actually measure: `EXTRACT` and
  // `AT TIME ZONE` on a naive `timestamp` are evaluated in the SESSION
  // timezone, so the cast inside `epochMs` is what makes the number an
  // absolute instant. Run the whole gate under `TZ=America/Chicago` as well as
  // UTC; the client is in Houston, and under UTC the uncast version measures
  // identical and proves nothing.
  //
  // The driver layer is pinned by `src/lib/drizzle-raw-sql-types.test.ts`, in
  // the normal vitest suite, because it needs no database.
  const row = (
    await q(`
    SELECT r.updated_at                      AS naive,
           (r.updated_at AT TIME ZONE 'UTC') AS cast_utc,
           now()                             AS db_now,
           EXTRACT(EPOCH FROM (now() - (r.updated_at AT TIME ZONE 'UTC'))) AS true_age_s
      FROM reports r WHERE r.id = 2`)
  ).rows[0];

  const trueAge = Number(row.true_age_s);
  const castAge = (row.db_now.getTime() - row.cast_utc.getTime()) / 1000;
  const naiveAge = (row.db_now.getTime() - row.naive.getTime()) / 1000;
  const offsetMinutes = new Date().getTimezoneOffset();

  check(
    "the cast column agrees with the database's own arithmetic",
    Math.abs(castAge - trueAge) < 2,
    `cast=${castAge.toFixed(1)}s db=${trueAge.toFixed(1)}s`,
  );

  if (offsetMinutes === 0) {
    console.log(
      "  note  running under UTC, so the naive read cannot be wrong here. " +
        "Re-run with TZ=America/Chicago to exercise the case that matters.",
    );
  } else {
    check(
      "and a NAIVE read would have been wrong, which is why the cast is there",
      Math.abs(naiveAge - trueAge) > 60,
      `naive=${naiveAge.toFixed(1)}s vs true=${trueAge.toFixed(1)}s`,
    );
  }

  // THIS SECTION CANNOT SEE THE LAYER THAT ACTUALLY FAILED, and saying so is
  // the point of the paragraph.
  //
  // What follows asserts pg-types' contract, which is real and is why the
  // `AT TIME ZONE 'UTC'` cast above exists. It is NOT what production runs.
  // drizzle-orm's node-postgres driver replaces `types.getTypeParser` on every
  // query config, and for date/timestamp/timestamptz/interval its replacement
  // returns the raw string, so `db.execute()` never reaches the parser measured
  // below. Between 2026-08-11 and 2026-08-12 the sweeper therefore received
  // text under an `as Date` cast and threw on its first candidate, every thirty
  // seconds, while THIS GATE PASSED.
  //
  // That layer is pinned by `src/lib/drizzle-raw-sql-types.test.ts`, which
  // interrogates the installed drizzle with a stub client. It belongs in the
  // vitest suite rather than here, because it needs no database at all: a gate
  // nobody can run without installing PGlite is the wrong home for a guarantee
  // that costs nothing to check on every push.
  try {
    const require = (await import("module")).createRequire(import.meta.url);
    // pnpm isolates node_modules, so pg-types is only reachable through its
    // parent. Resolve `pg` from the package that depends on it, then pg-types
    // from there.
    const pgEntry = require.resolve("pg", {
      paths: [path.join(REPO, "lib", "db")],
    });
    const pgTypes = require(
      require.resolve("pg-types", { paths: [path.dirname(pgEntry)] }),
    );
    const naiveParsed = pgTypes.getTypeParser(1114)("2026-08-04 12:00:00");
    const tzParsed = pgTypes.getTypeParser(1184)("2026-08-04 12:00:00+00");
    const skewMin = (naiveParsed.getTime() - tzParsed.getTime()) / 60000;
    check(
      "pg-types alone skews naive timestamps by the process offset (NOT the path db.execute takes)",
      skewMin === offsetMinutes,
      `skew=${skewMin}min offset=${offsetMinutes}min`,
    );
  } catch (err) {
    console.log(
      `  note  could not load pg-types to check the real driver: ${err.message}`,
    );
  }
}

section("8. the retry is anchored on the write, not on the caller's clock");
// The card this section belongs to, executed rather than described.
//
// A transient failure is recorded AFTER an attempt that is allowed to run for
// two minutes. The old code added the backoff to the clock reading taken at the
// TOP of that pass, so the first two steps of the curve (one minute, then two)
// were written into a moment that had already gone by, the claim's exclusion
// let the row straight back through, and the report was retried thirty seconds
// later. The curve did nothing until its third step.
//
// BOTH ARMS RUN, because only the pair shows it. Asserting that the new value
// is in the future proves nothing on its own: so was the old one, whenever the
// attempt happened to be quick.
//
// WHAT THE DEFECT ARM IS, precisely, because an earlier draft of this section
// got it wrong in the way section 3 was once wrong. The pre-fix code did NOT
// compute the past inside SQL. It computed a JS instant and drizzle bound it as
// a PARAMETER, serialised with `toISOString()` because the column is naive. So
// that is what the arm below binds: a string produced here from this process's
// clock, exactly as the old `new Date(now.getTime() + waitMs)` reached the
// driver. An earlier version subtracted an interval inside the statement, which
// proved only that CLAIM re-admits a row whose retry_after has passed. True,
// and not evidence about anchoring.
//
// WHAT THIS SECTION STILL CANNOT DO: the FIX arm runs the gate's copy of the
// statement, not the store's. That the store spells it the same way is held by
// the fragment list in section 0 and by `dropbox-sync-sql.test.ts`, which pins
// the rendered text through drizzle's own dialect. Three instruments, none of
// them sufficient alone.
{
  const RECORD_TRANSIENT = `
    UPDATE report_dropbox_syncs
       SET transient_failures = transient_failures + 1,
           retry_after = ${DB_NOW} + make_interval(secs => $2),
           last_error  = $3
     WHERE report_id = $1
  `;
  // The pre-fix write: a bound parameter carrying an instant this process
  // computed. `$2` is the string drizzle would have sent for a naive column.
  const RECORD_TRANSIENT_OLD = `
    UPDATE report_dropbox_syncs
       SET transient_failures = transient_failures + 1,
           retry_after = $2,
           last_error  = $3
     WHERE report_id = $1
  `;
  // Exactly what drizzle's naive-timestamp mapper produces for a JS Date:
  // `toISOString()`, with the T and the Z stripped so Postgres reads it as the
  // naive value it is rather than as a zoned one.
  const asNaiveText = (d) => d.toISOString().replace("T", " ").replace("Z", "");

  const claimable = async (reportId) => {
    const rows = (await q(CLAIM, [reportId, 300])).rows;
    // CLAIM takes the lease when it succeeds, so undo it or every later check
    // in this section measures the lease instead of the backoff.
    if (rows.length > 0) {
      await q(
        `UPDATE report_dropbox_syncs SET retry_after = NULL WHERE report_id = $1`,
        [reportId],
      );
    }
    return rows.length > 0;
  };

  const ATTEMPT_SECONDS = 120; // UPLOAD_DEADLINE_MS, in the runner.
  const FIRST_BACKOFF_SECONDS = 60; // BACKOFF_BASE_MS.
  // The defect arm below only demonstrates anything while the first backoff
  // step is SHORTER than the attempt it follows. That gap is what put the old
  // write into the past. Raise BACKOFF_BASE_MS above the upload deadline and
  // `passStart + backoff` lands in the FUTURE, the row is not claimable, and
  // the check fails with a message about anchoring when the real cause is a
  // constant that moved. Both numbers are copies of runner constants with no
  // fragment guarding them, so say this out loud rather than letting the
  // section quietly stop testing what it claims.
  check(
    "the defect arm is still meaningful: one backoff step is shorter than one attempt",
    FIRST_BACKOFF_SECONDS < ATTEMPT_SECONDS,
    `attempt=${ATTEMPT_SECONDS}s backoff=${FIRST_BACKOFF_SECONDS}s`,
  );

  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL, transient_failures = 0`,
  );

  // The pass began ATTEMPT_SECONDS ago, the upload used its whole allowance,
  // and the backoff was added to that opening reading. This is the arithmetic
  // the old `failTransiently` did, in the process, on the same clock PGlite is
  // running on.
  const passStart = new Date(Date.now() - ATTEMPT_SECONDS * 1000);
  await q(RECORD_TRANSIENT_OLD, [
    2,
    asNaiveText(new Date(passStart.getTime() + FIRST_BACKOFF_SECONDS * 1000)),
    "503 from Dropbox",
  ]);
  check(
    "THE DEFECT: a wait added to the pass's clock is already spent, so the next pass claims it",
    await claimable(2),
  );

  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL, transient_failures = 0`,
  );
  await q(RECORD_TRANSIENT, [2, FIRST_BACKOFF_SECONDS, "503 from Dropbox"]);
  check(
    "THE FIX: the same failure, anchored on the write, holds the row back",
    !(await claimable(2)),
  );

  // And it is a backoff rather than a park: the row has to come back on its
  // own once the wait is over, with nothing reconciling it.
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = retry_after - make_interval(secs => $1) WHERE report_id = 2`,
    [FIRST_BACKOFF_SECONDS + 1],
  );
  check(
    "and the row returns by itself once the wait is over",
    await claimable(2),
  );

  // The curve still lengthens, measured through the real statement rather than
  // through the JS that computes the number.
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL, transient_failures = 0`,
  );
  await q(RECORD_TRANSIENT, [2, 60, "first"]);
  const firstWait = (
    await q(
      `SELECT EXTRACT(EPOCH FROM (retry_after - ${DB_NOW})) AS secs FROM report_dropbox_syncs WHERE report_id = 2`,
    )
  ).rows[0].secs;
  await q(RECORD_TRANSIENT, [2, 480, "eighth"]);
  const laterWait = (
    await q(
      `SELECT EXTRACT(EPOCH FROM (retry_after - ${DB_NOW})) AS secs FROM report_dropbox_syncs WHERE report_id = 2`,
    )
  ).rows[0].secs;
  check(
    "a longer backoff really does hold the row back for longer",
    Number(laterWait) > Number(firstWait) + 300,
    `first=${Number(firstWait).toFixed(1)}s later=${Number(laterWait).toFixed(1)}s`,
  );
  check(
    "and the counter still moves, so the curve has something to climb",
    (
      await q(
        `SELECT transient_failures FROM report_dropbox_syncs WHERE report_id = 2`,
      )
    ).rows[0].transient_failures === 2,
  );

  // A fractional wait survives the trip. `secs` is double precision, so a 1500ms
  // Retry-After must not become one second or two; a truncating unit would
  // silently shorten every sub-second instruction from a rate limit.
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL, transient_failures = 0`,
  );
  // Measured INSIDE the statement that writes it. Taking the delta in a second
  // round trip folds PGlite's own latency into the number, and on a cold or
  // loaded machine that is hundreds of milliseconds: the gate would then fail
  // for a reason that has nothing to do with the SQL.
  const fractional = Number(
    (
      await q(
        `UPDATE report_dropbox_syncs
            SET retry_after = ${DB_NOW} + make_interval(secs => $2)
          WHERE report_id = $1
      RETURNING EXTRACT(EPOCH FROM (retry_after - ${DB_NOW})) AS secs`,
        [2, 1.5],
      )
    ).rows[0].secs,
  );
  check(
    "a sub-second wait is carried rather than rounded",
    fractional === 1.5,
    `${fractional}s`,
  );

  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL, transient_failures = 0`,
  );
}

// --------------------------------------------------- 9. the recovery statement
section("9. recovery: one success releases the parked, and NEVER a live lease");
{
  const LEASE = 300;
  const RECOVER = `
    UPDATE report_dropbox_syncs
       SET retry_after = NULL,
           updated_at  = ${DB_NOW}
     WHERE ctid IN (
       SELECT ctid FROM report_dropbox_syncs
        WHERE retry_after > ${DB_NOW} + make_interval(secs => $1)
          AND transient_failures > 0
          AND permanent_failures = 0
        ORDER BY retry_after DESC
        LIMIT $2
     )`;

  // Four rows, one per case the WHERE has to tell apart. Seconds-out is what
  // decides, so each is written as an interval from the DATABASE clock.
  // The sync row references a real report, so each fixture needs one. Inserted
  // with an explicit id and the sequence left alone: nothing after this section
  // inserts a report, and section 9 deletes its own rows at the end.
  const seed = async (id, secsOut, transient, permanent) => {
    await q(`DELETE FROM report_dropbox_syncs WHERE report_id = $1`, [id]);
    await q(
      `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
            VALUES ($1, 1, 's', 'NOT READY', '[]'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [id],
    );
    await q(
      `INSERT INTO report_dropbox_syncs
         (report_id, transient_failures, permanent_failures, retry_after)
       VALUES ($1, $2, $3, ${DB_NOW} + make_interval(secs => $4))`,
      [id, transient, permanent, secsOut],
    );
  };
  const retryAfterOf = async (id) =>
    (
      await q(
        `SELECT retry_after FROM report_dropbox_syncs WHERE report_id = $1`,
        [id],
      )
    ).rows[0].retry_after;
  const counterOf = async (id) =>
    Number(
      (
        await q(
          `SELECT transient_failures FROM report_dropbox_syncs WHERE report_id = $1`,
          [id],
        )
      ).rows[0].transient_failures,
    );

  //   id 101: deep transient backoff (30 min out)  -> MUST be cleared
  //   id 102: a live lease, exactly LEASE out      -> MUST NOT be cleared
  //   id 103: shallow backoff, inside the lease    -> MUST NOT be cleared
  //   id 104: deep, but carrying a permanent fault -> MUST NOT be cleared
  await seed(101, 1800, 3, 0);
  await seed(102, LEASE, 1, 0);
  await seed(103, 120, 1, 0);
  await seed(104, 1800, 3, 1);

  await q(RECOVER, [LEASE, 100]);

  check(
    "a report parked deep in the backoff is released",
    (await retryAfterOf(101)) === null,
  );
  // THE BOUNDARY, and it has to be measured inside ONE TRANSACTION.
  //
  // The first version of this check seeded `now() + 300s` and then ran the
  // statement as a separate call. By then the database clock had moved on by a
  // few milliseconds, so the row was no longer AT the boundary and `>=` passed
  // the check exactly like `>`. Mutation proved it: relaxing the operator, the
  // single clause that stops a live lease being released, left this section
  // green. `now()` is the TRANSACTION timestamp and is frozen for the whole
  // transaction, so seeding and clearing inside one BEGIN puts both sides on
  // the identical instant and the operator is the only thing left deciding.
  await q(`BEGIN`);
  await q(`DELETE FROM report_dropbox_syncs WHERE report_id = 102`);
  await q(
    `INSERT INTO report_dropbox_syncs
       (report_id, transient_failures, permanent_failures, retry_after)
     VALUES (102, 1, 0, ${DB_NOW} + make_interval(secs => $1))`,
    [LEASE],
  );
  await q(RECOVER, [LEASE, 100]);
  const leaseAtBoundary = (
    await q(
      `SELECT retry_after FROM report_dropbox_syncs WHERE report_id = 102`,
    )
  ).rows[0].retry_after;
  await q(`COMMIT`);
  check(
    "A LIVE LEASE AT EXACTLY THE LEASE LENGTH IS NOT RELEASED (the `>` is strict)",
    leaseAtBoundary !== null,
  );
  check(
    "a shallow backoff inside the lease is left alone, because it cannot be told from a lease",
    (await retryAfterOf(103)) !== null,
  );
  check(
    "a report with its own permanent fault is left alone",
    (await retryAfterOf(104)) !== null,
  );
  check(
    "the counter is PRESERVED, so a report that fails again resumes its curve",
    (await counterOf(101)) === 3,
    `transient_failures=${await counterOf(101)}`,
  );

  // The defect arm, and it is a DEMONSTRATION rather than coverage of the
  // product: the statement below exists nowhere in `dropbox-sync-store.ts`, so
  // no change to that file can make this line fail. It is here because the
  // hazard is easier to believe when executed than when described, and it is
  // labelled because this gate has already carried one hand-written stand-in
  // that read as coverage of a race it could not reach (section 3).
  await seed(102, LEASE, 1, 0);
  await q(`
    UPDATE report_dropbox_syncs SET retry_after = NULL
     WHERE transient_failures > 0 AND permanent_failures = 0
       AND report_id = 102`);
  check(
    "THE DEFECT (demonstration, not the product statement): clearing on the counter alone releases that live lease",
    (await retryAfterOf(102)) === null,
  );

  // And the bound actually bounds, AND spends itself on the right rows.
  //
  // THREE DIFFERENT DEPTHS ON PURPOSE. The first version of this seeded all
  // three at 1800s, so which two survived the LIMIT was arbitrary and `ASC`
  // and `DESC` measured identical. The store had `ASC`, which hands the limit
  // to the rows closest to releasing themselves and leaves the ceiling rows
  // parked, and this section could not tell. Found by review, not here.
  // SHALLOWEST FIRST, so physical row order CONTRADICTS the required order.
  // Seeded deepest-first, the two survive-checks passed with the ORDER BY
  // deleted entirely, because PGlite handed back insertion order and that
  // happened to be the answer. Found by the red team.
  await seed(113, 480, 2, 0); // shallowest that still clears the lease
  await seed(112, 900, 2, 0); // middle
  await seed(111, 1800, 2, 0); // deepest, at the ceiling
  await q(RECOVER, [LEASE, 2]);
  const parked = (
    await q(
      `SELECT report_id FROM report_dropbox_syncs
        WHERE report_id IN (111,112,113) AND retry_after IS NOT NULL
        ORDER BY report_id`,
    )
  ).rows.map((r) => Number(r.report_id));
  check(
    "the LIMIT is honoured, so one success cannot rewrite the whole table",
    parked.length === 1,
    `left parked=${parked.length}`,
  );
  check(
    "and it is spent on the DEEPEST parked rows, leaving the shallowest to release itself",
    parked.length === 1 && parked[0] === 113,
    `still parked: ${parked.join(",") || "none"}`,
  );

  await q(`DELETE FROM report_dropbox_syncs WHERE report_id >= 101`);
  await q(`DELETE FROM reports WHERE id >= 101`);
}

section("10. deleting a report takes everything that hangs off it");
// Card 86bb9bxw2. This section is not about the sweeper, and it is here anyway
// because this file is the only thing in the repository that executes SQL
// against the real schema.
//
// DELETE /reports/:id relies entirely on the foreign keys to remove a report's
// findings, its job row and its Dropbox tracking row. The route issues one
// DELETE, and that statement names only `reports`: it reads `findings`
// separately beforehand for the screenshot paths, and never names `report_jobs`
// or `report_dropbox_syncs` at all. So every test in `pnpm test` is asserting
// about a statement whose whole effect happens somewhere it cannot see. If a future migration re-declares one of those keys
// as RESTRICT the route starts answering 500 on every attempt, and if one is
// re-declared as SET NULL the rows survive as orphans pointing at nothing. Both
// are schema edits that pass typecheck, the suite and the two CI gates.
//
// The Dropbox row matters most of the three. It is what makes the sweeper stop
// considering the report, which is how "removing our copy never reaches into
// the client's folder" holds without the route taking any action at all.
{
  const reportId = 501;
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES ($1, 1, 's', 'NOT READY', '[]'::jsonb)`,
    [reportId],
  );
  await q(
    `INSERT INTO findings (report_id, finding_order, title, location, description, status, screenshot_path)
     VALUES ($1, 1, 't', 'l', 'd', 'NOT READY', '/data/uploads/screenshots/report_x/f1.jpg')`,
    [reportId],
  );
  // The job that produced it. Its report_id is CASCADE, and if a future
  // migration made it RESTRICT the delete route would answer 500 on every
  // attempt with nothing in the suite noticing. An earlier version of this
  // section counted only two of the three.
  await q(
    `INSERT INTO report_jobs (status, project_id, video_path, original_filename, mime_type, report_id)
     VALUES ('succeeded', 1, '/data/uploads/videos/v.mov', 'v.mov', 'video/quicktime', $1)`,
    [reportId],
  );
  await q(MARK, [EPOCH, BUILD]);

  const countsFor = async (id) => ({
    findings: Number(
      (await q(`SELECT count(*) c FROM findings WHERE report_id = $1`, [id]))
        .rows[0].c,
    ),
    syncs: Number(
      (
        await q(
          `SELECT count(*) c FROM report_dropbox_syncs WHERE report_id = $1`,
          [id],
        )
      ).rows[0].c,
    ),
    jobs: Number(
      (await q(`SELECT count(*) c FROM report_jobs WHERE report_id = $1`, [id]))
        .rows[0].c,
    ),
  });

  const before = await countsFor(reportId);
  check(
    "the fixture is real, so the counts below can fall",
    before.findings === 1 && before.syncs === 1 && before.jobs === 1,
    `findings=${before.findings} syncs=${before.syncs} jobs=${before.jobs}`,
  );

  await q(`DELETE FROM reports WHERE id = $1`, [reportId]);
  const after = await countsFor(reportId);

  check(
    "the findings go with the report, which is what carries the screenshot paths",
    after.findings === 0,
    `${after.findings} left`,
  );
  check(
    "the Dropbox tracking row goes too, so the sweeper stops considering it",
    after.syncs === 0,
    `${after.syncs} left`,
  );
  check(
    "and the job row, whose key being RESTRICT would 500 the route instead",
    after.jobs === 0,
    `${after.jobs} left`,
  );

  // The other direction, and the one that is easy to lose. reports.project_id is
  // RESTRICT on purpose: deleting a PROJECT must never take reports with it.
  // Nothing in the delete-a-report card changes that, and the next card on the
  // board is "rename and delete projects", which is exactly when somebody will
  // be tempted to.
  // A project of its own, with exactly ONE thing hanging off it. Reusing
  // project 1 would have been the shorter way to write this and it would have
  // measured the wrong constraint: report_jobs.project_id is RESTRICT too, so a
  // refusal there proves nothing about reports.project_id. Naming the
  // constraint in the error is what tells them apart.
  await q(`INSERT INTO projects (id, name) VALUES (901, 'restrict probe')`);
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES (502, 901, 's', 'NOT READY', '[]'::jsonb)`,
  );
  let refusal = null;
  try {
    await q(`DELETE FROM projects WHERE id = 901`);
  } catch (err) {
    refusal = String(err?.message ?? err);
  }
  check(
    "deleting a project with reports under it is still REFUSED, not cascaded",
    refusal !== null,
    refusal === null ? "the delete SUCCEEDED" : "",
  );
  check(
    "and it is the reports key that refuses, not a neighbouring RESTRICT",
    refusal !== null && /reports/.test(refusal),
    refusal ?? "",
  );

  // The control for the two checks above: with the report gone the SAME delete
  // has to succeed. Without this, a project that could never be deleted for an
  // unrelated reason would satisfy both of them.
  await q(`DELETE FROM reports WHERE id = 502`);
  let cleared = true;
  try {
    await q(`DELETE FROM projects WHERE id = 901`);
  } catch {
    cleared = false;
  }
  check(
    "and an empty project deletes normally, so the refusal above was the reports key",
    cleared,
  );

  // The predicate the delete route uses to decide whether a screenshot
  // directory still belongs to somebody else, executed rather than described.
  //
  // The route test cannot reach this: its fake database returns whatever the
  // fixture queued, no matter what the SQL says, so an inverted or misspelled
  // predicate passes there unchanged. Cross-model review pointed that out.
  //
  // The `= directory` arm is the reason this is worth a section. The obvious
  // spelling, starts_with(path, dir || '/'), misses a row whose path IS the
  // directory, and that row is a reference to the very thing about to be
  // removed recursively.
  const STILL_REFERENCED = `
    SELECT 1 FROM findings
     WHERE starts_with(screenshot_path, $1) OR screenshot_path = $2
     LIMIT 1`;
  const referenced = async (dir) =>
    (await q(STILL_REFERENCED, [dir + "/", dir])).rows.length > 0;

  await q(`INSERT INTO projects (id, name) VALUES (902, 'predicate probe')`);
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES (503, 902, 's', 'NOT READY', '[]'::jsonb)`,
  );
  const seedFinding = async (order, screenshotPath) =>
    q(
      `INSERT INTO findings (report_id, finding_order, title, location, description, status, screenshot_path)
       VALUES (503, $1, 't', 'l', 'd', 'NOT READY', $2)`,
      [order, screenshotPath],
    );

  check(
    "a directory nothing points into is free",
    (await referenced("/data/uploads/screenshots/report_free")) === false,
  );

  await seedFinding(1, "/data/uploads/screenshots/report_used/f1.jpg");
  check(
    "a directory with a finding inside it is held",
    (await referenced("/data/uploads/screenshots/report_used")) === true,
  );

  await seedFinding(2, "/data/uploads/screenshots/report_exact");
  check(
    "a path that IS the directory holds it too, which starts_with alone misses",
    (await referenced("/data/uploads/screenshots/report_exact")) === true,
  );

  // The separator, one level down from the one in the TypeScript guard, and the
  // same failure: without it report_used-archive answers for report_used.
  await seedFinding(
    3,
    "/data/uploads/screenshots/report_sibling-archive/f.jpg",
  );
  check(
    "a sibling whose name merely starts the same does NOT hold it",
    (await referenced("/data/uploads/screenshots/report_sibling")) === false,
  );

  await seedFinding(4, null);
  check(
    "a finding with no screenshot holds nothing, rather than matching everything",
    (await referenced("/data/uploads/screenshots/report_null")) === false,
  );

  await q(`DELETE FROM reports WHERE id = 503`);
  await q(`DELETE FROM report_dropbox_syncs WHERE report_id = 503`);
  await q(`DELETE FROM projects WHERE id = 902`);
  await q(`DELETE FROM reports WHERE id IN (501, 502)`);
  await q(`DELETE FROM report_dropbox_syncs WHERE report_id IN (501, 502)`);
}

// ------------------------------------------- 11. the frame picker's statements
section("11. adopting a frame: the claim, the lock and the two stamps");
// Card 86bbewbyw. Here for the same reason section 10 is: this file is the only
// thing in the repository that runs SQL against the real schema, and the choose
// path is a JOINED, multi-table statement with a row lock and a conditional
// update. That is precisely the shape this repository has already been bitten by
// three times through a green suite, and `frame-candidates.test.ts` says so
// itself: a recording fake proves which statement was ASKED for and can prove
// nothing about what Postgres does with it.
//
// Four things only a real backend can answer:
//
//   - `FOR UPDATE OF c` on a two-table join is accepted at all. NOT which row
//     it locks: PGlite is a single embedded backend, so the interleaving that
//     would demonstrate a lock target is out of reach here for the same reason
//     section 3 gives about the ON CONFLICT race
//   - the report scope in the WHERE actually excludes another report's finding,
//     rather than merely being present in the rendered text
//   - the conditional stamp matches zero rows on a second attempt, which is the
//     whole concurrency guard
//   - `expires_at > now()` compares a NAIVE column against the transaction
//     clock the way the code assumes
{
  const reportA = 601;
  const reportB = 602;
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES ($1, 1, 's', 'NOT READY', '[]'::jsonb), ($2, 1, 's', 'NOT READY', '[]'::jsonb)`,
    [reportA, reportB],
  );
  const findingA = (
    await q(
      `INSERT INTO findings (report_id, finding_order, title, location, description, status, screenshot_path, timestamp)
       VALUES ($1, 1, 't', 'l', 'd', 'NOT READY', '/data/uploads/screenshots/report_a/frame_1.jpg', '00:35')
       RETURNING id`,
      [reportA],
    )
  ).rows[0].id;
  const findingB = (
    await q(
      `INSERT INTO findings (report_id, finding_order, title, location, description, status, screenshot_path, timestamp)
       VALUES ($1, 1, 't', 'l', 'd', 'NOT READY', '/data/uploads/screenshots/report_b/frame_1.jpg', '00:35')
       RETURNING id`,
      [reportB],
    )
  ).rows[0].id;

  for (const [finding, dir] of [
    [findingA, "report_a"],
    [findingB, "report_b"],
  ]) {
    for (let i = 1; i <= 3; i += 1) {
      await q(
        `INSERT INTO finding_frame_candidates
           (finding_id, frame_index, path, thumb_path, offset_ms, expires_at)
         VALUES ($1, $2, $3, $4, $5, (now() AT TIME ZONE 'UTC') + interval '7 days')`,
        [
          finding,
          i,
          `/data/uploads/screenshots/${dir}/strip_1/strip_00${i}.jpg`,
          `/data/uploads/screenshots/${dir}/strip_1/thumb_00${i}.jpg`,
          30000 + i * 1000,
        ],
      );
    }
  }

  /** The claim exactly as `candidateRowsQuery` renders it, plus the lock. */
  const claim = async (reportId, findingId) =>
    (
      await q(
        `SELECT c.id, c.frame_index, c.path, f.screenshot_path
           FROM finding_frame_candidates c
           INNER JOIN findings f ON c.finding_id = f.id
          WHERE c.finding_id = $1 AND f.report_id = $2
          ORDER BY c.frame_index
            FOR UPDATE OF c`,
        [findingId, reportId],
      )
    ).rows;

  check(
    "FOR UPDATE OF the candidate is accepted on a two-table join",
    (await claim(reportA, findingA)).length === 3,
  );

  // THE AUTHORIZATION, executed rather than rendered. A rendered-SQL assertion
  // proves the clause is in the text; only this proves it excludes anything.
  check(
    "report B's id cannot reach report A's finding",
    (await claim(reportB, findingA)).length === 0,
  );
  check(
    "and the control: report B reaches its OWN finding",
    (await claim(reportB, findingB)).length === 3,
  );

  // The conditional stamp. Zero rows on the second attempt IS the guard, and it
  // is what makes two simultaneous taps resolve to one winner.
  const stamp = async (findingId, frameIndex) =>
    (
      await q(
        // KEYED ON THE CANDIDATE ID, which is what the product does. An
        // earlier version keyed on (finding_id, frame_index), so the gate
        // measured a statement the server never issues, which is the exact
        // stand-in problem section 3 already records.
        `UPDATE finding_frame_candidates
            SET chosen_at = (now() AT TIME ZONE 'UTC')
          WHERE id = (SELECT id FROM finding_frame_candidates
                       WHERE finding_id = $1 AND frame_index = $2)
            AND chosen_at IS NULL AND reclaimed_at IS NULL
        RETURNING id`,
        [findingId, frameIndex],
      )
    ).rows.length;

  check(
    "the first claim of a frame stamps exactly one row",
    (await stamp(findingA, 2)) === 1,
  );
  check(
    "the second claim of the same frame stamps NOTHING, which is the refusal",
    (await stamp(findingA, 2)) === 0,
  );

  // A DIFFERENT frame, while the rows are still LIVE. Run before the bulk
  // reclaim on purpose: afterwards the refusal comes from `reclaimed_at IS NULL`
  // and this check would measure that clause instead of the one it names, which
  // is what an earlier version did.
  check(
    "a different frame is still claimable while nothing has reclaimed it",
    (await stamp(findingA, 3)) === 1,
  );

  await q(
    `UPDATE finding_frame_candidates SET reclaimed_at = (now() AT TIME ZONE 'UTC')
      WHERE finding_id = $1 AND reclaimed_at IS NULL`,
    [findingA],
  );
  check(
    "once reclaimed, no frame of that finding can be claimed",
    (await stamp(findingA, 1)) === 0,
  );

  // THE LIVENESS PREDICATE, and the boundary INSIDE ONE TRANSACTION. `now()` is
  // the transaction timestamp, so a fixture seeded in one call and compared in
  // the next is already past the boundary by the time it is read, and `>` and
  // `>=` then measure identical. That mutation survived in part A until the seed
  // and the comparison were put in the same BEGIN.
  await q("BEGIN");
  const boundaryId = (
    await q(
      `INSERT INTO finding_frame_candidates
         (finding_id, frame_index, path, thumb_path, offset_ms, expires_at)
       VALUES ($1, 99, '/x/s.jpg', '/x/t.jpg', 1000, (now() AT TIME ZONE 'UTC'))
       RETURNING id`,
      [findingB],
    )
  ).rows[0].id;
  const live = await q(
    `SELECT id FROM finding_frame_candidates
      WHERE id = $1 AND reclaimed_at IS NULL AND chosen_at IS NULL
        AND expires_at > (now() AT TIME ZONE 'UTC')`,
    [boundaryId],
  );
  check(
    "a row expiring exactly at the transaction clock is NOT live",
    live.rows.length === 0,
  );
  const liveNext = await q(
    `SELECT id FROM finding_frame_candidates
      WHERE id = $1 AND expires_at >= (now() AT TIME ZONE 'UTC')`,
    [boundaryId],
  );
  check(
    "and the control: the same row IS matched by >=, so the operator is what decided",
    liveNext.rows.length === 1,
  );
  await q("ROLLBACK");

  // The cascade, which is what bounds these rows. A finding's candidates have no
  // meaning without it and the sweep reclaims the files by path, so a row
  // outliving its finding would point at bytes nothing can reach.
  await q(`DELETE FROM findings WHERE id = $1`, [findingB]);
  check(
    "deleting a finding takes its candidates with it",
    (
      await q(`SELECT id FROM finding_frame_candidates WHERE finding_id = $1`, [
        findingB,
      ])
    ).rows.length === 0,
  );

  await q(`DELETE FROM reports WHERE id IN ($1, $2)`, [reportA, reportB]);
}

section("12. turning a screenshot: the two constraints the route relies on");
// Card 86bbjvahj. The route validates the angle in zod before the statement
// runs, and that is the refusal a project manager ever sees. These constraints
// are the last line underneath it, for a writer that reaches the table some
// other way, and until this section existed NOTHING executed them: the store
// tests assert the arguments handed to a fake, and a fake refuses nothing.
//
// Checked BY CONSTRAINT NAME rather than by "the insert failed", for the reason
// section 10 already gives about two RESTRICT keys: a row can violate both of
// these at once, and an assertion that merely sees an error cannot tell which
// rule did the work, so deleting one of them would leave this green.
{
  const reportR = 701;
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES ($1, 1, 's', 'NOT READY', '[]'::jsonb)`,
    [reportR],
  );

  const refusedBy = async (label, sql, params) => {
    try {
      await q(sql, params);
      return null;
    } catch (err) {
      return String(err?.message ?? err);
    } finally {
      void label;
    }
  };

  const insertFinding = (order, rotation, source) => [
    `INSERT INTO findings (report_id, finding_order, title, location, description, status, screenshot_path, screenshot_rotation, unrotated_screenshot_path)
     VALUES ($1, $2, 't', 'l', 'd', 'NOT READY', '/data/uploads/screenshots/report_r/frame_1.jpg', $3, $4)`,
    [reportR, order, rotation, source],
  ];

  const notAQuarter = await refusedBy("45", ...insertFinding(1, 45, "/x.jpg"));
  check(
    "an angle that is not a quarter turn is refused",
    notAQuarter !== null &&
      notAQuarter.includes("findings_screenshot_rotation_quarter_turn"),
    notAQuarter ?? "the insert was ACCEPTED",
  );

  const turnedWithNoSource = await refusedBy(
    "90/null",
    ...insertFinding(2, 90, null),
  );
  check(
    "a turn with no source recorded is refused, because it could never be undone",
    turnedWithNoSource !== null &&
      turnedWithNoSource.includes("findings_rotation_source_agrees"),
    turnedWithNoSource ?? "the insert was ACCEPTED",
  );

  const unturnedWithASource = await refusedBy(
    "0/path",
    ...insertFinding(3, 0, "/x.jpg"),
  );
  check(
    "and a source recorded against no turn is refused too, which is the other direction",
    unturnedWithASource !== null &&
      unturnedWithASource.includes("findings_rotation_source_agrees"),
    unturnedWithASource ?? "the insert was ACCEPTED",
  );

  // The controls. Without these the three refusals above would pass against a
  // column that rejected everything.
  for (const [order, rotation, source] of [
    [10, 0, null],
    [11, 90, "/x.jpg"],
    [12, 180, "/x.jpg"],
    [13, 270, "/x.jpg"],
  ]) {
    const accepted = await refusedBy(
      "control",
      ...insertFinding(order, rotation, source),
    );
    check(
      `and the control: a finding at ${rotation} degrees is accepted`,
      accepted === null,
      accepted ?? "",
    );
  }

  await q(`DELETE FROM reports WHERE id = $1`, [reportR]);
}

/**
 * The one UPDATE in migration 0020, read from the file.
 *
 * Refuses rather than guesses. A migration that stopped carrying a backfill,
 * or one whose statement was reshaped past this reader, must fail the gate
 * loudly: a section that silently finds nothing to run is a section reporting
 * green about code it never executed, which is the failure mode this whole
 * script's exit codes exist to distinguish.
 */
function migrationBackfillStatement() {
  const file = path.join(DRIZZLE, "0020_report_job_heartbeat.sql");
  const text = fs.readFileSync(file, "utf8");
  const stripped = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const match = /UPDATE\s+"report_jobs"[\s\S]*?;/i.exec(stripped);
  if (!match) {
    throw new Error(
      `no backfill UPDATE found in ${file}; section 13 would measure nothing`,
    );
  }
  return match[0];
}

/**
 * A statement of migration 0021, read from the file.
 *
 * Same contract as `migrationBackfillStatement` above and for the same reason:
 * a migration that stopped carrying one of these, or one whose statement was
 * reshaped past this reader, must fail the gate rather than let section 15
 * report green about a statement it never executed. Found through the journal,
 * because a file the journal does not list is a file production never applies.
 *
 * BOTH statements come from here, not just the repair. An earlier version read
 * the repair off disk and then hand-retyped the ALTER, under a label calling it
 * "the deploy this migration performs". It was not: it was a fourth copy of the
 * predicate that nothing compared to anything, so a migration whose constraint
 * drifted would have left that check green. Found by two reviewers.
 */
function migrationStatement(pattern, what) {
  const journal = JSON.parse(
    fs.readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
  );
  const entry = journal.entries.find((e) =>
    e.tag.endsWith("report_job_failed_holds_no_report"),
  );
  if (!entry) {
    throw new Error(
      "no migration for report_jobs_failed_holds_no_report is listed in the journal; section 15 would measure nothing",
    );
  }
  const file = path.join(DRIZZLE, `${entry.tag}.sql`);
  const stripped = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const match = pattern.exec(stripped);
  if (!match) {
    throw new Error(
      `no ${what} found in ${file}; section 15 would measure nothing`,
    );
  }
  return match[0];
}

const migrationRepairStatement = () =>
  migrationStatement(/UPDATE\s+"report_jobs"[\s\S]*?;/i, "repair UPDATE");

const migrationConstraintStatement = () =>
  migrationStatement(
    /ALTER\s+TABLE\s+"report_jobs"\s+ADD\s+CONSTRAINT[\s\S]*?;/i,
    "ADD CONSTRAINT",
  );

section("13. the heartbeat backfill's cast, which decides a deploy");
// Migration 0020 adds `report_jobs.heartbeat_at` and stamps every row that is
// running at that instant, to buy the old image's in-flight jobs one staleness
// window while the new image boots. The column is a NAIVE timestamp, every
// other writer fills it with a JavaScript Date (UTC through drizzle's mapper),
// and this one statement fills it from SQL.
//
// So `AT TIME ZONE 'UTC'` is the whole statement. A bare `now()` renders in the
// SESSION timezone, and this client is in Houston: the rows would land five or
// six hours in the past, which is two hundred times past the ninety second
// cutoff, and the FIRST watchdog pass would reclaim jobs the old image is
// actively running. That is the defect the statement exists to prevent,
// arriving through the statement meant to prevent it.
//
// Nothing else can test this. The migration is applied once and never re-run,
// the api-server suite has no Postgres, and a check under UTC alone measures
// identical for both spellings, which is the same trap section 7 documents.
// RUN THIS UNDER TZ=America/Chicago as well as the default.
{
  const STALE_AFTER_MS = 6 * 15_000;
  const jobId = 801;
  await q(
    `INSERT INTO report_jobs (id, status, video_path, original_filename, mime_type)
     VALUES ($1, 'running', '/tmp/v.mov', 'walk.mov', 'video/mov')`,
    [jobId],
  );

  // THE STATEMENT IS READ OUT OF THE MIGRATION, not copied next to it, and
  // that is the opposite of what every other section here does. Those copy
  // because the product's SQL is assembled by drizzle at runtime and there is
  // no file to read; this one has a file, and copying it measured nothing:
  // mutating the migration's own clock and cast left this section green,
  // because the section was executing its own copy. Reading it means a change
  // to the migration is a change to what this executes.
  const backfill = migrationBackfillStatement();

  // Read back as an epoch, the way `dropbox-sync-row.ts` does, because a naive
  // timestamp coming back through a driver is exactly where this repo has been
  // caught before.
  const readEpoch = async (id) =>
    Number(
      (
        await q(
          `SELECT EXTRACT(EPOCH FROM (heartbeat_at AT TIME ZONE 'UTC')) * 1000 AS ms
             FROM report_jobs WHERE id = $1`,
          [id],
        )
      ).rows[0].ms,
    );

  const driftOf = async (label, tz) => {
    await q(`SET TIME ZONE '${tz}'`);
    await q(backfill);
    const ms = Math.abs(Date.now() - (await readEpoch(jobId)));
    await q(`SET TIME ZONE 'UTC'`);
    void label;
    return ms;
  };

  // Under a UTC session first, which is the weak half: every candidate
  // spelling agrees here, so this catches only a backfill that does not run.
  const utcDrift = await driftOf("utc", "UTC");
  check(
    `the migration's own statement stamps the API's instant on a UTC session (${Math.round(utcDrift)}ms)`,
    utcDrift < STALE_AFTER_MS,
    `${Math.round(utcDrift)}ms against a ${STALE_AFTER_MS}ms window`,
  );

  // AND ON A HOUSTON SESSION, which is the check that decides anything. The
  // session timezone is set here rather than taken from the environment:
  // `TZ=America/Chicago` does NOT reach this engine, because PGlite runs
  // Postgres in WASM and its TimeZone GUC defaults to GMT whatever the host
  // is, measured. A section that asked to be re-run under a different TZ would
  // report SKIP for ever while reading like coverage.
  const houstonDrift = await driftOf("houston", "America/Chicago");
  check(
    `and on a Houston session, which is the one that decides (${Math.round(houstonDrift)}ms)`,
    houstonDrift < STALE_AFTER_MS,
    `${Math.round(houstonDrift)}ms; a bare now() or a missing UTC cast lands hours out here`,
  );

  // THE CONTROL, and without it the pair above passes on a column that
  // accepted anything. This is the spelling the migration must not use.
  await q(`SET TIME ZONE 'America/Chicago'`);
  await q(`UPDATE report_jobs SET heartbeat_at = now() WHERE id = $1`, [jobId]);
  const uncastDrift = Math.abs(Date.now() - (await readEpoch(jobId)));
  await q(`SET TIME ZONE 'UTC'`);
  check(
    `and the control: an uncast now() lands ${Math.round(uncastDrift / 3600_000)}h out, which the window reclaims on sight`,
    uncastDrift >= STALE_AFTER_MS,
    `${Math.round(uncastDrift)}ms; below the window this control would prove nothing`,
  );

  await q(`DELETE FROM report_jobs WHERE id = $1`, [jobId]);
}

// ---------------------------------------------------------------------------
section("14. the orphan sweep's keep set, which decides what gets deleted");
// The three statements `orphan-artifact-sweep-boot.ts` builds its keep set
// from. `orphan-artifact-sweep-sql.test.ts` pins their TEXT through the real
// dialect and needs no database; this section runs them, which is a different
// question. `regexp_replace` is a Postgres function, and a pattern that renders
// exactly as intended can still return the wrong string.
//
// WHY IT IS WORTH A SECTION. The sweep deletes client jobsite media, and a
// screenshot cannot be regenerated once its walkthrough video is gone. A keep
// set that comes back one entry short does not error: it removes a live
// report's pictures and logs the removal as a success. This is also the only
// place that can watch the CASCADE do its half, since deleting a report is what
// takes the rows whose paths were the only pointers to a directory.
{
  const shots = "/data/uploads/screenshots";
  // Rendered by drizzle for `findingScreenshotDirQuery`, `candidateDirQuery`
  // and `survivingReportIdQuery`. COPIED, and the copy is the hazard the drift
  // check at the top of this file exists for, so the fragments are listed there
  // too: a statement that changes in the product while this copy does not means
  // this section goes on measuring code that is no longer running.
  const dirOf = (col) => `regexp_replace(${col}, '/[^/]*$', '')`;
  // THREE COLUMNS AND NO WHERE, matching the product. This copy still read one
  // column and filtered the nulls after the product had stopped doing either,
  // so the section was executing a shape nothing runs while the drift check
  // above it passed on the updated fragment. The fragment and the executed copy
  // are two separate things to keep in step, which is the trap this file's own
  // notes describe from the other direction.
  const findingDirs = async () =>
    (
      await q(
        `SELECT DISTINCT ${dirOf("screenshot_path")} AS dir,
                ${dirOf("original_screenshot_path")} AS original_dir,
                ${dirOf("unrotated_screenshot_path")} AS unrotated_dir
           FROM findings`,
      )
    ).rows.flatMap((r) =>
      [r.dir, r.original_dir, r.unrotated_dir].filter((d) => d !== null),
    );
  const candidateDirs = async () =>
    (
      await q(
        `SELECT DISTINCT ${dirOf("path")} AS dir, ${dirOf("thumb_path")} AS thumb_dir
           FROM finding_frame_candidates`,
      )
    ).rows;

  await q(
    `INSERT INTO projects (id, name) VALUES (940, 'orphan sweep') ON CONFLICT DO NOTHING`,
  );
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES (940, 940, 's', 'NOT READY', '[]'::jsonb)`,
  );
  const findingId = (
    await q(
      `INSERT INTO findings (report_id, finding_order, title, location, description, status, screenshot_path, original_screenshot_path)
       VALUES (940, 1, 't', 'l', 'd', 'NOT READY', $1, $2) RETURNING id`,
      // A non-null original, so the two columns added to the keep set carry a
      // value here rather than being selected and never exercised.
      [
        `${shots}/report_alpha/frame_1.jpg`,
        `${shots}/report_alpha/frame_1_original.jpg`,
      ],
    )
  ).rows[0].id;

  check(
    "a stored screenshot path yields its report directory, not its file",
    (await findingDirs()).includes(`${shots}/report_alpha`),
    JSON.stringify(await findingDirs()),
  );

  // THE ANCHOR, and this is the check that decides the pattern. Without the `$`
  // the expression strips the FIRST slash-delimited run instead of the last, so
  // every entry collapses towards the root: the keep set becomes one string
  // that matches no directory the sweep is looking at, and every live report
  // directory is reclaimed on the next pass.
  const unanchored = (
    await q(
      `SELECT regexp_replace(screenshot_path, '/[^/]*', '') AS dir
         FROM findings WHERE id = $1`,
      [findingId],
    )
  ).rows[0].dir;
  check(
    "and the control: dropping the anchor strips the WRONG segment",
    unanchored !== `${shots}/report_alpha`,
    `unanchored gave ${unanchored}`,
  );

  await q(
    `INSERT INTO finding_frame_candidates
       (finding_id, frame_index, path, thumb_path, offset_ms, expires_at)
     VALUES ($1, 1, $2, $3, 1000, now() + interval '7 days')`,
    [
      findingId,
      `${shots}/report_alpha/strip_1/frame_3.jpg`,
      // DELIBERATELY A DIFFERENT DIRECTORY from the full frame above. With both
      // columns under one directory this pair of checks passes on a statement
      // that selected `path` twice, which is the hollow shape: the assertion
      // reads as coverage of the thumbnail column and measures the other one.
      // Nothing in the product writes them apart today, and that is exactly why
      // the fixture has to.
      `${shots}/report_alpha/strip_1/thumbs/thumb_3.jpg`,
    ],
  );
  const cand = await candidateDirs();
  check(
    "an alternate frame yields its STRIP directory, one level below the report",
    cand.some((r) => r.dir === `${shots}/report_alpha/strip_1`),
    JSON.stringify(cand),
  );
  check(
    "and the thumbnail column is read as well, from its OWN directory",
    cand.some((r) => r.thumb_dir === `${shots}/report_alpha/strip_1/thumbs`),
    JSON.stringify(cand),
  );

  // An EXPIRED, already-reclaimed candidate still contributes. The keep set is
  // deliberately unfiltered: an expired strip's report directory may still hold
  // live screenshots, and dropping it here would delete them.
  await q(
    `INSERT INTO finding_frame_candidates
       (finding_id, frame_index, path, thumb_path, offset_ms, expires_at, reclaimed_at)
     VALUES ($1, 2, $2, $3, 2000, now() - interval '30 days', now() - interval '1 day')`,
    [
      findingId,
      `${shots}/report_beta/strip_9/frame_1.jpg`,
      `${shots}/report_beta/strip_9/thumb_1.jpg`,
    ],
  );
  check(
    "an expired and reclaimed candidate still holds its directory",
    (await candidateDirs()).some(
      (r) => r.dir === `${shots}/report_beta/strip_9`,
    ),
  );

  // THE DEPTH, which is the seam this section exists to close and the one it
  // used to leave open. `topLevelDirFor` walks from whatever these statements
  // return up to the direct child of the screenshots root, and it needs to know
  // how far that is. An earlier version of this section asserted that a
  // `SELECT id FROM reports` returned the row it had just inserted, which
  // measures its own INSERT and nothing about the sweep: deleting the whole
  // manual-directory source left it green.
  //
  // The defect this pins cost the branch its keep set. The JavaScript refused
  // anything fewer than two segments below the root, and the finding statement
  // returns exactly one, so every screenshot directory in the database was
  // unprotected across sixty-eight green tests.
  const depthBelow = (p) =>
    p.slice(shots.length).split("/").filter(Boolean).length;
  const fDirs = await findingDirs();
  const cDirs = await candidateDirs();
  check(
    "a finding's directory is exactly ONE level below the screenshots root",
    fDirs.length > 0 && fDirs.every((d) => depthBelow(d) === 1),
    JSON.stringify(fDirs.map((d) => [d, depthBelow(d)])),
  );
  check(
    "an alternate frame's is exactly TWO, so one contract must serve both",
    cDirs.length > 0 && cDirs.every((r) => depthBelow(r.dir) === 2),
    JSON.stringify(cDirs.map((r) => [r.dir, depthBelow(r.dir)])),
  );
  // AND A THUMBNAIL'S CAN BE THREE, which is the mirror image of the defect
  // this section closes. A contract that refused MORE than two levels would
  // pass every check above it and drop the directory of any report whose
  // thumbnails sit in their own subdirectory, so the walk has to be
  // arbitrary-depth in both directions rather than fixed at two. The fixture is
  // the reason it is reachable at all.
  const thumbDepths = cDirs.map((r) => depthBelow(r.thumb_dir));
  check(
    "a thumbnail's can be THREE, so the walk cannot be fixed-depth either way",
    thumbDepths.includes(3),
    JSON.stringify(cDirs.map((r) => [r.thumb_dir, depthBelow(r.thumb_dir)])),
  );

  // THE CASCADE, which is the half nothing under `pnpm test` can observe.
  // Deleting the report takes the findings and, through them, the candidates,
  // so both directories leave the keep set in one statement and the sweep is
  // free to reclaim them on its next pass.
  await q(`DELETE FROM reports WHERE id = 940`);
  check(
    "deleting the report empties its directories out of the keep set",
    (await findingDirs()).every(
      (d) => !d.startsWith(`${shots}/report_alpha`),
    ) && (await candidateDirs()).length === 0,
  );
  // The previous version asserted the row was gone after `DELETE FROM reports`,
  // which is a tautology about Postgres. What is worth executing is that the
  // delete reaches the CANDIDATES two tables away, because that is the cascade
  // nothing under `pnpm test` can observe and it is what releases a report
  // directory from the keep set.
  check(
    "the delete reached the candidates two tables away, through findings",
    (await q(`SELECT count(*)::int AS n FROM finding_frame_candidates`)).rows[0]
      .n === 0,
  );

  await q(`DELETE FROM projects WHERE id = 940`);
}

section("15. a report job recorded as failed may not hold a report");
// Card 86bbnnthj. Two writers in `job-runner.ts` refuse this row with
// `report_id IS NULL` in the WHERE, and `report-job-constraint.test.ts` pins
// the declaration, the migration and their agreement without a database. What
// none of that can do is prove the DATABASE refuses anything: the suite runs
// against a fake that refuses nothing, and a rendered predicate is a string.
// This section is the only thing that executes the rule.
//
// TWO SHAPES, and the difference is deliberate rather than sloppy. The eight-row
// truth table INSERTs, because it is enumerating STATES: whether a row may exist
// at all in each combination. The two directional checks and their control
// UPDATE, because those are the TRANSITIONS the product actually makes, and
// nothing in this product ever inserts a failed row: both writers update a
// `running` row into `failed`, and the pipeline updates `report_id` onto a row
// that already exists. A section built only on inserts would enumerate states
// correctly and never touch the write the product performs.
//
// BY CONSTRAINT NAME, for the reason section 12 gives: this table has two
// foreign keys and four NOT NULL columns, so an assertion that merely sees an
// error cannot tell which rule did the work, and a careless fixture would make
// this section green while the constraint was gone.
{
  const projectJ = 950;
  const reportJ = 950;
  await q(`INSERT INTO projects (id, name) VALUES ($1, 'Constraint Yard')`, [
    projectJ,
  ]);
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc)
     VALUES ($1, $2, 's', 'NOT READY', '[]'::jsonb)`,
    [reportJ, projectJ],
  );

  // Wrapped, for the reason section 12's own note gives: an unwrapped fixture
  // throw kills the script with an unhandled rejection part way through, which
  // reads as a crash rather than as a FAIL.
  // RETURNS THE DRIVER'S OWN `constraint` FIELD, not just the message.
  //
  // The runner routes on `err.constraint` through the cause chain, and until
  // this returned the field, nothing anywhere executed that: the unit tests
  // build synthetic error objects and this section read only the message text.
  // A reviewer named that as the gap, and it is the same shape the schema's own
  // comment warns about, a recogniser matching a name nothing raises. Returning
  // both means the checks below can assert on the field the product reads while
  // still saying something legible when the field is absent.
  const refusedBy = async (sql, params) => {
    try {
      await q(sql, params);
      return null;
    } catch (err) {
      return {
        message: String(err?.message ?? err),
        constraint: typeof err?.constraint === "string" ? err.constraint : null,
      };
    }
  };
  const refusedByName = (outcome, name) =>
    outcome !== null &&
    (outcome.constraint === name || outcome.message.includes(name));
  const detail = (outcome) => (outcome === null ? "" : JSON.stringify(outcome));

  const seed = async (id, status, holdsReport) =>
    refusedBy(
      `INSERT INTO report_jobs (id, status, project_id, video_path, original_filename, mime_type, report_id)
       VALUES ($1, $2, $3, '/data/uploads/videos/j.mov', 'walk.mov', 'video/quicktime', $4)`,
      [id, status, projectJ, holdsReport ? reportJ : null],
    );

  // THE WHOLE TRUTH TABLE, all eight combinations, because the failure this
  // guards against is not only a constraint that forbids too little. A
  // biconditional, which is what the rotation pair on `findings` looks like and
  // therefore what a reader copying the nearest example would write, forbids
  // every queued and running row as well. Seven of these eight must be
  // ACCEPTED, and it is the seven that catch that mistake: a single accept-case
  // control discriminates nothing, since an accept passes with or without any
  // constraint at all.
  //
  // `running` WITH a report is the one to read twice. It is not an edge case:
  // `runReportPipeline` stamps `report_id` on the still-running row inside the
  // report's own transaction, so every successful report this product has ever
  // produced passed through it.
  let id = 9500;
  for (const status of ["queued", "running", "succeeded", "failed"]) {
    for (const holdsReport of [false, true]) {
      id += 1;
      const forbidden = status === "failed" && holdsReport;
      const outcome = await seed(id, status, holdsReport);
      if (forbidden) {
        check(
          `a job recorded as ${status} holding a report is refused, BY NAME`,
          refusedByName(outcome, "report_jobs_failed_holds_no_report"),
          outcome === null ? "the row was ACCEPTED" : detail(outcome),
        );
        // THE FIELD THE RUNNER READS, on its own. The check above accepts the
        // message as a fallback so it can still say something useful when the
        // field is missing; this one fails when it is missing, because
        // `writeTerminalState` routes on `err.constraint` and a driver that
        // does not populate it sends the runner down the rethrow path that
        // leaves a `running` row.
        check(
          "and the driver populates `constraint`, which is what the runner routes on",
          outcome?.constraint === "report_jobs_failed_holds_no_report",
          detail(outcome),
        );
      } else {
        check(
          `and ${status} ${holdsReport ? "holding a report" : "holding none"} is accepted`,
          outcome === null,
          detail(outcome),
        );
      }
    }
  }

  // DIRECTION ONE: the write both terminal paths make. A run that has already
  // committed its report, recorded as failed. This is the row that tells a
  // project manager to film the walkthrough again for a report that exists.
  const runningWithReport = 9504;
  const failingIt = await refusedBy(
    `UPDATE report_jobs SET status = 'failed', error = 'upload it again' WHERE id = $1`,
    [runningWithReport],
  );
  check(
    "recording a run as failed while it holds a report is refused",
    refusedByName(failingIt, "report_jobs_failed_holds_no_report"),
    failingIt === null ? "the update was ACCEPTED" : detail(failingIt),
  );

  // DIRECTION TWO, which the writer census reached only on review. A CHECK
  // constrains a ROW, not a write, so the population that can violate it is
  // every writer of EITHER column. `report-pipeline.ts` stamps `report_id`, and
  // its legacy branch carries no status guard, so the same bad row is reachable
  // from the other side.
  const alreadyFailed = 9507;
  const stampingIt = await refusedBy(
    `UPDATE report_jobs SET report_id = $1 WHERE id = $2`,
    [reportJ, alreadyFailed],
  );
  check(
    "and stamping a report onto a row already recorded as failed is refused too",
    refusedByName(stampingIt, "report_jobs_failed_holds_no_report"),
    stampingIt === null ? "the update was ACCEPTED" : detail(stampingIt),
  );

  // THE CONTROL FOR BOTH UPDATES. Without it the two refusals above would pass
  // against a constraint that refused every update to this table.
  const promoting = await refusedBy(
    `UPDATE report_jobs SET status = 'succeeded', error = NULL WHERE id = $1`,
    [runningWithReport],
  );
  check(
    "and the control: promoting that same row to succeeded is accepted",
    promoting === null,
    detail(promoting),
  );

  // THE MIGRATION'S REPAIR, read out of the file rather than retyped, which is
  // section 13's pattern and for its reason: a repair that stopped being
  // carried, or one reshaped past this reader, must fail loudly rather than let
  // this section report green about a statement it never ran.
  //
  // It cannot be executed against a database that already has the constraint,
  // since the row it repairs cannot exist there. So the constraint comes off,
  // the row is created, the repair runs, and the constraint goes back on. That
  // last step is the assertion that matters: it is the deploy this migration
  // really performs, against the one database state that would otherwise fail
  // it, and it is the only place that sequence is ever executed.
  const repair = migrationRepairStatement();
  await q(
    `ALTER TABLE report_jobs DROP CONSTRAINT report_jobs_failed_holds_no_report`,
  );
  const stranded = 9510;
  // SEEDED WITH A STAGE, deliberately. The repair clears `stage` because both
  // promotion arms in the running code do, and a fixture inserted with a null
  // stage cannot tell a statement that clears it from one that does not.
  await q(
    `INSERT INTO report_jobs (id, status, stage, project_id, video_path, original_filename, mime_type, report_id, error, updated_at)
     VALUES ($1, 'failed', 'rendering', $2, '/data/uploads/videos/j.mov', 'walk.mov', 'video/quicktime', $3, 'upload it again', TIMESTAMP '2020-01-01 00:00:00')`,
    [stranded, projectJ, reportJ],
  );
  // THE VALUE AS THE DRIVER REPORTS IT, read before the repair rather than
  // assumed from the literal that seeded it. `updated_at` is a naive
  // `timestamp`, so the instant that comes back is the seeded wall clock read
  // in the session timezone, not the UTC the INSERT spells. Comparing against
  // a constant built from that literal therefore compares two different clocks
  // and can be true for a row nothing touched.
  const seededAt = new Date(
    (await q(`SELECT updated_at FROM report_jobs WHERE id = $1`, [stranded]))
      .rows[0].updated_at,
  ).getTime();
  await q(repair);
  const repaired = (
    await q(
      `SELECT status, stage, error, report_id, updated_at FROM report_jobs WHERE id = $1`,
      [stranded],
    )
  ).rows[0];
  check(
    "the repair promotes a stranded row, keeping its report and clearing the sentence",
    repaired.status === "succeeded" &&
      repaired.error === null &&
      repaired.report_id === reportJ,
    JSON.stringify(repaired),
  );
  // THE OTHER TWO COLUMNS, which are what makes the statement match the code it
  // claims to repeat rather than half of it. A row left carrying `rendering`
  // reads as succeeded while still describing work in flight, and one left with
  // its old `updated_at` is stamped with the moment it failed.
  // AS AN INSTANT, not as a string. The driver hands back a `Date`, so
  // `String(row.updated_at)` reads "Tue Dec 31 2019 ..." and comparing that to
  // "2020-01-02" compares a weekday letter against a digit: TRUE for every
  // value, including the untouched one this seeds. The first version of this
  // check was written that way and measured nothing, which is the same shape as
  // the mutations this section exists to kill. Found by a review bot.
  check(
    "and it clears the stage and stamps the row, the way both promotion arms do",
    repaired.stage === null &&
      new Date(repaired.updated_at).getTime() > seededAt,
    JSON.stringify(repaired),
  );
  // AND IT LEAVES THE REST ALONE. A repair over a wider population would
  // rewrite rows that were correctly failed, which is a silent lie in the
  // opposite direction: a PM told a report exists when nothing was produced.
  const untouched = (
    await q(
      `SELECT status FROM report_jobs WHERE id = $1`,
      [9507], // seeded `failed` holding nothing
    )
  ).rows[0];
  check(
    "and it leaves a row correctly recorded as failed alone",
    untouched.status === "failed",
    JSON.stringify(untouched),
  );
  const reAdded = await refusedBy(migrationConstraintStatement(), []);
  check(
    "and the constraint goes back on afterwards, which is the deploy this migration performs",
    reAdded === null,
    detail(reAdded),
  );

  await q(`DELETE FROM report_jobs WHERE id >= 9500 AND id <= 9599`);
  await q(`DELETE FROM reports WHERE id = $1`, [reportJ]);
  await q(`DELETE FROM projects WHERE id = $1`, [projectJ]);
}

// ------------------------------------------- 16. the queue watchdog's read
//
// SIXTEEN, not fourteen. It was written as a second "14." beside the orphan
// sweep's, which the file header already refers to by number, so the gate
// printed two of them.
//
// AND IT MUST STAY LAST. The setup below marks every pre-existing report in
// sync so the population is exactly its own fixtures, which would flatten the
// fixtures of any section appended after it. That is stated here rather than
// left in a comment inside the block, where the next person appending a section
// would not read it.
section("16. the queue watchdog: what it counts, and what it refuses to count");
{
  // A jobsite of its own, so nothing here leaks out.
  const projectQ = 9401;
  await q(`INSERT INTO projects (id, name) VALUES ($1, 'Queue Watch')`, [
    projectQ,
  ]);

  // NOTHING ABOVE LEAKS IN, and this is not tidiness. Every check below is
  // about which report is at the HEAD of a whole-table read, so a row left
  // behind by any earlier section changes the answer. The first run of this
  // section reported the head as a report from section 2. Marking the older
  // rows in sync is what makes the population exactly the six seeded here, and
  // it is safe because this is the last section.
  await q(
    `INSERT INTO report_dropbox_syncs (report_id, synced_revision, synced_layout_version, synced_project_name, updated_at)
     SELECT r.id, r.revision, r.pdf_layout_version, p.name, ${DB_NOW}
       FROM reports r JOIN projects p ON p.id = r.project_id
      WHERE r.id < 9400
     ON CONFLICT (report_id) DO UPDATE
        SET synced_revision      = EXCLUDED.synced_revision,
            synced_layout_version = EXCLUDED.synced_layout_version,
            synced_project_name   = EXCLUDED.synced_project_name,
            behind_since = NULL, retry_after = NULL,
            permanent_failures = 0, transient_failures = 0`,
  );

  // A SECTION-LOCAL EPOCH. The file's shared `EPOCH` is `new Date(0)`, which
  // admits everything, so the epoch clause could not be falsified against it:
  // deleting that clause from the statement would change no answer and the
  // check would pass either way. This one sits between the pre-epoch fixture
  // and the rest.
  const EPOCH_Q = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000);

  // Six reports, one per population. `updated_at` is set explicitly on every
  // one: it is half of what decides scope, and a default would make the epoch
  // check below untestable.
  const mk = async (id, updatedAgo) =>
    q(
      `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc, revision, pdf_layout_version, updated_at)
       VALUES ($1, $2, 's', 'NOT READY', '[]'::jsonb, 3, $3, ${DB_NOW} - $4::interval)`,
      [id, projectQ, BUILD, updatedAgo],
    );

  await mk(9410, "20 minutes"); // healthy, serviceable, the expected head
  await mk(9411, "15 minutes"); // in a backoff
  await mk(9412, "12 minutes"); // holding a live lease
  await mk(9413, "3 hours"); // dead-lettered, and the OLDEST live row
  await mk(9414, "10 minutes"); // no sync row at all
  await mk(9415, "400 days"); // before the epoch, and older than everything

  const anchor = async (reportId, behindAgo) =>
    q(
      `INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
       VALUES ($1, ${DB_NOW} - $2::interval, ${DB_NOW})`,
      [reportId, behindAgo],
    );

  await anchor(9410, "20 minutes");
  await anchor(9411, "15 minutes");
  await anchor(9412, "12 minutes");
  await anchor(9413, "3 hours");
  await anchor(9415, "400 days");
  // 9414 deliberately gets NO row. That is what a broken marking statement
  // leaves behind, and it is the state with no other signal anywhere.

  await q(
    `UPDATE report_dropbox_syncs SET retry_after = ${DB_NOW} + interval '5 minutes' WHERE report_id = 9411`,
  );
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = ${DB_NOW} + interval '4 minutes' WHERE report_id = 9412`,
  );
  await q(
    `UPDATE report_dropbox_syncs SET permanent_failures = ${MAX_PERMANENT} WHERE report_id = 9413`,
  );

  let health = (await q(QUEUE_HEALTH, [EPOCH_Q, MAX_PERMANENT, BUILD])).rows;

  check(
    "it returns exactly one row",
    health.length === 1,
    `rows=${health.length}`,
  );

  const row = health[0] ?? {};

  // THE DEAD-LETTERED ROW IS SEEDED OLDEST ON PURPOSE. Seeded younger than the
  // head, deleting the cap clause from the statement changes no output and this
  // check passes either way. That is the exact defect already recorded in this
  // file for `clearDeepTransientBackoff`, whose three limit fixtures were all
  // seeded at the same depth.
  check(
    "the head is the oldest SERVICEABLE report, not the oldest undelivered one",
    Number(row.head_report_id) === 9410,
    `head=${row.head_report_id}`,
  );

  // Same reasoning for the epoch. 9415 is 400 days old, so without the filter
  // it would be the head and would stay the head for ever.
  check(
    "a report from before the epoch is not the head",
    Number(row.head_report_id) !== 9415,
    `head=${row.head_report_id}`,
  );

  check(
    "the anchor comes back as epoch milliseconds, matching the head",
    row.head_behind_since_ms !== null &&
      Math.abs(
        Number(row.now_ms) - Number(row.head_behind_since_ms) - 20 * 60_000,
      ) < 60_000,
    `now=${row.now_ms} behind=${row.head_behind_since_ms}`,
  );

  // 9410 plus 9414, the one with no sync row. NOT 9411 or 9412, which are
  // waiting correctly, NOT 9413, which is terminal, NOT 9415, pre-epoch.
  check(
    "the serviceable count is the reports the sweeper could take right now",
    Number(row.serviceable_count) === 2,
    `serviceable=${row.serviceable_count}`,
  );

  check(
    "the terminal count is separate, and counts the report at the cap",
    Number(row.undeliverable_count) === 1,
    `undeliverable=${row.undeliverable_count}`,
  );

  // TWO CLAUSES IN THE TERMINAL COUNT WERE UNFALSIFIABLE, and a review found
  // both. With no capped-and-in-sync row, deleting `behindOn` from that
  // subquery changed nothing; with no capped-and-pre-epoch row, deleting the
  // epoch clause changed nothing. Neither is hypothetical:
  // `recordNothingToSend` leaves `permanent_failures` alone, so a project
  // renamed back to its delivered name leaves exactly the first shape.
  const projectR = 9402;
  await q(`INSERT INTO projects (id, name) VALUES ($1, 'Queue Watch B')`, [
    projectR,
  ]);
  await q(
    `INSERT INTO reports (id, project_id, summary, overall_status, action_items_for_gc, revision, pdf_layout_version, updated_at)
     VALUES (9416, $1, 's', 'NOT READY', '[]'::jsonb, 3, $2, ${DB_NOW} - interval '30 minutes')`,
    [projectR, BUILD],
  );
  await q(
    `INSERT INTO report_dropbox_syncs (report_id, synced_revision, synced_layout_version, synced_project_name, permanent_failures, updated_at)
     VALUES (9416, 3, $1, 'Queue Watch B', ${MAX_PERMANENT}, ${DB_NOW})`,
    [BUILD],
  );
  // Capped, and NOT behind. It must not be counted.
  await q(
    `UPDATE report_dropbox_syncs SET permanent_failures = ${MAX_PERMANENT} WHERE report_id = 9415`,
  );
  // Capped, behind, and BEFORE the epoch. It must not be counted either.
  const withDecoys = (await q(QUEUE_HEALTH, [EPOCH_Q, MAX_PERMANENT, BUILD]))
    .rows[0];
  check(
    "a capped report that is IN SYNC is not counted as undeliverable",
    Number(withDecoys.undeliverable_count) === 1,
    `undeliverable=${withDecoys.undeliverable_count}`,
  );
  const widened = (await q(QUEUE_HEALTH, [new Date(0), MAX_PERMANENT, BUILD]))
    .rows[0];
  check(
    "and the pre-epoch capped report appears only once the epoch is moved back",
    Number(widened.undeliverable_count) === 2,
    `widened=${widened.undeliverable_count}`,
  );
  await q(
    `UPDATE report_dropbox_syncs SET permanent_failures = 0 WHERE report_id = 9415`,
  );
  await q(`DELETE FROM report_dropbox_syncs WHERE report_id = 9416`);
  await q(`DELETE FROM reports WHERE id = 9416`);
  await q(`DELETE FROM projects WHERE id = $1`, [projectR]);

  // A REPORT WITH NO SYNC ROW IS VISIBLE, ASKED THROUGH THE REAL STATEMENT.
  //
  // The first version of this check ran a query written inside the check
  // itself, which measured that query and nothing else: switching the real
  // statement's LEFT JOIN to an inner join left it green. It is the false
  // instrument this repository keeps meeting.
  //
  // 9414 has no sync row, so its anchor is null and NULLS LAST puts it behind
  // everything. Making it the ONLY serviceable report is therefore the only way
  // to see it at the head, and the head is what the statement reports.
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = ${DB_NOW} + interval '9 minutes' WHERE report_id IN (9410, 9411, 9412)`,
  );
  const onlyOrphan = (await q(QUEUE_HEALTH, [EPOCH_Q, MAX_PERMANENT, BUILD]))
    .rows[0];
  check(
    "a report with no sync row at all is inside the population, and can be its head",
    Number(onlyOrphan.head_report_id) === 9414 &&
      Number(onlyOrphan.serviceable_count) === 1,
    `head=${onlyOrphan.head_report_id} serviceable=${onlyOrphan.serviceable_count}`,
  );
  check(
    "and its anchor comes back null rather than as an invented instant",
    onlyOrphan.head_behind_since_ms === null,
    JSON.stringify(onlyOrphan.head_behind_since_ms),
  );
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL WHERE report_id IN (9410, 9412)`,
  );

  // TIES ARE THE COMMON CASE, not the edge: the marking statement stamps one
  // now() for its whole run, so every report it marks shares a byte-identical
  // anchor. Without `r.id ASC` the head can differ between two executions of
  // the same statement, and the watchdog's latch then flaps between two healthy
  // reports and alarms on every check for ever.
  await q(
    `UPDATE report_dropbox_syncs SET behind_since = (SELECT behind_since FROM report_dropbox_syncs WHERE report_id = 9410) WHERE report_id = 9411`,
  );
  await q(
    `UPDATE report_dropbox_syncs SET retry_after = NULL WHERE report_id = 9411`,
  );
  const heads = [];
  for (let i = 0; i < 5; i += 1) {
    heads.push(
      Number(
        (await q(QUEUE_HEALTH, [EPOCH_Q, MAX_PERMANENT, BUILD])).rows[0]
          .head_report_id,
      ),
    );
  }
  // WHAT THIS LOOP CAN AND CANNOT PROVE. PGlite is one deterministic embedded
  // backend, so repeating an identical query over unchanged data returns the
  // same row whether or not the tiebreak is there. It catches a REVERSED
  // tiebreak, which would hand back 9411. An ABSENT one is caught by 0b's
  // fragment on the ordering line, not here.
  check(
    "two reports sharing one anchor resolve to the same head every time",
    heads.every((h) => h === heads[0]) && heads[0] === 9410,
    heads.join(","),
  );

  // THE EMPTY QUEUE, which is the ordinary production state and the one the
  // fixtures above cannot reach. A statement that returns no rows here hands
  // the mapper `undefined`, the mapper throws by contract, and the watchdog's
  // own catch swallows it: a dead monitor with nothing in the logs.
  await q(`UPDATE reports SET revision = 0 WHERE project_id = $1`, [projectQ]);
  await q(
    `UPDATE report_dropbox_syncs SET synced_revision = 0, synced_layout_version = $1, synced_project_name = 'Queue Watch', permanent_failures = 0 WHERE report_id >= 9410 AND report_id <= 9415`,
    [BUILD],
  );
  await q(`DELETE FROM reports WHERE id = 9414`);
  health = (await q(QUEUE_HEALTH, [EPOCH_Q, MAX_PERMANENT, BUILD])).rows;
  check(
    "an empty queue still returns exactly one row",
    health.length === 1,
    `rows=${health.length}`,
  );
  check(
    "and that row says the queue is empty rather than saying nothing",
    health[0]?.head_report_id === null &&
      Number(health[0]?.serviceable_count) === 0 &&
      health[0]?.now_ms !== null,
    JSON.stringify(health[0]),
  );

  await q(
    `DELETE FROM report_dropbox_syncs WHERE report_id >= 9410 AND report_id <= 9415`,
  );
  await q(`DELETE FROM reports WHERE project_id = $1`, [projectQ]);
  await q(`DELETE FROM projects WHERE id = $1`, [projectQ]);
}

// ------------------------------------------------------- the renderer fence
section(
  "17. the renderer fence: one build acts, declines settle, the next version re-offers",
);
{
  const OLD_BUILD = "older-build";
  const NEW_BUILD = "newer-build";
  const projectF = (
    await q(`INSERT INTO projects (name) VALUES ('Fence Jobsite') RETURNING id`)
  ).rows[0].id;
  const reportF = (
    await q(
      `INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, revision, pdf_revision, pdf_layout_version, pdf_project_name)
       VALUES ($1, 's', 'NOT READY', '[]'::jsonb, 1, 1, $2, 'Fence Jobsite') RETURNING id`,
      [projectF, OLD_BUILD],
    )
  ).rows[0].id;
  // Delivered, current on every axis the first three clauses can see: the
  // ONLY thing standing between this report and the client is the renderer.
  await q(
    // The stamps are set here so this row stays VOUCHED and this section keeps
    // testing the renderer fence. Without them the row is unvouchable, which is
    // a different reason to be behind, and every check below would pass while
    // proving nothing about the fence.
    `INSERT INTO report_dropbox_syncs (report_id, synced_revision, synced_layout_version, synced_project_name, synced_at, synced_layout_version_at, synced_project_name_at, updated_at)
     VALUES ($1, 1, $2, 'Fence Jobsite', ${DB_NOW}, ${DB_NOW}, ${DB_NOW}, ${DB_NOW})`,
    [reportF, OLD_BUILD],
  );
  const behindNow = async () =>
    (
      await q(
        `SELECT behind_since FROM report_dropbox_syncs WHERE report_id = $1`,
        [reportF],
      )
    ).rows[0]?.behind_since != null;

  // (a) No active row at all: the fence is closed for everybody.
  await q(MARK, [EPOCH, BUILD]);
  check(
    "with no active row recorded, the renderer clause marks nothing",
    !(await behindNow()),
  );

  // (b) Somebody ELSE is the active renderer. This is the deploy overlap as
  // the old build experiences it: the row exists, it is not ours, and the
  // clause must be false however stale the delivered rendering is.
  await q(ACTIVE_RENDERER_UPSERT, [BUILD]);
  await q(MARK, [EPOCH, OLD_BUILD]);
  check(
    "a build that is not the active renderer marks nothing on the renderer axis",
    !(await behindNow()),
  );
  const notMine = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25, OLD_BUILD]))
    .rows;
  check(
    "and lists no candidate for it either",
    !notMine.some((r) => r.report_id === reportF),
  );

  // (c) The ACTIVE build sees the same database state as work.
  await q(MARK, [EPOCH, BUILD]);
  check(
    "the active build marks the renderer-only difference behind",
    await behindNow(),
  );
  const mine = (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 25, BUILD])).rows;
  check(
    "and lists it as a candidate",
    mine.some((r) => r.report_id === reportF),
  );
  // The watchdog counts the same population, in the same process, with the
  // same constant: a renderer-only-behind report is real deliverable work and
  // the starvation alarm must be able to see it.
  const fenceHealth = (await q(QUEUE_HEALTH, [EPOCH, MAX_PERMANENT, BUILD]))
    .rows[0];
  check(
    "the watchdog counts the renderer-only-behind report",
    Number(fenceHealth?.behind_count) >= 1 &&
      fenceHealth?.head_report_id === reportF,
    JSON.stringify(fenceHealth),
  );

  // (d) The improvement is rendered and delivered: `pdf_layout_version` moves
  // to the active constant and the delivery records what was drawn. Every
  // clause is now false for every constant, which is the sustained-alternation
  // check: the OLD build, still ticking mid-overlap, finds nothing to act on.
  await q(`UPDATE reports SET pdf_layout_version = $1 WHERE id = $2`, [
    BUILD,
    reportF,
  ]);
  await q(
    `UPDATE report_dropbox_syncs
        SET synced_layout_version = $1, behind_since = NULL, declined_layout_version = NULL
      WHERE report_id = $2`,
    [BUILD, reportF],
  );
  await q(MARK, [EPOCH, BUILD]);
  check(
    "a delivered improvement settles for the active build",
    !(await behindNow()),
  );
  await q(MARK, [EPOCH, OLD_BUILD]);
  check(
    "and the old build finds nothing to overwrite it with, so the two cannot alternate",
    !(await behindNow()),
  );

  // (e) A NEW renderer version arrives and its rebuild DECLINES. The decline
  // stamp is what separates "offered once" from "offered every thirty
  // seconds for ever".
  // Through the REAL upsert's conflict arm, not a hand UPDATE: last boot
  // winning IS the fence's deploy story, and this is its only execution.
  await q(ACTIVE_RENDERER_UPSERT, [NEW_BUILD]);
  const activeAfter = (
    await q(`SELECT layout_version FROM dropbox_active_renderer WHERE id = 1`)
  ).rows[0];
  check(
    "a later boot's upsert overwrites the active row (last boot wins)",
    activeAfter?.layout_version === NEW_BUILD,
    JSON.stringify(activeAfter),
  );
  await q(MARK, [EPOCH, NEW_BUILD]);
  check("the next renderer version re-offers the report", await behindNow());
  // The decline settle, exactly as `recordRendererDecline` writes it.
  await q(
    `UPDATE report_dropbox_syncs
        SET declined_layout_version = $1, behind_since = NULL, retry_after = NULL, transient_failures = 0
      WHERE report_id = $2`,
    [NEW_BUILD, reportF],
  );
  await q(MARK, [EPOCH, NEW_BUILD]);
  check(
    "a declined rebuild is not re-offered at the same renderer version",
    !(await behindNow()),
  );
  // A LEGACY report with no recorded renderer must stay out of the clause
  // entirely: null is "cannot tell", not "improvable", and without the
  // IS NOT NULL scope a declining legacy report re-uploads every tick.
  await q(`UPDATE reports SET pdf_layout_version = NULL WHERE id = $1`, [
    reportF,
  ]);
  await q(
    `UPDATE report_dropbox_syncs SET synced_layout_version = NULL, declined_layout_version = NULL WHERE report_id = $1`,
    [reportF],
  );
  await q(MARK, [EPOCH, NEW_BUILD]);
  check(
    "a null stored renderer is outside the clause, however stale it may be",
    !(await behindNow()),
  );

  // The single-row CHECK is a property of the database, not a habit of the
  // writers, and only an attempted violation proves it survived the migration.
  let secondRowError = null;
  try {
    await q(
      `INSERT INTO dropbox_active_renderer (id, layout_version) VALUES (2, 'x')`,
    );
  } catch (err) {
    secondRowError = err;
  }
  check(
    "the database refuses a second active-renderer row (SQLSTATE 23514)",
    secondRowError?.code === "23514",
    secondRowError ? String(secondRowError.code) : "insert was ACCEPTED",
  );

  await q(`DELETE FROM dropbox_active_renderer WHERE id = 1`);
  await q(`DELETE FROM report_dropbox_syncs WHERE report_id = $1`, [reportF]);
  await q(`DELETE FROM reports WHERE id = $1`, [reportF]);
  await q(`DELETE FROM projects WHERE id = $1`, [projectF]);
}

/**
 * The two ALTER statements of migration 0023, read from the file via the journal.
 *
 * Same contract as the two readers above: a migration the journal does not list
 * is a migration production never applies, and a file reshaped past this reader
 * must fail the gate rather than let section 18 report green about statements it
 * never ran. READ, never retyped, because a copy is a second thing that can
 * drift and this section's whole subject is what the real migration does to a
 * populated table.
 */
function descriptionStampMigration() {
  const journal = JSON.parse(
    fs.readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
  );
  const entry = journal.entries.find((e) =>
    e.tag.endsWith("dropbox_delivery_description_stamps"),
  );
  if (!entry) {
    throw new Error(
      "no migration for the delivery description stamps is listed in the journal; section 18 would measure nothing",
    );
  }
  const text = fs.readFileSync(path.join(DRIZZLE, `${entry.tag}.sql`), "utf8");
  const statements = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter(Boolean);
  if (statements.length !== 2) {
    throw new Error(
      `expected 2 statements in the description-stamp migration, found ${statements.length}`,
    );
  }
  return statements;
}

section(
  "18. the delivery description stamps: what a build that could not vouch leaves behind",
);
{
  const BUILD_S = "stamp-section-build";

  // ---- the column shape, read from the catalogue rather than from behaviour.
  //
  // NO BEHAVIOURAL TEST CAN SEE THIS. If a stamp were declared `timestamptz`,
  // or with a different precision, `IS NOT DISTINCT FROM` becomes a cross-type
  // comparison Postgres resolves through the SESSION TIMEZONE. It then fails
  // for EVERY row, permanently, and the sweeper re-renders and overwrites the
  // client's entire delivered archive every thirty seconds. A fixture that
  // writes both columns in one statement compares equal either way, so only the
  // catalogue can answer this.
  const shape = (
    await q(
      `SELECT column_name, data_type, datetime_precision
         FROM information_schema.columns
        WHERE table_name = 'report_dropbox_syncs'
          AND column_name IN ('synced_at','synced_layout_version_at','synced_project_name_at')
        ORDER BY column_name`,
    )
  ).rows;
  check(
    "all three delivery timestamps exist",
    shape.length === 3,
    `found ${shape.length}: ${shape.map((r) => r.column_name).join(", ")}`,
  );
  check(
    "every stamp has the same data_type as synced_at",
    new Set(shape.map((r) => r.data_type)).size === 1,
    shape.map((r) => `${r.column_name}=${r.data_type}`).join(" "),
  );
  check(
    "every stamp has the same datetime_precision as synced_at",
    new Set(shape.map((r) => String(r.datetime_precision))).size === 1,
    shape.map((r) => `${r.column_name}=${r.datetime_precision}`).join(" "),
  );

  // ---- the staged migration: what 0023 does to rows that ALREADY EXIST.
  //
  // THE ORDERING THIS SECTION EXISTS FOR. Every other fixture in this file is
  // created AFTER the whole journal has been applied, so nothing here could
  // otherwise see what a migration does to a populated table, and an unsafe
  // backfill inside 0023 would pass every check in this script. Production runs
  // the migration BEFORE the new image goes live, against rows written by the
  // build that is still serving.
  await q(
    `ALTER TABLE report_dropbox_syncs DROP COLUMN synced_layout_version_at`,
  );
  await q(
    `ALTER TABLE report_dropbox_syncs DROP COLUMN synced_project_name_at`,
  );

  const projectS = (
    await q(`INSERT INTO projects (name) VALUES ('Stamp Jobsite') RETURNING id`)
  ).rows[0].id;
  const reportS = (
    await q(
      `INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, revision, pdf_revision, pdf_layout_version, pdf_project_name)
       VALUES ($1, 's', 'NOT READY', '[]'::jsonb, 1, 1, $2, 'Stamp Jobsite') RETURNING id`,
      [projectS, BUILD_S],
    )
  ).rows[0].id;
  // A delivery recorded by the OUTGOING build: it writes the description and
  // `synced_at`, because it knows those columns, and cannot write the stamps
  // because they do not exist yet.
  await q(
    `INSERT INTO report_dropbox_syncs (report_id, synced_revision, synced_layout_version, synced_project_name, synced_at, updated_at)
     VALUES ($1, 1, $2, 'Stamp Jobsite', ${DB_NOW}, ${DB_NOW})`,
    [reportS, BUILD_S],
  );

  for (const statement of descriptionStampMigration()) {
    await q(statement);
  }

  const afterMigration = (
    await q(
      `SELECT synced_layout_version_at, synced_project_name_at, synced_layout_version
         FROM report_dropbox_syncs WHERE report_id = $1`,
      [reportS],
    )
  ).rows[0];
  check(
    "0023 leaves an existing delivery's stamps NULL, so it cannot vouch for it",
    afterMigration.synced_layout_version_at === null &&
      afterMigration.synced_project_name_at === null,
    `layout=${afterMigration.synced_layout_version_at} name=${afterMigration.synced_project_name_at}`,
  );
  check(
    "and it does not touch the descriptions themselves",
    afterMigration.synced_layout_version === BUILD_S,
    String(afterMigration.synced_layout_version),
  );

  // THE SHAPE AGAIN, AFTER the replay. The check at the top of this section ran
  // against the columns the journal created; these are the ones the replayed
  // statements created, and they are not the same event. Without this the drop
  // and re-add above could silently give the stamps a different type or
  // precision and every check below would still pass, because a fixture that
  // writes both columns in one statement compares equal either way.
  const reshaped = (
    await q(
      `SELECT column_name, data_type, datetime_precision
         FROM information_schema.columns
        WHERE table_name = 'report_dropbox_syncs'
          AND column_name IN ('synced_at','synced_layout_version_at','synced_project_name_at')`,
    )
  ).rows;
  // THE NO-LOOP ARGUMENT RESTS ON THIS, and nothing else asserted it. An
  // unvouched row is "behind by construction" only because the name clause
  // compares a NULLed description against `projects.name`, and that is TRUE for
  // every row only while that column is NOT NULL. If it ever became nullable, a
  // project with a null name would leave an unvouched row NOT behind, so it
  // would never be selected, never re-delivered and never stamped: the client
  // keeps a file the row cannot vouch for, silently and for ever.
  const nameNullability = (
    await q(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_name = 'projects' AND column_name = 'name'`,
    )
  ).rows[0];
  check(
    "projects.name is NOT NULL, which is what makes an unvouched row behind",
    nameNullability?.is_nullable === "NO",
    String(nameNullability?.is_nullable),
  );

  check(
    "the replayed migration restores all three, with one shared type and precision",
    reshaped.length === 3 &&
      new Set(reshaped.map((r) => r.data_type)).size === 1 &&
      new Set(reshaped.map((r) => String(r.datetime_precision))).size === 1,
    reshaped
      .map((r) => `${r.column_name}=${r.data_type}(${r.datetime_precision})`)
      .join(" "),
  );

  await q(
    `INSERT INTO dropbox_active_renderer (id, layout_version, activated_at)
     VALUES (1, $1, ${DB_NOW}) ON CONFLICT (id) DO UPDATE SET layout_version = EXCLUDED.layout_version`,
    [BUILD_S],
  );

  const candidateFor = async (id) =>
    (await q(CANDIDATES, [EPOCH, MAX_PERMANENT, 50, BUILD_S])).rows.find(
      (r) => Number(r.report_id) === Number(id),
    );

  // The row that the outgoing build delivered, seen by the INCOMING build.
  const staged = await candidateFor(reportS);
  check(
    "the incoming build selects the row the outgoing build delivered",
    staged !== undefined,
    staged === undefined ? "not a candidate" : "selected",
  );
  check(
    "and reports its description as one nothing can vouch for",
    staged?.delivery_description_vouched === false,
    String(staged?.delivery_description_vouched),
  );
  check(
    "while still carrying the RAW delivered values, not nulls",
    staged?.synced_layout_version === BUILD_S &&
      staged?.synced_project_name === "Stamp Jobsite",
    `layout=${staged?.synced_layout_version} name=${staged?.synced_project_name}`,
  );

  // One delivery by the new build, written the way `recordSuccess` writes it:
  // description, both stamps and synced_at in ONE statement.
  await q(
    `UPDATE report_dropbox_syncs
        SET synced_revision = 1, synced_layout_version = $2,
            synced_project_name = 'Stamp Jobsite',
            synced_layout_version_at = ${DB_NOW},
            synced_project_name_at = ${DB_NOW},
            synced_at = ${DB_NOW}, behind_since = NULL
      WHERE report_id = $1`,
    [reportS, BUILD_S],
  );
  check(
    "one delivery by the new build settles it",
    (await candidateFor(reportS)) === undefined,
    "still a candidate after being re-delivered",
  );
  // TWICE, because "re-delivered once and then settles" is the acceptance
  // criterion and a mechanism that re-marks on the following pass would satisfy
  // a single read.
  await q(MARK, [EPOCH, BUILD_S]);
  check(
    "and it STAYS settled through another marking pass",
    (await candidateFor(reportS)) === undefined,
    "re-marked on the next pass, which is the loop this column prevents",
  );

  // ---- the four-state wiring matrix.
  //
  // `recordSuccess` always stamps both axes with the same value, so an
  // all-vouched or all-unvouched fixture cannot tell correct per-axis wiring
  // from a version that reads the layout stamp for both. These four can. Every
  // row holds RAW VALUES EQUAL to the live and stored ones, so the stamps are
  // the only variable.
  const matrix = [
    ["both stamped", true, true, false],
    ["layout stamped, name not", true, false, true],
    ["name stamped, layout not", false, true, true],
    ["neither stamped", false, false, true],
  ];
  // THE SKEWED ROW, which the four above cannot express and which is the one
  // state the executed layer would otherwise never see. Every row above sets a
  // stamp to exactly `synced_at` or leaves it NULL, so the only variable is
  // present-versus-absent. Under that alphabet
  // `stamp IS NOT DISTINCT FROM synced_at` and a bare `stamp IS NOT NULL` are
  // indistinguishable, and the second one makes the whole "one bound Date"
  // invariant decorative: three separate clock reads become harmless here, and
  // the millisecond skew the store spends a paragraph on stops being visible to
  // anything that EXECUTES this SQL. Only the exact-text assertion in the unit
  // test would catch it, which is text rather than behaviour.
  const SKEW_LABEL = "stamped one millisecond off";
  for (const [label, layoutStamped, nameStamped, expectBehind] of matrix) {
    const projectM = (
      await q(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [
        `Matrix ${label}`,
      ])
    ).rows[0].id;
    const reportM = (
      await q(
        `INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, revision, pdf_revision, pdf_layout_version, pdf_project_name)
         VALUES ($1, 's', 'NOT READY', '[]'::jsonb, 1, 1, $2, $3) RETURNING id`,
        [projectM, BUILD_S, `Matrix ${label}`],
      )
    ).rows[0].id;
    await q(
      `INSERT INTO report_dropbox_syncs
         (report_id, synced_revision, synced_layout_version, synced_project_name,
          synced_at, synced_layout_version_at, synced_project_name_at, updated_at)
       VALUES ($1, 1, $2, $3, ${DB_NOW},
               CASE WHEN $4::boolean THEN ${DB_NOW} END,
               CASE WHEN $5::boolean THEN ${DB_NOW} END, ${DB_NOW})`,
      [reportM, BUILD_S, `Matrix ${label}`, layoutStamped, nameStamped],
    );

    const row = await candidateFor(reportM);
    check(
      `matrix: ${label} is ${expectBehind ? "behind" : "not behind"}`,
      (row !== undefined) === expectBehind,
      row === undefined ? "not a candidate" : "selected",
    );
    if (row !== undefined) {
      check(
        `matrix: ${label} reports the flag as false`,
        row.delivery_description_vouched === false,
        String(row.delivery_description_vouched),
      );
    }
    await q(`DELETE FROM report_dropbox_syncs WHERE report_id = $1`, [reportM]);
    await q(`DELETE FROM reports WHERE id = $1`, [reportM]);
    await q(`DELETE FROM projects WHERE id = $1`, [projectM]);
  }

  {
    const projectK = (
      await q(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [
        SKEW_LABEL,
      ])
    ).rows[0].id;
    const reportK = (
      await q(
        `INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, revision, pdf_revision, pdf_layout_version, pdf_project_name)
         VALUES ($1, 's', 'NOT READY', '[]'::jsonb, 1, 1, $2, $3) RETURNING id`,
        [projectK, BUILD_S, SKEW_LABEL],
      )
    ).rows[0].id;
    // Present, non-null, and ONE MILLISECOND from `synced_at`. Everything else
    // matches the live and stored values, so the skew is the only variable.
    await q(
      `INSERT INTO report_dropbox_syncs
         (report_id, synced_revision, synced_layout_version, synced_project_name,
          synced_at, synced_layout_version_at, synced_project_name_at, updated_at)
       VALUES ($1, 1, $2, $3, ${DB_NOW},
               ${DB_NOW} + interval '1 millisecond', ${DB_NOW}, ${DB_NOW})`,
      [reportK, BUILD_S, SKEW_LABEL],
    );

    const skewed = await candidateFor(reportK);
    check(
      `matrix: ${SKEW_LABEL} is behind`,
      skewed !== undefined,
      "not a candidate, so a present-but-wrong stamp is being read as vouched",
    );
    check(
      `matrix: ${SKEW_LABEL} reports the flag as false`,
      skewed?.delivery_description_vouched === false,
      String(skewed?.delivery_description_vouched),
    );

    await q(`DELETE FROM report_dropbox_syncs WHERE report_id = $1`, [reportK]);
    await q(`DELETE FROM reports WHERE id = $1`, [reportK]);
    await q(`DELETE FROM projects WHERE id = $1`, [projectK]);
  }

  // ---- inertness for a row that has never been delivered.
  //
  // Most of the table. The eligibility half must be unchanged, because the
  // description is null either way; the FLAG is honestly false, because there
  // is no delivery to vouch for. Both halves asserted, because the second one
  // reads like a defect until the reason is written down.
  const projectN = (
    await q(
      `INSERT INTO projects (name) VALUES ('Never Delivered') RETURNING id`,
    )
  ).rows[0].id;
  const reportN = (
    await q(
      `INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, revision, pdf_revision, pdf_layout_version, pdf_project_name)
       VALUES ($1, 's', 'NOT READY', '[]'::jsonb, 1, 1, $2, 'Never Delivered') RETURNING id`,
      [projectN, BUILD_S],
    )
  ).rows[0].id;
  await q(
    `INSERT INTO report_dropbox_syncs (report_id, behind_since, updated_at)
     VALUES ($1, ${DB_NOW}, ${DB_NOW})`,
    [reportN],
  );
  const never = await candidateFor(reportN);
  check(
    "a never-delivered report is still a candidate, exactly as before",
    never !== undefined,
    "not selected",
  );
  check(
    "and its flag is false, because there is no delivery to vouch for",
    never?.delivery_description_vouched === false,
    String(never?.delivery_description_vouched),
  );

  await q(`DELETE FROM report_dropbox_syncs WHERE report_id IN ($1, $2)`, [
    reportS,
    reportN,
  ]);
  await q(`DELETE FROM reports WHERE id IN ($1, $2)`, [reportS, reportN]);
  await q(`DELETE FROM projects WHERE id IN ($1, $2)`, [projectS, projectN]);
  await q(`DELETE FROM dropbox_active_renderer WHERE id = 1`);
}

section(
  "19. the abandoned-copy record: its constraints, and the read that clears it",
);
{
  const projectA = (
    await q(`INSERT INTO projects (name) VALUES ('Abandon A') RETURNING id`)
  ).rows[0].id;
  const projectB = (
    await q(`INSERT INTO projects (name) VALUES ('Abandon B') RETURNING id`)
  ).rows[0].id;
  const reportX = (
    await q(
      `INSERT INTO reports (project_id, summary, overall_status, action_items_for_gc, revision)
       VALUES ($1, 's', 'NOT READY', '[]'::jsonb, 1) RETURNING id`,
      [projectA],
    )
  ).rows[0].id;

  const PATH_A = "abandon-a-1/abandon-a-report-1.pdf";
  const PATH_B = "abandon-b-2/abandon-b-report-1.pdf";

  // ---- delivered_at NOT NULL, which is a real constraint and not tidiness.
  //
  // `dropbox_path` is frozen when the path is COMPUTED, before anything
  // uploads, so a report whose upload never landed carries a path and no file.
  // A row for that path sends a person hunting in Dropbox for something that
  // does not exist. NOT NULL is what makes writing one a loud error.
  let nullDelivered = null;
  try {
    await q(
      `INSERT INTO report_abandoned_deliveries (report_id, dropbox_path, delivered_at)
       VALUES ($1, $2, NULL)`,
      [reportX, PATH_A],
    );
  } catch (err) {
    nullDelivered = err.code;
  }
  check(
    "a row with no delivery time is refused by the database",
    nullDelivered === "23502",
    `expected 23502, got ${nullDelivered}`,
  );

  // ---- the upsert, executed. The route's ON CONFLICT DO UPDATE, run twice.
  const insertAbandoned = async (path, delivered, abandoned) =>
    q(
      `INSERT INTO report_abandoned_deliveries (report_id, dropbox_path, delivered_at, abandoned_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (report_id, dropbox_path)
       DO UPDATE SET delivered_at = EXCLUDED.delivered_at,
                     abandoned_at = EXCLUDED.abandoned_at`,
      [reportX, path, delivered, abandoned],
    );

  await insertAbandoned(PATH_A, "2026-02-01 00:00:00", "2026-02-02 00:00:00");
  await insertAbandoned(PATH_A, "2026-03-01 00:00:00", "2026-03-02 00:00:00");
  // `to_char`, so POSTGRES formats the timestamp and no JavaScript timezone
  // touches it. Reading the column raw hands back a `Date` built from a naive
  // timestamp in the runner's local zone, so an ISO comparison passes west of
  // UTC and fails east of it. A gate that is green on one developer's machine
  // and red on another gets deleted rather than investigated.
  const afterUpsert = (
    await q(
      `SELECT count(*)::int AS n,
              to_char(max(delivered_at), 'YYYY-MM-DD') AS d
         FROM report_abandoned_deliveries WHERE report_id = $1`,
      [reportX],
    )
  ).rows[0];
  check(
    "stranding the same path twice keeps ONE row, not two",
    afterUpsert.n === 1,
    `${afterUpsert.n} rows`,
  );
  // DO UPDATE, not DO NOTHING. The dates have to be the LATEST pair or the
  // panel says a copy went stale at a time it did not.
  // Compared against the `to_char` TEXT selected above, so no driver `Date` and
  // no local zone takes part. That is the point of formatting it in Postgres:
  // an earlier version read the column raw, got a `Date` built from a naive
  // timestamp in the runner's own zone, and passed west of UTC while failing
  // east of it.
  check(
    "and the row carries the LATEST delivery time, not the first",
    afterUpsert.d === "2026-03-01",
    String(afterUpsert.d),
  );

  // ---- the clearing rule, executed. THIS IS THE ONE THE UNIT TESTS CANNOT
  // SEE: a mutation that deleted the whole exclusion survived every test in
  // the suite, because the route tests run against a recording fake that
  // cannot evaluate a predicate and the rendered-SQL test reads a copy.
  const readAbandoned = async () =>
    (
      await q(
        `SELECT a.dropbox_path
           FROM report_abandoned_deliveries a
          WHERE a.report_id = $1
            AND a.dropbox_path IS DISTINCT FROM (
                  SELECT s.dropbox_path FROM report_dropbox_syncs s
                   WHERE s.report_id = $1
                )
          ORDER BY a.abandoned_at DESC, a.dropbox_path ASC`,
        [reportX],
      )
    ).rows.map((r) => r.dropbox_path);

  check(
    "with no delivery row at all, the abandoned path is still listed",
    JSON.stringify(await readAbandoned()) === JSON.stringify([PATH_A]),
    JSON.stringify(await readAbandoned()),
  );

  // A live delivery to a DIFFERENT path: the old copy is still abandoned.
  await q(
    `INSERT INTO report_dropbox_syncs (report_id, dropbox_path, synced_at, updated_at)
     VALUES ($1, $2, ${DB_NOW}, ${DB_NOW})`,
    [reportX, PATH_B],
  );
  check(
    "a delivery to another path leaves the abandoned one listed",
    JSON.stringify(await readAbandoned()) === JSON.stringify([PATH_A]),
    JSON.stringify(await readAbandoned()),
  );

  // The A -> B -> A case. A later delivery writes the previously stranded path,
  // so the file at PATH_A is the CURRENT document again and naming it would be
  // an instruction to delete what the contractor is meant to hold.
  await q(
    `UPDATE report_dropbox_syncs SET dropbox_path = $2 WHERE report_id = $1`,
    [reportX, PATH_A],
  );
  check(
    "a redelivery into the stranded path stops it being listed, with NO write",
    JSON.stringify(await readAbandoned()) === JSON.stringify([]),
    JSON.stringify(await readAbandoned()),
  );
  // AND THE ROW IS STILL THERE. The clearing is derived, so moving away again
  // must bring it back rather than needing it to be re-inserted.
  const stillStored = (
    await q(
      `SELECT count(*)::int AS n FROM report_abandoned_deliveries WHERE report_id = $1`,
      [reportX],
    )
  ).rows[0].n;
  check(
    "the row itself survives, because nothing deletes it on the delivery path",
    stillStored === 1,
    `${stillStored} rows`,
  );

  // ---- the NULL trap. `IS DISTINCT FROM` and not `<>`.
  //
  // `dropbox_path` is null for most of a report's life, and `<> null` is null,
  // which the WHERE reads as false. A `<>` here would filter out every
  // abandoned row for exactly the reports that have nothing delivered, which is
  // the population this feature is about.
  await q(
    `UPDATE report_dropbox_syncs SET dropbox_path = NULL WHERE report_id = $1`,
    [reportX],
  );
  check(
    "a delivery row with a NULL path does not hide the abandoned copy",
    JSON.stringify(await readAbandoned()) === JSON.stringify([PATH_A]),
    JSON.stringify(await readAbandoned()),
  );

  // ---- recordSuccess's row count, which is the whole orphan detector.
  //
  // A mutant returning a constant true survived every unit test, because the
  // runner tests mock the store. Only a real engine can say whether the UPDATE
  // reports what it actually touched.
  const updateSynced = async (id, path) =>
    (
      await q(
        `UPDATE report_dropbox_syncs SET synced_at = ${DB_NOW}, updated_at = ${DB_NOW}
          WHERE report_id = $1 AND dropbox_path = $2 RETURNING report_id`,
        [id, path],
      )
    ).rows.length;
  await q(
    `UPDATE report_dropbox_syncs SET dropbox_path = $2 WHERE report_id = $1`,
    [reportX, PATH_A],
  );
  check(
    "recording a success against a live row at that path reports one row",
    (await updateSynced(reportX, PATH_A)) === 1,
    "reported a row count other than 1",
  );
  // THE FENCE. A pristine row recreated by `markReportsBehind` carries a NULL
  // path, and a row re-planned for another jobsite carries a different one.
  // Both must miss, or a worker whose lease expired stamps the replacement row
  // as delivered while its bytes went to the previous jobsite's folder.
  await q(
    `UPDATE report_dropbox_syncs SET dropbox_path = NULL WHERE report_id = $1`,
    [reportX],
  );
  check(
    "a success fenced on its path misses a row whose path was reset to NULL",
    (await updateSynced(reportX, PATH_A)) === 0,
    "reported a row count other than 0",
  );
  await q(
    `UPDATE report_dropbox_syncs SET dropbox_path = $2 WHERE report_id = $1`,
    [reportX, PATH_B],
  );
  check(
    "and misses a row re-planned for a different jobsite's path",
    (await updateSynced(reportX, PATH_A)) === 0,
    "reported a row count other than 0",
  );
  await q(`DELETE FROM report_dropbox_syncs WHERE report_id = $1`, [reportX]);
  check(
    "recording a success against a DELETED row reports zero, not an error",
    (await updateSynced(reportX, PATH_A)) === 0,
    "reported a row count other than 0",
  );

  // ---- the cascade, which is the documented cost of this table.
  //
  // Deleting the report drops the record while the Dropbox file survives. That
  // is the same trade `report_dropbox_syncs` already makes; it is checked here
  // so it stays a decision rather than becoming a surprise.
  await q(
    `INSERT INTO report_abandoned_deliveries (report_id, dropbox_path, delivered_at, abandoned_at)
     VALUES ($1, $2, ${DB_NOW}, ${DB_NOW})`,
    [reportX, PATH_B],
  );
  await q(`DELETE FROM reports WHERE id = $1`, [reportX]);
  const afterCascade = (
    await q(
      `SELECT count(*)::int AS n FROM report_abandoned_deliveries WHERE report_id = $1`,
      [reportX],
    )
  ).rows[0].n;
  check(
    "deleting the report takes its abandoned records with it",
    afterCascade === 0,
    `${afterCascade} rows left`,
  );

  await q(`DELETE FROM projects WHERE id IN ($1, $2)`, [projectA, projectB]);
}

// ---------------------------------------------------------- retention purge
section(
  "R. the walkthrough retention purge: what it selects, counts and stamps",
);
{
  const CUT = "2026-08-01T00:00:00Z";
  const ROOT = '{".tag":"root","root":"3232789171"}';
  const OTHER = '{".tag":"root","root":"999"}';

  await q(`DELETE FROM walkthrough_archives`);

  // One row per thing that must be true of the window, so a wrong clause moves
  // exactly one of them. Naming them by what they ARE rather than by number,
  // because the assertions below read as sentences that way.
  const rows = [
    // name, archived_at, dropbox_id, dropbox_rev, path_root, purged_at
    ["expired-fenced-ours", "2026-01-01", "id:aaa", "rev1", ROOT, null],
    ["expired-fenced-ours-older", "2025-06-01", "id:bbb", "rev2", ROOT, null],
    ["inside-retention", "2026-08-30", "id:ccc", "rev3", ROOT, null],
    ["expired-unfenced", "2026-01-01", null, null, ROOT, null],
    // A malformed id is refused in SQL rather than by the client, because a row
    // the client refuses returns at the head of the ordering on every tick.
    ["expired-malformed-id", "2026-01-01", "/Videos/a.mov", "rev4", ROOT, null],
    // An id with no revision would delete whatever is at that id now, and
    // recursively if it names a folder.
    ["expired-no-revision", "2026-01-01", "id:ggg", null, ROOT, null],
    // An EMPTY revision passes every null test on the way to the delete, and an
    // empty parent_rev is the same request as none.
    ["expired-empty-revision", "2026-01-01", "id:hhh", "", ROOT, null],
    // A TAB, which `btrim` does not strip and JavaScript's `trim` does. This
    // row is why the window asks for a positive shape rather than trying to
    // reproduce the client's whitespace rule: under `btrim` it was selected
    // here, refused there, and counted by neither.
    ["expired-tab-revision", "2026-01-01", "id:iii", "\t", ROOT, null],
    ["expired-other-namespace", "2026-01-01", "id:ddd", "rev5", OTHER, null],
    [
      "expired-already-purged",
      "2026-01-01",
      "id:eee",
      "rev6",
      ROOT,
      "2026-02-01",
    ],
    ["expired-null-namespace", "2026-01-01", "id:fff", "rev7", null, null],
  ];
  for (const [name, at, id, rev, root, purged] of rows) {
    await q(
      `INSERT INTO walkthrough_archives
         (job_id, report_id, dropbox_path, size_bytes, dropbox_id, dropbox_rev, dropbox_path_root, archived_at, purged_at)
       VALUES (1, 1, $1, 100, $2, $3, $4, $5::timestamp, $6::timestamp)`,
      [`/Videos/${name}.mov`, id, rev, root, at, purged],
    );
  }

  const selected = await q(PURGE_EXPIRED, [CUT, ROOT, 5000]);
  const names = selected.rows.map((r) =>
    String(r.dropbox_path).replace("/Videos/", "").replace(".mov", ""),
  );

  // ONE ASSERTION ON THE WHOLE SET, in order, rather than a bag of "includes"
  // checks. A set assertion fails when a clause is dropped; an includes check
  // passes for a window that grew to contain everything.
  check(
    "purge: exactly the expired, fenced, same-namespace rows, oldest first",
    JSON.stringify(names) ===
      JSON.stringify(["expired-fenced-ours-older", "expired-fenced-ours"]),
    `got ${JSON.stringify(names)}`,
  );

  // THE REASON THIS SECTION EXISTS. Only Postgres can say what
  // `IS NOT DISTINCT FROM $2` does with a null parameter, and `= NULL` would
  // match nothing at all, which reads as "no walkthrough has expired" rather
  // than as an error. Null is what the root resolves to on a personal account.
  const nullRoot = await q(PURGE_EXPIRED, [CUT, null, 5000]);
  check(
    "purge: a null namespace matches the rows recorded with a null namespace",
    nullRoot.rows.length === 1 &&
      String(nullRoot.rows[0].dropbox_path).includes("expired-null-namespace"),
    `got ${JSON.stringify(nullRoot.rows.map((r) => r.dropbox_path))}`,
  );

  const unfenced = await q(PURGE_UNFENCED, [CUT, ROOT]);
  // Unfenced, malformed id, no revision, empty revision, TAB revision, foreign
  // namespace, and the null-namespace row (a different namespace from ROOT).
  check(
    "purge: the unreachable count is every expired row the window refuses",
    Number(unfenced.rows[0].count) === 7,
    `got ${unfenced.rows[0].count}`,
  );

  const target = selected.rows[0];
  const markArgs = (row, over = {}) => [
    "2026-08-31T00:00:00Z",
    over.id ?? row.id,
    over.path ?? row.dropbox_path,
    over.dropboxId ?? row.dropbox_id,
    over.rev ?? row.dropbox_rev,
    "root" in over ? over.root : row.dropbox_path_root,
  ];

  const marked = await q(PURGE_MARK, markArgs(target));
  check("purge: the mark stamps exactly one row", marked.rows.length === 1);

  const again = await q(PURGE_MARK, markArgs(target));
  check(
    "purge: a second mark of the same row changes nothing",
    again.rows.length === 0,
  );

  // THE FENCE ON THE PATH. `recordSuccess` makes the same argument for the
  // delivery sweeper: an id alone does not prove this is the row the pass acted
  // on, because the row can change under a pass that already read it.
  const moved = selected.rows[1];
  const wrongPath = await q(
    PURGE_MARK,
    markArgs(moved, { path: "/Videos/somebody-renamed-this.mov" }),
  );
  check(
    "purge: a row whose path changed since selection is not stamped",
    wrongPath.rows.length === 0,
  );

  const wrongFence = await q(
    PURGE_MARK,
    markArgs(moved, { dropboxId: "id:not-the-one-selected" }),
  );
  check(
    "purge: a row whose Dropbox id changed since selection is not stamped",
    wrongFence.rows.length === 0,
  );

  // A POSITIVE CONTROL on the two refusals above: the same row, with the values
  // it was actually selected with, does stamp. Without this a mark that refused
  // everything would pass both.
  const wrongRev = await q(PURGE_MARK, markArgs(moved, { rev: "rev-stale" }));
  check(
    "purge: a row whose revision changed since selection is not stamped",
    wrongRev.rows.length === 0,
  );

  const wrongRoot = await q(PURGE_MARK, markArgs(moved, { root: OTHER }));
  check(
    "purge: a row whose namespace changed since selection is not stamped",
    wrongRoot.rows.length === 0,
  );

  const rightValues = await q(PURGE_MARK, markArgs(moved));
  check(
    "purge: the row does stamp when both fences match",
    rightValues.rows.length === 1,
  );

  const after = await q(PURGE_EXPIRED, [CUT, ROOT, 5000]);
  check(
    "purge: a stamped row leaves the window",
    after.rows.length === 0,
    `got ${JSON.stringify(after.rows.map((r) => r.dropbox_path))}`,
  );

  await q(`DELETE FROM walkthrough_archives`);
}

// A GATE THAT CHECKED NOTHING IS NOT A GATE THAT PASSED.
//
// The exit line below reads the failure counter only, so a script that reached
// it having executed no checks at all would exit 0 and be read as clean. The
// PGlite-absent path already exits 2 for that reason; this is the same rule
// applied to the case where the script RAN and measured nothing, which is what
// a bad refactor of the sections above would produce. The floor is deliberately
// a floor rather than an exact count: an exact one is churn on every added
// check, and what is being guarded against is zero, not drift.
// A ZERO-GUARD, not a drift guard, and the distinction is worth stating: the
// run does around 200 checks, so deleting one whole section would not trip
// this. What it stops is the case the exit line could not see at all, a script
// that reached the end having executed nothing.
const MIN_CHECKS = 100;
if (checksRun < MIN_CHECKS && failures === 0) {
  console.log(
    `\nSKIPPED: only ${checksRun} checks ran, expected at least ${MIN_CHECKS}. A gate that checked nothing is not a gate that passed.`,
  );
  process.exit(2);
}

console.log(
  `\n${failures === 0 ? "PASS: the sweeper's SQL does what the runner assumes." : `FAIL: ${failures} check(s)`}`,
);
process.exit(failures === 0 ? 0 : 1);
