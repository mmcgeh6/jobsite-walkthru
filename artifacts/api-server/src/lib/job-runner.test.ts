import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the job state machine. Every failure here is silent
// and lands on the PM as a progress bar that never moves, a report that never
// arrives, or the same video processed twice.
//
// The mock records the UPDATE payloads rather than executing SQL, because the
// payloads are the behaviour: "which row do we write, and what do we write to
// it" is the entire state machine.

interface RecordedUpdate {
  values: Record<string, unknown>;
  where?: unknown;
}

/**
 * Flatten a drizzle condition into readable text.
 *
 * The mock cannot execute SQL, so a WHERE clause is invisible to it by default:
 * swapping isNotNull for isNull would change nothing any assertion could see
 * while changing whether a finished job is re-run from scratch. Reading the
 * chunks is what makes the condition itself assertable. Verified against
 * drizzle-orm: isNotNull yields a chunk " is not null", isNull yields " is null".
 */
function describeSql(node: unknown): string {
  if (node == null) return "";
  const n = node as {
    queryChunks?: unknown[];
    value?: unknown;
    name?: string;
  };
  if (Array.isArray(n.queryChunks))
    return n.queryChunks.map(describeSql).join("");
  if (Array.isArray(n.value)) return n.value.join("");
  if (typeof n.name === "string") return n.name;
  return "";
}

let selectResults: unknown[][] = [];
let selectIndex = 0;
const updates: RecordedUpdate[] = [];
// What the next claim UPDATE ... RETURNING hands back. Empty models losing the
// compare-and-swap to another claimer.
let claimReturns: unknown[] = [];
// Fired as each SELECT resolves, so a test can make something happen while the
// runner is mid-query. That is the only way to reproduce a lost wakeup.
let onSelect: (() => void) | null = null;

vi.mock("@workspace/db", async () => {
  const actual =
    await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["from", "orderBy", "limit"]) {
    c[m] = () => c;
  }
  // Only an UPDATE's own WHERE is recorded. `select` clears the pending entry so
  // a later select's WHERE cannot attach itself to the previous update.
  let pending: RecordedUpdate | null = null;
  c.update = () => {
    pending = { values: {} };
    updates.push(pending);
    return c;
  };
  c.set = (values: unknown) => {
    if (pending) pending.values = values as Record<string, unknown>;
    return c;
  };
  c.where = (cond: unknown) => {
    if (pending) {
      pending.where = cond;
      pending = null;
    }
    return c;
  };
  c.select = () => {
    pending = null;
    return c;
  };
  c.returning = () => Promise.resolve(claimReturns);
  c.then = (resolve: (v: unknown) => void) => {
    onSelect?.();
    resolve(selectResults[selectIndex++] ?? []);
  };
  return {
    ...actual,
    db: {
      select: (...args: unknown[]) => c.select(...args),
      update: (...args: unknown[]) => c.update(...args),
    },
  };
});

const runReportPipeline = vi.hoisted(() => vi.fn());
vi.mock("./report-pipeline", () => ({ runReportPipeline }));

let tempDir: string;
const priorDataDir = process.env.DATA_DIR;
tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-runner-test-"));
process.env.DATA_DIR = tempDir;

const { kickJobRunner, reconcileInterruptedJobs } =
  await import("./job-runner");
const { MAX_REPORT_JOB_ATTEMPTS } = await import("@workspace/db");

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
});

/** A video on disk, so the deletion assertions are not vacuous. */
function makeVideo(name: string): string {
  const p = path.join(tempDir, name);
  fs.writeFileSync(p, "not a real video");
  return p;
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    status: "queued",
    stage: null,
    attempts: 0,
    projectId: null,
    newProjectName: "Perry's - Katy",
    videoPath: makeVideo(`video-${Math.abs(Number(overrides.id ?? 1))}.mov`),
    originalFilename: "walk.mov",
    mimeType: "video/quicktime",
    reportId: null,
    error: null,
    createdBy: 3,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

/** Lets the fire-and-forget drain finish before assertions run. */
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  selectResults = [];
  selectIndex = 0;
  updates.length = 0;
  claimReturns = [];
  onSelect = null;
  runReportPipeline.mockReset();
  runReportPipeline.mockResolvedValue({ reportId: 7, projectName: "Perry's" });
});

describe("the runner, finishing a job", () => {
  it("marks a job succeeded with the report it produced, and deletes the video", async () => {
    const queued = job();
    selectResults = [[queued], []]; // one job, then nothing left
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "succeeded");
    expect(terminal?.values.reportId).toBe(7);
    // Cleared, not left pointing at the last stage it happened to reach.
    expect(terminal?.values.stage).toBeNull();
    expect(terminal?.values.error).toBeNull();

    // Up to 500MB each on a 10GB disk. Leaving them is how the disk fills.
    expect(fs.existsSync(queued.videoPath)).toBe(false);
  });

  it("marks a job failed without leaking the real error, and still deletes the video", async () => {
    const queued = job({ id: 2 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockRejectedValue(
      new Error("connect ECONNREFUSED 10.0.0.5:5432 while calling gemini"),
    );

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    const message = String(terminal?.values.error);
    // This string is rendered in the PM's browser. Every sibling route returns a
    // fixed 500 for the same reason.
    expect(message).not.toContain("ECONNREFUSED");
    expect(message).not.toContain("10.0.0.5");
    expect(message).not.toContain("gemini");
    expect(message.length).toBeGreaterThan(0);

    expect(fs.existsSync(queued.videoPath)).toBe(false);
  });

  it("counts the attempt when it claims the job, not when it finishes", async () => {
    // A crashed process never gets to write a row, so counting at failure time
    // would leave attempts at zero for exactly the failure being counted, and
    // the cap would never be reached.
    const queued = job({ id: 3, attempts: 1 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 2 }];

    kickJobRunner();
    await settle();

    expect(updates[0].values.attempts).toBe(2);
    expect(updates[0].values.status).toBe("running");
  });

  it("does not run a job it lost the race to claim", async () => {
    const queued = job({ id: 4 });
    selectResults = [[queued], []];
    claimReturns = []; // the compare-and-swap matched no row

    kickJobRunner();
    await settle();

    // What this pins is the handling, not the SQL: an UPDATE that matched no row
    // means someone else took the job, and the runner must treat that as "move
    // on" rather than running the candidate it read a moment earlier. Falling
    // back to that candidate is the obvious-looking mistake, and it turns one
    // upload into two reports.
    //
    // The WHERE clause that produces the empty result is asserted separately, in
    // the reconcile test, where the condition itself is read.
    expect(runReportPipeline).not.toHaveBeenCalled();
  });

  it("runs one job at a time", async () => {
    let inFlight = 0;
    let peak = 0;
    runReportPipeline.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { reportId: 7, projectName: "Perry's" };
    });

    const a = job({ id: 5 });
    const b = job({ id: 6 });
    selectResults = [[a], [b], []];
    claimReturns = [{ ...a, status: "running", attempts: 1 }];

    // Two kicks, as two uploads landing together would produce.
    kickJobRunner();
    kickJobRunner();
    await settle();
    await settle();

    // A single ffmpeg already saturates the CPU quota (PR #27 measured parallel
    // extraction 19% slower), so two jobs at once would make both slower and
    // starve the health check.
    expect(peak).toBe(1);
  });
});

describe("the runner, waking up", () => {
  it("does not lose a job enqueued while it was deciding the queue was empty", async () => {
    // The window is the round trip of the drain loop's final "anything queued?"
    // check. A job committed during it is too late for that query to see, and
    // its kick is swallowed because a drain is still nominally running. Without
    // the wake flag the job then sits queued until an unrelated upload happens
    // to wake the runner, or the service restarts. Two PMs uploading together
    // is enough to hit it.
    const late = job({ id: 12 });
    selectResults = [[], [late], []];
    claimReturns = [{ ...late, status: "running", attempts: 1 }];

    let kicked = false;
    onSelect = () => {
      if (kicked) return;
      kicked = true;
      // The enqueue lands mid-query, exactly as a concurrent upload would.
      kickJobRunner();
    };

    kickJobRunner();
    await settle();

    expect(runReportPipeline).toHaveBeenCalledTimes(1);
  });
});

describe("the boot reconcile", () => {
  it("promotes a running job that already has a report instead of re-running it", async () => {
    // Its work finished and only the status write failed. Re-running would bill
    // Gemini twice and produce a second report for one upload.
    claimReturns = [{ id: 9 }];
    selectResults = [[]]; // nothing left running without a report

    const result = await reconcileInterruptedJobs();

    expect(result.recovered).toBe(1);
    expect(updates[0].values.status).toBe("succeeded");

    // The condition itself, not just the payload. Without this the test passes
    // whether the sweep targets jobs that HAVE a report or jobs that do not, and
    // getting that backwards re-runs finished work: a second Gemini bill and two
    // reports for one upload.
    const cond = describeSql(updates[0].where);
    expect(cond).toContain("report_id");
    expect(cond).toContain(" is not null");
  });

  it("requeues an interrupted job that is under the attempt cap", async () => {
    claimReturns = [];
    const interrupted = job({ id: 10, status: "running", attempts: 1 });
    selectResults = [[interrupted]];

    const result = await reconcileInterruptedJobs();

    expect(result.requeued).toBe(1);
    expect(result.failed).toBe(0);
    const requeue = updates.find((u) => u.values.status === "queued");
    expect(requeue).toBeDefined();
    // The video is what makes the retry free for the PM: they do not upload the
    // 174MB again.
    expect(fs.existsSync(interrupted.videoPath)).toBe(true);
  });

  it("fails an interrupted job that has hit the attempt cap, and frees its video", async () => {
    claimReturns = [];
    const doomed = job({
      id: 11,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    });
    selectResults = [[doomed]];

    const result = await reconcileInterruptedJobs();

    expect(result.failed).toBe(1);
    expect(result.requeued).toBe(0);
    const failure = updates.find((u) => u.values.status === "failed");
    // The PM has to be told why, or the upload just vanishes.
    expect(String(failure?.values.error)).toMatch(/restart/i);

    // Without the cap, a video that kills the process is restarted on every
    // boot for ever: one bad upload becomes a production crash loop.
    expect(fs.existsSync(doomed.videoPath)).toBe(false);
  });
});
