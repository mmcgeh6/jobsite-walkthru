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
  // Dismiss, retry and a cascading report delete all remove the row the fence
  // lives on, so the guarantee is scoped to "for as long as this job exists".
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

if (checks === 0) {
  console.error(
    "\nidempotency-fence-gate: zero checks ran, so NOTHING was checked.",
  );
  process.exit(2);
}
console.log(`\nidempotency-fence-gate: ${checks} checks, ${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);
