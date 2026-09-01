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

import { spawn } from "node:child_process";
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
  buildChildEnv,
  buildDrizzleKitArgv,
  buildMigrateUrl,
  classifyPreflight,
  isRefusalSkipped,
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

  // The DECISION lives in the pure module, where every cell of it is asserted.
  // Left here it could only ever be checked by a regex over this file, and a
  // regex cannot tell this apart from `if (true)`.
  const verdict = classifyPreflight(
    reported,
    LOCK_TIMEOUT_MS,
    isRefusalSkipped(process.env),
  );
  const said = reported === undefined ? "no such setting" : `${reported}`;

  if (verdict === "ok") {
    console.log(
      `migrate: ${LOCK_TIMEOUT_PARAM} is ${said}ms on the migration connection`,
    );
    return;
  }

  if (verdict === "warn") {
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
 * IT IS `spawn` AND NOT `spawnSync`, AND THAT IS THE WHOLE OF A REAL BUG rather
 * than a style preference. `spawnSync` BLOCKS the event loop, and the preflight
 * above has just closed a connection: `pool.end()` resolving means the FIN has
 * been queued, not that libuv has written it. Blocking the loop on the same
 * tick means the child dials in while our socket is still open. Against a
 * server with connections to spare that is merely untidy; against any endpoint
 * that accepts ONE, the child is the second connection and is terminated.
 *
 * Measured, because it is invisible from the suite: with `spawnSync` the child
 * died with "Connection terminated unexpectedly" on 8 of 8 runs and applied
 * nothing, which broke both of the local harnesses that run this command. The
 * fix is to let the loop turn, and awaiting the child does that by
 * construction, rather than by inserting a delay and hoping one turn is enough.
 *
 * Four more things are load-bearing and each was a way to get this wrong:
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
 * A SIGNALLED child must not report success. `code` is `null` when a child is
 * killed, and `process.exit(null)` exits ZERO, which would report a killed
 * migration as a successful preDeploy.
 */
async function runDrizzleKit(migrateUrl: string): Promise<never> {
  const bin = path.join(packageRoot, "node_modules", ".bin", "drizzle-kit");
  const child = spawn(bin, buildDrizzleKitArgv(), {
    cwd: packageRoot,
    stdio: "inherit",
    env: buildChildEnv(process.env, migrateUrl),
  });

  const [code, signal] = await new Promise<
    [number | null, NodeJS.Signals | null]
  >((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (c, s) => resolve([c, s]));
  }).catch((err: Error): never =>
    fail(`could not run drizzle-kit: ${err.message}`),
  );

  if (signal !== null) {
    fail(`drizzle-kit was killed by ${signal}`);
  }
  process.exit(code ?? 1);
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
  await runDrizzleKit(migrateUrl);
}

await main();
