import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Guards `scripts/release-tag.mjs`, the step that names a production release.
 *
 * THE SUBJECT IS THE REAL COMMAND, spawned the way CI spawns it, not an
 * imported helper. That is deliberate and it is the whole design of this file:
 * a test that imports a function can pass while the command CI actually runs is
 * broken, and every interesting bug in this script lives in how it builds a
 * request rather than in a pure function. The three inputs that look pure (the
 * date, the existing tags, the commit production is serving) are exactly the
 * three that arrive over the network.
 *
 * So the seam is the API BASE URL, which Actions sets on every runner. A
 * `node:http` server on loopback stands in for GitHub, the real script is
 * pointed at it, and the assertions are about THE REQUESTS THE SERVER RECEIVED.
 * Hermetic, no egress, and still end to end.
 *
 * THE CHILD ENVIRONMENT IS SCRUBBED, and that is containment rather than
 * tidiness. A bug, or one of the mutants below, that fell back to the default
 * api.github.com in a shell that happens to hold a token would create a REAL
 * TAG ON THE CLIENT'S REPOSITORY. `local-stack-gate.test.ts` builds a clean
 * child env for the same reason, after an earlier version of it wrote fixtures
 * into a developer's real database.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "../release-tag.mjs");

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

/** 2026-08-19T02:00:00Z. In Chicago that is still 2026-08-18. */
const NOW_UTC_AHEAD = Date.parse("2026-08-19T02:00:00.000Z");

interface Recorded {
  method: string;
  url: string;
  body: unknown;
  /** Recorded because nothing else here could observe authentication at all. */
  headers: Record<string, string | string[] | undefined>;
}

interface Fixture {
  /** Tags the repository already has, newest first, as the API returns them. */
  tags?: { name: string; sha: string }[];
  /** What the build stamp says is running. Defaults to the deployed sha. */
  serving?: string | null;
  /** Status for the build stamp. */
  versionStatus?: number;
  /** Fail this many probe attempts before answering, to model a cold start. */
  versionFailuresFirst?: number;
  /** Answer 200 with an unusable body this many times first. */
  versionGarbageFirst?: number;
  /** Status for POST git/refs. Defaults to 201. */
  refStatus?: number;
  /** Body for a non-201 POST git/refs. */
  refBody?: unknown;
  /** Status for POST git/tags. Defaults to 201. */
  tagObjectStatus?: number;
  /** Return a usable sha even on a non-201, to isolate the status check. */
  tagObjectShaAnyway?: boolean;
  /** Status for GET tags. Defaults to 200. */
  listStatus?: number;
  /** Answer 200 with something that is not a list. */
  listNotAList?: boolean;
  /** Never answer the tag listing at all, to model a hung connection. */
  listHangs?: boolean;
  /** Send headers and then stall the BODY, which is a different code path. */
  listStallsBody?: boolean;
  /** Names taken on the FIRST list only, to model losing a race. */
  takenOnce?: boolean;
  /** A tag that appears the moment the race is lost, as one really would. */
  appearsOnRace?: { name: string; sha: string };
}

let server: http.Server;
let base: string;
let received: Recorded[];
let fixture: Fixture;
let refCalls: number;

beforeEach(async () => {
  received = [];
  fixture = {};
  refCalls = 0;
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      let body: unknown = null;
      try {
        body = raw === "" ? null : JSON.parse(raw);
      } catch {
        body = raw;
      }
      received.push({
        method: req.method ?? "",
        url,
        body,
        headers: { ...req.headers },
      });

      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (url.startsWith("/version")) {
        if ((fixture.versionGarbageFirst ?? 0) > 0) {
          fixture.versionGarbageFirst = (fixture.versionGarbageFirst ?? 0) - 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{not json at all");
          return;
        }
        if ((fixture.versionFailuresFirst ?? 0) > 0) {
          fixture.versionFailuresFirst =
            (fixture.versionFailuresFirst ?? 0) - 1;
          send(502, { error: "cold" });
          return;
        }
        if (
          fixture.versionStatus !== undefined &&
          fixture.versionStatus !== 200
        ) {
          send(fixture.versionStatus, { error: "nope" });
          return;
        }
        const serving = fixture.serving === undefined ? SHA : fixture.serving;
        send(200, serving === null ? {} : { commit: serving, started_at: "x" });
        return;
      }

      if (req.method === "GET" && url.includes("/tags")) {
        if (fixture.listStatus !== undefined && fixture.listStatus !== 200) {
          send(fixture.listStatus, { message: "boom" });
          return;
        }
        if (fixture.listNotAList === true) {
          send(200, { message: "not a list at all" });
          return;
        }
        if (fixture.listHangs === true) {
          // Deliberately never answers. The socket is left open, which is what
          // a hung upstream looks like from here.
          return;
        }
        if (fixture.listStallsBody === true) {
          // Headers first, then nothing. A DIFFERENT path from the one above:
          // the fetch resolves, and the abort lands while the body streams.
          res.writeHead(200, { "content-type": "application/json" });
          res.write("[");
          return;
        }
        // per_page is READ, not assumed. Hardcoding 100 here made the page
        // size and the loop's termination check two halves of one decision
        // with nothing connecting them: asking for 30 while still stopping at
        // "fewer than 100" passed every assertion, and in production would
        // read only the first 30 tags.
        const params = new URL(url, base).searchParams;
        const page = Number(params.get("page") ?? "1");
        const perPage = Number(params.get("per_page") ?? "30");
        const all = (fixture.tags ?? []).map((t) => ({
          name: t.name,
          commit: { sha: t.sha },
        }));
        send(200, all.slice((page - 1) * perPage, page * perPage));
        return;
      }

      if (req.method === "POST" && url.endsWith("/git/tags")) {
        const status = fixture.tagObjectStatus ?? 201;
        // A sha is returned even on a non-201, when the fixture asks for it.
        // That combination is what makes the status check falsifiable on its
        // own: without it, a 200-with-a-sha is indistinguishable from a 201 and
        // deleting the check changes nothing any assertion can see.
        const withSha = status === 201 || fixture.tagObjectShaAnyway === true;
        send(status, withSha ? { sha: "t".repeat(40) } : { message: "no" });
        return;
      }

      if (req.method === "POST" && url.endsWith("/git/refs")) {
        refCalls += 1;
        // A race: taken the first time, free the second.
        if (fixture.takenOnce === true && refCalls === 1) {
          if (fixture.appearsOnRace !== undefined) {
            fixture.tags = [...(fixture.tags ?? []), fixture.appearsOnRace];
          }
          send(422, { message: "Reference already exists" });
          return;
        }
        const status = fixture.refStatus ?? 201;
        send(status, status === 201 ? { ref: "ok" } : (fixture.refBody ?? {}));
        return;
      }

      send(404, { message: "unexpected request" });
    });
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
 * ASYNCHRONOUS, and that is not a style choice: `spawnSync` DEADLOCKS against
 * the loopback server above. The server lives in this process, `spawnSync`
 * blocks this process until the child exits, and the child is waiting on a
 * request this process can no longer answer. Both sides wait for the timeout,
 * the child is killed with no output, and the failure looks like a broken
 * script rather than a broken harness. Measured: every assertion here reported
 * an empty stdout and a null exit status until this became `spawn`.
 */
async function run(
  overrides: Record<string, string | undefined> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // An explicit allowlist, NOT a spread of process.env with deletions. A
  // deletion list has to be kept in step with every variable the script reads,
  // and the failure mode of forgetting one is a live call to GitHub with a real
  // token.
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    GITHUB_API_URL: base,
    GITHUB_REPOSITORY: "owner/name",
    GITHUB_SHA: SHA,
    GITHUB_TOKEN: "test-token",
    VERSION_URL: `${base}/version`,
    RELEASE_TAG_NOW: String(NOW_UTC_AHEAD),
    TZ: "America/Chicago",
    // The probe retries in production, where a cold start is real. Here it
    // would only make every failure case wait, so the retry BEHAVIOUR gets its
    // own test with its own settings instead of taxing all the others.
    RELEASE_TAG_PROBE_ATTEMPTS: "1",
    RELEASE_TAG_PROBE_DELAY_MS: "0",
    RELEASE_TAG_PROBE_TIMEOUT_MS: "2000",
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

/** The bodies of every POST to a path, in order. */
function posts(suffix: string): unknown[] {
  return received
    .filter((r) => r.method === "POST" && r.url.endsWith(suffix))
    .map((r) => r.body);
}

describe("the name it chooses", () => {
  it("uses the bare date for the first release of a day", async () => {
    fixture.tags = [];
    const result = await run();
    expect(result.status).toBe(0);
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19" });
  });

  it("numbers the second release of a day .2", async () => {
    fixture.tags = [{ name: "v2026.08.19", sha: OTHER_SHA }];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19.2" });
  });

  // ONE ABOVE THE HIGHEST, not the lowest free slot. With .3 present and .2
  // deleted by a human, lowest-free would hand out .2 again: a name that
  // already meant a different commit, now pointing at a later one, and created
  // AFTER .3, so the names stop sorting in deploy order.
  it("never reuses a number that was deleted", async () => {
    fixture.tags = [
      { name: "v2026.08.19", sha: OTHER_SHA },
      { name: "v2026.08.19.3", sha: OTHER_SHA },
    ];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19.4" });
  });

  // The worst form of the same trap: with the BARE name deleted, lowest-free
  // gives the day's LAST deploy the name every reader parses as its first.
  it("does not hand the bare name to a later release of the same day", async () => {
    fixture.tags = [{ name: "v2026.08.19.2", sha: OTHER_SHA }];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19.3" });
  });

  it("ignores tags from other days", async () => {
    fixture.tags = [
      { name: "v2026.08.18.7", sha: OTHER_SHA },
      { name: "v2026.08.20.9", sha: OTHER_SHA },
    ];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19" });
  });

  it("ignores tags that are not release names", async () => {
    fixture.tags = [
      { name: "release-1", sha: OTHER_SHA },
      { name: "v2026.08.19.beta", sha: OTHER_SHA },
      { name: "v2026.08.19.01", sha: OTHER_SHA },
    ];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19" });
  });

  // The instant is frozen AND the zone pinned, and both are needed. spawnSync
  // cannot freeze the clock, and Chicago differs from UTC for only five or six
  // hours a day, so a TZ-only assertion passes by luck the other eighteen and
  // proves nothing. This instant is 02:00 UTC, which is still the 18th locally.
  it("dates the tag in UTC, not in the local zone", async () => {
    fixture.tags = [];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19" });
  });
});

describe("what it creates", () => {
  it("creates an ANNOTATED tag, pointing the ref at the tag object", async () => {
    fixture.tags = [];
    await run();
    const tagObject = posts("/git/tags")[0] as Record<string, unknown>;
    expect(tagObject).toMatchObject({ object: SHA, type: "commit" });
    expect(tagObject["tagger"]).toBeTruthy();
    // The ref must target the TAG OBJECT. Pointing it at the commit produces a
    // lightweight tag that satisfies every "is there a tag" check and is not
    // what the record specifies.
    expect(posts("/git/refs")[0]).toEqual({
      ref: "refs/tags/v2026.08.19",
      sha: "t".repeat(40),
    });
  });

  it("writes a fully qualified ref, which the API requires", async () => {
    fixture.tags = [];
    await run();
    const ref = posts("/git/refs")[0] as Record<string, unknown>;
    expect(String(ref["ref"]).startsWith("refs/tags/")).toBe(true);
  });

  it("tags the deployed commit, never a branch name", async () => {
    fixture.tags = [];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ object: SHA });
  });
});

describe("when there is nothing to name", () => {
  // The re-run case, and the one the ref endpoints get wrong: for an annotated
  // tag they answer with the TAG OBJECT's sha, so a check built on them
  // compares two things that can never be equal and mints a fresh name every
  // time. The list endpoint dereferences, which is why it is the one used.
  it("creates nothing when the commit is already tagged", async () => {
    fixture.tags = [{ name: "v2026.08.19", sha: SHA }];
    const result = await run();
    expect(result.status).toBe(0);
    expect(posts("/git/tags")).toHaveLength(0);
    expect(posts("/git/refs")).toHaveLength(0);
    expect(result.stdout).toContain("already tagged v2026.08.19");
  });

  it("creates nothing when production is serving a different commit", async () => {
    fixture.serving = OTHER_SHA;
    const result = await run();
    expect(result.status).toBe(0);
    expect(posts("/git/tags")).toHaveLength(0);
    expect(result.stdout).toContain("did not reach production");
  });
});

describe("pagination", () => {
  // Reading only the first page starts silently mis-numbering on the 101st tag,
  // which is roughly a year of daily deploys away and therefore exactly the
  // kind of bug that ships.
  it("reads every page before deciding a name", async () => {
    fixture.tags = [
      ...Array.from({ length: 100 }, (_, i) => ({
        name: `v2026.01.${String((i % 28) + 1).padStart(2, "0")}.${i + 2}`,
        sha: OTHER_SHA,
      })),
      { name: "v2026.08.19.5", sha: OTHER_SHA },
    ];
    await run();
    const listCalls = received.filter(
      (r) => r.method === "GET" && r.url.includes("/tags"),
    );
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19.6" });
  });

  it("finds an already-tagged commit on a later page", async () => {
    fixture.tags = [
      ...Array.from({ length: 100 }, (_, i) => ({
        name: `v2026.01.${String((i % 28) + 1).padStart(2, "0")}.${i + 2}`,
        sha: OTHER_SHA,
      })),
      { name: "v2026.07.01", sha: SHA },
    ];
    const result = await run();
    expect(posts("/git/tags")).toHaveLength(0);
    expect(result.stdout).toContain("already tagged v2026.07.01");
  });
});

describe("failures", () => {
  // Losing the race is survivable: somebody created the name between the read
  // and the write. Failing there would produce a red run on a good deploy and
  // still no tag, which is the record-wrong state this exists to prevent.
  // RECOMPUTES, which is the whole reason the loop exists. The earlier version
  // asserted only that a second attempt happened: because the fixture never
  // added the taken name to the tag list, the "recomputed" name was
  // byte-identical to the first, and hoisting the read out of the loop so the
  // same name was retried for ever left every test green.
  it("recomputes the name when it was taken, rather than retrying the same one", async () => {
    fixture.tags = [];
    fixture.takenOnce = true;
    // What losing the race really looks like: the name now exists.
    fixture.appearsOnRace = { name: "v2026.08.19", sha: OTHER_SHA };
    const result = await run();
    expect(result.status).toBe(0);
    const names = (posts("/git/tags") as { tag: string }[]).map((b) => b.tag);
    expect(names).toEqual(["v2026.08.19", "v2026.08.19.2"]);
  });

  it("gives up loudly rather than looping for ever", async () => {
    fixture.tags = [];
    fixture.refStatus = 409;
    const result = await run();
    expect(result.status).toBe(1);
    expect(posts("/git/refs")).toHaveLength(3);
  });

  // A 422 is NOT specific to "already exists": a malformed ref name or a bad
  // object sha is also 422. Treating every 422 as a lost race would swallow a
  // real bug and retry it three times.
  it("does not treat every 422 as a lost race", async () => {
    fixture.tags = [];
    fixture.refStatus = 422;
    fixture.refBody = { message: "Object does not exist" };
    const result = await run();
    expect(result.status).toBe(1);
    expect(posts("/git/refs")).toHaveLength(1);
    expect(result.stderr).toContain("could not create the ref");
  });

  // The status check earns its place ONLY here. Every other failing shape is
  // also caught by the missing-sha check below it, so deleting the status check
  // changed nothing any assertion could see: a mutant that survives because it
  // does not alter behaviour, not because of a gap. A 200 carrying a usable sha
  // is the one input that separates them.
  it("refuses a tag object that was not created, even if it carries a sha", async () => {
    fixture.tags = [];
    fixture.tagObjectStatus = 200;
    fixture.tagObjectShaAnyway = true;
    const result = await run();
    expect(result.status).toBe(1);
    expect(posts("/git/refs")).toHaveLength(0);
  });

  it("fails when the tag object cannot be created", async () => {
    fixture.tags = [];
    fixture.tagObjectStatus = 500;
    const result = await run();
    expect(result.status).toBe(1);
    expect(posts("/git/refs")).toHaveLength(0);
  });

  it("fails rather than mis-numbering when the tags cannot be read", async () => {
    fixture.listStatus = 500;
    const result = await run();
    expect(result.status).toBe(1);
    expect(posts("/git/tags")).toHaveLength(0);
  });

  // The obvious button after this goes red re-deploys production, migration and
  // all. The failure has to say so at the moment somebody is looking at it.
  // The advice itself is the thing under test, and it was WRONG before: it
  // banned "Re-run failed jobs" outright. That button re-runs failed jobs and
  // their DEPENDENTS, and the deploy is this job's prerequisite, so when only
  // the tagging failed it re-runs the tagging alone and redeploys nothing.
  // This script is idempotent, so that is the right first move.
  it("tells a human to re-run this job first, and when not to", async () => {
    fixture.tags = [];
    fixture.tagObjectStatus = 500;
    const result = await run();
    expect(result.stderr).toContain("re-run it");
    expect(result.stderr).toContain("does not re-run the deploy");
    expect(result.stderr).toContain("If the DEPLOY job is red too");
    expect(result.stderr).toContain("git tag -a");
    expect(result.stderr).toContain(SHA);
  });
});

describe("deciding nothing exits 2, not 0", () => {
  // A step that could not run must not look like a step that passed. Actions
  // reads 1 and 2 alike, so this distinction is for the human in the log, and
  // it only means anything if the state is reachable and tested.
  it.each([
    ["GITHUB_REPOSITORY"],
    ["GITHUB_SHA"],
    ["GITHUB_TOKEN"],
    ["VERSION_URL"],
  ])("exits 2 when %s is missing", async (name) => {
    fixture.tags = [];
    const result = await run({ [name]: undefined });
    expect(result.status).toBe(2);
    expect(posts("/git/tags")).toHaveLength(0);
  });

  it("exits 2 when the repository is not owner/name", async () => {
    const result = await run({ GITHUB_REPOSITORY: "nameonly" });
    expect(result.status).toBe(2);
  });

  it("exits 2 when the build stamp is unreachable", async () => {
    const result = await run({ VERSION_URL: "http://127.0.0.1:1/version" });
    expect(result.status).toBe(2);
    expect(posts("/git/tags")).toHaveLength(0);
  });

  it("exits 2 when the build stamp carries no commit", async () => {
    fixture.serving = null;
    const result = await run();
    expect(result.status).toBe(2);
  });

  it("exits 2 when the build stamp answers an error", async () => {
    fixture.versionStatus = 503;
    const result = await run();
    expect(result.status).toBe(2);
  });

  // Exit 2 is "could not decide", exit 1 is "decided and failed". Collapsing
  // them loses the only signal that separates a broken step from a bad deploy.
  it("does not print the recovery for a state it never reached", async () => {
    const result = await run({ GITHUB_TOKEN: undefined });
    expect(result.stderr).not.toContain("Production may have changed");
  });
});

describe("the build stamp probe survives a blip", () => {
  // The step immediately before this one asks the same host through
  // `curl --retry 5 --retry-all-errors`. Without a retry here a single
  // transient 502, or a cold start, produces a red job and an unnamed release
  // for a deploy that was fine.
  it("retries a failing build stamp and succeeds on a later attempt", async () => {
    fixture.tags = [];
    fixture.versionFailuresFirst = 2;
    const result = await run({
      RELEASE_TAG_PROBE_ATTEMPTS: "3",
      RELEASE_TAG_PROBE_DELAY_MS: "0",
    });
    expect(result.status).toBe(0);
    expect(posts("/git/tags")).toHaveLength(1);
    expect(received.filter((r) => r.url.startsWith("/version"))).toHaveLength(
      3,
    );
  });

  it("gives up after the attempts it was given", async () => {
    fixture.versionStatus = 503;
    const result = await run({
      RELEASE_TAG_PROBE_ATTEMPTS: "3",
      RELEASE_TAG_PROBE_DELAY_MS: "0",
    });
    expect(result.status).toBe(2);
    expect(received.filter((r) => r.url.startsWith("/version"))).toHaveLength(
      3,
    );
  });
});

describe("who is told that production may have moved", () => {
  // The banner is keyed on whether the deploy already ran, NOT on the exit
  // code. An unreachable build stamp is exit 2, because nothing could be
  // decided, and it is also a state where the deploy step completed and the
  // smoke check passed seconds earlier. Suppressing the recovery there leaves
  // a red job, one line, and a changed production nobody was told to name.
  it.each([
    ["unreachable", { VERSION_URL: "http://127.0.0.1:1/version" }],
    ["answering an error", {}],
  ])("prints the recovery when the build stamp is %s", async (label, env) => {
    if (label === "answering an error") fixture.versionStatus = 503;
    const result = await run(env as Record<string, string>);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Production may have changed");
    expect(result.stderr).toContain("git tag -a");
  });

  // And NOT when nothing ran at all. A missing variable is a broken step, not
  // a changed production, and telling somebody to go and name a release by
  // hand would be wrong advice.
  it("prints no recovery when it could not even start", async () => {
    const result = await run({ GITHUB_REPOSITORY: undefined });
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain("Production may have changed");
  });
});

describe("shas are compared without caring about case", () => {
  // Nothing in play emits uppercase today, so this is not a live bug. It is a
  // class of SILENT wrong answer: an equality that failed on case would decide
  // "not tagged yet" and mint a second name for a commit that already has one,
  // which is the exact outcome the idempotency rule exists to prevent, with
  // nothing reporting an error. The build stamp lowercases before validating,
  // so being stricter here than the source it reads is indefensible.
  it("accepts a build stamp that answers in upper case", async () => {
    fixture.tags = [];
    fixture.serving = SHA.toUpperCase();
    const result = await run();
    expect(result.status).toBe(0);
    expect(posts("/git/tags")).toHaveLength(1);
  });

  it("still sees an existing tag when the recorded commit differs in case", async () => {
    fixture.tags = [{ name: "v2026.08.19", sha: SHA.toUpperCase() }];
    const result = await run();
    expect(result.status).toBe(0);
    expect(posts("/git/tags")).toHaveLength(0);
    expect(result.stdout).toContain("already tagged");
  });
});

describe("an unusable instant is undecidable, not a failure", () => {
  // Exit 2 rather than 1, and the difference is visible in the output: the
  // generic failure path prints the manual recovery for a production deploy,
  // which is misleading advice when the deploy was fine and the input was not.
  it("exits 2 and prints no deploy recovery", async () => {
    fixture.tags = [];
    const result = await run({ RELEASE_TAG_NOW: "banana" });
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain("Re-run failed jobs");
    expect(posts("/git/tags")).toHaveLength(0);
  });

  // Pinned to TODAY, not merely to a date SHAPE. The shape-only version passed
  // for `v1970.01.01`, so returning 0 instead of `Date.now()` survived it: the
  // one test that omits the injected instant proved only that the output looked
  // like a date. (review: codex)
  it("falls back to the real clock when it is absent", async () => {
    fixture.tags = [];
    const before = new Date().toISOString().slice(0, 10).replace(/-/g, ".");
    const result = await run({ RELEASE_TAG_NOW: undefined });
    const after = new Date().toISOString().slice(0, 10).replace(/-/g, ".");
    expect(result.status).toBe(0);
    const name = (posts("/git/tags")[0] as { tag: string }).tag;
    // Two candidates, because the run can cross midnight UTC.
    expect([`v${before}`, `v${after}`]).toContain(name);
  });
});

describe("only a release name counts as already tagged", () => {
  // ANY tag used to. So a `ci-canary` or a `v1.0.0` left on the deployed
  // commit made this log "already tagged" and exit 0 without ever creating the
  // release name, which is the one thing the job exists to do. (review: codex)
  it.each([["ci-canary"], ["v1.0.0"], ["release"], ["v2026.08.19-rc1"]])(
    "still creates the release name when the commit carries %s",
    async (unrelated) => {
      fixture.tags = [{ name: unrelated, sha: SHA }];
      const result = await run();
      expect(result.status).toBe(0);
      expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19" });
    },
  );

  it("still recognises a real release name on the commit", async () => {
    fixture.tags = [
      { name: "ci-canary", sha: SHA },
      { name: "v2026.08.19", sha: SHA },
    ];
    const result = await run();
    expect(posts("/git/tags")).toHaveLength(0);
    expect(result.stdout).toContain("already tagged v2026.08.19");
  });
});

describe("a commit that is not a commit", () => {
  // A short or non-hex value used to pass the environment read, then differ
  // from the valid build stamp, and the run reported that the deploy had not
  // reached production. A plausible-sounding lie is worse than a refusal.
  it.each([["abc"], ["z".repeat(40)], ["a".repeat(39)], ["a".repeat(41)]])(
    "exits 2 rather than claiming production is serving something else (%s)",
    async (bad) => {
      const result = await run({ GITHUB_SHA: bad });
      expect(result.status).toBe(2);
      expect(result.stdout).not.toContain("did not reach production");
    },
  );
});

describe("a build stamp that is briefly broken", () => {
  // Breaking out of the retry loop on the STATUS alone spent one attempt on a
  // 200 whose body was unusable and then gave up with attempts still
  // available, which is what a service still starting up most plausibly
  // produces. (review: codex)
  it("retries a 200 that carries no usable commit", async () => {
    fixture.tags = [];
    fixture.versionGarbageFirst = 2;
    const result = await run({
      RELEASE_TAG_PROBE_ATTEMPTS: "3",
      RELEASE_TAG_PROBE_DELAY_MS: "0",
    });
    expect(result.status).toBe(0);
    expect(posts("/git/tags")).toHaveLength(1);
  });

  it("still gives up when every attempt is unusable", async () => {
    fixture.versionGarbageFirst = 99;
    const result = await run({
      RELEASE_TAG_PROBE_ATTEMPTS: "2",
      RELEASE_TAG_PROBE_DELAY_MS: "0",
    });
    expect(result.status).toBe(2);
    expect(received.filter((r) => r.url.startsWith("/version"))).toHaveLength(
      2,
    );
  });
});

describe("odd tag names in the repository", () => {
  // A `.0` or a trailing dot is not a name this ever produces, so it must not
  // be counted as one. Number() would happily read both and hand back a name
  // nothing else would ever generate.
  it.each([
    ["v2026.08.19.0"],
    ["v2026.08.19."],
    ["v2026.08.19.01"],
    ["v2026.08.19.x"],
  ])("ignores %s when numbering", async (odd) => {
    fixture.tags = [{ name: odd, sha: OTHER_SHA }];
    await run();
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19" });
  });

  it("survives a tag entry whose commit is missing", async () => {
    fixture.tags = [{ name: "v2026.08.19", sha: null as unknown as string }];
    const result = await run();
    expect(result.status).toBe(0);
    expect(posts("/git/tags")[0]).toMatchObject({ tag: "v2026.08.19.2" });
  });
});

describe("a hung request does not hang the job", () => {
  // `fetch` has NO default timeout, so without a deadline a stuck connection
  // sits until the job's own limit and reports as the whole job timing out
  // rather than as a stuck request. Added after the probe got its deadline
  // first, because these calls carry the same risk and had none.
  //
  // This test exists because the deadline was UNFALSIFIABLE without it:
  // deleting the signal left all fifty assertions green.
  // Headers, then a stalled body. The abort signal covers body streaming too,
  // so this rejects at a DIFFERENT await from the one above, and an earlier
  // version of the wrapper did not cover it: the message came back as the raw
  // "The operation was aborted" with no method and no path, which is the exact
  // thing the wrapper was added to prevent. (review: CodeRabbit)
  it("names the call when the body stalls after the headers", async () => {
    fixture.listStallsBody = true;
    const result = await run({ RELEASE_TAG_API_TIMEOUT_MS: "300" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("GET /repos/owner/name/tags");
    expect(result.stderr).toContain("failed");
  }, 20_000);

  it("gives up on a tag listing that never answers", async () => {
    fixture.listHangs = true;
    const result = await run({ RELEASE_TAG_API_TIMEOUT_MS: "300" });
    expect(result.status).toBe(1);
    expect(posts("/git/tags")).toHaveLength(0);
    // Names the CALL, not just that a promise rejected. The raw abort reads
    // "The operation was aborted" and tells a build engineer nothing.
    expect(result.stderr).toContain("GET /repos/owner/name/tags");
    expect(result.stderr).toContain("failed");
  }, 20_000);
});

describe("a broken page is not an empty one", () => {
  // A 200 carrying something that is not a list would truncate the tag list
  // silently: the release gets mis-numbered AND an already-tagged commit stops
  // being recognised, with nothing reporting an error.
  it("fails rather than treating a non-list 200 as the last page", async () => {
    fixture.listNotAList = true;
    const result = await run();
    expect(result.status).toBe(1);
    expect(posts("/git/tags")).toHaveLength(0);
  });
});

describe("it does nothing at all when it is merely imported", () => {
  // The other direction of the entry-point guard, which nothing else here
  // exercises. `is-main-module.test.ts` walks `scripts/src` for `.ts` files, so
  // this module is one directory up and one extension across from everything
  // that registry protects: in its own words about the hole it exists to close,
  // it is "neither classified nor scanned nor spawned, and nothing would say
  // so". Deleting the guard around the entry block was invisible to every test
  // in this repository. (review: adversarial pass)
  it("makes no request and writes nothing when imported", async () => {
    const importer = path.join(HERE, "../.release-tag-import-probe.mjs");
    writeFileSync(
      importer,
      `import ${JSON.stringify(SCRIPT)};\nconsole.log("IMPORTED");\n`,
      "utf8",
    );
    try {
      const result = await new Promise<{
        status: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn(process.execPath, [importer], {
          env: {
            PATH: process.env["PATH"] ?? "",
            GITHUB_API_URL: base,
            GITHUB_REPOSITORY: "owner/name",
            GITHUB_SHA: SHA,
            GITHUB_TOKEN: "test-token",
            VERSION_URL: `${base}/version`,
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("IMPORTED");
      expect(result.stdout).not.toContain("tagged");
      expect(received).toHaveLength(0);
    } finally {
      rmSync(importer, { force: true });
    }
  });
});

describe("it does not reach the real network", () => {
  // The containment claim, asserted rather than assumed. Every request the
  // subject made during this suite went to the loopback server above; if the
  // script ever fell back to a default host, this file would be creating tags
  // on a real repository and nothing else here would notice.
  it("addresses every request to the injected base", async () => {
    fixture.tags = [];
    await run();
    expect(received.length).toBeGreaterThan(0);
    for (const request of received) {
      expect(request.url.startsWith("http")).toBe(false);
    }
  });

  // This asserted only that the token stayed out of the output, which is a
  // redaction check wearing the name of an authentication one. Deleting the
  // authorization header from the client entirely left all 41 tests green,
  // because the harness recorded no headers at all. (review: adversarial pass)
  it("authenticates every call to the repository", async () => {
    fixture.tags = [];
    const result = await run({ GITHUB_TOKEN: "canary-token" });
    expect(result.status).toBe(0);
    const repoCalls = received.filter((r) => r.url.includes("/repos/"));
    expect(repoCalls.length).toBeGreaterThan(0);
    for (const call of repoCalls) {
      expect(call.headers["authorization"]).toBe("Bearer canary-token");
    }
  });

  // And NOT to the build stamp, which is a public endpoint on a different
  // host. Sending a repository token there would hand a credential to a
  // service that has no business holding one.
  it("sends no credential to the build stamp", async () => {
    fixture.tags = [];
    await run({ GITHUB_TOKEN: "canary-token" });
    const probe = received.filter((r) => r.url.startsWith("/version"));
    expect(probe.length).toBeGreaterThan(0);
    for (const call of probe) {
      expect(call.headers["authorization"]).toBeUndefined();
    }
  });

  it("keeps the token out of its own output", async () => {
    fixture.tags = [];
    const result = await run({ GITHUB_TOKEN: "canary-token" });
    expect(result.stdout).not.toContain("canary-token");
    expect(result.stderr).not.toContain("canary-token");
  });
});
