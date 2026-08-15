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
 *     node artifacts/api-server/scripts/projects-live-gate.mjs
 *
 * Exits 2 when it cannot run, never 0. A gate that exits 0 on "nothing was
 * checked" is indistinguishable from a pass.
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
const PORT = Number(process.env.PROJECTS_GATE_PORT ?? 54329);
const DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;

function die(message) {
  console.error(`projects-live-gate: ${message}`);
  process.exit(2);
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

const pglite = resolveModule("PGLITE_PATH", "@electric-sql/pglite");
const pgliteSocket = resolveModule(
  "PGLITE_SOCKET_PATH",
  "@electric-sql/pglite-socket",
);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "projects-live-gate-"));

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
    env: { ...process.env, DATABASE_URL },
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
    { cwd: REPO_ROOT, env: { ...process.env, DATABASE_URL }, stdio: "inherit" },
  ).catch((err) => {
    process.stdout.write(err.stdout ?? "");
    process.stderr.write(err.stderr ?? "");
    exitCode = 1;
  });
} catch (err) {
  console.error(err.stdout ?? "", err.stderr ?? err.message);
  exitCode = 2;
} finally {
  child.kill("SIGTERM");
  fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exit(exitCode);
