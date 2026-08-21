#!/usr/bin/env node
/**
 * Refuses to deploy a commit that is no longer the tip of the branch this run
 * is for.
 *
 * Run by the `deploy` job in `.github/workflows/deploy.yml`, in the step
 * immediately before the first call that changes the hosting service. That
 * position is the whole point: install, typecheck, test and build take several
 * minutes, so a check at the top of the job would be green and then deploy a
 * commit that stopped being current while it ran. The window that remains,
 * between this answer and the deploy call a step later, is seconds and cannot
 * be closed from inside a workflow.
 *
 * The defect it exists for: the deploy pins the host to `GITHUB_SHA`, which is
 * fixed when the RUN is created rather than when it executes. Pressing "Re-run
 * jobs" on a run from earlier in the week therefore ships that week's commit,
 * rolling production back and re-running that commit's migration on the way.
 *
 * WHAT IT CANNOT DO, stated here because the obvious reading is wrong: a re-run
 * executes the workflow file as it was AT THAT RUN'S COMMIT. So this protects
 * runs created from its own merge onward, and no run that already existed. Those
 * stay re-runnable for 30 days and then stop being a hazard on their own.
 *
 * IT READS THE TIP ONLY WHEN THE RUN COULD BE PINNED TO A STALE COMMIT, which
 * is a re-run or a manual dispatch. A first attempt of a push cannot be: its
 * `GITHUB_SHA` was the tip when the run was created. Checking it there is not
 * merely wasted, it is WRONG, and the case is routine rather than exotic. The
 * workflow ignores pushes that touch only markdown, `docs/`, `plans/`,
 * `.github/`, `render.yaml` and the formatter config, so such a push creates no
 * run at all. A docs commit landing while a code deploy is building would move
 * the tip, refuse the only run in flight, and ship nothing, ever. Regenerating
 * the changelog is exactly that shape and `deploy.yml` calls it routine.
 *
 * Everything comes from the environment, so the whole thing is testable against
 * a loopback server with no network:
 *
 *   GITHUB_API_URL         api base. REQUIRED, and deliberately has NO default:
 *                          a default host in a process holding a token is how a
 *                          test suite reads the real repository.
 *   GITHUB_REPOSITORY      "owner/name"
 *   GITHUB_REF             "refs/heads/<branch>"
 *   GITHUB_SHA             the commit the host would be pinned to
 *   GITHUB_TOKEN           the workflow token. `contents: read` is enough to
 *                          read a branch, which is what the deploy job already
 *                          declares, so this gains no permission.
 *   GITHUB_EVENT_NAME      what created the run
 *   GITHUB_RUN_ATTEMPT     which attempt this is
 *   DEPLOY_GUARD_ATTEMPTS      optional, tests only
 *   DEPLOY_GUARD_DELAY_MS      optional, tests only
 *   DEPLOY_GUARD_TIMEOUT_MS    optional, tests only
 *
 * Exit codes, and the difference between them carries the argument:
 *   0  the commit is current, or it cannot be stale. Deploy.
 *   1  REFUSED. The commit is not the tip. Nothing was deployed.
 *   2  nothing could be decided. Also blocks, because the two errors are not
 *      symmetric: a blocked deploy leaves production on known good code, while
 *      a stale one rolls production back AND re-runs an older migration, and
 *      Render's rollback does not revert a schema.
 *
 * EVERY path prints a line starting with this command's own name. A command that
 * exits 0 silently is indistinguishable from one whose entry point condition was
 * false and never ran, which is a defect this repository has already paid for
 * more than once.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "deploy-commit-guard";
const UA = "tme-deploy-commit-guard";
const SHA = /^[0-9a-f]{40}$/i;

/**
 * A failure with an exit code and with WHY it could not decide.
 *
 * The split is load-bearing rather than tidy. A missing token, a repository
 * rename or a 404 fails on every single run, so treating it as the same thing as
 * a transient blip turns this guard into a permanent outage: every deploy
 * blocked, with a message that reads as though somebody's commit were stale. The
 * two get different sentences so the person reading a red run is pointed at the
 * right thing.
 */
class Fatal extends Error {
  constructor(message, code, kind = "undecidable") {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

const positive = (raw, fallback) => {
  const value = Number(raw ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * Like `positive`, but zero is a real answer.
 *
 * Only the delay uses this, and it has to: the tests inject a delay of zero so
 * they do not sleep, and `positive` sent that back to the 3 second default.
 * Three attempts then spent six seconds waiting, which is over the vitest
 * budget this package deliberately leaves at its 5 second default, so the retry
 * tests failed as timeouts and read as a broken retry loop.
 */
const nonNegative = (raw, fallback) => {
  const value = Number(raw ?? fallback);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/** Everything this needs, or a clear reason it cannot start. */
export function readEnv(env) {
  const missing = [];
  const get = (name) => {
    const value = (env[name] ?? "").trim();
    if (value === "") missing.push(name);
    return value;
  };
  // NO DEFAULT for the api base, unlike `release-tag.mjs`, which falls back to
  // the public host. That fallback is safe there because that script only ever
  // runs on a runner. This one is spawned by a test suite on a developer
  // machine where `gh` is authenticated, and a default host would let a
  // misconfigured fixture read the client's private repository for real.
  const apiUrl = get("GITHUB_API_URL");
  const repository = get("GITHUB_REPOSITORY");
  const ref = get("GITHUB_REF");
  const sha = get("GITHUB_SHA");
  const token = get("GITHUB_TOKEN");
  const eventName = get("GITHUB_EVENT_NAME");
  const attemptRaw = get("GITHUB_RUN_ATTEMPT");
  if (missing.length > 0) {
    throw new Fatal(
      `nothing to decide with: ${missing.join(", ")} not set`,
      2,
      "config",
    );
  }
  if (!SHA.test(sha)) {
    // Exit 2 rather than sliding into "the tip is something else". A short or
    // non-hex value would differ from every valid 40 character tip and the run
    // would report a stale commit, which is a plausible sounding lie.
    throw new Fatal(`nothing to decide with: GITHUB_SHA is not a commit`, 2);
  }
  const branch = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : "";
  if (branch === "") {
    // The job's own condition means only `refs/heads/main` reaches this in
    // production, so this is unreachable there. It is kept for a direct
    // invocation and is NOT presented as a second line of defence, because a
    // check that cannot fire is not one.
    throw new Fatal(
      `nothing to decide with: GITHUB_REF is not a branch (${ref})`,
      2,
    );
  }
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash === repository.length - 1) {
    throw new Fatal(
      `nothing to decide with: GITHUB_REPOSITORY is not owner/name`,
      2,
      "config",
    );
  }
  const attempt = Number(attemptRaw);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Fatal(
      `nothing to decide with: GITHUB_RUN_ATTEMPT is not a positive integer`,
      2,
    );
  }
  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    owner: repository.slice(0, slash),
    repo: repository.slice(slash + 1),
    branch,
    sha,
    token,
    eventName,
    attempt,
    attempts: positive(env["DEPLOY_GUARD_ATTEMPTS"], 3),
    delayMs: nonNegative(env["DEPLOY_GUARD_DELAY_MS"], 3000),
    timeoutMs: positive(env["DEPLOY_GUARD_TIMEOUT_MS"], 10000),
  };
}

/**
 * Whether this run could have been pinned to a commit that is no longer
 * current.
 *
 * A first attempt of a push could not: its commit was the tip when the run was
 * created. Anything else was created for a commit somebody or something else
 * chose, which is a re-run (any attempt above the first) or a manual dispatch.
 */
export function couldBeStale({ eventName, attempt }) {
  return eventName !== "push" || attempt > 1;
}

/** Case-insensitive, because the two sides come from different places. */
export function sameCommit(a, b) {
  return SHA.test(a) && SHA.test(b) && a.toLowerCase() === b.toLowerCase();
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True when the response deserves another attempt rather than a verdict.
 *
 * A 403 is both a rate limit and a permission failure, and they need opposite
 * treatment: one clears on its own, the other never does. The headers are what
 * separate them.
 */
function isTransient(status, headers) {
  if (status === 429 || status >= 500) return true;
  if (status !== 403) return false;
  return (
    headers.get("retry-after") !== null ||
    headers.get("x-ratelimit-remaining") === "0"
  );
}

/**
 * Reads the branch tip, or throws a Fatal saying why it could not.
 *
 * `/branches/{branch}` rather than a refs endpoint: it answers with one object
 * or a 404. An array is still refused below, cheaply, because an unexpected
 * array is exactly the shape a guard silently takes element zero out of.
 */
async function readTip(cfg, log, sleep) {
  const url = `${cfg.apiUrl}/repos/${cfg.owner}/${cfg.repo}/branches/${encodeURIComponent(cfg.branch)}`;
  let last = "no attempt was made";
  for (let attempt = 1; attempt <= cfg.attempts; attempt += 1) {
    let status = 0;
    let headers = new Headers();
    let body = "";
    try {
      // A DEADLINE ON EVERY REQUEST, and the body read is inside the same try.
      // `fetch` has no default timeout, and this step holds the concurrency
      // group: an unbounded read would block every deploy for the job's full
      // hour, which is worse than the bug being fixed. The signal aborts the
      // body stream too, so a server that answers headers and then stalls is
      // covered by the same deadline only if the read happens here.
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": UA,
        },
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      status = response.status;
      headers = response.headers;
      body = await response.text();
    } catch (err) {
      last = `request failed: ${err instanceof Error ? err.message : String(err)}`;
      if (attempt < cfg.attempts) {
        log(`${NAME}: ${last}, attempt ${attempt} of ${cfg.attempts}`);
        await sleep(cfg.delayMs);
        continue;
      }
      throw new Fatal(`could not read the tip of ${cfg.branch}: ${last}`, 2);
    }

    if (status === 200) {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new Fatal(
          `could not read the tip of ${cfg.branch}: the response was not JSON`,
          2,
        );
      }
      if (Array.isArray(parsed)) {
        throw new Fatal(
          `could not read the tip of ${cfg.branch}: the response was a list, not one branch`,
          2,
        );
      }
      const tip = parsed?.commit?.sha;
      if (typeof tip !== "string" || !SHA.test(tip)) {
        throw new Fatal(
          `could not read the tip of ${cfg.branch}: no commit sha in the response`,
          2,
        );
      }
      return tip;
    }

    if (isTransient(status, headers)) {
      last = `HTTP ${status}`;
      if (attempt < cfg.attempts) {
        log(`${NAME}: ${last}, attempt ${attempt} of ${cfg.attempts}`);
        await sleep(cfg.delayMs);
        continue;
      }
      throw new Fatal(`could not read the tip of ${cfg.branch}: ${last}`, 2);
    }

    // 401, 404, a 403 that is not a rate limit: this fails identically on every
    // run, so it is named as a misconfigured guard rather than as a blip. On a
    // private repository a bad or absent token answers 404, which is why the
    // message says both possibilities instead of guessing.
    throw new Fatal(
      `this guard is misconfigured, not your commit: HTTP ${status} reading ` +
        `${cfg.owner}/${cfg.repo} branch ${cfg.branch}. Check the token passed ` +
        `to this step and that the branch exists.`,
      2,
      "config",
    );
  }
  throw new Fatal(`could not read the tip of ${cfg.branch}: ${last}`, 2);
}

export async function run(env, log, errorLog, sleep = realSleep) {
  let cfg;
  try {
    cfg = readEnv(env);
  } catch (err) {
    if (err instanceof Fatal) {
      errorLog(`${NAME}: ${err.message}`);
      return err.code;
    }
    throw err;
  }

  if (!couldBeStale(cfg)) {
    log(
      `${NAME}: ${cfg.eventName} attempt ${cfg.attempt} is pinned to ` +
        `${cfg.sha}, which was the tip of ${cfg.branch} when this run was ` +
        `created. Not reading the tip. Deploying.`,
    );
    return 0;
  }

  let tip;
  try {
    tip = await readTip(cfg, log, sleep);
  } catch (err) {
    if (err instanceof Fatal) {
      errorLog(`${NAME}: ${err.message}`);
      errorLog(
        `${NAME}: nothing was deployed. This blocks rather than guesses, ` +
          `because deploying a superseded commit rolls production back and ` +
          `re-runs its migration.`,
      );
      return err.code;
    }
    throw err;
  }

  if (sameCommit(cfg.sha, tip)) {
    log(
      `${NAME}: ${cfg.sha} is the tip of ${cfg.branch}. ` +
        `${cfg.eventName} attempt ${cfg.attempt}. Deploying.`,
    );
    return 0;
  }

  errorLog(
    `${NAME}: REFUSED. This run is for ${cfg.sha}, and the tip of ` +
      `${cfg.branch} is now ${tip}. Nothing was deployed.`,
  );
  errorLog(
    `${NAME}: deploying it would pin the host to the older commit and ` +
      `re-run that commit's migration. To deploy what is on ${cfg.branch} ` +
      `now, run this workflow from the Actions tab on ${cfg.branch}, which ` +
      `creates a run for the current tip.`,
  );
  return 1;
}

/**
 * Whether this module is what node was asked to run.
 *
 * Hand-written here rather than imported from `scripts/src/is-main-module.ts`,
 * the same way `release-tag.mjs` does, because this runs under bare `node` with
 * no build step and no dependency install. Node RESOLVES SYMLINKS for the entry
 * module's url and leaves the argument as typed, so comparing them unresolved
 * is false whenever any path component is a link, and the command then prints
 * nothing and exits 0.
 */
function isMainModule(moduleUrl, argv) {
  const entry = argv[1];
  if (!entry) return false;
  let self;
  try {
    self = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  const resolved = path.resolve(entry);
  try {
    return realpathSync(self) === realpathSync(resolved);
  } catch {
    return self === resolved;
  }
}

if (isMainModule(import.meta.url, process.argv)) {
  try {
    process.exitCode = await run(
      process.env,
      (line) => console.log(line),
      (line) => console.error(line),
    );
  } catch (err) {
    console.error(`${NAME}: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 2;
  }
}
