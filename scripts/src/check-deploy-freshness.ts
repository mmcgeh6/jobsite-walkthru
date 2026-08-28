/**
 * Answers one question from outside the push event: is production serving the
 * tip of main, and if not, is the gap one the deploy filter would have skipped
 * anyway?
 *
 * It exists because a merge to main once produced ZERO workflow runs: no CI, no
 * Deploy, nothing red to look at. The push event was never delivered, so nothing
 * keyed on that event could have noticed, and production stayed behind in
 * silence. This check runs on a schedule (and on demand) precisely so it shares
 * no fate with that event.
 *
 * What it deliberately does NOT do:
 *
 *   - It never duplicates the deploy filter. The list of paths a merge may touch
 *     without deploying lives in ONE place, the deploy workflow's own
 *     `paths-ignore`, and this check parses that live file at the commit it runs
 *     from. A second copy of that list is the kind that disagrees within a
 *     release.
 *   - It never deploys, retries, or "fixes" anything. A red run here is a person's
 *     cue; the recovery is running the Deploy workflow by hand on main, which its
 *     own file documents. Redeploying automatically would change the client's
 *     release path, which is not this check's decision to make.
 *
 * How it decides, in order:
 *
 *   1. Ask the API what commit it is serving (GET /api/version, which the host
 *      answers with Cache-Control: no-store for exactly this use).
 *   2. Serving the tip: fresh, exit 0.
 *   3. Serving a commit this clone does not contain, or one that is not an
 *      ancestor of the tip: exit 1. Both mean history moved in a way nothing
 *      will ever deploy over on its own.
 *   4. Serving an ancestor: diff the file names between the two commits and
 *      classify each against the deploy filter. Every file ignored: a legitimate
 *      skip, exit 0, because a check that cries wolf on a docs-only merge gets
 *      ignored inside a week. Any file the filter would have deployed for:
 *      production is behind, exit 1, naming the files.
 *
 * The diff is taken with rename detection OFF, so a file renamed out of a
 * deployable path into an ignored one still shows its deployable side: stale
 * production keeps serving the code the rename removed, and a collapsed rename
 * line would have classified that as a docs move. And it is NUL-delimited, so a
 * filename git would otherwise quote (non-ASCII, control characters) is judged
 * as the path it is rather than as its quoted spelling.
 *
 * The aggregate diff stands in for the per-push evaluation GitHub performs:
 * this check only runs its classification when production is NOT at the tip,
 * and in that state the union of undeployed changes is what a person needs
 * judged. One asymmetry is accepted and stated: the whole gap is classified
 * against the TIP's filter, which can be more permissive than the filter that
 * was in force at a lost push, so a gap that both broadened the filter and
 * touched the newly ignored paths reads as a legitimate skip.
 *
 * The pattern matcher refuses shapes it does not implement (exit 2, "nothing was
 * checked") rather than guessing: a wrong guess in either direction is a silent
 * misjudgement, and the filter's own file gains shapes over time. Supported are
 * the shapes the filter uses: `*`, `**` and literal characters. `?` is refused
 * too, deliberately: the workflow filter defines it as zero-or-one of the
 * PRECEDING character, which is not the single-character glob a reader expects,
 * and implementing an unexpected semantics silently is the guess this refusal
 * exists to prevent.
 *
 * What this watch cannot see, stated rather than implied: it samples the API's
 * build stamp only. A deploy run that updated the API and then failed on the
 * static site leaves a RED RUN behind, which is its own visible signal; the
 * invisible failure this watch exists for, the run that never started, holds
 * both services back equally.
 *
 * Seams, for the same reason MIGRATION_BASE_REF exists on the migration gate:
 * what the process-level tests exercise is the wiring, not the network.
 *   DEPLOY_FRESHNESS_DEPLOYED  a git ref to treat as the deployed commit,
 *                              instead of asking the API.
 *   DEPLOY_FRESHNESS_URL       the API origin to ask (default: the production
 *                              API host).
 *   DEPLOY_FRESHNESS_ROOT      the repository to judge (default: the one this
 *                              file sits in), so the red verdicts are testable
 *                              against a fixture repository.
 *
 * Exit codes, matching the directory's convention: 0 fresh or legitimately
 * skipped, 1 production is behind or history diverged, 2 nothing was checked
 * (unreachable API, unparseable filter, unsupported pattern shape).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { isMainModule } from "./is-main-module.js";

const NAME = "check-deploy-freshness";

const DEFAULT_API_ORIGIN = "https://tme-site-visit-api.onrender.com";

/** The retry budget, named once and interpolated into the failure message. */
export const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 10_000;
const BACKOFF_STEP_MS = 5_000;
/** The real payload is under 100 bytes; anything near this cap is not it. */
const MAX_VERSION_BODY_BYTES = 10_000;
/** The build stamp is the full commit hash; anything shorter is not verifiable. */
const COMMIT_SHAPE = /^[0-9a-f]{40}$/;

/** A pattern shape the matcher does not implement. Refusal, never a guess. */
export class UnsupportedPatternError extends Error {
  constructor(pattern: string, reason: string) {
    super(
      `${NAME}: cannot judge paths against ${JSON.stringify(pattern)}: ${reason}. ` +
        `Extend the matcher (and its tests) before relying on a run that read this filter.`,
    );
  }
}

/**
 * Compile one `paths-ignore` entry to a regular expression over a repo-relative
 * path, with the workflow filter's semantics: `*` matches anything except a
 * slash, `**` matches anything including slashes, and a leading double-star
 * followed by a slash also matches a path with no directory part at all.
 * Everything else is literal. (The double-star-slash prefix is spelled out in
 * words here because its literal spelling terminates a block comment.)
 *
 * Character classes, negation, brace expansion and `?` are refused rather than
 * approximated: the deploy filter does not use them today, and a misreading
 * here silently misjudges whether production is behind. `?` in particular is
 * zero-or-one of the preceding character in the workflow filter's own
 * definition, not the single-character glob a reader expects.
 */
export function compileIgnorePattern(pattern: string): RegExp {
  if (pattern.startsWith("!")) {
    throw new UnsupportedPatternError(
      pattern,
      "negated patterns re-include paths",
    );
  }
  for (const ch of ["[", "]", "{", "}", "?", "+("]) {
    if (pattern.includes(ch)) {
      throw new UnsupportedPatternError(
        pattern,
        `the ${JSON.stringify(ch)} syntax is not implemented`,
      );
    }
  }
  let out = "";
  let i = 0;
  if (pattern.startsWith("**/")) {
    // Zero or more leading directories. The filter's own file carries both
    // `**/*.md` and `*.md` because the root case has never been exercised
    // against GitHub; matching the root here is the conservative reading, and
    // the belt entry makes the two agree regardless.
    out += "(?:.*/)?";
    i = 3;
  }
  for (; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else {
      out += ch.replace(/[.+^$()|\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/** The deploy workflow's own ignore list, read from its file, never copied. */
export function readPathsIgnore(deployYamlText: string): string[] {
  const doc = parse(deployYamlText) as {
    on?: { push?: { "paths-ignore"?: unknown } };
    true?: { push?: { "paths-ignore"?: unknown } };
  };
  // YAML 1.1 reads a bare `on:` key as the boolean true; both spellings are
  // accepted here so a parser change cannot silently empty the list.
  const push = doc.on?.push ?? doc.true?.push;
  const ignore = push?.["paths-ignore"];
  if (
    !Array.isArray(ignore) ||
    ignore.length === 0 ||
    !ignore.every((p) => typeof p === "string")
  ) {
    throw new Error(
      `${NAME}: the deploy workflow no longer carries a non-empty paths-ignore list; ` +
        `this check reads that list to tell a legitimate skip from a missed deploy`,
    );
  }
  return ignore;
}

/** Split changed files into those the deploy filter ignores and those it deploys for. */
export function partitionByIgnore(
  changedFiles: string[],
  patterns: string[],
): { ignored: string[]; deployable: string[] } {
  const compiled = patterns.map(compileIgnorePattern);
  const ignored: string[] = [];
  const deployable: string[] = [];
  for (const file of changedFiles) {
    (compiled.some((re) => re.test(file)) ? ignored : deployable).push(file);
  }
  return { ignored, deployable };
}

function gitRaw(repoRoot: string, args: string[]): string {
  // stderr captured, not inherited: the unknown-commit path throws on purpose,
  // and git's own "fatal:" line ahead of this check's verdict reads like a
  // second, different failure.
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function git(repoRoot: string, args: string[]): string {
  // Trimmed for the single-value calls (rev-parse, merge-base). The NUL-
  // delimited diff MUST NOT come through here: a filename beginning with
  // whitespace would lose that whitespace, and the mangled spelling can match
  // an ignore pattern the true path does not, which is a green lie.
  return gitRaw(repoRoot, args).trim();
}

/**
 * What commit production says it is serving. Exported for its tests: the shape
 * gate below is what keeps a misconfigured host (whose build stamp is the word
 * the version route uses for "I do not know") an exit-2 "nothing was checked"
 * rather than an exit-1 "known behind", and only a test can hold that line.
 */
export async function fetchDeployedCommit(
  origin: string,
  options: {
    fetchImpl?: typeof fetch;
    attempts?: number;
    timeoutMs?: number;
    backoffStepMs?: number;
  } = {},
): Promise<string> {
  const doFetch = options.fetchImpl ?? fetch;
  const attempts = options.attempts ?? FETCH_ATTEMPTS;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const backoffStepMs = options.backoffStepMs ?? BACKOFF_STEP_MS;
  let lastError = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await doFetch(`${origin}/api/version`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json" },
        // A redirected build stamp is somebody else's build stamp.
        redirect: "error",
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
      } else {
        // The real endpoint always declares its length (a JSON body from the
        // framework). A response that hides it would be buffered whole before
        // any cap could apply, so it is refused instead of measured after.
        const header = res.headers.get("content-length");
        if (header === null) {
          throw new Error(
            `${NAME}: the version endpoint declared no content-length; the real ` +
              `endpoint always does, so this response is not it`,
          );
        }
        const declared = Number(header);
        if (declared > MAX_VERSION_BODY_BYTES) {
          throw new Error(
            `${NAME}: the version endpoint declared ${declared} bytes; the real ` +
              `payload is under 100, so this response is not it`,
          );
        }
        const text = (await res.text()).slice(0, MAX_VERSION_BODY_BYTES);
        const body = JSON.parse(text) as { commit?: unknown };
        if (typeof body.commit === "string" && COMMIT_SHAPE.test(body.commit)) {
          return body.commit;
        }
        // A build stamp that is not a full commit hash (a misconfigured host
        // reports a word saying it does not know) cannot be verified against
        // git, and retrying will not change a build stamp.
        throw new Error(
          `${NAME}: the version endpoint answered ${JSON.stringify(body.commit)}, ` +
            `which is not a full commit hash, so freshness cannot be judged`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith(`${NAME}:`)) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < attempts)
      await new Promise((r) => setTimeout(r, attempt * backoffStepMs));
  }
  throw new Error(
    `${NAME}: could not read ${origin}/api/version after ${attempts} attempts (${lastError})`,
  );
}

async function main(): Promise<number> {
  const repoRoot =
    process.env.DEPLOY_FRESHNESS_ROOT ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  const seam = process.env.DEPLOY_FRESHNESS_DEPLOYED;
  const deployedRaw =
    seam ||
    (await fetchDeployedCommit(
      process.env.DEPLOY_FRESHNESS_URL || DEFAULT_API_ORIGIN,
    ));

  const tip = git(repoRoot, ["rev-parse", "HEAD"]);

  let deployed: string;
  try {
    // --end-of-options so no value, however it arrived, can be read as a flag.
    deployed = git(repoRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${deployedRaw}^{commit}`,
    ]);
  } catch {
    console.error(
      `${NAME}: production serves ${deployedRaw}, a commit this clone does not contain. ` +
        `Either the clone is shallow, or history was rewritten under the deployed commit; ` +
        `nothing will deploy over that on its own. Needs eyes.`,
    );
    return 1;
  }

  if (deployed === tip) {
    console.log(
      `${NAME}: fresh (production serves the tip, ${deployed.slice(0, 12)})`,
    );
    return 0;
  }

  try {
    // Exit status is the answer: nonzero throws, and nonzero means the deployed
    // commit is not behind the tip but BESIDE it -- a force-push or a reset
    // moved main out from under production, and no future merge deploys over
    // that on its own.
    git(repoRoot, [
      "merge-base",
      "--is-ancestor",
      "--end-of-options",
      deployed,
      "HEAD",
    ]);
  } catch {
    console.error(
      `${NAME}: production serves ${deployed.slice(0, 12)}, which is not an ancestor of ` +
        `the tip ${tip.slice(0, 12)}. History diverged under the deployed commit. Needs eyes.`,
    );
    return 1;
  }

  // Through gitRaw, not git: the trim would eat leading whitespace off the
  // FIRST filename, and that mangled spelling can match an ignore pattern the
  // true path does not. The final empty element after the last NUL is dropped
  // by the filter; nothing else is.
  const changed = gitRaw(repoRoot, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--end-of-options",
    `${deployed}..HEAD`,
  ])
    .split("\0")
    .filter((f) => f.length > 0);

  const deployYaml = readFileSync(
    path.join(repoRoot, ".github/workflows/deploy.yml"),
    "utf8",
  );
  const { ignored, deployable } = partitionByIgnore(
    changed,
    readPathsIgnore(deployYaml),
  );

  if (deployable.length === 0) {
    console.log(
      `${NAME}: production is ${changed.length} file(s) behind the tip, all of them ` +
        `paths the deploy filter skips (${ignored.slice(0, 5).join(", ")}${ignored.length > 5 ? ", ..." : ""}). ` +
        `A legitimate skip, not a missed deploy.`,
    );
    return 0;
  }

  console.error(
    `${NAME}: production serves ${deployed.slice(0, 12)} but the tip is ${tip.slice(0, 12)}, ` +
      `and the gap touches ${deployable.length} file(s) the deploy filter deploys for:\n` +
      deployable.map((f) => `${NAME}:   ${f}`).join("\n") +
      `\n${NAME}: a deploy either never fired or never finished. First confirm no Deploy ` +
      `run is currently in progress; then the recovery is running the Deploy workflow ` +
      `by hand on main, and its own file carries the runbook.`,
  );
  return 1;
}

if (isMainModule(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      // 2 is "nothing was checked": the API was unreachable or the filter was
      // unreadable. Distinct from 1 so a red run says whether production is
      // known to be behind or merely unverified.
      process.exit(2);
    });
}
