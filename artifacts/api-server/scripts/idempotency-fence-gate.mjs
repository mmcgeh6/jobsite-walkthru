/**
 * Executes the resend fence against a REAL Postgres engine.
 *
 * WHY THIS EXISTS. The guarantee of card 86bbupr7n is that sending the same
 * walkthrough twice produces one report job, and that guarantee is a database
 * constraint. Nothing in `pnpm test` can show it: every route test in this
 * package runs against a recording fake whose select resolves to a per-test
 * array, so no SQL is rendered and no constraint is enforced. A route test
 * asserting "one job row" against that fake is asserting what the fixture was
 * told to return. `reports-idempotency-sql.test.ts` closes half the gap by
 * pinning the RENDERED conflict target; it still executes nothing, so it cannot
 * see a constraint that was never migrated, or one migrated on the wrong
 * columns.
 *
 * WHAT IT PROVES, and what it deliberately does not. The property needs no
 * concurrency: insert, insert again with the same key, count. So this runs
 * SEQUENTIALLY and proves the constraint exists, covers both columns, and
 * exempts a null key. It proves NOTHING about two connections interleaving and
 * must not be read as doing so. That part is Postgres's guarantee about unique
 * indexes rather than ours, and PGlite is a single connection anyway.
 *
 * IT REFUSES TO RUN ON DRIFT. Section 0 reads the route and the schema. A gate
 * measuring something the product no longer does reports green about code that
 * is not running.
 *
 * EXIT CODES follow the other gates here: 0 pass, 1 a real failure, 2 nothing
 * was checked. A skip is never readable as a pass.
 *
 * RUN:
 *   PGLITE_PATH=<path to @electric-sql/pglite>/dist/index.js \
 *     node artifacts/api-server/scripts/idempotency-fence-gate.mjs
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const DRIZZLE = path.join(REPO, "lib/db/drizzle");
const ROUTE = path.join(REPO, "artifacts/api-server/src/routes/reports.ts");
const SCHEMA = path.join(REPO, "lib/db/src/schema/report-jobs.ts");
const JOBS_ROUTE = path.join(REPO, "artifacts/api-server/src/routes/jobs.ts");

const CONSTRAINT = "report_jobs_owner_idempotency_key";
const REFUSAL = path.join(
  REPO,
  "artifacts/api-server/src/lib/refused-walkthrough.ts",
);

/**
 * The refusal sentence, READ from the module rather than copied here.
 *
 * Sections 7 and 8 store it on a row and then assert retention still
 * recognises it. A literal would make that circular: the wording could change
 * in the product, every row written afterwards would stop matching, and this
 * gate would keep proving that its own copy matches its own copy. Empty when
 * the declaration cannot be parsed, which section 0 turns into a drift
 * failure.
 */
/** The dismiss handler's source, so a check cannot bind to another route's statement. */
function dismissHandler(jobs) {
  const start = jobs.indexOf('router.delete("/:jobId"');
  const end = jobs.indexOf('router.post("/:jobId/retry"', start);
  return start < 0 || end < 0 ? null : jobs.slice(start, end);
}

const REFUSED_SENTENCE = (() => {
  const src = fs.readFileSync(REFUSAL, "utf8");
  const decl = /export const REFUSED_WALKTHROUGH =([\s\S]*?);/.exec(src);
  if (!decl) return "";
  const parts = [...decl[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    m[1].replace(/\\"/g, '"'),
  );
  return parts.join("");
})();

let failures = 0;
let checks = 0;
const section = (s) => console.log(`\n== ${s}`);
const ok = (s) => {
  checks++;
  console.log(`  ok    ${s}`);
};
const bad = (s, why) => {
  checks++;
  failures++;
  console.error(`  FAIL  ${s}\n        ${why}`);
};

const pglitePath = process.env.PGLITE_PATH;
if (!pglitePath) {
  console.error(
    "idempotency-fence-gate: PGLITE_PATH is not set, so NOTHING was checked.\n" +
      "  PGLITE_PATH=<...>/@electric-sql/pglite/dist/index.js node " +
      "artifacts/api-server/scripts/idempotency-fence-gate.mjs",
  );
  process.exit(2);
}

let PGlite;
try {
  ({ PGlite } = await import(pglitePath));
} catch (err) {
  console.error(
    `idempotency-fence-gate: could not load PGlite: ${err.message}`,
  );
  process.exit(2);
}

section("0. the gate still describes what the product does");
{
  const route = fs.readFileSync(ROUTE, "utf8").replace(/\s+/g, " ");
  const schema = fs.readFileSync(SCHEMA, "utf8").replace(/\s+/g, " ");
  const jobs = fs.readFileSync(JOBS_ROUTE, "utf8").replace(/\s+/g, " ");

  const required = [
    [
      "the schema declares the constraint this gate asserts by name",
      schema.includes(`unique("${CONSTRAINT}")`),
    ],
    [
      "the constraint covers the owner and the key, in that order",
      schema.includes("table.createdBy, table.idempotencyKey"),
    ],
    [
      "the route inserts with a conflict target rather than bare",
      route.includes(
        "target: [reportJobsTable.createdBy, reportJobsTable.idempotencyKey]",
      ),
    ],
    [
      // The INSERT's values block, not merely the identifier somewhere in the
      // file. `route.includes("idempotencyKey,")` was satisfied by the replay
      // lookup's own `eq(reportJobsTable.idempotencyKey, ...)`, so removing the
      // column from the insert left this check green while the fence stored
      // NULL for every job and therefore fenced nothing.
      "the route stores the key it was sent",
      /createdBy: ownerId, idempotencyKey,/.test(route),
    ],
    // The retry route is the reason the fence can be freed, and the reason a
    // "copy every column" refactor would break every retry. Its insert must
    // keep enumerating columns WITHOUT the key.
    [
      "the retry route's insert does not carry an idempotency key forward",
      jobs.includes(".insert(reportJobsTable)") &&
        !/insert\(reportJobsTable\)[\s\S]{0,600}?idempotencyKey/.test(jobs),
    ],
    // The dismissal is why sections 7 and 8 exist. It releases the key by
    // NULLING it on a row that stays, so a section that freed the key with a
    // DELETE would stay green with the dismissal completely broken: the key
    // would come free either way and nothing would have executed the statement
    // the product runs.
    //
    // THIS IS ALSO THE TIE. Sections 7 and 8 run SQL of their own, so what
    // they prove about the engine is only about the product while the product
    // sends that statement. The columns are asserted as an exact set rather
    // than by presence: `updated_at` added here by convention would restart
    // the seven day hold and would rerank the row to the top of the eviction
    // order, and a presence check would not see it arrive.
    [
      "the dismissal writes exactly dismissed_at and a null key",
      (() => {
        const handler = dismissHandler(jobs);
        if (!handler) return false;
        const m = /\.set\(\{([^}]*)\}\)/.exec(handler);
        if (!m) return false;
        const body = m[1].replace(/\s+/g, " ");
        // A spread is rejected rather than parsed: it can carry `updatedAt`
        // without adding a name to the list this reads.
        if (body.includes("...")) return false;
        const keys = [...body.matchAll(/(\w+)\s*:/g)].map((k) => k[1]).sort();
        return (
          keys.join(",") === "dismissedAt,idempotencyKey" &&
          /\bdismissedAt\s*:\s*new Date\(\)/.test(body) &&
          /\bidempotencyKey\s*:\s*null\b/.test(body)
        );
      })(),
    ],
    [
      // Scoped to the dismiss handler rather than the file: the retry route
      // legitimately deletes the row it replaces, so a file-wide check would
      // be red on correct code and would be deleted the first time somebody
      // read it.
      "the dismiss handler does not delete the row it clears",
      (() => {
        const handler = dismissHandler(jobs);
        return (
          !!handler &&
          handler.includes(".update(reportJobsTable)") &&
          !handler.includes(".delete(reportJobsTable)")
        );
      })(),
    ],
    [
      // The WHERE, not only the SET. Section 7 runs `dismissed_at is null` in
      // its own statement, and without this the product could carry the
      // opposite predicate, 404 every first press, and leave this gate green.
      "the dismissal only ever matches a row not already dismissed",
      (() => {
        const handler = dismissHandler(jobs);
        return (
          !!handler &&
          handler.includes("isNull(reportJobsTable.dismissedAt)") &&
          !handler.includes("isNotNull(reportJobsTable.dismissedAt)")
        );
      })(),
    ],
    [
      // THE APPEND-ONLY LIST, executed. Sections 7 and 8 store the sentence the
      // runner writes and assert retention still sees a refusal. That only
      // means anything while the sentence is one the classifier accepts:
      // dropping it from `REFUSAL_MESSAGES` sends every stored row back to
      // offering a Retry that cannot succeed, and no test in the package reads
      // both halves.
      "the sentence the runner stores is still one the classifier accepts",
      (() => {
        const src = fs.readFileSync(REFUSAL, "utf8").replace(/\s+/g, " ");
        const list =
          /REFUSAL_MESSAGES[^=]*= Object.freeze\(\[([^\]]*)\]\)/.exec(src);
        return !!list && /\bREFUSED_WALKTHROUGH\b/.test(list[1]);
      })(),
    ],
    [
      "the refusal sentence could be read from the product",
      REFUSED_SENTENCE.length > 0,
    ],
  ];
  for (const [label, held] of required) {
    if (held) ok(label);
    else
      bad(label, "the product changed; this gate is measuring something else");
  }
  if (failures > 0) {
    console.error(
      "\nidempotency-fence-gate: REFUSING to run the engine checks. The gate " +
        "has drifted from the code it claims to measure, so a green result " +
        "below would be about this file rather than about the product.",
    );
    process.exit(1);
  }
}

const db = new PGlite();

section("1. every committed migration applies, in journal order");
{
  const journal = JSON.parse(
    fs.readFileSync(path.join(DRIZZLE, "meta", "_journal.json"), "utf8"),
  );
  const entries = [...journal.entries].sort((a, b) => a.when - b.when);
  if (entries.length === 0) {
    bad(
      "journal is non-empty",
      "no migrations, so nothing below means anything",
    );
  } else {
    for (const entry of entries) {
      const sql = fs.readFileSync(
        path.join(DRIZZLE, `${entry.tag}.sql`),
        "utf8",
      );
      await db.exec(sql);
    }
    ok(`applied ${entries.length} migrations`);
  }
}

section("2. the constraint exists on the migrated schema, by name");
{
  const r = await db.query(
    `select c.conname, c.contype,
            (select array_agg(a.attname order by k.ord)
               from unnest(c.conkey) with ordinality k(attnum, ord)
               join pg_attribute a
                 on a.attrelid = c.conrelid and a.attnum = k.attnum) as cols
       from pg_constraint c
       join pg_class t on t.oid = c.conrelid
      where t.relname = 'report_jobs' and c.conname = $1`,
    [CONSTRAINT],
  );
  if (r.rows.length !== 1) {
    bad(
      `constraint ${CONSTRAINT} exists`,
      `found ${r.rows.length}. The migration did not create it, so there is no fence.`,
    );
  } else {
    ok(`constraint ${CONSTRAINT} exists`);
    const { contype, cols } = r.rows[0];
    if (contype !== "u")
      bad("it is a UNIQUE constraint", `contype is ${contype}`);
    else ok("it is a UNIQUE constraint");

    // BOTH COLUMNS. A one-column constraint on idempotency_key alone would
    // still make a resend safe and would ALSO let one project manager's key
    // collide with another's, which the route answers by handing back a job id
    // its caller does not own.
    const list = (cols ?? []).join(",");
    if (list === "created_by,idempotency_key")
      ok("it covers exactly (created_by, idempotency_key)");
    else
      bad(
        "it covers exactly (created_by, idempotency_key)",
        `covers (${list})`,
      );
  }
}

async function seedOwner(id, email) {
  await db.query(
    `insert into users (id, email, password_hash, name) values ($1,$2,'x','x')
       on conflict (id) do nothing`,
    [id, email],
  );
}

async function insertJob(owner, key) {
  const r = await db.query(
    `insert into report_jobs
       (status, video_path, original_filename, mime_type, created_by, idempotency_key, new_project_name)
     values ('queued','/tmp/v.mov','v.mov','video/quicktime',$1,$2,'site')
     on conflict ("created_by","idempotency_key") do nothing
     returning id`,
    [owner, key],
  );
  return r.rows.length;
}

section("3. a repeat of the same key does not create a second job");
{
  await seedOwner(1, "pm-one@example.com");
  await seedOwner(2, "pm-two@example.com");

  const first = await insertJob(1, "key-a");
  if (first === 1) ok("the first upload is queued");
  else bad("the first upload is queued", `returned ${first} rows`);

  // THE WHOLE CARD, in one assertion.
  const second = await insertJob(1, "key-a");
  if (second === 0)
    ok("the resend returns zero rows rather than queueing again");
  else
    bad(
      "the resend returns zero rows rather than queueing again",
      `returned ${second} rows, so a second report would reach the general contractor`,
    );

  const count = await db.query(
    "select count(*)::int as n from report_jobs where created_by = 1 and idempotency_key = 'key-a'",
  );
  if (count.rows[0].n === 1) ok("exactly one row exists for that key");
  else bad("exactly one row exists for that key", `found ${count.rows[0].n}`);
}

section("4. the fence is scoped to the owner, not global");
{
  // THIS IS WHAT PROVES THE CONSTRAINT IS TWO COLUMNS. Section 3 passes just as
  // well against a unique index on idempotency_key alone.
  const other = await insertJob(2, "key-a");
  if (other === 1)
    ok("a different project manager may use the same key for their own upload");
  else
    bad(
      "a different project manager may use the same key for their own upload",
      `returned ${other} rows: one PM's key is blocking another's upload`,
    );
}

section("5. a job with no key is exempt");
{
  // The compatibility story, executed rather than reasoned about. Every row
  // written before this migration has a NULL key, and so does every request
  // from a client that sends none. If NULLs were not distinct here, the second
  // keyless upload in the product would be refused.
  const a = await insertJob(1, null);
  const b = await insertJob(1, null);
  if (a === 1 && b === 1) ok("two keyless uploads from one PM both queue");
  else
    bad(
      "two keyless uploads from one PM both queue",
      `returned ${a} and ${b} rows`,
    );
}

section("6. characterising: the fence is freed when the row goes");
{
  // A CHARACTERISATION, NOT AN ENDORSEMENT, and the distinction is worth the
  // section title after a reviewer read the original wording as this gate
  // blessing the limitation.
  //
  // Retry and a cascading report delete remove the row the fence lives on, so
  // the guarantee is scoped to "for as long as this job exists". Dismissal used
  // to belong in that list and no longer does: it keeps the row and releases the
  // key on it, which section 7 executes.
  // That is a deliberate trade against a durable idempotency ledger, which is
  // its own card. What this section does is make the boundary EXECUTABLE: if
  // somebody later moves the key onto a durable row, this goes red and tells
  // them the scope of the guarantee changed, rather than letting it move
  // silently in either direction.
  await db.query(
    "delete from report_jobs where created_by = 1 and idempotency_key = 'key-a'",
  );
  const again = await insertJob(1, "key-a");
  const label =
    "a key whose job was deleted can be used again (the documented boundary)";
  if (again === 1) ok(label);
  else
    bad(
      label,
      `returned ${again} rows. If that changed on purpose, the guarantee is now ` +
        "wider than every comment and every screen in the product says it is.",
    );
}

section("7. the dismissal frees the fence without removing the row");
{
  // THE SHAPE THE ROUTE SENDS, not a delete standing in for it. Section 6
  // above passes whether or not dismissal works, because a deleted row frees
  // the key by construction, so nothing here executed the statement the
  // product runs. This asks the engine for both halves of the guarantee: the
  // key coming free AND the row surviving to carry the walkthrough pointer
  // through its hold.
  //
  // What ties it to the product is section 0, which pins the route's SET to
  // exactly these two columns. This SQL is written out rather than imported
  // because importing the route would need the whole Express app and a pool;
  // the drift check is what keeps the two from separating.
  await seedOwner(3, "pm-three@example.com");
  const failedAt = "2026-09-01 10:00:00";
  const inserted = await db.query(
    `insert into report_jobs
       (status, video_path, original_filename, mime_type, created_by,
        idempotency_key, new_project_name, error, updated_at)
     values ('failed','/tmp/refused.mov','refused.mov','video/quicktime',3,
             'key-dismiss','site',$1,$2)
     returning id, updated_at::text as failed_at_text`,
    [REFUSED_SENTENCE, failedAt],
  );
  const jobId = inserted.rows[0].id;
  const failedAtText = inserted.rows[0].failed_at_text;

  const dismissed = await db.query(
    `update report_jobs
        set dismissed_at = $1, idempotency_key = null
      where id = $2 and created_by = 3 and status = 'failed'
        and dismissed_at is null
      returning id`,
    ["2026-09-02 09:00:00", jobId],
  );
  if (dismissed.rows.length === 1) ok("the dismissal matches exactly one row");
  else
    bad(
      "the dismissal matches exactly one row",
      `matched ${dismissed.rows.length}, so the PM's Dismiss answered 404`,
    );

  const reuse = await insertJob(3, "key-dismiss");
  if (reuse === 1)
    ok("the key is free again once the failure has been dismissed");
  else
    bad(
      "the key is free again once the failure has been dismissed",
      "the PM cleared the failure and can no longer send that walkthrough at all",
    );

  const row = await db.query(
    `select video_path, dismissed_at, updated_at::text as updated_at_text, error
       from report_jobs where id = $1`,
    [jobId],
  );
  if (row.rows.length === 1) ok("the dismissed row still exists");
  else
    bad(
      "the dismissed row still exists",
      "the walkthrough pointer went with it, so retention cannot hold the file",
    );

  if (row.rows.length === 1) {
    const r = row.rows[0];
    if (r.video_path === "/tmp/refused.mov")
      ok("it still points at the walkthrough");
    else
      bad(
        "it still points at the walkthrough",
        `video_path is ${r.video_path}`,
      );

    if (r.dismissed_at) ok("it is stamped as dismissed");
    else bad("it is stamped as dismissed", "dismissed_at is null");

    // THE HOLD, EXECUTED. Retention reads `updated_at` as the failure time, so
    // an UPDATE that carried it by convention would restart the seven day hold
    // this change exists to preserve, and would rerank the row to the top of
    // the eviction order. A unit test pins the key set the route sends; this
    // asks the engine what the row now holds.
    //
    // Compared as the engine's own text, against the text the same column
    // answered on the way in. Reading it as a JS `Date` instead reports a
    // three hour difference on a machine that is not on UTC, because every
    // timestamp here is naive: that instrument fails on correct code and says
    // the hold restarted when nothing touched the column.
    if (r.updated_at_text === failedAtText)
      ok("the dismissal did not re-date the failure");
    else
      bad(
        "the dismissal did not re-date the failure",
        `updated_at moved from ${failedAtText} to ${r.updated_at_text}, ` +
          "so the seven day hold restarted from the dismissal",
      );
  }
}

section("8. retention still sees the dismissed refusal");
{
  // AC3 on a real engine. `failedVideoRowsQuery` selects four columns and
  // filters on status alone; if the dismissal had removed the row, or had
  // moved it out of `failed`, the walkthrough would be in no keep set on the
  // next pass and the sweep would unlink it that minute. The projection is
  // part of the assertion: a fake cannot show that `dismissed_at` is actually
  // selected, and a candidate built without it is classified live by omission.
  const rows = await db.query(
    `select video_path, updated_at, error, dismissed_at
       from report_jobs
      where status = 'failed'
      order by updated_at desc`,
  );
  const mine = rows.rows.filter((r) => r.video_path === "/tmp/refused.mov");
  if (mine.length === 1)
    ok("the dismissed walkthrough is still a row retention reads");
  else
    bad(
      "the dismissed walkthrough is still a row retention reads",
      `found ${mine.length} rows, so the file is outside the keep set`,
    );

  if (mine.length === 1) {
    // WHAT THIS MEASURES: the dismissal left `error` alone, so the row still
    // carries the sentence the classifier keys on. Whether that sentence is
    // still IN the classifier's list is section 0's question, not this one.
    if (mine[0].error === REFUSED_SENTENCE)
      ok("the dismissal left the refusal sentence on the row");
    else
      bad(
        "the dismissal left the refusal sentence on the row",
        `error is ${mine[0].error}, so retention no longer reads it as a refusal`,
      );
    if (mine[0].dismissed_at)
      ok("retention can tell it apart from a live failure");
    else
      bad(
        "retention can tell it apart from a live failure",
        "dismissed_at came back null, so it competes for the retryable budget for ever",
      );
  }
}

if (checks === 0) {
  console.error(
    "\nidempotency-fence-gate: zero checks ran, so NOTHING was checked.",
  );
  process.exit(2);
}
console.log(`\nidempotency-fence-gate: ${checks} checks, ${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);
