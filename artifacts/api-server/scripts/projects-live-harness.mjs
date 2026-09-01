#!/usr/bin/env node
/**
 * Run the project routes against a REAL database driver.
 *
 * WHY THIS EXISTS, with the three bugs it found on the day it was written.
 *
 * `pnpm test` has no Postgres, so every route test runs against a recording
 * fake. That is enough for decisions the CODE makes and blind to everything the
 * DATABASE decides. All three of these shipped through a green suite:
 *
 *  1. `ON DELETE RESTRICT` raises SQLSTATE 23001 (restrict_violation), not
 *     23503. The route accepted only 23503, so every refusal fell through to a
 *     500 and the whole point of the operation, saying WHY it refused, did not
 *     work. The fake raised whatever the fixture invented, and the fixture said
 *     23503.
 *  2. drizzle WRAPS the driver error. The `code` and `constraint` live on
 *     `.cause`, so reading the top-level error found neither.
 *  3. drizzle renders a column reference inside a raw `sql` template
 *     UNQUALIFIED when it is a selected field, so a correlated subquery came
 *     out as `where "project_id" = "id"` and counted rows whose foreign key
 *     equalled their own id. The numbers were small and plausible.
 *
 * Same instrument as the local-stack harness: PGlite served over the WIRE
 * PROTOCOL, which puts `pg` under drizzle on the path exactly as production
 * does. PGlite is deliberately not a repository dependency, because `pnpm add`
 * rewrites `pnpm-workspace.yaml` wholesale.
 *
 *   PGLITE_PATH=/path/to/node_modules/@electric-sql/pglite/dist/index.js \
 *   PGLITE_SOCKET_PATH=/path/to/node_modules/@electric-sql/pglite-socket/dist/index.js \
 *     node artifacts/api-server/scripts/projects-live-harness.mjs
 *
 * Exits 2 when it cannot run, never 0. A harness that exits 0 on "nothing was
 * checked" is indistinguishable from a pass.
 *
 * IT IS A DIAGNOSTIC HARNESS, NOT A GATE, and the difference is not pedantry.
 * Measured over ten consecutive runs on an otherwise idle machine: seven clean,
 * three with one to five failures, each time with "Received unexpected
 * commandComplete message from backend" in the output. That is PGlite's socket
 * server losing protocol sync under this workload, not the routes. Capping the
 * pool at one connection (`DATABASE_POOL_MAX`, which `lib/db/src/index.ts`
 * documents for the same server) and taking a fresh port per run both reduced
 * it and neither removed it.
 *
 * So: a FAILURE HERE MEANS LOOK, NOT REVERT. Run it again. If the same
 * assertion fails twice, it is real; if different ones fail each time and the
 * protocol error is present, it is the instrument.
 *
 * What that means for regressions is the important part, and it is why this
 * being flaky is acceptable. Every bug it found now has a DETERMINISTIC guard
 * in `pnpm test`: `projects-count-sql.test.ts` renders the statements and fails
 * on an unqualified correlation, and `projects.test.ts` carries fixtures for
 * both the 23001 code and the wrapped-in-`cause` shape, each mutation-tested.
 * This harness earns its place by finding what those could not have been
 * written without, not by standing between a change and `main`.
 */
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
/**
 * A port the OS just told us is free, not a fixed number.
 *
 * A hard-coded default collides with a previous run whose PGlite child has not
 * finished dying yet, and the symptom is not "port in use": the new run
 * connects to the OLD database, finds another test's rows, and fails two or
 * three assertions that look like real bugs. Measured while writing this.
 * PROJECTS_GATE_PORT still overrides, for pointing something else at it.
 */
async function freePort() {
  // `listen` is asynchronous, so `address()` is null until it fires. Reading it
  // straight after the call throws on `.port` of null.
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const PORT = Number(process.env.PROJECTS_GATE_PORT ?? 0) || (await freePort());
const DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;

/**
 * Thrown rather than exiting, so the `finally` below still runs.
 *
 * `process.exit` from inside the try skips cleanup entirely: the PGlite child
 * is orphaned holding its port, and the temporary data directory is left on
 * disk. The next run then fails to bind and reads as a broken gate.
 */
class GateUnavailable extends Error {}

function die(message) {
  throw new GateUnavailable(message);
}

function resolveModule(envVar, pkg) {
  const fromEnv = process.env[envVar];
  if (!fromEnv) {
    die(
      `${envVar} is not set, so nothing was checked. Install ${pkg} somewhere outside this repo and point ${envVar} at its dist/index.js.`,
    );
  }
  if (!fs.existsSync(fromEnv))
    die(`${envVar} points at a file that is not there: ${fromEnv}`);
  return fromEnv;
}

async function waitForPort() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const open = await new Promise((resolve) => {
      const socket = net.connect(PORT, "127.0.0.1");
      socket.once("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  die("the database never accepted a connection");
}

// Resolved BEFORE anything is spawned or created, so a missing path has
// nothing to clean up. These are the only `die` calls outside the try/finally
// below, which is why they carry their own handler.
let pglite;
let pgliteSocket;
try {
  pglite = resolveModule("PGLITE_PATH", "@electric-sql/pglite");
  pgliteSocket = resolveModule(
    "PGLITE_SOCKET_PATH",
    "@electric-sql/pglite-socket",
  );
} catch (err) {
  console.error(`projects-live-harness: ${err.message}`);
  process.exit(2);
}

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "projects-live-harness-"),
);

const child = spawn(
  process.execPath,
  [
    "--input-type=module",
    "--eval",
    `
      import { PGlite } from ${JSON.stringify(pglite)};
      import { PGLiteSocketServer } from ${JSON.stringify(pgliteSocket)};
      const db = await PGlite.create({ dataDir: ${JSON.stringify(dataDir)} });
      const server = new PGLiteSocketServer({ db, port: ${PORT}, host: "127.0.0.1" });
      await server.start();
      const stop = async () => { await server.stop(); await db.close(); process.exit(0); };
      process.on("SIGTERM", stop);
    `,
  ],
  { stdio: ["ignore", "ignore", "inherit"] },
);

let exitCode = 0;
try {
  await waitForPort();
  await execFileAsync("pnpm", ["--filter", "@workspace/db", "run", "migrate"], {
    cwd: REPO_ROOT,
    // The migrate command refuses to run unbounded: it asks the server what
    // `lock_timeout` it applied and fails when the answer is wrong. This server
    // is PGlite, which ACCEPTS the startup parameter and then reports it back
    // as `0`, so that refusal fires here on correct code. The opt-out is loud:
    // the command still reads the setting and still says it is proceeding
    // without the bound. Nothing sets this on a deployed environment.
    env: {
      ...process.env,
      DATABASE_URL,
      MIGRATE_LOCK_TIMEOUT_PREFLIGHT: "off",
    },
  });
  await execFileAsync(
    "pnpm",
    [
      "--filter",
      "@workspace/api-server",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.live.config.ts",
    ],
    {
      cwd: REPO_ROOT,
      // DATABASE_POOL_MAX=1 because PGlite's socket server accepts exactly one
      // connection; see the note in vitest.live.config.ts.
      env: { ...process.env, DATABASE_URL, DATABASE_POOL_MAX: "1" },
      stdio: "inherit",
    },
  ).catch((err) => {
    process.stdout.write(err.stdout ?? "");
    process.stderr.write(err.stderr ?? "");
    exitCode = 1;
  });
} catch (err) {
  if (err instanceof GateUnavailable) {
    console.error(`projects-live-harness: ${err.message}`);
  } else {
    console.error(err.stdout ?? "", err.stderr ?? err.message);
  }
  exitCode = 2;
} finally {
  child.kill("SIGTERM");
  fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exit(exitCode);
