#!/usr/bin/env node
/**
 * Put one signed-in-able user and one readable report into the local stack.
 *
 * Run it after `scripts/local-stack.mjs` is up. It exists so the read paths
 * (dashboard, report detail, screenshot serving, PDF render, status filter)
 * have something real to render, which is most of what local verification can
 * actually check.
 *
 * THE FIXTURE MUST LIE THE SAME WAY THE APPLICATION DOES, and getting that
 * wrong wastes an afternoon looking like a product bug. `screenshot_path` is
 * stored as an ABSOLUTE path: `resolveOwnedScreenshotPath` returns the stored
 * value and the route serves it straight from disk, and `report-pipeline.ts`
 * writes `path.join(reportScreenshotsDir, name)`. A relative path seeded here
 * makes every screenshot 404 with a perfectly healthy application, which is
 * exactly what happened the first time this was done by hand.
 *
 * Screenshots are generated with the bundled ffmpeg rather than copied from
 * somewhere, so the seed is self-contained and carries no client media. Real
 * job-site footage is client data and does not belong in a fixture.
 *
 * Exits 2 on any failure, never 0.
 *
 * `--dry-run` resolves the target, applies the loopback guard, prints the
 * database this run WOULD write to, and exits 0 without opening a connection.
 * It is not pure: resolving the target hands the string to `pg`, which reads
 * `sslcert`/`sslkey`/`sslrootcert` from disk while parsing it. No connection is
 * made and nothing is written, but a dry run can still touch those files, and
 * an unreadable one exits 2 rather than escaping as a stack trace.
 * It exists because the alternative way to ask "which database is this pointed
 * at" is to run the thing and read what happened, and by then it has written.
 * It is also what lets the guard be tested: a test that inferred the refusal
 * from a failed connection passed only while nothing was listening on the
 * stack's port, and on a machine where the stack WAS running it inserted a
 * fixture project, report and five screenshots into the developer's database
 * on every run of the suite.
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * Parsed here, at the top, because of ORDER rather than of hoisting.
 *
 * An unrecognised argument has to be refused before the target line is printed
 * and before any connection settings are read, so a typo like `--dry-runn`
 * cannot fall through and seed for real. `die` is a function declaration and so
 * is hoisted; a `const` would not be, which is the trap that once made a
 * validation print the right message and then die of a ReferenceError with exit
 * 1. Nothing here reads a `const` declared below, and it should stay that way.
 */
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.includes("--dry-run");
{
  const unknown = ARGS.filter((a) => a !== "--dry-run");
  if (unknown.length) {
    die(`unrecognised argument ${JSON.stringify(unknown[0])}. Only --dry-run.`);
  }
}
/**
 * pnpm's node_modules is strict, so a module resolves only from the package
 * that declares it. Resolving everything from one place fails at run time with
 * MODULE_NOT_FOUND and looks like a missing install rather than a wrong base.
 *
 * `pg` is declared by @workspace/db, `bcryptjs` and `ffmpeg-static` by the API.
 * It is `bcryptjs`, not `bcrypt`: `auth.ts` imports the pure-JS one, and a
 * fixture hashing with a different implementation would seed a password the
 * application cannot verify.
 */
const requireFromDb = createRequire(
  path.join(REPO_ROOT, "lib/db/package.json"),
);
const requireFromApi = createRequire(
  path.join(REPO_ROOT, "artifacts/api-server/package.json"),
);

/**
 * Validated where it is read. `Number("nope")` is NaN, which builds the URL
 * `postgres://postgres:postgres@127.0.0.1:NaN/postgres`; `new URL` then rejects
 * that and the script blames LOCAL_STACK_DATABASE_URL, a variable the caller
 * may never have set. An error naming the wrong knob is worse than no error.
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
const DATA_DIR =
  process.env.LOCAL_STACK_DATA_DIR ?? path.join(REPO_ROOT, ".local-stack");
/**
 * The local stack's database, and NEVER whatever `DATABASE_URL` happens to hold.
 *
 * This deliberately ignores `DATABASE_URL`. An earlier version preferred it,
 * which is a loaded gun: `scripts/_load-env.sh` puts the repository `.env` into
 * the environment for the dev scripts, and anyone who had just pointed that at
 * a deployed database would have had this insert a fixture user and a fake
 * report straight into it. The whole point of this harness is to keep test data
 * away from real systems, so it cannot be the thing that writes test data into
 * one.
 *
 * `LOCAL_STACK_DATABASE_URL` is the override, and it is checked rather than
 * trusted: the host has to be loopback. A named override that still refuses a
 * remote host is the difference between a knob and a hazard.
 */
const DATABASE_URL =
  process.env.LOCAL_STACK_DATABASE_URL ??
  `postgres://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;

const { Client } = requireFromDb("pg");

/**
 * ASK `pg` WHERE IT IS GOING. Do not re-derive it from the URL.
 *
 * A cross-model review of the first version of this file caught the hole, and
 * it was then confirmed against the real driver. `pg` honours a `host` QUERY
 * PARAMETER, and that parameter beats the host in the authority section:
 *
 *   postgres://u:pw@localhost/db?host=db.example.com
 *     new URL(...).hostname  ->  "localhost"      (passes a loopback check)
 *     pg connects to         ->  "db.example.com" (a real remote database)
 *
 * So a guard reading `new URL().hostname` waves that through, and the line
 * printed below would have reported a reassuring `localhost` over a run that
 * was seeding someone else's server. The guard predates this change; printing
 * a confident target on top of it is what made fixing it not optional.
 *
 * The answer is not to parse `?host=` here. Re-implementing the driver's own
 * resolution is how the copy drifts from the thing it is standing in for.
 * `connectionParameters` is what `pg` will use, asked of `pg`.
 *
 * A unix socket path arrives here as the host and is refused, because it is not
 * in the loopback set. Nothing in this repo connects that way, and a refusal
 * that names what it saw is the safe direction to be wrong in.
 */
/**
 * WHAT THIS GUARD ENFORCES, stated exactly, because an over-promise here is
 * worse than a narrow guarantee: the host `pg` resolves must be loopback.
 *
 * It does NOT pin the port or the database name, so an explicitly overridden
 * `LOCAL_STACK_DATABASE_URL` may still name another loopback service, and it
 * structurally cannot see a forwarded port (`ssh -L 55432:prod-db:5432` reads
 * as 127.0.0.1 and is the most reassuring string this could print). Both are
 * accepted: the override exists so a developer can point somewhere else on
 * their own machine on purpose.
 */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * ONE client, built once, used for the guard, the printed target AND the real
 * connection. Two clients built from the same string is how the printed line
 * and the connection drift apart while a test watches the wrong one.
 *
 * EVERYTHING HERE IS INSIDE THE TRY, and that is not tidiness. `new Client()`
 * is not an inert constructor: `pg` reads `sslcert`/`sslkey`/`sslrootcert`
 * query parameters with `readFileSync` while parsing the string. Constructed
 * outside a guard, `?sslrootcert=/nope/missing.pem` escaped as an uncaught
 * ENOENT with a raw stack trace and exit 1, which breaks the header's promise
 * of exit 2 on any failure, and did a FILE READ during a `--dry-run` that
 * promises to open nothing.
 *
 * THE SCHEME IS CHECKED, and skipping it was a real hole rather than a
 * theoretical one. `new URL()` accepts an opaque scheme, so a string missing
 * its `postgres://` prefix parses:
 *
 *   dbuser:hunter2@prod.example.com:5432/tmeprod
 *     new URL(...)      ->  scheme "dbuser:", hostname ""
 *     pg resolves       ->  host "localhost"  (its own default)
 *
 * which sails through a loopback check, retargets the run at whatever is on
 * loopback:5432, and printed `target localhost:5432/unter2@prod.example.com...`
 * because the password had landed inside the database name. A guard that turns
 * a pasted remote credential into a reassuring `localhost` is worse than none.
 *
 * The raw value is NEVER echoed. The string that reaches the failure path is by
 * construction one a human pasted, which is exactly when it is a real deployed
 * credential rather than the `postgres:postgres` default.
 */
const { RESOLVED, client } = (() => {
  let parsed;
  try {
    parsed = new URL(DATABASE_URL);
  } catch {
    die(
      `LOCAL_STACK_DATABASE_URL is not a URL.\n` +
        `  The value is not repeated here: it may carry a password.`,
    );
  }
  // THE PREFIX AND THE HOST, not `parsed.protocol`. Checking the protocol
  // alone was a half-fix and a red team walked straight through it: ONE MISSING
  // SLASH keeps the protocol intact and moves the whole authority into the path.
  //
  //   postgres:/tme_user:hunter2@dpg-abc.oregon-postgres.render.com:5432/db
  //     parsed.protocol  ->  "postgres:"   (passes a protocol check)
  //     parsed.host      ->  ""
  //     pg resolves      ->  "localhost"   (its own default)
  //
  // which is the same reassuring-localhost failure as the no-scheme paste, one
  // slash away from a correct Render URL, and it printed the whole password.
  // Requiring a host also refuses `postgres:///db`, which silently resolved to
  // loopback on pg's default port rather than the stack's.
  //
  // Nothing from the value is echoed. In these failures the parts node hands
  // back are the pasted USERNAME and PASSWORD.
  if (!/^postgres(ql)?:\/\//i.test(DATABASE_URL) || parsed.host === "") {
    die(
      `LOCAL_STACK_DATABASE_URL must start with postgres:// or postgresql://\n` +
        `  and name a host. Without both, pg falls back to its own defaults, so\n` +
        `  this guard would approve a string that actually names a remote one.`,
    );
  }
  let built;
  try {
    built = new Client({
      connectionString: DATABASE_URL,
      // Bounds the connect itself. A host that DROPs rather than refuses would
      // otherwise never reject. Kept BELOW the per-process timeout the test
      // harness uses (4s), so this message is what a developer sees rather than
      // a SIGTERM with no explanation; loopback needs milliseconds, so the only
      // thing this shortens is the wait for bad news.
      connectionTimeoutMillis: 3_000,
    });
  } catch (err) {
    die(`could not read the connection settings: ${err.message}`);
  }
  return { RESOLVED: built.connectionParameters, client: built };
})();

if (!LOOPBACK.has(RESOLVED.host)) {
  die(
    `refusing to seed ${RESOLVED.host}, which is not loopback.\n` +
      `  This script writes a fixture user and a fake report. The only host it may\n` +
      `  ever touch is a loopback one.`,
  );
}

/**
 * The one description of the target, used by the line printed below AND by the
 * connection-failure message, so the two cannot drift apart.
 *
 * If they were written separately, a change to the resolution could move the
 * connection while the printed line kept saying the old thing, and the printed
 * line is exactly what a test would then be believing. Credentials are dropped:
 * the default URL carries `postgres:postgres`, and a value printed on every run
 * is a value that ends up in a terminal recording or a pasted log.
 */
function describeTarget() {
  return `${RESOLVED.host}:${RESOLVED.port}/${RESOLVED.database}`;
}

console.log(`local-stack-seed: target ${describeTarget()}`);
if (DRY_RUN) {
  console.log("local-stack-seed: dry run, nothing was written");
  process.exit(0);
}

const EMAIL = process.env.LOCAL_STACK_EMAIL ?? "qa@local.test";
const PASSWORD = process.env.LOCAL_STACK_PASSWORD ?? "local-stack-password";

function die(message) {
  console.error(`local-stack-seed: ${message}`);
  process.exit(2);
}

const bcrypt = requireFromApi("bcryptjs");
const ffmpeg = requireFromApi("ffmpeg-static");

const uploadsRoot = path.join(DATA_DIR, "uploads-root", "uploads");
const screenshotsDir = path.join(uploadsRoot, "screenshots");

const FINDINGS = [
  [
    "00:00:13",
    "Electrical Stub-Outs Need Adjustment",
    "Serving line area",
    "Electrical stub-outs need to be cut down to allow the counters to be installed.",
    "NOT READY",
    "Electrical",
  ],
  [
    "00:00:17",
    "Finished Floors Required for Counter Installation",
    "Serving line area",
    "Finished floors are needed before counters can be installed.",
    "NOT READY",
    "Flooring",
  ],
  [
    "00:00:24",
    "Hood Installation In Progress",
    "Back of house kitchen",
    "All three hoods are scheduled to be hung and leveled by the end of today.",
    "PARTIALLY READY",
    null,
  ],
  [
    "00:00:34",
    "Floor Grates Delivery Required",
    "Kitchen floor drains",
    "Floor grates need to be delivered so that the flooring trade can finish their floors.",
    "NOT READY",
    "Flooring",
  ],
  [
    "00:01:09",
    "Plumbing Rough-In Needs Attention",
    "Prep area plumbing",
    "The plumbing area needs to be addressed.",
    "NOT READY",
    "Plumbing",
  ],
];

// The same client the guard inspected and `describeTarget()` describes. Do not
// build a second one here: that is precisely how the printed target starts
// describing a connection this process is no longer making.
try {
  await client.connect();
} catch (err) {
  /**
   * FLATTENED, because `err.message` is the EMPTY STRING for the most common
   * failure on a dual-stack machine.
   *
   * Where `localhost` resolves to both ::1 and 127.0.0.1 (stock macOS and stock
   * Debian; not this WSL box and not GitHub's ubuntu runners), Node's Happy
   * Eyeballs rejects with an AggregateError whose own message is empty and
   * whose per-address reasons live only on `.errors`. Unflattened, a developer
   * whose stack is simply not running was told
   * "Is scripts/local-stack.mjs running? ()".
   */
  const reason =
    err.errors?.map((e) => e.message).join("; ") || err.message || String(err);
  die(
    `cannot reach the database at ${describeTarget()}\n  Is scripts/local-stack.mjs running? (${reason})`,
  );
}

try {
  const { rows: existing } = await client.query(
    "SELECT id FROM users WHERE email = $1",
    [EMAIL],
  );
  if (existing.length) {
    console.log(`local-stack-seed: ${EMAIL} already exists, leaving it alone`);
  }

  const userId = existing.length
    ? existing[0].id
    : (
        await client.query(
          "INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id",
          [EMAIL, "Local Stack", await bcrypt.hash(PASSWORD, 12)],
        )
      ).rows[0].id;

  const projectId = (
    await client.query("INSERT INTO projects (name) VALUES ($1) RETURNING id", [
      "Local stack demo site",
    ])
  ).rows[0].id;

  const reportId = (
    await client.query(
      `INSERT INTO reports (project_id, walkthrough_date, summary, overall_status, action_items_for_gc, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        projectId,
        "2026-07-17",
        "Seeded by scripts/local-stack-seed.mjs. Not a real inspection.",
        "NOT READY",
        JSON.stringify([
          "Cut down the electrical stub-outs.",
          "Deliver the floor grates.",
        ]),
        userId,
      ],
    )
  ).rows[0].id;

  const reportDir = path.join(screenshotsDir, `report_${reportId}`);
  fs.mkdirSync(reportDir, { recursive: true });

  let order = 0;
  for (const [ts, title, location, description, status, trade] of FINDINGS) {
    order += 1;
    const file = path.join(reportDir, `frame_${order}.jpg`);
    try {
      // A distinct, obviously-synthetic frame per finding, so a wrong image is
      // visible rather than plausible.
      execFileSync(
        ffmpeg,
        [
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `testsrc2=size=1080x1920:rate=1:duration=1,drawbox=t=fill:c=black@0.${order}`,
          "-frames:v",
          "1",
          "-q:v",
          "3",
          file,
          "-y",
        ],
        { timeout: 20_000 },
      );
    } catch (err) {
      die(
        `could not generate a fixture frame with the bundled ffmpeg: ${err.message}`,
      );
    }
    if (!fs.existsSync(file))
      die(`ffmpeg reported success but ${file} is missing`);

    await client.query(
      `INSERT INTO findings
         (report_id, finding_order, "timestamp", title, location, description, status, trade, screenshot_path, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ai')`,
      // ABSOLUTE, matching report-pipeline.ts. See the header.
      [reportId, order, ts, title, location, description, status, trade, file],
    );
  }

  console.log(
    [
      "",
      "  Seeded.",
      `    sign in   ${EMAIL} / ${PASSWORD}`,
      `    report    /reports/${reportId}  (${order} findings, ${order} screenshots)`,
      "",
    ].join("\n"),
  );
} catch (err) {
  die(err.stack ?? String(err));
} finally {
  await client.end();
}
