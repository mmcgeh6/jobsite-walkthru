/**
 * Executes the credential fence against a REAL Postgres engine.
 *
 * WHY THIS EXISTS. The fence is the claim that a session stops working the
 * moment the password it was minted under changes. The package's auth tests
 * cannot show that: they run against a recording fake whose select resolves to
 * a per-test array, so the join is never rendered and the comparison is fed
 * whatever the fixture invented. That is the same blind spot that let three
 * bugs ship through a green suite in one afternoon here before.
 *
 * WHAT IT PROVES, and what it deliberately does not. The property needs no
 * concurrency to demonstrate: change the credential, then present the session
 * minted under the old one. So this runs sequentially and proves the whole
 * thing. It does NOT prove anything about two connections interleaving, and it
 * must not be read as doing so.
 *
 * IT REFUSES TO RUN ON DRIFT. The query below is a copy of the middleware's.
 * A gate measuring something the product no longer does reports green about
 * code that is not running, so section 0 fails if the middleware's source has
 * stopped matching what this file believes it does.
 *
 * EXIT CODES follow the other gates here: 0 pass, 1 a real failure, 2 nothing
 * was checked. A skip is never readable as a pass.
 *
 * It also executes the reset grant's rule of one row per account: the upsert
 * that replaces a grant, the unique index that makes it the only row, and the
 * migration that adds that index over rows already in the table.
 *
 * RUN:
 *   PGLITE_PATH=<path to @electric-sql/pglite>/dist/index.js \
 *     node artifacts/api-server/scripts/credential-fence-gate.mjs
 */
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const DRIZZLE = path.join(REPO, "lib/db/drizzle");
const MIDDLEWARE = path.join(
  REPO,
  "artifacts/api-server/src/middlewares/require-auth.ts",
);
const LOGIN = path.join(REPO, "artifacts/api-server/src/routes/auth.ts");

let checks = 0;
let failures = 0;

function ok(label) {
  checks += 1;
  console.log(`  ok    ${label}`);
}
function bad(label, detail) {
  checks += 1;
  failures += 1;
  console.log(`  FAIL  ${label}`);
  if (detail) console.log(`        ${detail}`);
}
function is(label, actual, expected) {
  if (actual === expected) ok(label);
  else
    bad(
      label,
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}
function section(n) {
  console.log(`\n${n}`);
}

// The product's own fingerprint function, restated. Section 0 pins that the
// product still computes it this way, so this is a copy under guard rather
// than a second implementation drifting on its own.
const fingerprint = (hash) => createHash("sha256").update(hash).digest("hex");

/**
 * The fence's refusal read as control flow rather than as a name. A mutant
 * that keeps the comparison and drops the refusal passes every substring
 * check, which is the mutation section 0 previously let through.
 */
function fenceRefuses(source) {
  const at = source.indexOf("row.credentialFingerprint !== null");
  if (at === -1) return false;
  const block = source.slice(at, at + 700);
  return (
    block.includes("res.status(401)") &&
    block.includes("return;") &&
    block.indexOf("res.status(401)") < block.indexOf("req.user =")
  );
}

/** The refused row is dropped, the way the expiry branch drops its own. */
function fenceDropsRow(source) {
  const at = source.indexOf("row.credentialFingerprint !== null");
  if (at === -1) return false;
  return source.slice(at, at + 700).includes("delete(sessionsTable)");
}

/**
 * The request route's grant write, read as one shape rather than as names. The
 * conflict target and every set key are required whole: dropping `usedAt: null`
 * lets a replaced, redeemed grant carry its redemption to the new token, and
 * sections 7, 8 and 11 would still pass on their copy.
 */
function grantUpsertMatches(source) {
  const flat = source.replace(/\s+/g, "").replace(/,([}\)])/g, "$1");
  return flat.includes(
    ".insert(passwordResetTokensTable)" +
      ".values({tokenHash,userId:user.id,expiresAt})" +
      ".onConflictDoUpdate({target:passwordResetTokensTable.userId," +
      "set:{tokenHash,expiresAt,usedAt:null,createdAt:DB_NOW_NAIVE}})",
  );
}

/** The grant is written only once the send has returned, never before it. */
function grantWrittenAfterSend(source) {
  const flat = source.replace(/\s+/g, "");
  const send = flat.indexOf("awaitdelivery.send(");
  const write = flat.indexOf(".insert(passwordResetTokensTable)");
  if (send === -1 || write === -1 || send > write) return false;
  const between = flat.slice(send, write);
  return (
    between.includes("}catch(err){") &&
    between.includes('"Passwordresetsendfailed",);return;}')
  );
}

/** Section 2's comparison only means something while this stays true. */
function productHashesWithSha256Hex() {
  const lib = fs.readFileSync(
    path.join(REPO, "artifacts/api-server/src/lib/auth.ts"),
    "utf8",
  );
  const at = lib.indexOf("export function hashToken");
  if (at === -1) return false;
  const body = lib.slice(at, at + 260);
  return (
    body.includes('createHash("sha256")') && body.includes('digest("hex")')
  );
}

const pglitePath = process.env.PGLITE_PATH;
if (!pglitePath) {
  console.error(
    "credential-fence-gate: PGLITE_PATH is not set, so NOTHING was checked.\n" +
      "  PGLITE_PATH=<...>/@electric-sql/pglite/dist/index.js node " +
      "artifacts/api-server/scripts/credential-fence-gate.mjs",
  );
  process.exit(2);
}

let PGlite;
try {
  ({ PGlite } = await import(pglitePath));
} catch (err) {
  console.error(`credential-fence-gate: could not load PGlite: ${err.message}`);
  process.exit(2);
}

section("0. the gate still describes what the product does");
{
  const mw = fs.readFileSync(MIDDLEWARE, "utf8");
  const login = fs.readFileSync(LOGIN, "utf8");

  const required = [
    [
      "middleware selects the session fingerprint",
      mw.includes("credentialFingerprint: sessionsTable.credentialFingerprint"),
    ],
    [
      "middleware selects the account hash to compare",
      mw.includes("passwordHash: usersTable.passwordHash"),
    ],
    ["middleware joins users to sessions", mw.includes("innerJoin(usersTable")],
    [
      "middleware compares fingerprint to hashToken(row.passwordHash)",
      mw.includes("hashToken(row.passwordHash)"),
    ],
    [
      "middleware treats a null fingerprint as acceptable",
      mw.includes("row.credentialFingerprint !== null"),
    ],
    [
      "login stores the fingerprint of the hash it verified",
      login.includes("credentialFingerprint: hashToken(user.passwordHash)"),
    ],
    // The refusal itself, not merely the comparison that leads to it. Naming
    // the columns is not the behaviour: a mutant that computes the comparison
    // and then logs instead of refusing keeps every substring above and turns
    // the fence off, while the engine sections below still report green
    // because they re-implement the decision rather than call it.
    ["the middleware REFUSES rather than merely noticing", fenceRefuses(mw)],
    ["the middleware drops the refused session row", fenceDropsRow(mw)],
    // The reset route's redemption, which section 7 copies.
    [
      "redeeming a reset token requires it unused",
      login.includes("isNull(passwordResetTokensTable.usedAt)"),
    ],
    [
      "redeeming a reset token requires it unexpired",
      login.includes("gt(passwordResetTokensTable.expiresAt"),
    ],
    [
      "redeeming a reset token ends that account's sessions",
      login.includes("delete(sessionsTable)"),
    ],
    // The request route's grant write, which GRANT_UPSERT below copies.
    [
      "the grant is one upsert on the account, clearing any redemption",
      grantUpsertMatches(login),
    ],
    [
      "the grant is written only after the send succeeded",
      grantWrittenAfterSend(login),
    ],
    [
      "the grant's created_at is the naive UTC clock the upsert copy uses",
      fs
        .readFileSync(path.join(REPO, "lib/db/src/schema/sql-time.ts"), "utf8")
        .replace(/\s+/g, "")
        .includes("exportconstDB_NOW_NAIVE=sql`(now()ATTIMEZONE'UTC')`"),
    ],
    // Section 2 compares Postgres against this file's own sha256, which is
    // only meaningful while the product's fingerprint IS sha256 hex.
    ["the product's token hash is sha256 hex", productHashesWithSha256Hex()],
  ];
  for (const [label, held] of required) {
    if (held) ok(label);
    else
      bad(
        label,
        "the product changed; this gate is now measuring something else",
      );
  }
  if (failures > 0) {
    console.error(
      "\ncredential-fence-gate: REFUSING to run the engine checks. The gate has " +
        "drifted from the code it claims to measure, so a green result below " +
        "would be about this file rather than about the product.",
    );
    process.exit(1);
  }
}

const db = new PGlite();

const JOURNAL = [
  ...JSON.parse(
    fs.readFileSync(path.join(DRIZZLE, "meta", "_journal.json"), "utf8"),
  ).entries,
].sort((a, b) => a.when - b.when);

// The whole file at once, NOT split on drizzle's breakpoints. At least one
// migration takes an explicit table lock, which Postgres refuses outside a
// transaction block, and a simple-query script is one.
async function applyMigration(instance, entry) {
  await instance.exec(
    fs.readFileSync(path.join(DRIZZLE, `${entry.tag}.sql`), "utf8"),
  );
}

section("1. every committed migration applies, in journal order");
{
  if (JOURNAL.length === 0) {
    bad(
      "journal is non-empty",
      "no migrations found, so nothing below means anything",
    );
  } else {
    for (const entry of JOURNAL) await applyMigration(db, entry);
    ok(`applied ${JOURNAL.length} migrations`);
  }
}

section("2. the engine's own hash agrees with the product's");
{
  const sample = "$2a$12$aaaaaaaaaaaaaaaaaaaaaaBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const r = await db.query(
    "select encode(sha256(convert_to($1::text,'UTF8')),'hex') as fp",
    [sample],
  );
  is(
    "postgres sha256 matches the fingerprint the product writes",
    r.rows[0].fp,
    fingerprint(sample),
  );
}

// The middleware's query, copied. Section 0 guards the copy.
const FENCE_QUERY = `
  select u.id, u.email, u.name, s.expires_at, u.password_hash, s.credential_fingerprint
  from sessions s
  inner join users u on s.user_id = u.id
  where s.token_hash = $1
  limit 1
`;

/** The middleware's decision, applied to a row the engine actually returned. */
function decide(row) {
  if (!row) return "no session";
  if (new Date(row.expires_at).getTime() <= Date.now()) return "expired";
  if (
    row.credential_fingerprint !== null &&
    row.credential_fingerprint !== fingerprint(row.password_hash)
  ) {
    return "stale credential";
  }
  return "accepted";
}

const OLD_HASH =
  "$2a$12$oldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldold";
const NEW_HASH =
  "$2a$12$newnewnewnewnewnewnewnewnewnewnewnewnewnewnewnewnewnew";
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
let credentialChangedAt = null;

section("3. a session is refused once its credential changes");
{
  await db.exec("delete from sessions; delete from users;");
  await db.query(
    "insert into users (email, name, password_hash) values ($1,$2,$3)",
    ["pm@tmeco.com", "A Project Manager", OLD_HASH],
  );
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");

  // Minted under the credential that is current at this moment.
  await db.query(
    "insert into sessions (token_hash, user_id, expires_at, credential_fingerprint) values ($1,$2,$3,$4)",
    ["tokenhash-a", user.id, FUTURE, fingerprint(OLD_HASH)],
  );

  let { rows } = await db.query(FENCE_QUERY, ["tokenhash-a"]);
  is("before any change, the session is accepted", decide(rows[0]), "accepted");

  // Exactly what the operator reset does to the account. The instant before it
  // is what section 4 measures the racing session against.
  // As a STRING, never as a Date. A naive timestamp read into JavaScript is
  // parsed as LOCAL time, and sending it back sends its UTC rendering, so a
  // value that round-trips through a Date arrives shifted by this machine's
  // offset and the comparison below silently inverts. That is the schema's own
  // documented hazard, and it bites an instrument exactly as it bites a query.
  credentialChangedAt = (
    await db.query(
      "select to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as t",
    )
  ).rows[0].t;
  await db.query("update users set password_hash = $1 where id = $2", [
    NEW_HASH,
    user.id,
  ]);

  ({ rows } = await db.query(FENCE_QUERY, ["tokenhash-a"]));
  is(
    "after the change, the SAME session is refused",
    decide(rows[0]),
    "stale credential",
  );
}

section("4. the racing session, inserted AFTER the change, is refused too");
{
  // This is the case the whole card exists for, and the case a timestamp
  // comparison accepts: the row is inserted after the password changed, so its
  // created_at is LATER than the change, yet it was minted under the old
  // credential because the sign in read that hash before the change committed.
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");
  await db.query(
    "insert into sessions (token_hash, user_id, expires_at, credential_fingerprint) values ($1,$2,$3,$4)",
    ["tokenhash-race", user.id, FUTURE, fingerprint(OLD_HASH)],
  );

  const {
    rows: [row],
  } = await db.query(FENCE_QUERY, ["tokenhash-race"]);
  is("the racing session is refused", decide(row), "stale credential");

  // Measured against the moment the CREDENTIAL changed, captured in section 3
  // immediately before that UPDATE. Comparing against the user row's own
  // created_at would be true by construction and prove nothing, because an
  // UPDATE touches no timestamp on that row.
  const {
    rows: [times],
  } = await db.query(
    // NOT EARLIER, rather than strictly later. Two statements in this engine
    // can land in the same microsecond, and equality is just as fatal to a
    // clock comparison as a later reading: neither marks the row as stale.
    "select (created_at >= $2::timestamp) as later from sessions where token_hash = $1",
    ["tokenhash-race", credentialChangedAt],
  );
  is(
    "and its created_at is NOT earlier than the change, so a clock could not have caught it",
    times.later,
    true,
  );
}

section("5. a session minted before the column existed still works");
{
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");
  await db.query(
    "insert into sessions (token_hash, user_id, expires_at) values ($1,$2,$3)",
    ["tokenhash-legacy", user.id, FUTURE],
  );

  const {
    rows: [row],
  } = await db.query(FENCE_QUERY, ["tokenhash-legacy"]);
  is("a null fingerprint is accepted", row.credential_fingerprint, null);
  is("and the decision is to accept", decide(row), "accepted");
}

section(
  "6. the column is nullable, so the deploy window cannot reject a login",
);
{
  // Old code, mid deploy, inserts without the column. If this were NOT NULL the
  // insert would throw and sign in would break for the length of the deploy.
  const { rows } = await db.query(
    "select is_nullable from information_schema.columns where table_name='sessions' and column_name='credential_fingerprint'",
  );
  is("credential_fingerprint is nullable", rows[0]?.is_nullable, "YES");
}

// The reset route's redemption, copied. Section 0 guards the copy.
const REDEEM = `
  update password_reset_tokens
     set used_at = $2
   where token_hash = $1
     and used_at is null
     and expires_at > $2
  returning user_id
`;

// The request route's grant write, copied. Section 0 guards the copy.
const GRANT_UPSERT = `
  insert into password_reset_tokens (token_hash, user_id, expires_at)
  values ($1, $2, $3)
  on conflict (user_id) do update
     set token_hash = $1,
         expires_at = $3,
         used_at = null,
         created_at = (now() AT TIME ZONE 'UTC')
`;

section("7. a reset token is single use, and the WHERE is what enforces it");
{
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  await db.query(GRANT_UPSERT, ["reset-token-hash", user.id, soon]);

  const first = await db.query(REDEEM, [
    "reset-token-hash",
    new Date().toISOString(),
  ]);
  is("the first redemption matches the grant", first.rows.length, 1);

  // Nothing was read and then written: the second attempt fails on the same
  // statement, so two redemptions racing cannot both succeed.
  const second = await db.query(REDEEM, [
    "reset-token-hash",
    new Date().toISOString(),
  ]);
  is("the second redemption matches nothing", second.rows.length, 0);
}

section("8. an expired token is refused by that same statement");
{
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");
  const past = new Date(Date.now() - 1000).toISOString();
  await db.query(GRANT_UPSERT, ["expired-token-hash", user.id, past]);

  const r = await db.query(REDEEM, [
    "expired-token-hash",
    new Date().toISOString(),
  ]);
  is("an expired grant matches nothing", r.rows.length, 0);

  const {
    rows: [row],
  } = await db.query(
    "select used_at from password_reset_tokens where token_hash = $1",
    ["expired-token-hash"],
  );
  is("and it was not marked used by the attempt", row.used_at, null);
}

section(
  "9. a reset ends every session for that account, and only that account",
);
{
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");
  await db.query(
    "insert into users (email, name, password_hash) values ($1,$2,$3)",
    ["other@tmeco.com", "Somebody Else", OLD_HASH],
  );
  const {
    rows: [other],
  } = await db.query("select id from users where email = $1", [
    "other@tmeco.com",
  ]);

  await db.query("delete from sessions");
  for (const [tokenHash, ownerId] of [
    ["s-mine-1", user.id],
    ["s-mine-2", user.id],
    ["s-theirs", other.id],
  ]) {
    await db.query(
      "insert into sessions (token_hash, user_id, expires_at, credential_fingerprint) values ($1,$2,$3,$4)",
      [tokenHash, ownerId, FUTURE, fingerprint(OLD_HASH)],
    );
  }

  await db.query("delete from sessions where user_id = $1", [user.id]);

  const { rows } = await db.query(
    "select token_hash from sessions order by token_hash",
  );
  is("only the other account's session survives", rows.length, 1);
  is("and it is the right one", rows[0].token_hash, "s-theirs");
}

section("10. removing an account takes its outstanding grants with it");
{
  // The grant references users ON DELETE CASCADE. Without that a removed
  // account leaves a live reset token pointing at an id that can be reissued.
  const {
    rows: [other],
  } = await db.query("select id from users where email = $1", [
    "other@tmeco.com",
  ]);
  await db.query(
    "insert into password_reset_tokens (token_hash, user_id, expires_at) values ($1,$2,$3)",
    ["doomed-token", other.id, FUTURE],
  );
  await db.query("delete from users where id = $1", [other.id]);

  const { rows } = await db.query(
    "select 1 from password_reset_tokens where token_hash = $1",
    ["doomed-token"],
  );
  is("the grant went with the account", rows.length, 0);
}

section("11. an account holds one grant, and a new one replaces it");
{
  // Sequential proof of the engine rule, not measured concurrency: two writes
  // for one account, applied in each order, leave one row, and only the one
  // written last redeems. The unique index is what holds this when two
  // requests really do race.
  const {
    rows: [user],
  } = await db.query("select id from users limit 1");
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const redeem = async (hash) =>
    (await db.query(REDEEM, [hash, new Date().toISOString()])).rows.length;
  const rowsFor = async () =>
    (
      await db.query(
        "select token_hash from password_reset_tokens where user_id = $1",
        [user.id],
      )
    ).rows.map((r) => r.token_hash);

  for (const [first, second] of [
    ["grant-a", "grant-b"],
    ["grant-d", "grant-c"],
  ]) {
    await db.query("delete from password_reset_tokens");
    await db.query(GRANT_UPSERT, [first, user.id, soon]);
    await db.query(GRANT_UPSERT, [second, user.id, soon]);
    is(
      `${first} then ${second}: one row, the last written`,
      (await rowsFor()).join(),
      second,
    );
    is(
      `${first} then ${second}: the replaced link redeems nothing`,
      await redeem(first),
      0,
    );
    is(
      `${first} then ${second}: the last link redeems`,
      await redeem(second),
      1,
    );
  }

  // The row now holds a REDEEMED grant. Replacing it must clear used_at.
  await db.query(GRANT_UPSERT, ["grant-after-use", user.id, soon]);
  is(
    "a grant replacing a redeemed one redeems",
    await redeem("grant-after-use"),
    1,
  );

  let refusal = null;
  try {
    await db.query(
      "insert into password_reset_tokens (token_hash, user_id, expires_at) values ($1,$2,$3)",
      ["grant-plain-duplicate", user.id, soon],
    );
  } catch (err) {
    refusal = err;
  }
  is(
    "a plain second insert for the account is refused",
    refusal?.code,
    "23505",
  );
  is(
    "by the one-grant index",
    refusal?.constraint,
    "password_reset_tokens_user_id_idx",
  );
}

await db.close();

section("12. the one-grant migration over rows already in the table");
{
  // Its own engines, stopped just before the migration so that rows written by
  // the previous writer are there when it runs, the way production meets it.
  const at = JOURNAL.findIndex((e) => e.tag.startsWith("0032_"));
  if (at === -1) {
    bad("the one-grant migration is in the journal", "no entry tagged 0032_*");
  } else {
    const before = JOURNAL.slice(0, at);
    const target = JOURNAL[at];
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const indexDef = async (instance) =>
      (
        await instance.query(
          "select indexdef from pg_indexes where indexname = 'password_reset_tokens_user_id_idx'",
        )
      ).rows[0]?.indexdef ?? "";
    const seedUsers = async (instance, emails) => {
      const ids = [];
      for (const email of emails) {
        const { rows } = await instance.query(
          "insert into users (email, name, password_hash) values ($1,$2,$3) returning id",
          [email, "A Project Manager", OLD_HASH],
        );
        ids.push(rows[0].id);
      }
      return ids;
    };

    const clean = new PGlite();
    for (const entry of before) await applyMigration(clean, entry);
    const [u1, u2] = await seedUsers(clean, ["one@tmeco.com", "two@tmeco.com"]);
    await clean.query(
      "insert into password_reset_tokens (token_hash, user_id, expires_at) values ($1,$2,$3)",
      ["kept-unused", u1, soon],
    );
    await clean.query(
      "insert into password_reset_tokens (token_hash, user_id, expires_at, used_at) values ($1,$2,$3,$4)",
      ["kept-used", u2, soon, new Date().toISOString()],
    );
    await clean.transaction((tx) => applyMigration(tx, target));
    const { rows: kept } = await clean.query(
      "select token_hash, used_at is not null as used from password_reset_tokens order by token_hash",
    );
    is(
      "one grant per account: both rows survive the migration unchanged",
      JSON.stringify(kept),
      JSON.stringify([
        { token_hash: "kept-unused", used: false },
        { token_hash: "kept-used", used: true },
      ]),
    );
    is(
      "and the index is now unique",
      (await indexDef(clean)).startsWith("CREATE UNIQUE INDEX"),
      true,
    );
    await clean.close();

    // Two rows for one account, which the previous writer could leave when two
    // requests raced. The migration must fail, roll back, and delete nothing.
    const dup = new PGlite();
    for (const entry of before) await applyMigration(dup, entry);
    const [u] = await seedUsers(dup, ["dup@tmeco.com"]);
    for (const hash of ["dup-1", "dup-2"]) {
      await dup.query(
        "insert into password_reset_tokens (token_hash, user_id, expires_at) values ($1,$2,$3)",
        [hash, u, soon],
      );
    }
    let refusal = null;
    try {
      await dup.transaction((tx) => applyMigration(tx, target));
    } catch (err) {
      refusal = err;
    }
    is(
      "with two grants for one account, the migration fails",
      refusal?.code,
      "23505",
    );
    is(
      "both rows are still there",
      (await dup.query("select count(*)::int as n from password_reset_tokens"))
        .rows[0].n,
      2,
    );
    is(
      "and the plain index is back",
      (await indexDef(dup)).startsWith("CREATE INDEX"),
      true,
    );
    await dup.close();
  }
}

console.log(`\n${checks} checks, ${failures} failures`);
if (checks === 0) {
  console.error(
    "credential-fence-gate: NOTHING was checked. That is a failure, not a pass.",
  );
  process.exit(2);
}
process.exit(failures === 0 ? 0 : 1);
