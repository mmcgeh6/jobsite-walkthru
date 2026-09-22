/**
 * The preDeploy migration command.
 *
 * Render runs `pnpm --filter @workspace/db run migrate` against the live
 * database before the new image goes live. This wraps drizzle-kit so that
 * connection carries a bound on how long it may wait for a lock and on how long
 * any one statement may run, and so the deploy log records whether they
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
  PREFLIGHT_ENV,
  PREFLIGHT_OFF,
  REQUIRED_SETTING_NAMES,
  REQUIRED_SETTINGS,
  SETTINGS_READBACK_SQL,
  buildChildEnv,
  buildDrizzleKitArgv,
  buildMigrateUrl,
  classifyPreflight,
  describeSettings,
  isRefusalSkipped,
  settingsFromRows,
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
const PREFLIGHT_DEADLINE_MS = 10_000;

/**
 * How long a signalled migration may keep running before it is killed outright.
 *
 * Forwarding a signal is a request. A child that ignores it would otherwise
 * hold the deploy open indefinitely, which is the same failure this command
 * exists to bound, arriving by a different door. Generous enough for
 * drizzle-kit to roll back its single transaction and exit on its own terms,
 * which is the outcome worth waiting for.
 */
const SIGNAL_GRACE_MS = 10_000;

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * A refusal, carried rather than executed.
 *
 * NOTHING HERE CALLS `process.exit`, AND THAT IS A FIX RATHER THAN A STYLE.
 * Node documents `process.exit()` as forcing exit even with pending writes to
 * stderr, and on Linux stderr to a pipe is asynchronous. Measured on Node 22:
 * with 200KB already written to that fd, or with a reader lagging 400ms and
 * 100KB written, the refusal line DID NOT SURVIVE. The exit code was right and
 * the message was gone.
 *
 * That is an evidence bug rather than an outcome bug, and evidence is the
 * point here: the deploy log is the only place this command's readback can be
 * seen, and the reachable case is a failure reported after drizzle-kit has
 * already written its own output to the same inherited descriptor.
 *
 * So every exit path sets `process.exitCode` and lets Node drain and leave on
 * its own. This throws to keep the `never` contract that the narrowing in
 * `main` depends on, and `run` below is the single place that formats it.
 */
class MigrateRefused extends Error {}

function fail(message: string): never {
  throw new MigrateRefused(message);
}

/**
 * Ask the server what it applied, and say so.
 *
 * NOTHING HERE PRINTS THE URL. It carries the database password and a deploy
 * log is kept for ever. What is printed is what the SERVER reported, which is
 * a list of numbers.
 *
 * BOTH READINGS GO IN THE LINE, not a verdict derived from them. This log is
 * the only evidence the migration connection was bounded, and it is read weeks
 * later by somebody who cannot re-run the deploy to find out.
 */
async function preflight(migrateUrl: string): Promise<void> {
  const pool = new pg.Pool({
    connectionString: migrateUrl,
    max: 1,
    // BOTH HALVES, because the first version bounded only the first and the
    // hole was the one this command exists to prevent. `connectionTimeoutMillis`
    // covers TCP connect and the startup handshake ONLY: pg-pool starts its
    // timer before `client.connect()` and clears it in the connect callback.
    // A peer that completes the handshake and then stops answering left
    // `pool.query` waiting on the kernel's default keepalive, which is two
    // hours, with the deploy blocked at its pre-deploy step.
    connectionTimeoutMillis: PREFLIGHT_DEADLINE_MS,
    // Client side on purpose. A server-side bound cannot fire when the network
    // is the thing that stalled, which is exactly this case.
    query_timeout: PREFLIGHT_DEADLINE_MS,
    keepAlive: true,
  });

  // `error` is the one EventEmitter event that THROWS when nothing is
  // listening, and pg-pool re-emits what an idle client throws. The window here
  // is narrow, between the query resolving and `end()`, but a database restart
  // drops every socket at once and the result would be a deploy refused with a
  // driver stack trace AFTER a correct readback. `index.ts` makes the same
  // argument at length for the runtime pool.
  pool.on("error", (err) => {
    console.error("migrate: preflight client errored", err);
  });

  let reported = new Map<string, string>();
  try {
    // The names are BOUND and come from the same record the verdict iterates.
    // Asking about one list and verifying another is how a setting stops being
    // checked with nothing saying so.
    const result = await pool.query<{ name: string; setting: string }>(
      SETTINGS_READBACK_SQL,
      [REQUIRED_SETTING_NAMES],
    );
    reported = settingsFromRows(result.rows);
  } finally {
    // Cleanup must not REPLACE the failure that brought us here. `pool.end()`
    // rejecting inside a `finally` discards the original error, which is the
    // one that explains the failed deploy.
    await pool.end().catch((err: unknown) => {
      console.error("migrate: closing the preflight pool failed", err);
    });
  }

  // The DECISION lives in the pure module, where every cell of it is asserted.
  // Left here it could only ever be checked by a regex over this file, and a
  // regex cannot tell this apart from `if (true)`.
  const verdict = classifyPreflight(
    reported,
    REQUIRED_SETTINGS,
    isRefusalSkipped(process.env),
  );
  const said = describeSettings(reported, REQUIRED_SETTINGS);
  const wanted = describeSettings(
    new Map(
      Object.entries(REQUIRED_SETTINGS).map(([name, value]) => [
        name,
        String(value),
      ]),
    ),
    REQUIRED_SETTINGS,
  );

  if (verdict === "ok") {
    console.log(`migrate: the migration connection carries ${said}`);
    return;
  }

  if (verdict === "warn") {
    console.warn(
      `migrate: server reported ${said}, expected ${wanted}. ` +
        `Proceeding UNBOUNDED because ${PREFLIGHT_ENV}=` +
        `${PREFLIGHT_OFF} is set. This must never be set in production.`,
    );
    return;
  }

  fail(
    `server reported ${said}, expected ${wanted}. ` +
      `The migration would run with no bound on how long it waits for a lock, ` +
      `or on how long a single statement may then run, so it is refused. Set ` +
      `${PREFLIGHT_ENV}=${PREFLIGHT_OFF} only for a server that cannot honour ` +
      `the parameters.`,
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
async function runDrizzleKit(migrateUrl: string): Promise<void> {
  const bin = path.join(packageRoot, "node_modules", ".bin", "drizzle-kit");
  const child = spawn(bin, buildDrizzleKitArgv(), {
    cwd: packageRoot,
    stdio: "inherit",
    env: buildChildEnv(process.env, migrateUrl),
  });

  // A SIGNAL MUST REACH THE MIGRATION, not just this wrapper. Measured: with no
  // relay, a SIGTERM to this process alone re-parents drizzle-kit to init and
  // it RUNS TO COMPLETION against production with nobody watching. A signal to
  // the whole process group kills it correctly, so the exposure is the
  // single-process case, which is what stopping a container does. The old
  // command had the same hole through pnpm; this file is where it can be shut.
  // LATCHED, not just forwarded. Delivering the signal is not the same as the
  // child honouring it: a child that IGNORES SIGTERM and then exits 0 would
  // otherwise have that 0 copied straight out, reporting a cancelled deploy as
  // a successful one. Once this process has been asked to stop, the migration
  // did not complete on its own terms, whatever the child eventually says.
  let cancelledBy: NodeJS.Signals | null = null;

  const relay = (sig: NodeJS.Signals) => () => {
    cancelledBy = sig;
    try {
      child.kill(sig);
    } catch {
      // Already gone, or reaped between the close event and this handler.
      // Nothing to do: the latch above is what decides the outcome.
    }
    // A child that ignores the signal must not hold the deploy open for ever.
    // Unref'd so this timer is never itself a reason to stay alive.
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Same as above.
      }
    }, SIGNAL_GRACE_MS).unref();
  };
  const onTerm = relay("SIGTERM");
  const onInt = relay("SIGINT");
  process.once("SIGTERM", onTerm);
  process.once("SIGINT", onInt);

  try {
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
    if (cancelledBy !== null) {
      fail(`the migration was cancelled by ${cancelledBy}`);
    }
    // Set rather than exit, so the child's own output and ours both drain. A
    // null code with no signal cannot mean success: that fallback is the whole
    // reason it is 1.
    process.exitCode = code ?? 1;
  } finally {
    // NOT because they hold the process open. Measured on Node 22: a script
    // whose only pending work is a signal listener exits on its own in 27ms, so
    // an earlier version of this comment was simply wrong. They come off
    // because a relay left attached after the child is gone would fire
    // `child.kill` at a reaped pid on the next signal.
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInt);
  }
}

async function main(): Promise<void> {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    fail("DATABASE_URL is not set");
  }

  let migrateUrl: string;
  try {
    migrateUrl = buildMigrateUrl(raw, REQUIRED_SETTINGS);
  } catch (err) {
    fail(
      `could not put the bounds on the migration URL: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  await preflight(migrateUrl);
  console.log(`migrate: applying migrations via ${DRIZZLE_CONFIG_PATH}`);
  await runDrizzleKit(migrateUrl);
}

/**
 * The single formatted exit.
 *
 * Every failure lands here, including one the driver raised rather than this
 * file, so a rejection cannot reach the top level and print a raw stack where
 * the `migrate:` line should be. Nothing calls `process.exit`, so the code is
 * set and Node leaves once stderr has drained.
 */
await main().catch((err: unknown) => {
  const message =
    err instanceof MigrateRefused
      ? err.message
      : err instanceof Error
        ? `${err.message}`
        : String(err);
  console.error(`migrate: ${message}`);
  process.exitCode = 1;
});
