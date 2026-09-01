#!/usr/bin/env node
/**
 * Run the whole product on a laptop, with the REAL database driver on the path.
 *
 * WHY THIS EXISTS, with the incident that argues for it.
 *
 * There is no staging environment on this project. Verification happens against
 * production and the test artifact is removed afterwards. That is a deliberate
 * call, and it leaves one gap that does not need a deployed environment to
 * close.
 *
 * On 2026-08-12 the Dropbox sweeper crashed on every tick for a day and
 * delivered nothing. `db.execute()` returns dates as strings and the code cast
 * them to `Date`. Type checking passed, all 1502 tests passed, and the database
 * gate passed, because that gate talks to PGlite through PGlite's OWN client
 * and never through the `pg` driver the application actually uses. The failure
 * lived in a layer nothing local touched.
 *
 * So this is not "a dev server". The load-bearing property is that Postgres is
 * served over the WIRE PROTOCOL, which puts `pg` under drizzle on the path
 * exactly as production does. A raw-SQL type mistake fails here.
 *
 * WHAT IT DELIBERATELY DOES NOT COVER: deploy ordering, the container image and
 * its apt-built ffmpeg, memory limits, and the two third-party APIs. Those are
 * only real in production, which is where this project verifies them.
 *
 * PGlite is NOT a repository dependency, on purpose: `pnpm add` rewrites
 * `pnpm-workspace.yaml` wholesale, stripping the comments that document
 * `minimumReleaseAge`. Install it somewhere else and point at it, the same
 * convention `dropbox-sync-sql-gate.mjs` already uses:
 *
 *   PGLITE_PATH=/path/to/node_modules/@electric-sql/pglite/dist/index.js \
 *   PGLITE_SOCKET_PATH=/path/to/node_modules/@electric-sql/pglite-socket/dist/index.js \
 *     node scripts/local-stack.mjs
 *
 * Exits 2 when it cannot run, never 0. A harness that exits 0 on "nothing was
 * checked" is indistinguishable from a pass, which is the defect the mobile
 * gate carries and this deliberately does not copy.
 */
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const children = [];
let shuttingDown = false;

/**
 * A port, rejected at the point it is read rather than downstream.
 *
 * `Number("nope")` is NaN, and NaN travels a long way before it complains:
 * into the connection URL as a literal "NaN", where drizzle fails with an
 * opaque driver error, and into `net.connect`, which then never succeeds. A
 * script whose stated contract is "exit 2 when it cannot run" should not
 * degrade into an unrelated error several steps later.
 *
 * ORDER MATTERS HERE and the first version got it wrong. This runs at module
 * load, so everything `die` touches must already be initialised. Function
 * declarations hoist, so reaching `die` from here is fine, but `shuttingDown`
 * is a `let` and was still in its temporal dead zone: a bad port produced a
 * ReferenceError and exit 1 instead of the message and exit 2 it had just
 * printed. The mutable state is declared above for that reason.
 */
function port(envName, fallback) {
  const raw = process.env[envName];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    die(
      `${envName} must be a port between 1 and 65535, not ${JSON.stringify(raw)}.`,
    );
  }
  return parsed;
}

const DB_PORT = port("LOCAL_STACK_DB_PORT", 55432);
const API_PORT = port("LOCAL_STACK_API_PORT", 5001);
const WEB_PORT = port("LOCAL_STACK_WEB_PORT", 5173);
const DATA_DIR =
  process.env.LOCAL_STACK_DATA_DIR ?? path.join(REPO_ROOT, ".local-stack");
const DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;

/**
 * Every environment variable that can point this process at the client's
 * Dropbox. Stripped from the API's environment, and the strip is then ASSERTED
 * against the server's own startup log.
 *
 * This is the one safety property of the whole script. The sweeper makes any
 * new report eligible five minutes after its last edit, sooner if it is still
 * being edited, and pushes the PDF into
 * Texas Metal's live folder, and `dropbox-client.ts` has NO delete call, so a
 * test report delivered by accident sits in the general contractor's folder for
 * ever. There is no undo to fall back on.
 *
 * Asserting rather than trusting, because "we removed the variables" is a claim
 * about this file and "the server said delivery is off" is a fact about the
 * process that is actually running. This project's recurring defect is a guard
 * that was never checked.
 */
const DROPBOX_VARS = [
  "DROPBOX_APP_KEY",
  "DROPBOX_APP_SECRET",
  "DROPBOX_REFRESH_TOKEN",
  "DROPBOX_ROOT_FOLDER",
  "DROPBOX_SYNC_EPOCH",
];

/**
 * Stop, with the exit code the caller will actually see.
 *
 * `die` exits SYNCHRONOUSLY rather than scheduling it. The first version killed
 * the children and then called `process.exit` from an unref'd timer, which has
 * two failure modes and both return the wrong code: if no child is left holding
 * the event loop open Node exits naturally, with 0, before the timer fires; and
 * `die` returned, so the caller carried on as though nothing had happened.
 *
 * The code matters here rather than being tidiness. This file documents that it
 * exits 2 when it cannot run, following the Dropbox SQL gate and deliberately
 * not the mobile gate, which exits 0 on a skip and so cannot be told apart from
 * a pass in a pipeline.
 *
 * The signal path still gets its grace period, because there a clean PGlite
 * shutdown is worth more than promptness, and `process.exitCode` is set first
 * so a natural exit still reports correctly.
 */
function die(message) {
  console.error(`\nlocal-stack: ${message}`);
  shutdown(2);
  process.exit(2);
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exitCode = code;
  for (const child of children.reverse()) {
    if (!child.killed) child.kill("SIGTERM");
  }
}

function shutdownAndExit(code) {
  shutdown(code);
  setTimeout(() => process.exit(code), 400).unref();
}

process.on("SIGINT", () => shutdownAndExit(0));
process.on("SIGTERM", () => shutdownAndExit(0));

function track(child, label) {
  children.push(child);
  child.on("exit", (code) => {
    if (!shuttingDown && code !== 0) die(`${label} exited with code ${code}`);
  });
  return child;
}

async function waitForPort(port, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const open = await new Promise((resolve) => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (open) return;
    if (Date.now() > deadline) die(`${label} never came up on port ${port}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function resolveModule(envName, hint) {
  const value = process.env[envName];
  if (!value) {
    die(
      `${envName} is not set.\n` +
        `  This needs ${hint}, which is deliberately NOT a repository dependency:\n` +
        `  'pnpm add' rewrites pnpm-workspace.yaml wholesale and strips the comments\n` +
        `  that document minimumReleaseAge. Install it elsewhere and point at it.\n` +
        `  Do NOT run 'npm install' in this repo: the preinstall hook blocks npm.`,
    );
  }
  if (!fs.existsSync(value))
    die(`${envName} points at ${value}, which does not exist.`);
  return value;
}

// ---------------------------------------------------------------- database

async function startDatabase() {
  const pglite = resolveModule("PGLITE_PATH", "@electric-sql/pglite");
  const pgliteSocket = resolveModule(
    "PGLITE_SOCKET_PATH",
    "@electric-sql/pglite-socket",
  );
  const dataDir = path.join(DATA_DIR, "pgdata");
  fs.mkdirSync(dataDir, { recursive: true });

  // Run in a child rather than in-process: it owns a native backend, and a
  // crash here must not take the orchestrator's cleanup down with it.
  const source = `
    import { PGlite } from ${JSON.stringify(pglite)};
    import { PGLiteSocketServer } from ${JSON.stringify(pgliteSocket)};
    const db = await PGlite.create({ dataDir: ${JSON.stringify(dataDir)} });
    const server = new PGLiteSocketServer({ db, port: ${DB_PORT}, host: "127.0.0.1" });
    await server.start();
    console.log("ready");
    const stop = async () => { await server.stop(); await db.close(); process.exit(0); };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  `;
  track(
    spawn(process.execPath, ["--input-type=module", "--eval", source], {
      stdio: ["ignore", "inherit", "inherit"],
    }),
    "database",
  );
  await waitForPort(DB_PORT, "database");
  console.log(
    `local-stack: database on ${DB_PORT} (wire protocol, real pg driver)`,
  );
}

async function migrate() {
  console.log("local-stack: applying the committed migrations");
  await execFileAsync("pnpm", ["--filter", "@workspace/db", "run", "migrate"], {
    cwd: REPO_ROOT,
    // The migrate command refuses to run unbounded: it asks the server what
    // `lock_timeout` it applied and fails the deploy when the answer is wrong.
    // This server is PGlite over the wire protocol, and PGlite ACCEPTS a
    // startup parameter and then reports it back as `0`, so that refusal would
    // fire here on correct code and take the whole local stack with it. The
    // opt-out is loud: the command still reads the setting and still prints
    // that it is proceeding without the bound. Nothing sets this in production.
    env: {
      ...process.env,
      DATABASE_URL,
      MIGRATE_LOCK_TIMEOUT_PREFLIGHT: "off",
    },
  }).catch((err) =>
    die(`migrations failed:\n${err.stdout ?? ""}${err.stderr ?? err.message}`),
  );
}

// --------------------------------------------------------------------- api

async function startApi() {
  const bundle = path.join(REPO_ROOT, "artifacts/api-server/dist/index.mjs");
  if (!fs.existsSync(bundle)) {
    die(
      `${path.relative(REPO_ROOT, bundle)} is missing. Run: PORT=${API_PORT} BASE_PATH=/ pnpm run build`,
    );
  }

  const env = { ...process.env };
  for (const key of DROPBOX_VARS) delete env[key];

  const child = track(
    spawn(process.execPath, [bundle], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...env,
        PORT: String(API_PORT),
        DATABASE_URL,
        // One connection, because the socket server accepts one. Set here so
        // nothing has to be hand-edited and remembered; see lib/db/src/index.ts.
        DATABASE_POOL_MAX: "1",
        DATA_DIR: path.join(DATA_DIR, "uploads-root"),
        GEMINI_API_KEY: env.GEMINI_API_KEY ?? "local-stack-placeholder",
      },
    }),
    "api",
  );

  // The assertion. Read the server's own words rather than trusting the strip
  // above, and refuse to hand anyone a running stack until they arrive.
  let sawDropboxOff = false;
  const watch = (stream) => {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      process.stdout.write(chunk);
      if (chunk.includes("Dropbox delivery is off")) sawDropboxOff = true;
      if (chunk.includes("Dropbox delivery is ON")) {
        die(
          "the API started with Dropbox delivery ON.\n" +
            "  A local run must never be able to reach the client's folder: the sweeper\n" +
            "  delivers a few minutes after an edit and there is no delete call to undo it.",
        );
      }
    });
  };
  watch(child.stdout);
  watch(child.stderr);

  await waitForPort(API_PORT, "api");
  // The log line is emitted at boot, just after the port opens.
  for (let i = 0; i < 40 && !sawDropboxOff; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!sawDropboxOff) {
    die(
      "the API never said whether Dropbox delivery was on or off.\n" +
        "  Refusing to continue: silence here is not the same as 'off', and the\n" +
        "  failure it would hide is a test PDF in the client's folder with no undo.",
    );
  }
  console.log(
    `local-stack: api on ${API_PORT}, Dropbox delivery confirmed OFF`,
  );
}

// --------------------------------------------------------------------- web

async function startWeb() {
  const vite = path.join(
    REPO_ROOT,
    "artifacts/site-readiness/node_modules/.bin/vite",
  );
  if (!fs.existsSync(vite)) die("vite is missing. Run: pnpm install");
  track(
    spawn(vite, ["--port", String(WEB_PORT), "--strictPort"], {
      cwd: path.join(REPO_ROOT, "artifacts/site-readiness"),
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        PORT: String(WEB_PORT),
        BASE_PATH: "/",
        API_PROXY_TARGET: `http://127.0.0.1:${API_PORT}`,
      },
    }),
    "web",
  );
  await waitForPort(WEB_PORT, "web");
  console.log(`local-stack: web on ${WEB_PORT}`);
}

// -------------------------------------------------------------------- main

await startDatabase();
await migrate();
await startApi();
await startWeb();

console.log(
  [
    "",
    "  local-stack is up.",
    `    app       http://127.0.0.1:${WEB_PORT}`,
    `    api       http://127.0.0.1:${API_PORT}/api/healthz`,
    `    database  ${DATABASE_URL}`,
    "",
    "  Seed a demo report:  node scripts/local-stack-seed.mjs",
    "  Stop:                Ctrl-C  (state lives in " +
      path.relative(REPO_ROOT, DATA_DIR) +
      ")",
    "",
  ].join("\n"),
);

await once(process, "SIGINT").catch(() => {});
