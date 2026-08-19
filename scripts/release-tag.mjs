#!/usr/bin/env node
/**
 * Names a production release: an annotated tag `vYYYY.MM.DD[.N]` on the commit
 * that just reached production.
 *
 * Run by the `tag` job in `.github/workflows/deploy.yml`, which is a SEPARATE
 * job from the one that deploys. That separation is the security property and
 * not organisation: the deploy job holds a key with full access to the hosting
 * account, this one holds permission to write to the repository, and neither
 * should be able to do the other's job. For the same reason this file has no
 * dependencies and runs under bare `node`: `pnpm install` executes dependency
 * lifecycle scripts, and this is the one job where that would run alongside a
 * write-scoped credential.
 *
 * Everything it needs comes from the environment, so the whole thing is
 * testable against a loopback server with no network:
 *
 *   GITHUB_API_URL       api base, set on every runner
 *   GITHUB_REPOSITORY    "owner/name"
 *   GITHUB_SHA           the commit the host was pinned to
 *   GITHUB_TOKEN         the workflow token, contents: write
 *   VERSION_URL          the deployed build stamp endpoint
 *   RELEASE_TAG_NOW      optional epoch ms, for tests only
 *
 * Exit codes, and the difference between them is the point:
 *   0  a tag was created, or one already existed, or production is not serving
 *      this commit so there is nothing to name
 *   1  something failed that should stop the run
 *   2  nothing could be decided at all (a required variable is missing, or the
 *      build stamp is unreachable). A gate that cannot run must not look like
 *      a gate that passed.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UA = "tme-release-tagger";

/**
 * A failure with an exit code, and with whether production may already have
 * changed underneath it.
 *
 * The two are not the same question and conflating them cost the recovery
 * banner. Exit 2 means "could not decide", which covers both a missing
 * variable, where nothing has run and there is nothing to recover, AND an
 * unreachable build stamp, where the deploy step completed and the smoke check
 * passed seconds earlier. Suppressing the recovery for the second one leaves a
 * red job, one line of output, and a changed production nobody was told to go
 * and name.
 */
class Fatal extends Error {
  constructor(message, code, productionMayHaveChanged = true) {
    super(message);
    this.code = code;
    this.productionMayHaveChanged = productionMayHaveChanged;
  }
}

/** Everything this needs, or a clear reason it cannot start. */
export function readEnv(env) {
  const missing = [];
  const get = (name) => {
    const value = (env[name] ?? "").trim();
    if (value === "") missing.push(name);
    return value;
  };
  const apiUrl = (env["GITHUB_API_URL"] ?? "https://api.github.com").trim();
  const repository = get("GITHUB_REPOSITORY");
  const sha = get("GITHUB_SHA");
  const token = get("GITHUB_TOKEN");
  const versionUrl = get("VERSION_URL");
  if (missing.length > 0) {
    throw new Fatal(
      `nothing to decide with: ${missing.join(", ")} not set`,
      2,
      false,
    );
  }
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    // Exit 2 rather than sliding into "production is serving something else".
    // A short or non-hex value passed here, then differed from the valid
    // 40-hex build stamp, and the run reported that the deploy had not reached
    // production, which is a plausible-sounding lie. (review: codex)
    throw new Fatal(
      `nothing to decide with: GITHUB_SHA is not a 40 character commit`,
      2,
      false,
    );
  }
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash === repository.length - 1) {
    throw new Fatal(
      `nothing to decide with: GITHUB_REPOSITORY is not owner/name`,
      2,
      false,
    );
  }
  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    owner: repository.slice(0, slash),
    repo: repository.slice(slash + 1),
    sha,
    token,
    versionUrl,
    // Injected so a test can put the clock somewhere the local zone and UTC
    // disagree. A child process cannot have its clock frozen from here, and a
    // timezone assertion that depends on the hour the suite happens to run
    // passes by luck.
    now: readInstant(env["RELEASE_TAG_NOW"]),
    // Tunable only so the tests do not sleep for real.
    probeAttempts: Number(env["RELEASE_TAG_PROBE_ATTEMPTS"] ?? "5"),
    probeDelayMs: Number(env["RELEASE_TAG_PROBE_DELAY_MS"] ?? "5000"),
    probeTimeoutMs: Number(env["RELEASE_TAG_PROBE_TIMEOUT_MS"] ?? "15000"),
    apiTimeoutMs: Number(env["RELEASE_TAG_API_TIMEOUT_MS"] ?? "30000"),
  };
}

/**
 * The instant to date the release from.
 *
 * An unusable value is exit 2, not exit 1. Left unchecked it reaches
 * `toISOString`, which throws a plain RangeError, so the process took the
 * generic failure path and printed the manual recovery for a production deploy
 * that was fine. "Could not decide" and "decided and failed" are different
 * states and the exit code is the only thing that says which.
 */
function readInstant(raw) {
  if (raw === undefined || raw.trim() === "") return Date.now();
  // A PLAIN DECIMAL, then a usable DATE. `Number.isFinite` alone was not
  // enough, and reproduced the very defect the paragraph above claims to have
  // closed: `1e30` is finite, sails through, and throws a plain RangeError at
  // `toISOString`, which lands on the generic failure path and prints recovery
  // instructions for a production deploy that was fine. `Number` also reads
  // `0x10` as 16, which would date a release 1970.
  const trimmed = raw.trim();
  const usable =
    /^[0-9]+$/.test(trimmed) &&
    Number.isSafeInteger(Number(trimmed)) &&
    !Number.isNaN(new Date(Number(trimmed)).getTime());
  if (!usable) {
    throw new Fatal(
      `nothing to decide with: RELEASE_TAG_NOW is not a usable instant`,
      2,
      false,
    );
  }
  return Number(trimmed);
}

/**
 * Hex shas compared case-insensitively.
 *
 * Everything in play emits lowercase today, so this is not fixing a live bug.
 * It is removing a class of silent wrong answer: an equality that fails on case
 * would decide "this commit is not tagged yet" and mint a second name for the
 * same commit, which is exactly the outcome the idempotency rule exists to
 * prevent, and nothing would report an error. The build stamp itself
 * lowercases before validating, so being stricter here than the source is
 * indefensible.
 */
function sameCommit(a, b) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a.toLowerCase() === b.toLowerCase()
  );
}

/**
 * UTC, always, and computed once.
 *
 * `toISOString` is UTC by definition; the local getters are not. A tag named
 * from a local date is wrong for anyone reading it from another zone, and the
 * client is in Houston while the runner is not.
 */
export function utcDate(now) {
  return new Date(now).toISOString().slice(0, 10).replace(/-/g, ".");
}

/**
 * The next free name for a date.
 *
 * ONE ABOVE THE HIGHEST, never the lowest free slot, and the difference is not
 * cosmetic. Suppose `.2` was created and then deleted, by a human cleaning up a
 * mistake, while `.3` survives. Lowest-free hands out `.2` again: a name that
 * already meant a different commit, now pointing at a later one, and created
 * after `.3`, so the names stop sorting in deploy order. Sorting in deploy
 * order is the only job this name has.
 *
 * The same trap in its worst form: if the BARE name is deleted while `.2`
 * survives, lowest-free gives the day's last deploy the name every reader
 * parses as its first.
 */
/** `vYYYY.MM.DD` or `vYYYY.MM.DD.N`, and nothing else. */
export function isReleaseName(name) {
  return /^v[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[1-9][0-9]*)?$/.test(
    typeof name === "string" ? name : "",
  );
}

export function nextTagName(date, existingNames) {
  const base = `v${date}`;
  let highest = 0;
  for (const name of existingNames) {
    if (name === base) {
      highest = Math.max(highest, 1);
      continue;
    }
    if (!name.startsWith(`${base}.`)) continue;
    const suffix = name.slice(base.length + 1);
    // Plain decimals only. `01` and `1e1` would both parse as a number and
    // then render back as a name nothing else would ever produce.
    if (!/^[1-9][0-9]*$/.test(suffix)) continue;
    highest = Math.max(highest, Number(suffix));
  }
  return highest === 0 ? base : `${base}.${highest + 1}`;
}

async function api(cfg, method, path, body) {
  // A DEADLINE on every call, not only on the build stamp probe. `fetch` has
  // no default timeout, so a hung connection here would sit until the job's own
  // limit and report as a timeout of the whole job rather than as a stuck
  // request. The probe got one first because it was the obvious network
  // dependency; these are the same risk. (review: CodeRabbit)
  // The abort and the network error are both wrapped, because the raw ones say
  // "The operation was aborted" and nothing about WHICH call. A build engineer
  // reading a red job needs the method and the path, not the fact that a
  // promise rejected.
  // READING THE BODY IS INSIDE THE TRY, not after it. `AbortSignal.timeout`
  // covers body streaming as well as the request, so a server that sends
  // headers and then stalls rejects at this second await rather than the
  // first. With the read outside, that case escaped as a raw "The operation
  // was aborted" with no method and no path, which is the exact failure the
  // wrapper exists to prevent, arrived at through the other door.
  let response;
  let text;
  try {
    response = await fetchWithDeadline(cfg, method, path, body);
    text = await response.text();
  } catch (err) {
    throw new Fatal(`${method} ${path} failed: ${err.message}`, 1);
  }
  let json;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, body: json, text };
}

async function fetchWithDeadline(cfg, method, path, body) {
  return await fetch(`${cfg.apiUrl}${path}`, {
    method,
    signal: AbortSignal.timeout(cfg.apiTimeoutMs),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${cfg.token}`,
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * Every tag in the repository, with the COMMIT each one points at.
 *
 * This endpoint rather than `git/matching-refs` or `git/ref`, and the choice is
 * measured rather than stylistic. For an ANNOTATED tag, which is what this
 * creates, the ref endpoints answer with the tag OBJECT's sha:
 *
 *   tag v2.55.0   /repos/../tags   -> e9019fca   (the commit)
 *                 /git/ref/tags/.. -> 5ce91c05   (the tag object)
 *
 * So a "does this commit already have a tag" check built on the ref endpoints
 * compares two things that can never be equal, always decides "not tagged", and
 * mints a fresh name on every re-run. This endpoint dereferences.
 *
 * It is paginated at 100, and this walks every page. One request today; a
 * handful after a year of daily deploys. Reading only the first page would
 * start silently mis-numbering on the 101st tag.
 */
async function allTags(cfg) {
  const tags = [];
  for (let page = 1; ; page += 1) {
    const result = await api(
      cfg,
      "GET",
      `/repos/${cfg.owner}/${cfg.repo}/tags?per_page=100&page=${page}`,
    );
    if (result.status !== 200) {
      throw new Fatal(
        `could not list tags: HTTP ${result.status} ${result.text.slice(0, 200)}`,
        1,
      );
    }
    // A 200 carrying something that is not a list is a broken answer, not an
    // empty page. Treating it as empty truncates the tag list silently, which
    // mis-numbers the release AND stops it seeing that a commit is already
    // tagged. The existing failure test covers only a non-200.
    if (!Array.isArray(result.body)) {
      throw new Fatal(
        `could not list tags: page ${page} answered 200 with no list`,
        1,
      );
    }
    const batch = result.body;
    for (const tag of batch) {
      tags.push({ name: tag?.name ?? "", commit: tag?.commit?.sha ?? "" });
    }
    if (batch.length < 100) return tags;
  }
}

/**
 * Did this commit actually reach production?
 *
 * Asked of the deployed build stamp rather than inferred from a job output.
 * A job output says a deploy step exited zero; this says the commit answered a
 * request. It also survives a re-run, where a dependent job can be handed the
 * PREVIOUS attempt's outputs (actions/runner#2598) and a carried flag becomes a
 * lie about the attempt actually running.
 */
async function servedCommit(cfg, sleep) {
  // RETRIED, with a deadline. The step before this one asks the same host
  // through `curl --retry 5 --retry-all-errors`, so without it a single
  // transient 502, or a cold start, produces a red job and an unnamed release
  // for a deploy that was fine. `fetch` has no default timeout either, so a
  // hung connection would otherwise sit there until the job's own limit.
  let response;
  let lastError = "";
  for (let attempt = 1; attempt <= cfg.probeAttempts; attempt += 1) {
    if (attempt > 1) await sleep(cfg.probeDelayMs);
    try {
      response = await fetch(cfg.versionUrl, {
        headers: { accept: "application/json", "user-agent": UA },
        signal: AbortSignal.timeout(cfg.probeTimeoutMs),
      });
    } catch (err) {
      lastError = `unreachable: ${err.message}`;
      response = undefined;
      continue;
    }
    if (response.status === 200) {
      // PARSED AND VALIDATED INSIDE THE LOOP. Breaking on the status alone
      // spent one attempt on a 200 whose body was unusable and then gave up
      // with attempts still available, which is the case a restarting service
      // most plausibly produces. (review: codex)
      const parsed = await readCommit(response);
      if (parsed !== null) return parsed;
      lastError = "answered 200 with no usable commit";
      response = undefined;
      continue;
    }
    lastError = `answered HTTP ${response.status}`;
    response = undefined;
  }
  throw new Fatal(
    `build stamp ${lastError} after ${cfg.probeAttempts} attempt(s)`,
    2,
  );
}

/** The commit a build stamp response names, or null if it names none. */
async function readCommit(response) {
  let payload;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    return null;
  }
  const commit =
    typeof payload?.commit === "string" ? payload.commit.toLowerCase() : "";
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}

/** The annotated tag object, then the ref that points at it. */
async function createTag(cfg, name, log) {
  const tagObject = await api(
    cfg,
    "POST",
    `/repos/${cfg.owner}/${cfg.repo}/git/tags`,
    {
      tag: name,
      message: `Production release ${name}\n\nCommit ${cfg.sha}`,
      object: cfg.sha,
      type: "commit",
      tagger: {
        name: "github-actions[bot]",
        email: "41898282+github-actions[bot]@users.noreply.github.com",
        date: new Date(cfg.now).toISOString(),
      },
    },
  );
  if (tagObject.status !== 201) {
    throw new Fatal(
      `could not create the tag object: HTTP ${tagObject.status} ${tagObject.text.slice(0, 200)}`,
      1,
    );
  }
  const objectSha = tagObject.body?.sha;
  if (typeof objectSha !== "string" || objectSha === "") {
    throw new Fatal("the tag object came back with no sha", 1);
  }
  // The ref points at the TAG OBJECT. Pointing it at the commit instead
  // produces a lightweight tag that satisfies every "is there a tag" check and
  // is not the annotated tag the record specifies.
  const ref = await api(
    cfg,
    "POST",
    `/repos/${cfg.owner}/${cfg.repo}/git/refs`,
    {
      ref: `refs/tags/${name}`,
      sha: objectSha,
    },
  );
  if (ref.status === 201) {
    log(`tagged ${cfg.sha} as ${name}`);
    return "created";
  }
  // A refusal because the name is taken is a race worth surviving: somebody
  // created it between the read and the write. Anything else that comes back
  // 422 is a real error (a malformed ref name, a bad object sha) and must not
  // be swallowed as "somebody beat me to it".
  const message = String(ref.body?.message ?? ref.text ?? "");
  const taken =
    ref.status === 409 ||
    (ref.status === 422 && /already exists/i.test(message));
  if (taken) return "taken";
  throw new Fatal(
    `could not create the ref: HTTP ${ref.status} ${ref.text.slice(0, 200)}`,
    1,
  );
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run(env, log, errorLog, sleep = realSleep) {
  const cfg = readEnv(env);

  const serving = await servedCommit(cfg, sleep);
  if (!sameCommit(serving, cfg.sha)) {
    log(
      `production is serving ${serving}, not ${cfg.sha}: nothing to name. ` +
        `This deploy did not reach production.`,
    );
    return 0;
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const tags = await allTags(cfg);
    // Only a RELEASE name counts as already tagged. Any tag at all used to,
    // so a `ci-canary` or a `v1.0.0` sitting on the deployed commit made this
    // log "already tagged" and exit 0 without ever creating the release name.
    // The release grammar is the only thing this job is responsible for.
    // (review: codex)
    const already = tags.find(
      (tag) => isReleaseName(tag.name) && sameCommit(tag.commit, cfg.sha),
    );
    if (already !== undefined) {
      log(`${cfg.sha} is already tagged ${already.name}: nothing to do`);
      return 0;
    }
    const name = nextTagName(
      utcDate(cfg.now),
      tags.map((tag) => tag.name),
    );
    const outcome = await createTag(cfg, name, log);
    if (outcome === "created") return 0;
    errorLog(
      `${name} was taken while this ran; recomputing (attempt ${attempt})`,
    );
  }
  throw new Fatal("lost the race for a tag name three times", 1);
}

/**
 * The recovery a human needs, printed at the moment they need it.
 *
 * THE FIRST INSTRUCTION IS TO RE-RUN THIS JOB, and an earlier version of this
 * said the opposite. "Re-run failed jobs" re-runs the failed jobs and their
 * DEPENDENTS. The deploy job is this job's prerequisite, not its dependent, so
 * when only the tagging failed the deploy is not re-run and nothing is
 * redeployed. This script is idempotent by design: it will find the commit
 * already tagged, or compute the next free name. So the button is the right
 * first move, not the forbidden one.
 *
 * The warning it replaces is still true in the OTHER shape: if the deploy job
 * itself is also red, that button does re-run it, and re-running it is a
 * production deploy with its migration. Say which case is which rather than
 * banning the safe one.
 */
function printRecovery(env, errorLog) {
  const repository = env["GITHUB_REPOSITORY"] ?? "OWNER/REPO";
  const sha = env["GITHUB_SHA"] ?? "COMMIT";
  errorLog("");
  errorLog("Production may have changed without being named.");
  errorLog("");
  errorLog("If THIS job is the only red one, re-run it. Re-running failed");
  errorLog("jobs does not re-run the deploy, which is its prerequisite, and");
  errorLog("this script is safe to run twice: it creates nothing if the");
  errorLog("commit is already tagged.");
  errorLog("");
  errorLog("If the DEPLOY job is red too, do NOT use that button: it would");
  errorLog("redeploy production and re-run the schema migration. Name the");
  errorLog("release by hand instead, with NAME as the next free");
  errorLog("vYYYY.MM.DD[.N]:");
  errorLog("");
  errorLog(
    `  git fetch --tags && git tag -a NAME ${sha} -m "Production release NAME"`,
  );
  errorLog(`  git push origin refs/tags/NAME   # repository ${repository}`);
  errorLog("");
}

/**
 * Whether node was asked to run THIS file.
 *
 * The same shape as `scripts/src/is-main-module.ts`, written out rather than
 * imported because that module is TypeScript and this file runs under bare
 * node. Both halves matter and both are recorded there:
 *
 * - REALPATH BOTH SIDES. Node resolves symlinks when it derives
 *   `import.meta.url` and leaves `process.argv[1]` exactly as typed, so the two
 *   disagree the moment any component of the path is a symlink. The condition
 *   is then false, `main` never runs, and the process prints nothing and exits
 *   0. That was measured on another gate here, reached through a symlink.
 * - FALL BACK TO THE UNRESOLVED COMPARISON, never to false. `realpathSync`
 *   throws if the path is gone, and returning false there is the same defect
 *   arrived at differently: a step that decides not to run is a step that exits
 *   0 having done nothing.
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
    console.error(`release-tag: ${err.message}`);
    // The banner is keyed on whether production may have moved, NOT on the
    // exit code. A build stamp that cannot be reached is exit 2, because
    // nothing could be decided, and it is also a state where the deploy step
    // completed moments earlier, so it is exactly when somebody needs to be
    // told to go and name the release by hand.
    const started = !(err instanceof Fatal) || err.productionMayHaveChanged;
    if (started) printRecovery(process.env, (line) => console.error(line));
    process.exitCode = err instanceof Fatal && err.code === 2 ? 2 : 1;
  }
}
