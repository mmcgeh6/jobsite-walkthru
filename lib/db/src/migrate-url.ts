/**
 * The pure half of the preDeploy migration command: what the migration
 * connection is bounded by, how those bounds reach the server, and how the
 * server is asked to confirm they arrived.
 *
 * It is separate from `migrate.ts` so all of this can be tested without a
 * database, and it deliberately imports NOTHING from this package. `./index`
 * opens the runtime pool at module load, which is the last thing a migration
 * command should do.
 *
 * TWO BOUNDS, ASKING DIFFERENT QUESTIONS, and conflating them is the mistake
 * this header exists to prevent. `lock_timeout` bounds how long a statement may
 * WAIT to acquire a lock. `statement_timeout` bounds how long the whole
 * statement may take, waiting included. Neither bounds how long a lock is HELD,
 * which is decided by what the statement does once it has it, and is what the
 * migration SQL gate reads the SQL for.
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
 *   easy to get backwards. The readers queued behind our lock request are on
 *   the runtime pool, and each is spending its own 30 second statement budget
 *   while it waits. Our wait has to be short enough that a blocked reader does
 *   not exhaust that budget and fail a project manager's request. This leaves
 *   25 seconds of it.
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
 * How long any ONE migration statement may run on this connection.
 *
 * IT BOUNDS A STATEMENT, NOT THE MIGRATION. drizzle applies every pending
 * migration inside one transaction, so a run of k statements can hold what it
 * has taken for up to k times this. There is no setting that bounds the
 * transaction; what this removes is the statement that never ends at all, which
 * before this was the one failure mode the connection had no answer to: the
 * wait was bounded and the work that followed was not, so a rewrite of a large
 * table held `ACCESS EXCLUSIVE` for as long as it took.
 *
 * WHY 30000: it is the budget a project manager's own request already lives
 * under, the runtime pool's `STATEMENT_TIMEOUT_MS`. There is no argument for a
 * migration statement being allowed to run longer than a request. It is a
 * COPY, because this file imports nothing from the package, and a test requires
 * the two to be equal, so changing one fails the suite until the other follows
 * rather than leaving a stale pair.
 *
 * IT IS NOT THE SUM OF THIS AND THE WAIT. Postgres measures this from the
 * moment the command arrives at the server, so the lock wait is INSIDE it: a
 * statement that waits the full five seconds has twenty-five left to do its
 * work, not thirty.
 *
 * A migration that genuinely needs longer, a backfill over a large table, says
 * so in its own file with a `SET LOCAL` and hands it back the way migration
 * 0021 does for `lock_timeout`. Handing it back matters for the same reason it
 * does there: the transaction is shared with every migration applied after it
 * in the same run.
 */
export const MIGRATE_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * The Postgres names of the settings, in one place, because each appears in the
 * URL we build and in the query we verify with and those two must agree.
 */
export const LOCK_TIMEOUT_PARAM = "lock_timeout";
export const STATEMENT_TIMEOUT_PARAM = "statement_timeout";

/**
 * What the migration connection must carry, and what the server has to report
 * back for each.
 *
 * ONE RECORD, READ BY ALL THREE STEPS: it is what the URL sets, what the
 * readback asks for, and what the verdict iterates. A setting added here is
 * sent, asked about and verified without a fourth place to remember.
 */
export const REQUIRED_SETTINGS: Readonly<Record<string, number>> = {
  [LOCK_TIMEOUT_PARAM]: LOCK_TIMEOUT_MS,
  [STATEMENT_TIMEOUT_PARAM]: MIGRATE_STATEMENT_TIMEOUT_MS,
};

export const REQUIRED_SETTING_NAMES = Object.keys(REQUIRED_SETTINGS);

/**
 * Ask the server what it actually applied, for every setting at once.
 *
 * NOT `SHOW`, and not `current_setting`. Both render a millisecond GUC in the
 * largest exact unit, so a setting of 5000 answers `5s`, 5500 answers `5500ms`
 * and 60000 answers `1min`. Measured on the live instance. A comparison against
 * the raw number would refuse a correct connection, and a comparison against
 * the literal `5s` would break silently the day a value stops being a whole
 * number of seconds.
 *
 * `pg_settings.setting` answers in the declared unit, which for both of these
 * is milliseconds, so each compares directly against its constant.
 *
 * THE NAME COMES BACK TOO, and the names go out as a BOUND PARAMETER. Two
 * settings in one round trip cannot be told apart by position, because
 * `any($1)` promises nothing about row order, and the list is now derived from
 * a record rather than being a single constant that could be pasted in safely.
 */
export const SETTINGS_READBACK_SQL =
  "select name, setting from pg_settings where name = any($1)";

/**
 * The one way to switch the preflight's REFUSAL off, for the local stack.
 *
 * `scripts/local-stack.mjs` runs this same command against a Postgres stand-in
 * that accepts startup parameters and reports them back as `0`. Without this
 * the local QA loop cannot migrate at all.
 *
 * It must be exactly `off`, and a skip is never quiet: the preflight still
 * reads the settings, still prints them, and says that it is proceeding anyway.
 * Nothing sets this in production and nothing should.
 *
 * IT GOVERNS EVERY SETTING, which is why it is not named after one of them.
 */
export const PREFLIGHT_ENV = "MIGRATE_TIMEOUT_PREFLIGHT";
export const PREFLIGHT_OFF = "off";

/**
 * Put the bounds on the URL drizzle-kit will connect with.
 *
 * WHY THE URL IS THE CHANNEL. drizzle-kit, given a `url`, does
 * `new Pool({ connectionString: url, max: 1 })` and passes the string through
 * untouched: its own schema for the credentials treats it as an opaque string.
 * `pg` copies every search param onto its config and reads both of these as
 * first-class keys, so they travel in the startup packet exactly the way
 * `statement_timeout` already does for the runtime pool. That is the whole of
 * the route, and it is specifically drizzle-kit's URL branch: the discrete-host
 * branch beside it builds its pool from separate fields, so a `drizzle.config`
 * that ever stops using `url` takes these bounds off the connection silently.
 *
 * THEY TRAVEL IN THE STARTUP PACKET, which is worth knowing before
 * `DATABASE_URL` is ever repointed. A connection pooler in front of Postgres
 * has to accept the parameters at handshake, and one that filters them would
 * leave the migration unbounded. That is exactly why the readback exists rather
 * than trusting the string.
 *
 * `new URL` rather than string concatenation, because `DATABASE_URL` may
 * already carry an SSL mode or an `options` and may hold a password with
 * characters that must stay encoded. An existing value is REPLACED: these
 * belong to the repository, not to the environment.
 *
 * Throws rather than degrading. A migration command that cannot bound itself
 * should fail the deploy, not proceed unbounded and say nothing. An EMPTY
 * record throws for the same reason: it would build a URL carrying no bound at
 * all, and nothing downstream iterates what was sent.
 */
export function buildMigrateUrl(
  rawUrl: string,
  settings: Readonly<Record<string, number>>,
): string {
  const names = Object.keys(settings);
  if (names.length === 0) {
    throw new Error("the migration connection needs at least one bound");
  }
  for (const name of names) {
    const value = settings[name];
    if (!Number.isInteger(value) || (value as number) <= 0) {
      throw new Error(
        `${name} must be a positive integer of milliseconds, got ${String(value)}`,
      );
    }
  }

  const url = new URL(rawUrl);
  for (const name of names) {
    url.searchParams.set(name, String(settings[name]));
  }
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
export function isExpectedSetting(
  reported: string | null | undefined,
  expectedMs: number,
): boolean {
  return reported === String(expectedMs);
}

/** The readback rows, keyed by name rather than read by position. */
export function settingsFromRows(
  rows: readonly { name: string; setting: string }[],
): Map<string, string> {
  return new Map(rows.map((row) => [row.name, row.setting]));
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
 * connection: the preflight would connect on the bounded URL, report the
 * settings, pass, and the child would then migrate on the raw one with no bound
 * at all. That failure is invisible from every other angle, which is why this
 * is a function with its own test rather than an object literal at the call
 * site.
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
 * IT ITERATES WHAT IS REQUIRED, NEVER WHAT CAME BACK. Walking the reported map
 * makes an empty answer zero iterations, and zero failed iterations reads as
 * `ok`: a server that answered with nothing would report a bounded connection.
 * That is a gate passing because it checked nothing, with a production
 * migration behind it.
 *
 * `ok` means every bound arrived. `warn` means one did not and the caller has
 * explicitly accepted that. `fail` means one did not and nobody said that was
 * acceptable, which must stop the deploy.
 */
export type PreflightVerdict = "ok" | "warn" | "fail";

export function classifyPreflight(
  reported: ReadonlyMap<string, string>,
  required: Readonly<Record<string, number>>,
  skipRefusal: boolean,
): PreflightVerdict {
  const names = Object.keys(required);
  const allArrived = names.every((name) =>
    isExpectedSetting(reported.get(name), required[name] as number),
  );
  if (allArrived) return "ok";
  return skipRefusal ? "warn" : "fail";
}

/**
 * The readings, for the deploy log, which is this command's only evidence.
 *
 * Built from what was REQUIRED rather than from what came back, for the same
 * reason the verdict is: printing only the rows that arrived would describe a
 * connection carrying one bound as though it carried the one somebody is
 * looking for. An absent row is a reading and says so.
 */
export function describeSettings(
  reported: ReadonlyMap<string, string>,
  required: Readonly<Record<string, number>>,
): string {
  return Object.keys(required)
    .map((name) => {
      const value = reported.get(name);
      if (value === undefined) return `${name}=no such setting`;
      return `${name}=${/^\d+$/.test(value) ? `${value}ms` : value}`;
    })
    .join(", ");
}

/**
 * Is the opt-out engaged? One place, so the runner cannot spell it a second way.
 */
export function isRefusalSkipped(env: NodeJS.ProcessEnv): boolean {
  return env[PREFLIGHT_ENV] === PREFLIGHT_OFF;
}
