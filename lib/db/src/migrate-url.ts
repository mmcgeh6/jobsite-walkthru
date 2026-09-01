/**
 * The pure half of the preDeploy migration command: how long that connection
 * may wait for a lock, how the value reaches the server, and how the server is
 * asked to confirm it arrived.
 *
 * It is separate from `migrate.ts` so all of this can be tested without a
 * database, and it deliberately imports NOTHING from this package. `./index`
 * opens the runtime pool at module load, which is the last thing a migration
 * command should do.
 */

/**
 * How long the preDeploy migration may wait to ACQUIRE a lock.
 *
 * WHY THIS EXISTS. Migration DDL needs `ACCESS EXCLUSIVE`, and in Postgres a
 * QUEUED `ACCESS EXCLUSIVE` request blocks every later reader and writer behind
 * it, not just writers. So the risk is not how long the DDL runs, it is how
 * long it waits. Unbounded, the failure mode is an indefinite stall of the
 * `reports` table rather than a fast, loud, aborted deploy.
 *
 * WHAT IT DOES NOT BOUND, said first because the obvious reading is wrong. It
 * is not a five second cap on the outage. It bounds a SINGLE lock acquisition,
 * and drizzle runs every pending migration inside ONE transaction, so a
 * migration taking k locks can wait up to k times this, holding everything it
 * has already taken throughout. This is the cap on each individual queue-jump,
 * and that is the thing worth having: without it, one of those waits is
 * unbounded.
 *
 * WHY 5000.
 *
 *   The floor. The longest measured gap inside one of this product's
 *   transactions is 78.2ms, turning a 12MP phone photo, and the heaviest
 *   measured statement is 3.31ms. This is roughly 64x the former, so no
 *   legitimate work is at risk of being refused.
 *
 *   The ceiling is on the OTHER side of the lock, which is the part that is
 *   easy to get backwards. There is no statement bound on THIS connection:
 *   `STATEMENT_TIMEOUT_MS` is set on the runtime pool, and the migrate
 *   connection is not affected by it. The readers queued behind our lock
 *   request are on that pool, and each is spending its own 30 second statement
 *   budget while it waits. Our wait has to be short enough that a blocked
 *   reader does not exhaust that budget and fail a project manager's request.
 *   This leaves 25 seconds of it.
 *
 *   It is above `deadlock_timeout`, measured at 1000ms on the live instance,
 *   which is Postgres's own guidance for this setting: deadlock detection still
 *   fires first, so a genuine deadlock is reported as one rather than as a
 *   timeout.
 *
 * IT IS MILLISECONDS, AND IT MUST BE AN INTEGER. `pg` sends this in the STARTUP
 * packet as `String(parseInt(value, 10))`, so `"5s"` would arrive as `5`, which
 * Postgres reads as five MILLISECONDS, and every migration would fail
 * instantly. `buildMigrateUrl` refuses anything that is not a positive integer
 * rather than trusting a caller to remember that.
 */
export const LOCK_TIMEOUT_MS = 5_000;

/**
 * The Postgres name of the setting, in one place, because it appears in the URL
 * we build and in the query we verify with and those two must agree.
 */
export const LOCK_TIMEOUT_PARAM = "lock_timeout";

/**
 * Ask the server what it actually applied.
 *
 * NOT `SHOW lock_timeout`, and not `current_setting`. Both render a millisecond
 * GUC in the largest exact unit, so a setting of 5000 answers `5s`, 5500
 * answers `5500ms` and 60000 answers `1min`. Measured on the live instance. A
 * comparison against the raw number would refuse a correct connection, and a
 * comparison against the literal `5s` would break silently the day this value
 * stops being a whole number of seconds.
 *
 * `pg_settings.setting` answers in the declared unit, which for this setting is
 * milliseconds, so it compares directly against the constant above.
 */
export const LOCK_TIMEOUT_READBACK_SQL = `select setting from pg_settings where name = '${LOCK_TIMEOUT_PARAM}'`;

/**
 * The one way to switch the preflight's REFUSAL off, for the local stack.
 *
 * `scripts/local-stack.mjs` runs this same command against a Postgres stand-in
 * that accepts startup parameters and reports them back as `0`. Without this
 * the local QA loop cannot migrate at all.
 *
 * It must be exactly `off`, and a skip is never quiet: the preflight still
 * reads the setting, still prints it, and says that it is proceeding anyway.
 * Nothing sets this in production and nothing should.
 */
export const PREFLIGHT_ENV = "MIGRATE_LOCK_TIMEOUT_PREFLIGHT";
export const PREFLIGHT_OFF = "off";

/**
 * Put the bound on the URL drizzle-kit will connect with.
 *
 * WHY THE URL IS THE CHANNEL. drizzle-kit, given a `url`, does
 * `new Pool({ connectionString: url, max: 1 })` and passes the string through
 * untouched: its own schema for the credentials treats it as an opaque string.
 * `pg` copies every search param onto its config and reads `lock_timeout` as a
 * first-class key, so it travels in the startup packet exactly the way
 * `statement_timeout` already does for the runtime pool. That is the whole of
 * the route, and it is specifically drizzle-kit's URL branch: the discrete-host
 * branch beside it builds its pool from separate fields, so a `drizzle.config`
 * that ever stops using `url` takes this bound off the connection silently.
 *
 * IT TRAVELS IN THE STARTUP PACKET, which is worth knowing before
 * `DATABASE_URL` is ever repointed. A connection pooler in front of Postgres
 * has to accept the parameter at handshake, and one that filters it would leave
 * the migration unbounded. That is exactly why the readback exists rather than
 * trusting the string.
 *
 * `new URL` rather than string concatenation, because `DATABASE_URL` may
 * already carry an SSL mode or an `options` and may hold a password with
 * characters that must stay encoded. An existing `lock_timeout` is REPLACED:
 * this value belongs to the repository, not to the environment.
 *
 * Throws rather than degrading. A migration command that cannot bound its own
 * lock wait should fail the deploy, not proceed unbounded and say nothing.
 */
export function buildMigrateUrl(rawUrl: string, lockTimeoutMs: number): string {
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new Error(
      `${LOCK_TIMEOUT_PARAM} must be a positive integer of milliseconds, got ${String(lockTimeoutMs)}`,
    );
  }
  const url = new URL(rawUrl);
  url.searchParams.set(LOCK_TIMEOUT_PARAM, String(lockTimeoutMs));
  return url.toString();
}

/**
 * Does what the server reported match what we asked for?
 *
 * Deliberately a string comparison against the exact reading. The three values
 * worth naming, because each is a real thing a server or a stand-in answers:
 * `"0"` means the parameter never arrived and the bound is absent, `"5s"` means
 * something asked with `SHOW` instead of `pg_settings`, and an absent row means
 * the query found no such setting at all.
 */
export function isExpectedLockTimeout(
  reported: string | null | undefined,
  lockTimeoutMs: number,
): boolean {
  return reported === String(lockTimeoutMs);
}

/**
 * The arguments the migration itself runs with.
 *
 * Kept here so the ordered whole can be asserted in one string. The config path
 * is relative because `drizzle.config.ts` documents that its own `schema` and
 * `out` paths only resolve with the working directory at `lib/db`, and the
 * runner sets that from its own module location rather than inheriting it.
 */
export const DRIZZLE_CONFIG_PATH = "./drizzle.config.ts";

export function buildDrizzleKitArgv(): string[] {
  return ["migrate", "--config", DRIZZLE_CONFIG_PATH];
}

/**
 * What the migration child runs with.
 *
 * THE ONE THING THIS FILE EXISTS TO GUARANTEE. Everything above is pointless if
 * the bounded URL does not reach the process that opens the migration
 * connection: the preflight would connect on the bounded URL, report 5000, pass,
 * and the child would then migrate on the raw one with no bound at all. That
 * failure is invisible from every other angle, which is why this is a function
 * with its own test rather than an object literal at the call site.
 *
 * The base SPREADS. A bare `{ DATABASE_URL }` drops `PATH`, and the child dies
 * with ENOENT before it reaches the database.
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  migrateUrl: string,
): NodeJS.ProcessEnv {
  return { ...base, DATABASE_URL: migrateUrl };
}

/**
 * What to do about what the server reported.
 *
 * SEPARATED FROM THE CONNECTION SO IT CAN BE TESTED AT ALL. The runner
 * self-executes, so anything left inside it can only be checked by scanning its
 * text, and a regex cannot tell `if (isExpected(...))` from `if (true)`. A
 * review found exactly that: the flag feeding the decision was pinned and the
 * decision itself was not, so the refusal could be removed with every test
 * green. This returns the decision instead, and every cell of it is asserted.
 *
 * `ok` means the bound arrived. `warn` means it did not and the caller has
 * explicitly accepted that. `fail` means it did not and nobody said that was
 * acceptable, which must stop the deploy.
 */
export type PreflightVerdict = "ok" | "warn" | "fail";

export function classifyPreflight(
  reported: string | null | undefined,
  lockTimeoutMs: number,
  skipRefusal: boolean,
): PreflightVerdict {
  if (isExpectedLockTimeout(reported, lockTimeoutMs)) return "ok";
  return skipRefusal ? "warn" : "fail";
}

/**
 * Is the opt-out engaged? One place, so the runner cannot spell it a second way.
 */
export function isRefusalSkipped(env: NodeJS.ProcessEnv): boolean {
  return env[PREFLIGHT_ENV] === PREFLIGHT_OFF;
}
