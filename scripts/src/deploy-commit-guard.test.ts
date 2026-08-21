import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { writeFileSync, rmSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
// A bare-node command, deliberately not TypeScript: it runs under plain `node`
// in the deploy job, so it ships no declarations. Imported anyway so the pure
// decisions below are falsifiable directly, which the spawn tests cannot do.
// @ts-expect-error - no types for a .mjs command
import * as guard from "../deploy-commit-guard.mjs";
const { readEnv, isRerunOrDispatch, backoffMs } = guard;

/**
 * Guards `scripts/deploy-commit-guard.mjs`, the step that stands between a
 * superseded commit and production.
 *
 * TWO LAYERS, and both are needed. The spawn tests are the end-to-end proof:
 * the real command, run the way the workflow runs it, against a `node:http`
 * server on loopback standing in for GitHub. The unit tests underneath them
 * exist because a spawn cannot reach every branch. Measured, before they were
 * added: five separate mutations inside the retry classifier and the
 * environment reader survived the entire spawned suite, including one that
 * deleted the retry on a network error and one that turned the production
 * request deadline into zero.
 *
 * What that does NOT mean is mocking the command out. Every decision the
 * workflow depends on is still asserted against the real process.
 *
 * THE CHILD ENVIRONMENT IS AN EXPLICIT ALLOWLIST, not a spread of the ambient
 * one with deletions. On a developer machine `gh` is authenticated, so a mutant
 * that fell back to a default host would read the client's private repository
 * from the test suite. The guard refuses to start without `GITHUB_API_URL` for
 * the same reason, and a source scan below refuses an absolute URL literal in
 * the command at all.
 *
 * One thing this file cannot do, said out loud: it cannot observe a workflow
 * run, so "the deploy step never executed" is not assertable here. The ordering
 * and the step's inability to be skipped live in
 * `check-deploy-workflow.test.ts`.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "../deploy-commit-guard.mjs");

const SHA = "a".repeat(40);
const TIP = "b".repeat(40);

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

interface Fixture {
  /** The comparison verdict to answer with. */
  state?: string;
  /** The branch commit to report. */
  tip?: string;
  /** Status for the comparison. Defaults to 200. */
  status?: number;
  /** Headers to send alongside a non-200, to model a rate limit. */
  headers?: Record<string, string>;
  /**
   * Fail this many times with `failureStatus` before answering normally.
   *
   * Separate from `status` deliberately. One field for both the transient
   * failures and the steady state meant a fixture could never RECOVER, so the
   * retry tests measured a permanent failure and read as a broken retry loop.
   */
  failuresFirst?: number;
  /** The status the first `failuresFirst` answers carry. Defaults to 500. */
  failureStatus?: number;
  /** Answer 200 with a list rather than a comparison. */
  notAnObject?: boolean;
  /** Answer 200 with a body that is not JSON at all. */
  notJson?: boolean;
  /** Answer 200 with no usable branch commit. */
  noTip?: boolean;
  /** Never answer, to model a hung connection. */
  hangs?: boolean;
  /** Hang for the first N requests only, then answer. */
  hangsFirst?: number;
  /** Send headers and then stall the body, a different code path. */
  stallsBody?: boolean;
  /** Answer 302 to this path, which must not be followed. */
  redirectsTo?: string;
  /** The message to put in a non-200 body. */
  message?: string;
}

let server: http.Server;
let base: string;
let received: Recorded[];
let fixture: Fixture;

beforeEach(async () => {
  received = [];
  fixture = {};
  server = http.createServer((req, res) => {
    received.push({
      method: req.method ?? "",
      url: req.url ?? "",
      headers: { ...req.headers },
    });

    if (fixture.redirectsTo !== undefined && req.url !== fixture.redirectsTo) {
      res.writeHead(302, { location: fixture.redirectsTo });
      res.end();
      return;
    }
    if (fixture.hangs === true) return;
    if ((fixture.hangsFirst ?? 0) > 0) {
      fixture.hangsFirst = (fixture.hangsFirst ?? 0) - 1;
      return;
    }
    if (fixture.stallsBody === true) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"status":');
      return;
    }

    if ((fixture.failuresFirst ?? 0) > 0) {
      fixture.failuresFirst = (fixture.failuresFirst ?? 0) - 1;
      res.writeHead(fixture.failureStatus ?? 500, {
        "content-type": "application/json",
        ...(fixture.headers ?? {}),
      });
      res.end(JSON.stringify({ message: fixture.message ?? "later" }));
      return;
    }

    const status = fixture.status ?? 200;
    if (status !== 200) {
      res.writeHead(status, {
        "content-type": "application/json",
        ...(fixture.headers ?? {}),
      });
      res.end(JSON.stringify({ message: fixture.message ?? "no" }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    if (fixture.notJson === true) return void res.end("{not json at all");
    if (fixture.notAnObject === true) {
      return void res.end(JSON.stringify([{ status: "identical" }]));
    }
    res.end(
      JSON.stringify({
        status: fixture.state ?? "identical",
        base_commit: fixture.noTip === true ? {} : { sha: fixture.tip ?? SHA },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/**
 * Runs the real command and resolves when it exits.
 *
 * ASYNCHRONOUS. `spawnSync` deadlocks against a loopback server living in this
 * process, which `release-tag.test.ts` documents having measured: the child
 * waits on a request this process can no longer answer, and every assertion
 * reports an empty stdout and a null status.
 */
async function run(
  overrides: Record<string, string | undefined> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    GITHUB_API_URL: base,
    GITHUB_REPOSITORY: "owner/name",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: SHA,
    GITHUB_TOKEN: "test-token",
    // A re-run by default, so a superseded commit is refused. The path that
    // tolerates being behind has to say so explicitly, which keeps "it
    // refused" from being the accident of a default.
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ATTEMPT: "2",
    // Without this the three below are IGNORED, by design.
    DEPLOY_GUARD_TEST: "1",
    // Retrying is behaviour with its own tests. On by default it would only
    // make every failure case wait.
    DEPLOY_GUARD_ATTEMPTS: "1",
    DEPLOY_GUARD_DELAY_MS: "0",
    // Long enough to prove a deadline fires, short enough that the waiting
    // tests do not eat this package's deliberate 5s budget. At 2000 two of
    // them measured over 2s each, which is 41% of it. (review: testing)
    DEPLOY_GUARD_TIMEOUT_MS: "300",
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** Both streams: the verdict is on stdout and the refusal on stderr. */
const said = (r: { stdout: string; stderr: string }): string =>
  `${r.stdout}${r.stderr}`;

const comparisons = (): Recorded[] =>
  received.filter((r) => r.url.includes("/compare/"));

/** The push that every ordinary merge is. */
const MERGE = { GITHUB_EVENT_NAME: "push", GITHUB_RUN_ATTEMPT: "1" };
const RERUN = { GITHUB_EVENT_NAME: "push", GITHUB_RUN_ATTEMPT: "2" };
const DISPATCH = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_RUN_ATTEMPT: "1",
};

describe("what it asks", () => {
  // ONE call, not two. Reading the tip and then comparing would leave a window
  // between the two reads, and the comparison response already carries the
  // branch commit.
  it("compares the run's commit against the branch in one request", async () => {
    await run();
    expect(comparisons()).toHaveLength(1);
    expect(comparisons()[0]?.url).toContain(`/compare/main...${SHA}`);
  });

  it("names the branch from the ref it was given", async () => {
    await run({ GITHUB_REF: "refs/heads/release-train" });
    expect(comparisons()[0]?.url).toContain("/compare/release-train...");
  });
});

describe("the commit is the branch", () => {
  it("deploys when the comparison is identical", async () => {
    fixture.state = "identical";
    const result = await run();
    expect(result.status).toBe(0);
    expect(said(result)).toContain("is the tip of main");
  });

  // A pass must be distinguishable from a command that never ran. Exit 0 with
  // no output is exactly what a broken entry-point condition produces.
  it("says so, so a silent exit cannot be mistaken for a pass", async () => {
    const result = await run();
    expect(said(result)).toContain("deploy-commit-guard:");
  });
});

describe("the commit is behind the branch", () => {
  beforeEach(() => {
    fixture.state = "behind";
    fixture.tip = TIP;
  });

  // THE CASE THAT MADE EQUALITY THE WRONG QUESTION. paths-ignore means a
  // documentation-only merge creates no run of its own, so it moves the branch
  // while leaving the code deploy in flight as the only run there is. Refusing
  // here would ship nothing at all.
  it("deploys for a first attempt of a push", async () => {
    const result = await run(MERGE);
    expect(result.status).toBe(0);
    expect(said(result)).toContain("behind main");
  });

  // Somebody pressed a button asking for THAT commit, so behind is a rollback
  // request.
  it("refuses a re-run", async () => {
    const result = await run(RERUN);
    expect(result.status).toBe(1);
    expect(said(result)).toContain("REFUSED");
    expect(said(result)).toContain(SHA);
    expect(said(result)).toContain(TIP);
  });

  it("refuses a manual dispatch", async () => {
    expect((await run(DISPATCH)).status).toBe(1);
  });

  it("says nothing was deployed and what to do instead", async () => {
    const result = await run(RERUN);
    expect(said(result)).toContain("Nothing was deployed");
    expect(said(result)).toContain("Actions tab");
  });
});

describe("the branch does not contain the commit", () => {
  // `ahead` has two causes and the answer cannot tell them apart: a replica
  // still serving the previous head, or the branch reset back to an ancestor.
  // The second is a rollback in progress, and deploying over it re-ships what
  // was removed along with its migration, so both are refused. An earlier
  // version deployed on `ahead` reasoning only about the first. (review: codex)
  beforeEach(() => {
    fixture.state = "ahead";
    fixture.tip = TIP;
  });

  it.each([
    ["a first attempt of a push", MERGE],
    ["a re-run", RERUN],
    ["a manual dispatch", DISPATCH],
  ])("refuses %s", async (_label, how) => {
    const result = await run(how);
    expect(result.status).toBe(1);
    expect(said(result)).toContain("AHEAD of main");
  });

  it("names a reset as the likely cause and says how to recover", async () => {
    const result = await run(MERGE);
    expect(said(result)).toContain("reset back");
    expect(said(result)).toContain("Actions tab");
  });
});

describe("the commit has diverged from the branch", () => {
  beforeEach(() => {
    fixture.state = "diverged";
    fixture.tip = TIP;
  });

  // The one the earlier design missed entirely. A force-push or reset moved the
  // branch out from under this commit, so no later run will deploy over it and
  // its migration is about to be applied. Refused however the run was created,
  // and that is the difference from `behind`.
  it("refuses a first attempt of a push, unlike behind", async () => {
    const result = await run(MERGE);
    expect(result.status).toBe(1);
    expect(said(result)).toContain("NOT on main");
  });

  it("refuses a re-run", async () => {
    expect((await run(RERUN)).status).toBe(1);
  });

  it("refuses a manual dispatch", async () => {
    expect((await run(DISPATCH)).status).toBe(1);
  });

  // The operator needs to know which incident this is: narrowly avoiding a
  // rollback and standing on a rewritten branch need different responses.
  it("says the branch was moved rather than merely advanced", async () => {
    const result = await run(MERGE);
    expect(said(result)).toContain("moved or rewritten");
  });
});

describe("an answer that cannot be read", () => {
  // Asymmetric on purpose, and this is the whole liveness argument. A re-run or
  // dispatch could be asking for an older commit, so an unreadable answer
  // blocks. An ordinary merge deployed with nothing checked before this guard
  // existed, so blocking it would make the guard the reason production cannot
  // be updated during a GitHub incident.
  it.each([
    ["a list instead of a comparison", { notAnObject: true }],
    ["a body that is not JSON", { notJson: true }],
    ["no branch commit", { noTip: true }],
    ["an unknown comparison status", { state: "sideways" }],
    ["a hung request", { hangs: true }],
    ["a stalled body", { stallsBody: true }],
    ["a permanent server error", { status: 503 }],
  ])("blocks a re-run on %s", async (_label, patch) => {
    Object.assign(fixture, patch);
    const result = await run(RERUN);
    expect(result.status).toBe(2);
    expect(said(result)).not.toContain("REFUSED");
  });

  it("deploys a first-attempt push anyway, loudly", async () => {
    fixture.hangs = true;
    const result = await run(MERGE);
    expect(result.status).toBe(0);
    expect(said(result)).toContain("::warning::");
    expect(said(result)).toContain("without checking it");
  });

  it("blocks a manual dispatch", async () => {
    fixture.hangs = true;
    expect((await run(DISPATCH)).status).toBe(2);
  });
});

describe("telling a broken guard apart from a passing blip", () => {
  // A missing token, a rename or an unknown commit fails on EVERY run. Calling
  // that transient would make this a permanent outage wearing the message of a
  // blip, so each kind gets its own advice line. An earlier version set a
  // `kind` field and never read it, so the distinction reached nobody.
  it.each([401, 404, 403])(
    "names itself as misconfigured on HTTP %i",
    async (status) => {
      fixture.status = status;
      const result = await run(RERUN);
      expect(result.status).toBe(2);
      expect(said(result)).toContain("misconfigured");
      expect(said(result)).toContain("will fail on every run");
    },
  );

  it("does not retry a configuration failure", async () => {
    fixture.status = 404;
    await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(comparisons()).toHaveLength(1);
  });

  it("calls a server error transient and says re-running is safe", async () => {
    fixture.status = 500;
    const result = await run(RERUN);
    expect(result.status).toBe(2);
    expect(said(result)).not.toContain("misconfigured");
    expect(said(result)).toContain("Re-running this job is safe");
  });

  // A 403 carrying rate-limit headers with a NON-zero remaining count is a
  // permission failure, not a rate limit. Without this the `=== "0"` comparison
  // is unfalsifiable: relaxing it to `!== null` retried a plain permission 403
  // three times and reported it as transient. (review: testing, by mutation)
  it("does not mistake a permission 403 for a rate limit", async () => {
    fixture.status = 403;
    fixture.headers = { "x-ratelimit-remaining": "4999" };
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(result.status).toBe(2);
    expect(said(result)).toContain("misconfigured");
    expect(comparisons()).toHaveLength(1);
  });
});

describe("a branch rewritten onto unrelated history", () => {
  // IT DOES NOT ANSWER `diverged`. It answers 404 with "No common ancestor",
  // which every other 404 here is treated as unreadable, so a first attempt of
  // a push fell through to the fail-open path and deployed the orphaned commit.
  // That is the one verdict this guard refuses unconditionally, reached through
  // the door meant for API failures. (review: codex)
  beforeEach(() => {
    fixture.status = 404;
    fixture.message =
      "No common ancestor between main and 0000000000000000000000000000000000000000.";
  });

  it.each([
    ["a first attempt of a push", MERGE],
    ["a re-run", RERUN],
    ["a manual dispatch", DISPATCH],
  ])("refuses %s rather than failing open", async (_label, how) => {
    const result = await run(how);
    expect(result.status).toBe(1);
    expect(said(result)).toContain("no common ancestor");
    expect(said(result)).toContain("REFUSED");
    expect(said(result)).not.toContain("::warning::");
  });

  it("is not reported as a misconfigured guard", async () => {
    const result = await run(MERGE);
    expect(said(result)).not.toContain("misconfigured");
  });

  // An ordinary 404 stays unreadable, so the new branch cannot swallow the
  // missing-token case.
  it("leaves an ordinary 404 as undecidable", async () => {
    fixture.message = "Not Found";
    const result = await run(RERUN);
    expect(result.status).toBe(2);
    expect(said(result)).toContain("misconfigured");
  });
});

describe("bounded retries", () => {
  it("recovers when a transient failure clears", async () => {
    fixture.failuresFirst = 2;
    fixture.failureStatus = 500;
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(result.status).toBe(0);
    expect(comparisons()).toHaveLength(3);
  });

  // Pins the count. Deleting the loop and keeping one attempt measures
  // identical on every other test here.
  it("stops after the attempts it was given", async () => {
    fixture.status = 503;
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(result.status).toBe(2);
    expect(comparisons()).toHaveLength(3);
  });

  // The retry inside the CATCH, which is a different branch from an HTTP
  // status. Every earlier retry test drove statuses, and the two that reached
  // the catch ran with one attempt, so deleting this branch entirely left the
  // whole suite green. (review: testing, by mutation)
  it("retries a request that never answered", async () => {
    fixture.hangsFirst = 1;
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
    expect(comparisons()).toHaveLength(2);
  });

  // Both halves of the rate-limit discriminator, separately. Every 403 fixture
  // used to carry the remaining-count header, so the `retry-after` half of the
  // `||` was never the reason a retry happened and deleting it stayed green.
  it("retries a 403 that carries only retry-after", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 403;
    fixture.headers = { "retry-after": "1" };
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
    expect(comparisons()).toHaveLength(2);
  });

  it("retries a 403 that carries only an exhausted rate limit", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 403;
    fixture.headers = { "x-ratelimit-remaining": "0" };
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
  });

  // A SECONDARY rate limit can arrive with neither header, and calling it a
  // configuration failure tells the operator every future run will fail.
  it("retries a headerless secondary rate limit", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 403;
    fixture.message = "You have exceeded a secondary rate limit.";
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
    expect(comparisons()).toHaveLength(2);
  });

  it("retries a 429", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 429;
    const result = await run({ ...RERUN, DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
  });

  // The wait itself is asserted against `backoffMs` directly, below. Proving it
  // through the command would mean the test actually sleeping for the capped
  // 30 seconds, which is six times this package's whole budget: the log line
  // is printed before the sleep, but `run` resolves on exit.
  it("says how long it is waiting, so the number is observable", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 429;
    const result = await run({
      ...RERUN,
      DEPLOY_GUARD_ATTEMPTS: "2",
      DEPLOY_GUARD_DELAY_MS: "0",
    });
    expect(said(result)).toContain("waiting 0ms");
    expect(result.status).toBe(0);
  });
});

describe("the retry loop, with the sleep recorded", () => {
  // CALLED DIRECTLY, with the sleep seam the command already exports and the
  // suite never used. Four things were measured surviving the spawned suite
  // whole, because a spawn can only observe an exit code and a log line: the
  // backoff being replaced by the flat delay, the token scrub being made the
  // identity, the redirect refusal being turned back into following, and either
  // request header being dropped.
  const directEnv = (
    overrides: Record<string, string | undefined> = {},
  ): Record<string, string> => {
    const env: Record<string, string> = {
      GITHUB_API_URL: base,
      GITHUB_REPOSITORY: "owner/name",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: SHA,
      GITHUB_TOKEN: "test-token",
      GITHUB_EVENT_NAME: "push",
      GITHUB_RUN_ATTEMPT: "2",
      DEPLOY_GUARD_TEST: "1",
      DEPLOY_GUARD_ATTEMPTS: "2",
      DEPLOY_GUARD_DELAY_MS: "0",
      DEPLOY_GUARD_TIMEOUT_MS: "300",
    };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return env;
  };

  const called = async (
    env: Record<string, string>,
  ): Promise<{ code: number; waits: number[]; out: string }> => {
    const waits: number[] = [];
    let out = "";
    const code = await guard.run(
      env,
      (line: string) => (out += `${line}\n`),
      (line: string) => (out += `${line}\n`),
      async (ms: number) => void waits.push(ms),
    );
    return { code, waits, out };
  };

  it("waits as long as the server asked", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 429;
    fixture.headers = { "retry-after": "12" };
    const { code, waits } = await called(directEnv());
    expect(code).toBe(0);
    expect(waits).toEqual([12000]);
  });

  // The only thing that makes the cap load-bearing on the real path.
  it("caps a hostile retry-after", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 429;
    fixture.headers = { "retry-after": "9999" };
    const { code, waits } = await called(directEnv());
    expect(code).toBe(0);
    expect(waits).toEqual([30000]);
  });

  it("uses the plain delay when the server asked for nothing", async () => {
    fixture.failuresFirst = 1;
    fixture.failureStatus = 500;
    const { waits } = await called(directEnv({ DEPLOY_GUARD_DELAY_MS: "250" }));
    expect(waits).toEqual([250]);
  });

  // undici puts an offending header VALUE in its own error message, so a token
  // carrying a control character is the case the scrub exists for. The earlier
  // assertion drove a hung request, whose abort message never contains it, so
  // making the scrub the identity function changed nothing.
  it("scrubs the token out of a message that really contains it", async () => {
    const { code, out } = await called(
      directEnv({ GITHUB_TOKEN: "canary\u0000token" }),
    );
    expect(code).toBe(2);
    expect(out).not.toContain("canary");
    expect(out).toContain("***");
  });

  // A comparison has no legitimate redirect, and following one would follow it
  // while holding a credential. The target answers a usable comparison, so a
  // guard that followed would exit 0 and this asserts it does not.
  it("refuses a redirect rather than following it", async () => {
    fixture.redirectsTo = "/elsewhere";
    const { code } = await called(directEnv({ DEPLOY_GUARD_ATTEMPTS: "1" }));
    expect(code).toBe(2);
    expect(received.some((r) => r.url === "/elsewhere")).toBe(false);
  });

  it("identifies itself and pins the api version", async () => {
    await called(directEnv());
    const first = comparisons()[0];
    expect(first?.headers["user-agent"]).toContain("tme-deploy-commit-guard");
    expect(first?.headers["x-github-api-version"]).toBe("2022-11-28");
  });
});

describe("it will not start without the things it decides with", () => {
  // GITHUB_API_URL has no default ON PURPOSE, unlike the sibling script. This
  // command is spawned by a test suite on machines where `gh` is logged in, and
  // a default host would turn a broken fixture into a live read of a private
  // repository.
  it("refuses to run with no api base rather than guessing one", async () => {
    const result = await run({ GITHUB_API_URL: undefined });
    expect(result.status).toBe(2);
    expect(said(result)).toContain("GITHUB_API_URL");
  });

  it.each([
    ["GITHUB_REPOSITORY", "not-owner-slash-name"],
    ["GITHUB_REPOSITORY", "/name"],
    ["GITHUB_REPOSITORY", "owner/"],
    ["GITHUB_REPOSITORY", "owner/name/extra"],
    ["GITHUB_SHA", "abc123"],
    ["GITHUB_REF", "refs/tags/v2026.01.01"],
    ["GITHUB_RUN_ATTEMPT", "not-a-number"],
    ["GITHUB_RUN_ATTEMPT", "0"],
    ["GITHUB_RUN_ATTEMPT", "-1"],
    ["GITHUB_RUN_ATTEMPT", "1.5"],
  ])("refuses to decide when %s is %s", async (name, value) => {
    const result = await run({ [name]: value });
    expect(result.status).toBe(2);
    expect(said(result)).toContain("deploy-commit-guard:");
    // Every one of these fails on every run until somebody changes something,
    // so they all carry the config advice rather than "try again". Two of them
    // were left on the default kind, which said the opposite.
    expect(said(result)).toContain("will fail on every run");
    // And nothing is asked before the environment makes sense.
    expect(comparisons()).toHaveLength(0);
  });

  it.each([
    "GITHUB_REPOSITORY",
    "GITHUB_SHA",
    "GITHUB_TOKEN",
    "GITHUB_EVENT_NAME",
    "GITHUB_RUN_ATTEMPT",
  ])("refuses to decide when %s is absent", async (name) => {
    expect((await run({ [name]: undefined })).status).toBe(2);
  });
});

describe("containment and authentication", () => {
  // A SOURCE SCAN, because the assertion this replaced could not fail.
  // `req.url` from a node server is origin-form for everything undici sends, so
  // "every recorded url is relative" was true no matter what, and it could only
  // ever inspect requests that ARRIVED: a mutant making one loopback call and
  // one call to the real API passed it. (review: testing)
  it("contains no absolute url at all, so there is no host to fall back to", () => {
    const source = readFileSync(SCRIPT, "utf8");
    const withoutComments = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(withoutComments).not.toMatch(/https?:\/\//);
  });

  // Deleting the authorization header has to fail something. Against a private
  // repository an unauthenticated read is a 404, so without this the only
  // symptom would be a guard that always exits 2.
  it("authenticates the comparison", async () => {
    const result = await run();
    expect(result.status).toBe(0);
    expect(comparisons()).toHaveLength(1);
    expect(comparisons()[0]?.headers["authorization"]).toBe(
      "Bearer test-token",
    );
  });

  it("keeps the token out of its output", async () => {
    fixture.hangs = true;
    const result = await run({ ...RERUN, GITHUB_TOKEN: "canary-token" });
    expect(said(result)).not.toContain("canary-token");
  });
});

describe("the decisions, directly", () => {
  // These exist because a spawn cannot reach them. Each one below was verified
  // to survive the spawned suite as a mutation before it was written.

  describe("isRerunOrDispatch", () => {
    it.each([
      ["push", 1, false],
      ["push", 2, true],
      ["push", 7, true],
      ["workflow_dispatch", 1, true],
      ["workflow_dispatch", 2, true],
      ["schedule", 1, true],
    ])("%s attempt %i", (eventName, attempt, expected) => {
      expect(isRerunOrDispatch({ eventName, attempt })).toBe(expected);
    });
  });

  describe("backoffMs", () => {
    const headers = (entries: Record<string, string>): Headers =>
      new Headers(entries);

    it("falls back to the plain delay when the server said nothing", () => {
      expect(backoffMs(headers({}), 3000)).toBe(3000);
    });

    // GitHub's secondary rate limit asks for tens of seconds and retrying
    // inside that window can extend the block, so the header wins over the
    // plain delay when it is longer.
    it("honours retry-after when it is longer than the delay", () => {
      expect(backoffMs(headers({ "retry-after": "12" }), 3000)).toBe(12000);
    });

    it("keeps the delay as a floor when retry-after is shorter", () => {
      expect(backoffMs(headers({ "retry-after": "1" }), 3000)).toBe(3000);
    });

    // The cap is what stops honouring the header from becoming the thing that
    // holds the deploy concurrency group.
    it("caps a hostile retry-after at 30 seconds", () => {
      expect(backoffMs(headers({ "retry-after": "9999" }), 3000)).toBe(30000);
    });

    it("uses the rate limit reset when there is no retry-after", () => {
      const soon = Math.floor((Date.now() + 8000) / 1000);
      const wait = backoffMs(
        headers({ "x-ratelimit-reset": String(soon) }),
        100,
      );
      expect(wait).toBeGreaterThan(3000);
      expect(wait).toBeLessThanOrEqual(30000);
    });

    it("ignores a reset that has already passed", () => {
      const past = Math.floor((Date.now() - 60000) / 1000);
      expect(
        backoffMs(headers({ "x-ratelimit-reset": String(past) }), 250),
      ).toBe(250);
    });

    it.each(["", "not-a-number", "-5"])(
      "ignores an unusable retry-after (%s)",
      (value) => {
        expect(backoffMs(headers({ "retry-after": value }), 250)).toBe(250);
      },
    );
  });

  describe("readEnv", () => {
    const sound = {
      GITHUB_API_URL: "https://api.example.test",
      GITHUB_REPOSITORY: "owner/name",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: SHA,
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_NAME: "push",
      GITHUB_RUN_ATTEMPT: "1",
    };

    // THE VALUES PRODUCTION ACTUALLY RUNS WITH. The spawn harness injects all
    // three tunables on every run, so nothing else in this file reads the
    // defaults. Measured: turning the default deadline into 0, which aborts
    // every request in production and blocks every deploy, and the default
    // attempts into 1, both left the entire spawned suite green.
    it("defaults to three attempts, a 3s wait and a 10s deadline", () => {
      const cfg = readEnv({ ...sound });
      expect(cfg.attempts).toBe(3);
      expect(cfg.delayMs).toBe(3000);
      expect(cfg.timeoutMs).toBe(10000);
    });

    // The knobs are the shape of a repository-level Actions variable, which
    // lands in the runner environment. Without the opt-in they are ignored, so
    // one of those cannot retune the guard in production.
    it("ignores the tunables without the test opt-in", () => {
      const cfg = readEnv({
        ...sound,
        DEPLOY_GUARD_ATTEMPTS: "99",
        DEPLOY_GUARD_DELAY_MS: "1",
        DEPLOY_GUARD_TIMEOUT_MS: "1",
      });
      expect(cfg.attempts).toBe(3);
      expect(cfg.timeoutMs).toBe(10000);
    });

    it("honours them with it", () => {
      const cfg = readEnv({
        ...sound,
        DEPLOY_GUARD_TEST: "1",
        DEPLOY_GUARD_ATTEMPTS: "5",
        DEPLOY_GUARD_TIMEOUT_MS: "50",
      });
      expect(cfg.attempts).toBe(5);
      expect(cfg.timeoutMs).toBe(50);
    });

    // Zero is a legal wait and the harness injects it. Rejecting it as "not
    // positive" substituted the 3s default, so three attempts slept for six
    // seconds and the retry tests failed as timeouts rather than as anything
    // about retrying. A deadline of zero is not legal: it aborts everything.
    it("accepts a wait of zero but not a deadline of zero", () => {
      const both = {
        ...sound,
        DEPLOY_GUARD_TEST: "1",
        DEPLOY_GUARD_DELAY_MS: "0",
        DEPLOY_GUARD_TIMEOUT_MS: "0",
      };
      expect(readEnv(both).delayMs).toBe(0);
      expect(readEnv(both).timeoutMs).toBe(10000);
    });

    it("splits the repository into owner and name", () => {
      const cfg = readEnv({
        ...sound,
        GITHUB_REPOSITORY: "some-org/some.repo",
      });
      expect(cfg.owner).toBe("some-org");
      expect(cfg.repo).toBe("some.repo");
    });

    it("strips a trailing slash from the api base", () => {
      expect(
        readEnv({ ...sound, GITHUB_API_URL: "https://x.test//" }).apiUrl,
      ).toBe("https://x.test");
    });

    it.each([
      ["owner/na me", "a space"],
      ["owner/na?me", "a query"],
      ["owner/..", "dot segments"],
      ["owner/name/extra", "an extra segment"],
    ])("refuses the repository %s (%s)", (repository) => {
      expect(() =>
        readEnv({ ...sound, GITHUB_REPOSITORY: repository }),
      ).toThrow();
    });
  });
});

describe("it does nothing at all when it is merely imported", () => {
  // The direction no spawn of the command can reach. If the entry-point
  // condition were deleted, running it would still work and every test above
  // would still pass, while importing it would run the guard and set an exit
  // code inside whatever imported it. This file imports it at the top, so a
  // regression here would also poison the suite.
  it("exports without deciding anything", async () => {
    const importer = path.join(
      HERE,
      "..",
      `.deploy-guard-import-probe-${process.pid}.mjs`,
    );
    writeFileSync(
      importer,
      `import * as guard from ${JSON.stringify(SCRIPT)};\n` +
        `console.log("imported", typeof guard.run);\n`,
    );
    try {
      const result = await new Promise<{ status: number | null; out: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [importer], {
            env: { PATH: process.env["PATH"] ?? "" },
          });
          let out = "";
          child.stdout.on("data", (c) => (out += c));
          child.stderr.on("data", (c) => (out += c));
          child.on("error", reject);
          child.on("close", (status) => resolve({ status, out }));
        },
      );
      expect(result.status).toBe(0);
      expect(result.out).toContain("imported function");
      expect(result.out).not.toContain("deploy-commit-guard:");
    } finally {
      rmSync(importer, { force: true });
    }
  });
});
