import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Guards `scripts/deploy-commit-guard.mjs`, the step that stands between a
 * superseded commit and production.
 *
 * THE SUBJECT IS THE REAL COMMAND, spawned the way the workflow spawns it. Same
 * design as `release-tag.test.ts` and for the same reason: everything
 * interesting here is in how a request is built and how a response is
 * classified, so a test that imported a helper could pass while the command the
 * deploy job runs was broken. The seam is the API base url, a `node:http`
 * server on loopback stands in for GitHub, and the assertions are about the
 * requests that server received.
 *
 * THE CHILD ENVIRONMENT IS AN EXPLICIT ALLOWLIST, not a spread of the ambient
 * one with deletions. On a developer machine `gh` is authenticated, so a mutant
 * that fell back to a default host would read the client's private repository
 * from the test suite. The guard refuses to start without `GITHUB_API_URL` for
 * the same reason, and one test below pins that.
 *
 * Two things this file cannot do, said out loud so nobody reads more into a
 * green run. It cannot observe a workflow run, so "the deploy step never ran"
 * is not assertable here; the ordering lives in `check-deploy-workflow.test.ts`
 * instead. And a loopback server proves every request the subject MADE was
 * relative, which is containment, not proof that egress is impossible.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "../deploy-commit-guard.mjs");

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
/**
 * Differs from SHA only in the LAST character.
 *
 * Its whole job is to kill a prefix comparison. A fixture that differs in the
 * first character cannot tell `===` from `startsWith`, or from a comparison
 * that slices to the short form the way a person reads a sha.
 */
const NEARLY_SHA = "a".repeat(39) + "b";

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

interface Fixture {
  /** The tip to answer with. */
  tip?: string;
  /** Status for the branch read. Defaults to 200. */
  status?: number;
  /** Headers to send alongside a non-200, to model a rate limit. */
  headers?: Record<string, string>;
  /**
   * Fail this many times with `failureStatus` before answering normally.
   *
   * Separate from `status` deliberately. Reusing one field for both the
   * transient failures and the steady state meant a fixture could never
   * RECOVER, so the three retry tests measured a permanent failure and looked
   * like a broken retry loop.
   */
  failuresFirst?: number;
  /** The status the first `failuresFirst` answers carry. Defaults to 500. */
  failureStatus?: number;
  /** Answer 200 with a list rather than one branch. */
  notAnObject?: boolean;
  /** Answer 200 with a body that is not JSON at all. */
  notJson?: boolean;
  /** Answer 200 with an object carrying no usable commit sha. */
  noSha?: boolean;
  /** Never answer, to model a hung connection. */
  hangs?: boolean;
  /** Send headers and then stall the body, which is a different code path. */
  stallsBody?: boolean;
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

    if (fixture.hangs === true) return;
    if (fixture.stallsBody === true) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"commit":');
      return;
    }

    if ((fixture.failuresFirst ?? 0) > 0) {
      fixture.failuresFirst = (fixture.failuresFirst ?? 0) - 1;
      res.writeHead(fixture.failureStatus ?? 500, {
        "content-type": "application/json",
        ...(fixture.headers ?? {}),
      });
      res.end(JSON.stringify({ message: "later" }));
      return;
    }

    const status = fixture.status ?? 200;
    if (status !== 200) {
      res.writeHead(status, {
        "content-type": "application/json",
        ...(fixture.headers ?? {}),
      });
      res.end(JSON.stringify({ message: "no" }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    if (fixture.notJson === true) {
      res.end("{not json at all");
      return;
    }
    if (fixture.notAnObject === true) {
      res.end(JSON.stringify([{ commit: { sha: fixture.tip ?? SHA } }]));
      return;
    }
    if (fixture.noSha === true) {
      res.end(JSON.stringify({ commit: { sha: "abc123" } }));
      return;
    }
    res.end(
      JSON.stringify({ name: "main", commit: { sha: fixture.tip ?? SHA } }),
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
 * ASYNCHRONOUS. `spawnSync` deadlocks against a loopback server that lives in
 * this process, which `release-tag.test.ts` documents having measured: the
 * child waits on a request this process can no longer answer, and every
 * assertion reports an empty stdout and a null status.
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
    // A re-run, so the tip is read. The path that skips the read has to say so
    // explicitly, which keeps "it checked" from being the accident of a default.
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ATTEMPT: "2",
    // Retrying is behaviour with its own tests below. Leaving it on by default
    // would only make every failure case wait.
    DEPLOY_GUARD_ATTEMPTS: "1",
    DEPLOY_GUARD_DELAY_MS: "0",
    DEPLOY_GUARD_TIMEOUT_MS: "2000",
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

/** Both streams, because the verdict is on stdout and the refusal on stderr. */
const said = (r: { stdout: string; stderr: string }): string =>
  `${r.stdout}${r.stderr}`;

const branchReads = (): Recorded[] =>
  received.filter((r) => r.url.includes("/branches/"));

describe("a run that cannot be pinned to a stale commit", () => {
  // The dominant path: an ordinary merge. It must not read the tip at all, and
  // that is a correctness requirement rather than an optimisation. The workflow
  // ignores pushes that touch only documentation, so such a push creates no
  // run; comparing against the tip here would refuse the only run in flight
  // and ship nothing.
  it("deploys a first-attempt push without reading the tip", async () => {
    fixture.tip = OTHER_SHA;
    const result = await run({
      GITHUB_EVENT_NAME: "push",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(result.status).toBe(0);
    expect(branchReads()).toHaveLength(0);
  });

  // A pass must be distinguishable from a command that never ran. An exit of 0
  // with no output is exactly what a broken entry-point condition produces, and
  // this repository has shipped that defect before.
  it("says so, so a silent exit cannot be mistaken for a pass", async () => {
    const result = await run({
      GITHUB_EVENT_NAME: "push",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(said(result)).toContain("deploy-commit-guard:");
    expect(said(result)).toContain("Not reading the tip");
  });

  // The skip is on BOTH conditions. Attempt alone would let a manual dispatch
  // through, and the event alone would let a re-run through, which is the case
  // the whole guard exists for.
  it("still reads the tip for a re-run of a push", async () => {
    fixture.tip = SHA;
    const result = await run({
      GITHUB_EVENT_NAME: "push",
      GITHUB_RUN_ATTEMPT: "2",
    });
    expect(result.status).toBe(0);
    expect(branchReads()).toHaveLength(1);
  });

  it("still reads the tip for a first-attempt manual dispatch", async () => {
    fixture.tip = SHA;
    const result = await run({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(result.status).toBe(0);
    expect(branchReads()).toHaveLength(1);
  });
});

describe("the refusal", () => {
  it("refuses when the tip has moved, and names both commits", async () => {
    fixture.tip = OTHER_SHA;
    const result = await run();
    expect(result.status).toBe(1);
    expect(said(result)).toContain("REFUSED");
    expect(said(result)).toContain(SHA);
    expect(said(result)).toContain(OTHER_SHA);
  });

  // Somebody pressed a button expecting a deploy. A refusal that does not say
  // what to press instead is a dead end, and the recovery is not obvious: it is
  // a fresh run on the branch, not another press of the same button.
  it("says nothing was deployed and what to do instead", async () => {
    fixture.tip = OTHER_SHA;
    const result = await run();
    expect(said(result)).toContain("Nothing was deployed");
    expect(said(result)).toContain("Actions tab");
  });

  it("refuses a superseded manual dispatch too", async () => {
    fixture.tip = OTHER_SHA;
    const result = await run({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(result.status).toBe(1);
  });

  // Kills a prefix comparison, and a comparison that shortens either side to
  // the form a person reads. Differing in the last character only is the case
  // every other fixture here would pass.
  it("refuses a tip that differs only in the final character", async () => {
    fixture.tip = NEARLY_SHA;
    const result = await run();
    expect(result.status).toBe(1);
  });
});

describe("comparing the two commits", () => {
  it("deploys when they match", async () => {
    fixture.tip = SHA;
    const result = await run();
    expect(result.status).toBe(0);
    expect(said(result)).toContain("is the tip of main");
  });

  // The two sides arrive from different places and either can be upper case.
  // Refusing on case alone would block a legitimate deploy, which is the
  // failure direction that stops all shipping.
  it("ignores case, because the two sides come from different places", async () => {
    fixture.tip = SHA.toUpperCase();
    const result = await run();
    expect(result.status).toBe(0);
  });
});

describe("a tip that cannot be read is not a tip that moved", () => {
  // Every case here is exit 2, never 1. Reporting "your commit is stale" when
  // the truth is "I could not tell" is a plausible sounding lie, and it sends
  // the reader to the wrong place.
  it("refuses to decide on a list instead of one branch", async () => {
    fixture.notAnObject = true;
    const result = await run();
    expect(result.status).toBe(2);
  });

  it("refuses to decide on a body that is not JSON", async () => {
    fixture.notJson = true;
    expect((await run()).status).toBe(2);
  });

  it("refuses to decide when the sha is not a commit", async () => {
    fixture.noSha = true;
    const result = await run();
    expect(result.status).toBe(2);
    expect(said(result)).not.toContain("REFUSED");
  });

  it("refuses to decide when the request hangs", async () => {
    fixture.hangs = true;
    expect((await run()).status).toBe(2);
  });

  // Headers then silence is a different code path from no answer at all: the
  // deadline has to cover reading the body, not just getting a response object.
  it("refuses to decide when the body stalls", async () => {
    fixture.stallsBody = true;
    expect((await run()).status).toBe(2);
  });
});

describe("telling a broken guard apart from a moved commit", () => {
  // A missing token, a rename or a deleted branch fails on EVERY run. Treating
  // that as a transient blip would make this a permanent outage wearing the
  // message of a stale commit, so it gets its own sentence.
  it.each([401, 404, 403])(
    "names itself as misconfigured on HTTP %i",
    async (status) => {
      fixture.status = status;
      const result = await run();
      expect(result.status).toBe(2);
      expect(said(result)).toContain("misconfigured");
    },
  );

  it("does not retry a configuration failure", async () => {
    fixture.status = 404;
    await run({ DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(branchReads()).toHaveLength(1);
  });

  it("does not call a transient failure misconfigured", async () => {
    fixture.status = 500;
    const result = await run();
    expect(result.status).toBe(2);
    expect(said(result)).not.toContain("misconfigured");
  });
});

describe("bounded retries", () => {
  it("recovers when a transient failure clears", async () => {
    fixture.tip = SHA;
    fixture.failuresFirst = 2;
    fixture.failureStatus = 500;
    const result = await run({ DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(result.status).toBe(0);
    expect(branchReads()).toHaveLength(3);
  });

  // Pins the count. Without this, deleting the loop and keeping one attempt
  // measures identical on every other test in this file.
  it("stops after the attempts it was given", async () => {
    fixture.status = 503;
    const result = await run({ DEPLOY_GUARD_ATTEMPTS: "3" });
    expect(result.status).toBe(2);
    expect(branchReads()).toHaveLength(3);
  });

  // A 403 is both a permission failure and a rate limit, and they need
  // opposite treatment. The headers are the only thing that separates them, so
  // both directions are pinned: this one retries, the one above does not.
  it("retries a 403 that is a rate limit", async () => {
    fixture.tip = SHA;
    fixture.failuresFirst = 1;
    fixture.failureStatus = 403;
    fixture.headers = { "x-ratelimit-remaining": "0" };
    const result = await run({ DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
    expect(branchReads()).toHaveLength(2);
  });

  it("retries a 429", async () => {
    fixture.tip = SHA;
    fixture.failuresFirst = 1;
    fixture.failureStatus = 429;
    const result = await run({ DEPLOY_GUARD_ATTEMPTS: "2" });
    expect(result.status).toBe(0);
  });
});

describe("it will not start without the things it decides with", () => {
  // GITHUB_API_URL has no default ON PURPOSE, unlike the sibling script. This
  // command is spawned by a test suite on machines where `gh` is logged in, and
  // a default host would turn a broken fixture into a live read of the client's
  // private repository.
  it("refuses to run with no api base rather than guessing one", async () => {
    const result = await run({ GITHUB_API_URL: undefined });
    expect(result.status).toBe(2);
    expect(said(result)).toContain("GITHUB_API_URL");
  });

  it.each([
    ["GITHUB_REPOSITORY", "not-owner-slash-name"],
    ["GITHUB_SHA", "abc123"],
    ["GITHUB_REF", "refs/tags/v2026.01.01"],
    ["GITHUB_RUN_ATTEMPT", "not-a-number"],
  ])("refuses to decide when %s is unusable", async (name, value) => {
    const result = await run({ [name]: value });
    expect(result.status).toBe(2);
    expect(said(result)).toContain("deploy-commit-guard:");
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
  // Asserted rather than assumed. If the command ever addressed an absolute
  // url, this suite would be reading a real repository and nothing else here
  // would notice.
  it("addresses every request to the injected base", async () => {
    fixture.tip = SHA;
    await run();
    expect(received.length).toBeGreaterThan(0);
    for (const request of received) {
      expect(request.url.startsWith("http")).toBe(false);
    }
  });

  // Deleting the authorization header entirely has to fail something. Against a
  // private repository an unauthenticated read is a 404, so without this the
  // only symptom would be a guard that always exits 2.
  it("authenticates the branch read", async () => {
    fixture.tip = SHA;
    const result = await run({ GITHUB_TOKEN: "canary-token" });
    expect(result.status).toBe(0);
    const reads = branchReads();
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.headers["authorization"]).toBe("Bearer canary-token");
    }
  });

  it("reads the branch named by the ref it was given", async () => {
    fixture.tip = SHA;
    await run({ GITHUB_REF: "refs/heads/release-train" });
    expect(branchReads()[0]?.url).toContain("/branches/release-train");
  });
});

describe("it does nothing at all when it is merely imported", () => {
  // The direction no spawn of the command itself can reach. If the entry-point
  // condition were deleted, running it would still work and every test above
  // would still pass, while importing it would run the guard and set an exit
  // code inside whatever imported it.
  it("exports without deciding anything", async () => {
    const importer = path.join(HERE, "..", `import-probe-${process.pid}.mjs`);
    writeFileSync(
      importer,
      `import * as guard from ${JSON.stringify(SCRIPT)};\n` +
        `console.log("imported", typeof guard.run);\n`,
    );
    try {
      const result = await new Promise<{
        status: number | null;
        out: string;
      }>((resolve, reject) => {
        const child = spawn(process.execPath, [importer], {
          env: { PATH: process.env["PATH"] ?? "" },
        });
        let out = "";
        child.stdout.on("data", (c) => (out += c));
        child.stderr.on("data", (c) => (out += c));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, out }));
      });
      expect(result.status).toBe(0);
      expect(result.out).toContain("imported function");
      expect(result.out).not.toContain("deploy-commit-guard:");
    } finally {
      rmSync(importer, { force: true });
    }
  });
});
