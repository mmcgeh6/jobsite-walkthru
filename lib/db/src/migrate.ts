/**
 * The preDeploy migration command.
 *
 * Render runs `pnpm --filter @workspace/db run migrate` against the live
 * database before the new image goes live. This wraps drizzle-kit so that
 * connection carries a `lock_timeout`, and so the deploy log records whether it
 * actually arrived.
 *
 * WHY THIS FILE EXISTS RATHER THAN A LINE OF CONFIGURATION. The blueprint file
 * that describes the hosting service has never synced, so editing it changes
 * nothing on the running service, and a value set in the hosting dashboard is
 * invisible to this repository. What that command RUNS is the only lever here,
 * and this is it.
 *
 * WHY IT DOES NOT TOUCH `drizzle.config.ts`. That config is shared with
 * `generate` and `push`. Building the augmented URL here and handing it to the
 * child through its environment leaves both of those exactly as they were.
 *
 * IT MUST NOT IMPORT `./index`. That module opens the runtime pool at module
 * load, against the unbounded URL, and leaves it open. `migrate-url.ts` holds
 * everything shared for that reason, and a test pins the absence of the import.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  DRIZZLE_CONFIG_PATH,
  LOCK_TIMEOUT_MS,
  LOCK_TIMEOUT_PARAM,
  LOCK_TIMEOUT_READBACK_SQL,
  PREFLIGHT_ENV,
  PREFLIGHT_OFF,
  buildDrizzleKitArgv,
  buildMigrateUrl,
  isExpectedLockTimeout,
} from "./migrate-url";

/**
 * How long the preflight may spend opening its one connection.
 *
 * The runtime pool deliberately sets no connect bound, because there a low
 * value also fails ordinary requests waiting for a busy pool. That argument
 * does not transfer: this is a single connection at the top of a deploy whose
 * whole job is to answer one question and get out of the way, and a black-holed
 * connect would otherwise hang the deploy indefinitely, which is the failure
 * this command exists to prevent one flavour of.
 */
const PREFLIGHT_CONNECT_TIMEOUT_MS = 10_000;

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function fail(message: string): never {
  console.error(`migrate: ${message}`);
  process.exit(1);
}

/**
 * Ask the server what it applied, and say so.
 *
 * NOTHING HERE PRINTS THE URL. It carries the database password and a deploy
 * log is kept for ever. What is printed is what the SERVER reported, which is a
 * number.
 */
async function preflight(migrateUrl: string): Promise<void> {
  const skip = process.env[PREFLIGHT_ENV] === PREFLIGHT_OFF;
  const pool = new pg.Pool({
    connectionString: migrateUrl,
    max: 1,
    connectionTimeoutMillis: PREFLIGHT_CONNECT_TIMEOUT_MS,
  });

  let reported: string | undefined;
  try {
    const result = await pool.query<{ setting: string }>(
      LOCK_TIMEOUT_READBACK_SQL,
    );
    reported = result.rows[0]?.setting;
  } finally {
    await pool.end();
  }

  if (isExpectedLockTimeout(reported, LOCK_TIMEOUT_MS)) {
    console.log(
      `migrate: ${LOCK_TIMEOUT_PARAM} is ${reported}ms on the migration connection`,
    );
    return;
  }

  const said = reported === undefined ? "no such setting" : `${reported}`;
  if (skip) {
    console.warn(
      `migrate: server reported ${LOCK_TIMEOUT_PARAM}=${said}, expected ` +
        `${LOCK_TIMEOUT_MS}. Proceeding UNBOUNDED because ${PREFLIGHT_ENV}=` +
        `${PREFLIGHT_OFF} is set. This must never be set in production.`,
    );
    return;
  }

  fail(
    `server reported ${LOCK_TIMEOUT_PARAM}=${said}, expected ${LOCK_TIMEOUT_MS}. ` +
      `The migration would run with no bound on how long it waits for a lock, ` +
      `so it is refused. Set ${PREFLIGHT_ENV}=${PREFLIGHT_OFF} only for a ` +
      `server that cannot honour the parameter.`,
  );
}

/**
 * Run the migration itself.
 *
 * Four things here are load-bearing and each was a way to get this wrong:
 *
 * The environment SPREADS `process.env`. A bare `{ DATABASE_URL }` drops `PATH`
 * and the child dies with ENOENT.
 *
 * The binary is resolved at this package's own `node_modules/.bin`. drizzle-kit
 * exposes only `.` and `./api` in its export map, so resolving its bin through
 * the package specifier throws `ERR_PACKAGE_PATH_NOT_EXPORTED`.
 *
 * The working directory comes from this file's location, not from wherever the
 * command was invoked. `drizzle.config.ts` records that its relative `schema`
 * and `out` paths only resolve with the working directory at this package.
 *
 * A SIGNALLED child must not report success. `status` is `null` when a child is
 * killed, and `process.exit(null)` exits ZERO, which would report a killed
 * migration as a successful preDeploy.
 */
function runDrizzleKit(migrateUrl: string): never {
  const bin = path.join(packageRoot, "node_modules", ".bin", "drizzle-kit");
  const child = spawnSync(bin, buildDrizzleKitArgv(), {
    cwd: packageRoot,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: migrateUrl },
  });

  if (child.error) {
    fail(`could not run drizzle-kit: ${child.error.message}`);
  }
  if (child.signal !== null) {
    fail(`drizzle-kit was killed by ${child.signal}`);
  }
  process.exit(child.status ?? 1);
}

async function main(): Promise<void> {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    fail("DATABASE_URL is not set");
  }

  let migrateUrl: string;
  try {
    migrateUrl = buildMigrateUrl(raw, LOCK_TIMEOUT_MS);
  } catch (err) {
    fail(
      `could not put ${LOCK_TIMEOUT_PARAM} on the migration URL: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  await preflight(migrateUrl);
  console.log(`migrate: applying migrations via ${DRIZZLE_CONFIG_PATH}`);
  runDrizzleKit(migrateUrl);
}

await main();
