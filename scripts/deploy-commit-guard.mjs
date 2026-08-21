#!/usr/bin/env node
/**
 * Refuses to deploy a commit that is no longer reachable from the branch this
 * run is for.
 *
 * Run by the `deploy` job in `.github/workflows/deploy.yml`, in the step
 * immediately before the first call that changes the hosting service. That
 * position is the whole point: everything above it takes minutes, and a run can
 * also sit pending behind an earlier deploy for much longer, so a check at the
 * top of the job would be green and then deploy a commit that stopped being
 * current while it waited. The window that remains, between this answer and the
 * API deploy one step later, is seconds.
 *
 * The defect it exists for: the deploy pins the host to `GITHUB_SHA`, which is
 * fixed when the RUN is created rather than when it executes. Pressing "Re-run
 * jobs" on a run from earlier in the week therefore ships that week's commit,
 * rolling production back and re-running that commit's migration on the way.
 *
 * IT ASKS ABOUT REACHABILITY, NOT EQUALITY, and that is the correction that
 * made it right. Equality refuses two situations that need opposite answers:
 *
 *   the commit is BEHIND the branch      newer commits exist. Harmless for an
 *                                        ordinary merge, because either a later
 *                                        run ships them or they were changes
 *                                        this workflow ignores. A rollback for
 *                                        a re-run, because somebody is asking
 *                                        for the old commit specifically.
 *   the commit has DIVERGED              it is not on the branch at all. A
 *                                        force-push or a reset moved the branch
 *                                        out from under it. Nothing will ever
 *                                        deploy over it, and its migration is
 *                                        about to be applied. Always refuse.
 *
 * An earlier version skipped the check entirely for a first attempt of a push,
 * reasoning that its commit was the tip when the run was created. True, and
 * irrelevant: the guard runs when the STEP runs, which is the same reason the
 * step is positioned where it is. That version deployed a diverged commit
 * without looking. Refusing on inequality instead would have refused an
 * ordinary merge, because `paths-ignore` in the workflow means a
 * documentation-only merge creates no run of its own, so it moves the branch
 * while leaving the code deploy in flight as the only run there is.
 *
 * Everything comes from the environment, so the whole thing is testable against
 * a loopback server with no network:
 *
 *   GITHUB_API_URL      api base. REQUIRED, and deliberately has NO default:
 *                       a default host in a process holding a token is how a
 *                       test suite ends up reading the real repository.
 *   GITHUB_REPOSITORY   "owner/name"
 *   GITHUB_REF          "refs/heads/<branch>"
 *   GITHUB_SHA          the commit the host would be pinned to
 *   GITHUB_TOKEN        the workflow token. `contents: read` is enough to
 *                       compare two commits, which is what the deploy job
 *                       already declares, so this gains no permission.
 *   GITHUB_EVENT_NAME   what created the run
 *   GITHUB_RUN_ATTEMPT  which attempt this is
 *   DEPLOY_GUARD_TEST   set to 1 to allow the three tunables below. Without it
 *                       they are IGNORED, because they are also the shape of a
 *                       repository-level Actions variable, and one of those
 *                       could otherwise retune the guard in production.
 *   DEPLOY_GUARD_ATTEMPTS / _DELAY_MS / _TIMEOUT_MS   tests only
 *
 * Exit codes, and the difference between them carries the argument:
 *   0  deploy. The commit is the branch, or is behind it in a way that is not a
 *      rollback, or the answer was unreadable on a path where not looking is
 *      what happened before this guard existed anyway.
 *   1  REFUSED. Deploying would roll production back. Nothing was deployed.
 *   2  nothing could be decided, on a path where guessing is a rollback risk.
 *      Blocking is deliberate: a blocked deploy leaves production on known-good
 *      code, while a stale one rolls it back AND re-runs an older migration,
 *      and Render's rollback does not revert a schema.
 *
 * WHAT IT CANNOT DO, stated because the obvious reading is wrong: a re-run
 * executes the workflow file as it was AT THAT RUN'S COMMIT. So this protects
 * runs created from its own merge onward, and no run that already existed.
 * Those stop being re-runnable after 30 days.
 *
 * It also cannot bound a compromised workspace. It runs after `pnpm install`
 * has executed dependency lifecycle scripts in this same job, so anything that
 * install brought in could rewrite this file before it runs. Moving it earlier
 * would trade a real guarantee for that one, and is not the trade to make.
 *
 * Two things it trusts and does not verify: that the API is read-your-writes
 * consistent (a replica answering with the previous head would let a
 * superseded re-run through), and that Render honours the commit the deploy
 * script pins. The build stamp probe in the tag job is the only thing that ever
 * confirms the second, after the fact.
 *
 * EVERY path prints a line starting with this command's own name. A command
 * that exits 0 silently is indistinguishable from one whose entry point
 * condition was false and never ran, which is a defect this repository has
 * already paid for more than once.
 */

import { isMainModule } from "./is-main-module.mjs";

const NAME = "deploy-commit-guard";
const UA = "tme-deploy-commit-guard";
const SHA = /^[0-9a-f]{40}$/i;
/**
 * GitHub's own owner and repository name grammar, anchored.
 *
 * The second pattern is not redundant: dots are legal inside a repository name,
 * so the first one accepts `..`, which is a path segment rather than a name and
 * is exactly the value that would reshape the request. (review: testing)
 */
const NAME_PART = /^[A-Za-z0-9._-]+$/;
const ALL_DOTS = /^\.+$/;

/** Three attempts is enough to cross a blip and short enough to notice. */
const DEFAULT_ATTEMPTS = 3;
/**
 * The wait between attempts.
 *
 * Zero is a legal value and the tests inject it. An earlier version rejected
 * zero as "not positive" and silently substituted this default, so three
 * attempts spent six seconds sleeping, which is over the vitest budget the
 * `scripts` package deliberately leaves at its 5 second default. The retry
 * tests then failed as timeouts and read as a broken retry loop.
 */
const DEFAULT_DELAY_MS = 3000;
/**
 * The deadline on each request, covering the body read.
 *
 * `fetch` has no default timeout, and this step holds the `deploy-production`
 * concurrency group: an unbounded read would block every deploy for the job's
 * full hour, which is worse than the bug being fixed.
 */
const DEFAULT_TIMEOUT_MS = 10000;
/**
 * The most this will wait when the server asks for longer.
 *
 * GitHub's secondary rate limit sets `retry-after` in the tens of seconds and
 * asks callers to honour it; retrying inside that window can extend the block.
 * Capped so honouring it cannot become the thing that holds the group.
 */
const MAX_BACKOFF_MS = 30000;

/**
 * A failure with an exit code and with WHY it could not decide.
 *
 * All three kinds are READ, in `run` and in the advice each one prints. An
 * earlier version set this field and never read it, so the distinction it
 * claimed to make reached nobody: a misconfigured guard and a five second
 * outage produced the same two sentences.
 *
 *   config       fails on every run until somebody changes something. A missing
 *                token, a rename, a 404.
 *   transient    cleared on its own last time and will again. 5xx, a rate
 *                limit, a socket.
 *   undecidable  the answer arrived and made no sense.
 */
class Fatal extends Error {
  constructor(message, code, kind = "undecidable") {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

/** A number from the environment, or the default, never below `min`. */
const number = (raw, fallback, min) => {
  const value = Number(raw ?? fallback);
  return Number.isFinite(value) && value >= min ? value : fallback;
};

/** Everything this needs, or a clear reason it cannot start. */
export function readEnv(env) {
  const missing = [];
  const get = (name) => {
    const value = (env[name] ?? "").trim();
    if (value === "") missing.push(name);
    return value;
  };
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
    // Exit 2 rather than sliding into "that is not the branch". A short or
    // non-hex value would differ from every valid commit and the run would
    // report a stale commit, which is a plausible sounding lie.
    throw new Fatal(
      `nothing to decide with: GITHUB_SHA is not a commit`,
      2,
      "config",
    );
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
      "config",
    );
  }
  // ANCHORED, both halves. Splitting on the first slash accepted a name still
  // containing `/`, `..`, `?` or `#`, and `fetch` normalises dot segments, so a
  // repository of `o/n/../../x` reshaped a token-bearing request into a
  // different endpoint. Every reachable outcome of that landed on a refusal
  // rather than a false pass, but it should not rest on that. (review: security)
  const [owner, repo, ...rest] = repository.split("/");
  const named = (part) =>
    NAME_PART.test(part ?? "") && !ALL_DOTS.test(part ?? "");
  if (rest.length > 0 || !named(owner) || !named(repo)) {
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
      "config",
    );
  }
  // The tunables are gated behind an explicit opt-in. They are documented
  // "tests only", but a repository or organisation Actions VARIABLE of the same
  // name lands in the runner environment too, and a one millisecond timeout
  // would abort every read. Nothing there can force a false pass, so the risk
  // is availability rather than integrity, and this closes it either way.
  // (review: security, adversarial)
  const testing = (env["DEPLOY_GUARD_TEST"] ?? "") === "1";
  const tunable = (name) => (testing ? env[name] : undefined);
  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    owner,
    repo,
    branch,
    sha,
    token,
    eventName,
    attempt,
    attempts: number(tunable("DEPLOY_GUARD_ATTEMPTS"), DEFAULT_ATTEMPTS, 1),
    delayMs: number(tunable("DEPLOY_GUARD_DELAY_MS"), DEFAULT_DELAY_MS, 0),
    timeoutMs: number(
      tunable("DEPLOY_GUARD_TIMEOUT_MS"),
      DEFAULT_TIMEOUT_MS,
      1,
    ),
  };
}

/**
 * Whether somebody chose this commit after the fact.
 *
 * A re-run is created for its own run's commit, which can be days old, and a
 * manual dispatch pins whatever the branch pointed at when the button was
 * pressed. Both mean "deploy THAT commit", so a commit merely behind the branch
 * is a rollback request and is refused. A first attempt of a push is the
 * ordinary merge, where behind means somebody else's newer merge is on its way
 * or was a change this workflow does not deploy.
 */
export function isRerunOrDispatch({ eventName, attempt }) {
  return eventName !== "push" || attempt > 1;
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long to wait when the server asked.
 *
 * `isTransient` already reads these headers to tell a rate limit from a
 * permission failure, and an earlier version then threw the numbers away and
 * slept a flat three seconds. Three attempts inside six seconds does not
 * survive a rate limit measured in tens.
 */
export function backoffMs(headers, fallbackMs) {
  const after = Number(headers.get("retry-after"));
  if (Number.isFinite(after) && after > 0) {
    return Math.min(Math.max(after * 1000, fallbackMs), MAX_BACKOFF_MS);
  }
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    const wait = reset * 1000 - Date.now();
    if (wait > 0) return Math.min(Math.max(wait, fallbackMs), MAX_BACKOFF_MS);
  }
  return fallbackMs;
}

/**
 * True when the response deserves another attempt rather than a verdict.
 *
 * A 403 is both a rate limit and a permission failure, and they need opposite
 * treatment: one clears on its own, the other never does. The headers are what
 * separate them.
 */
function isTransient(status, headers, body) {
  if (status === 429 || status >= 500) return true;
  if (status !== 403) return false;
  if (
    headers.get("retry-after") !== null ||
    headers.get("x-ratelimit-remaining") === "0"
  ) {
    return true;
  }
  // A SECONDARY rate limit can arrive with neither header: no `retry-after`,
  // and the primary quota untouched. Classified from the body, because the
  // alternative is telling the operator that a temporary refusal will fail on
  // every future run. If the wording ever changes this falls back to the
  // previous behaviour rather than to something worse. (review: codex)
  return /secondary[ -]rate[ -]limit/i.test(body);
}

/** Whatever the token is, it never reaches a log line. */
const scrub = (text, token) =>
  token === "" ? text : text.split(token).join("***");

/**
 * Compares this run's commit against the branch in ONE call.
 *
 * `/compare/{branch}...{sha}` answers both questions at once: `status` is the
 * relationship, and `base_commit.sha` is the branch tip, so there is no second
 * request and no window between two reads. `status` is one of `identical`,
 * `behind`, `ahead` or `diverged`, read relative to the base, so `behind` means
 * THIS COMMIT is behind the branch.
 */
async function compare(cfg, log, sleep) {
  const enc = encodeURIComponent;
  const url = `${cfg.apiUrl}/repos/${enc(cfg.owner)}/${enc(cfg.repo)}/compare/${enc(cfg.branch)}...${cfg.sha}`;
  let last = "no attempt was made";
  for (let attempt = 1; attempt <= cfg.attempts; attempt += 1) {
    let status = 0;
    let headers = new Headers();
    let body = "";
    try {
      // THE BODY READ IS INSIDE THIS TRY, so the deadline covers a server that
      // answers headers and then stalls, which is a different code path from
      // one that never answers at all.
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": UA,
        },
        // A commit comparison has no legitimate redirect, and following one
        // would be following it while holding a credential.
        redirect: "error",
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      status = response.status;
      headers = response.headers;
      body = await response.text();
    } catch (err) {
      // Scrubbed: undici embeds an offending header value in its own error
      // message, so a token carrying a stray control character would otherwise
      // be printed. (review: security)
      last = scrub(
        `request failed: ${err instanceof Error ? err.message : String(err)}`,
        cfg.token,
      );
      if (attempt < cfg.attempts) {
        log(`${NAME}: ${last}, attempt ${attempt} of ${cfg.attempts}`);
        await sleep(cfg.delayMs);
        continue;
      }
      throw new Fatal(
        `could not compare against ${cfg.branch}: ${last}`,
        2,
        "transient",
      );
    }

    if (status === 200) {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new Fatal(
          `could not compare against ${cfg.branch}: the response was not JSON`,
          2,
        );
      }
      if (Array.isArray(parsed)) {
        throw new Fatal(
          `could not compare against ${cfg.branch}: the response was a list, not a comparison`,
          2,
        );
      }
      const state = parsed?.status;
      const tip = parsed?.base_commit?.sha;
      if (typeof tip !== "string" || !SHA.test(tip)) {
        throw new Fatal(
          `could not compare against ${cfg.branch}: no branch commit in the response`,
          2,
        );
      }
      if (!["identical", "behind", "ahead", "diverged"].includes(state)) {
        throw new Fatal(
          `could not compare against ${cfg.branch}: unknown comparison status ${JSON.stringify(state)}`,
          2,
        );
      }
      return { state, tip };
    }

    if (isTransient(status, headers, body)) {
      last = `HTTP ${status}`;
      if (attempt < cfg.attempts) {
        const wait = backoffMs(headers, cfg.delayMs);
        log(
          `${NAME}: ${last}, attempt ${attempt} of ${cfg.attempts}, waiting ${wait}ms`,
        );
        await sleep(wait);
        continue;
      }
      throw new Fatal(
        `could not compare against ${cfg.branch}: ${last}`,
        2,
        "transient",
      );
    }

    // A REWRITE ONTO UNRELATED HISTORY does not answer `diverged`. It answers
    // 404 with "No common ancestor", which every 404 above was treating as
    // unreadable, so a first attempt of a push fell through to the fail-open
    // path and deployed the orphaned commit. That is the one thing this guard
    // refuses unconditionally, reached through the door for API failures.
    //
    // Matched on the message, which is the only signal the response carries. If
    // the wording ever changes this returns to being an unreadable 404, which
    // is where it was before, rather than to anything worse. (review: codex)
    if (status === 404 && /common ancestor/i.test(body)) {
      throw new Fatal(
        `${cfg.sha} and ${cfg.branch} have no common ancestor: the branch has ` +
          `been rewritten onto unrelated history`,
        1,
        "rewritten",
      );
    }

    // 401, other 404s, a 403 that is not a rate limit: this fails identically on
    // every run, so it is named as a misconfigured guard rather than as a blip.
    // On a private repository a bad or absent token answers 404, and so does a
    // commit the repository has never heard of, which is why the message names
    // both rather than guessing.
    throw new Fatal(
      `this guard is misconfigured, or ${cfg.sha} is not in this repository: ` +
        `HTTP ${status} comparing ${cfg.owner}/${cfg.repo} ${cfg.branch}...${cfg.sha}. ` +
        `Check the token passed to this step.`,
      2,
      "config",
    );
  }
  throw new Fatal(
    `could not compare against ${cfg.branch}: ${last}`,
    2,
    "transient",
  );
}

/** The advice each kind of undecidable answer deserves. */
const ADVICE = {
  config: `${NAME}: this will fail on every run until it is fixed. It is not that your commit is stale.`,
  transient: `${NAME}: this cleared on its own before now. Re-running this job is safe.`,
  rewritten: `${NAME}: the branch no longer shares any history with this commit.`,
  undecidable: `${NAME}: the answer arrived and made no sense. Read the line above before re-running.`,
};

export async function run(env, log, errorLog, sleep = realSleep) {
  let cfg;
  try {
    cfg = readEnv(env);
  } catch (err) {
    if (err instanceof Fatal) {
      errorLog(`${NAME}: ${err.message}`);
      errorLog(ADVICE[err.kind] ?? ADVICE.undecidable);
      return err.code;
    }
    throw err;
  }

  const byHand = isRerunOrDispatch(cfg);

  let comparison;
  try {
    comparison = await compare(cfg, log, sleep);
  } catch (err) {
    if (!(err instanceof Fatal)) throw err;
    errorLog(`${NAME}: ${err.message}`);
    errorLog(ADVICE[err.kind] ?? ADVICE.undecidable);
    if (err.kind === "rewritten") {
      // Never fails open. This is the diverged verdict arriving as an error
      // rather than as a status, and diverged is refused however the run was
      // created.
      errorLog(
        `${NAME}: REFUSED. Nothing was deployed. No later run would deploy ` +
          `over ${cfg.sha}, and its migration would still have run.`,
      );
      return err.code;
    }
    if (byHand) {
      // A re-run or a dispatch is the case with a real rollback behind it, so
      // an unreadable answer blocks.
      errorLog(
        `${NAME}: nothing was deployed, because ${cfg.eventName} attempt ` +
          `${cfg.attempt} could be asking for an older commit on purpose.`,
      );
      return err.code;
    }
    // A first attempt of a push is the ordinary merge. Blocking it on an API
    // failure would make this guard the reason production cannot be updated,
    // and before it existed that deploy went ahead with nothing checked at all.
    // So it goes ahead, loudly, rather than becoming an outage of its own.
    log(
      `::warning::${NAME}: deploying ${cfg.sha} without checking it against ` +
        `${cfg.branch}, because the comparison could not be read and this is a ` +
        `first attempt of a push.`,
    );
    return 0;
  }

  const { state, tip } = comparison;

  if (state === "identical") {
    log(`${NAME}: ${cfg.sha} is the tip of ${cfg.branch}. Deploying.`);
    return 0;
  }

  if (state === "ahead") {
    // REFUSED, and an earlier version of this deployed it. `ahead` means this
    // commit contains commits the branch does not, which has two causes that
    // are indistinguishable in the answer: a replica still serving the previous
    // head, or the branch RESET BACK to an ancestor. The second is a rollback
    // somebody is performing, and deploying over it re-ships the code that was
    // removed along with its migration.
    //
    // Refusing both is the safe reading. The lag case is implausible by the
    // time this step runs, minutes of install and build after the push, and if
    // it ever happens the cost is one re-dispatch. Getting the reset case wrong
    // costs a production rollback that nothing will correct. (review: codex)
    errorLog(
      `${NAME}: REFUSED. This run is for ${cfg.sha}, which is AHEAD of ` +
        `${cfg.branch} (now ${tip}): the branch does not contain it. ` +
        `Nothing was deployed.`,
    );
    errorLog(
      `${NAME}: that is what ${cfg.branch} being reset back to an earlier ` +
        `commit looks like, and deploying would undo it. If instead the branch ` +
        `really is at ${cfg.sha} and this read was stale, run this workflow ` +
        `again from the Actions tab.`,
    );
    return 1;
  }

  if (state === "diverged") {
    // The dangerous one, and the reason equality was the wrong question. This
    // commit is not on the branch: a force-push or a reset moved out from under
    // it. Nothing will ever deploy over it, and its migration is about to run.
    // Refused whatever created the run, a first-attempt push included.
    errorLog(
      `${NAME}: REFUSED. This run is for ${cfg.sha}, which is NOT on ` +
        `${cfg.branch} (now ${tip}). The branch was moved or rewritten. ` +
        `Nothing was deployed.`,
    );
    errorLog(
      `${NAME}: deploying it would pin the host to a commit the branch does ` +
        `not contain and run that commit's migration, and no later run would ` +
        `deploy over it.`,
    );
    return 1;
  }

  // behind
  if (byHand) {
    errorLog(
      `${NAME}: REFUSED. This run is for ${cfg.sha}, and ${cfg.branch} has ` +
        `moved on to ${tip}. Nothing was deployed.`,
    );
    errorLog(
      `${NAME}: deploying it would pin the host to the older commit and ` +
        `re-run that commit's migration. To deploy ${cfg.branch} as it is now, ` +
        `run this workflow from the Actions tab on ${cfg.branch}, which ` +
        `creates a run for the current tip. If the newer commits are only ` +
        `documentation, that is what to do here too.`,
    );
    return 1;
  }

  log(
    `${NAME}: ${cfg.sha} is behind ${cfg.branch} (now ${tip}), which for a ` +
      `first attempt of a push means a newer merge will ship itself or ` +
      `changed nothing this workflow deploys. Deploying.`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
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
