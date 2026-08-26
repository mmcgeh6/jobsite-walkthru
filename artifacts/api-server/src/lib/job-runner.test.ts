import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
} from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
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
// Every orderBy the runner asked for, in call order.
const orderBys: unknown[][] = [];
// What successive UPDATE ... RETURNING calls hand back, in order. The claim and
// the requeue both use RETURNING, so a single `claimReturns` cannot express
// "the claim won and the requeue matched nothing", which is the case that
// proves the requeue checks its own match count. An entry that is an Error
// rejects instead, which is how a database blip mid-write is reproduced.
let returningQueue: Array<unknown[] | Error> = [];
// Fired as each SELECT resolves, so a test can make something happen while the
// runner is mid-query. That is the only way to reproduce a lost wakeup.
let onSelect: (() => void) | null = null;
// Lets a test make the Nth awaited query reject, which is how a database blip
// mid-job is reproduced. Indexed by the same counter as selectResults.
let thenErrors: (Error | null)[] = [];

vi.mock("@workspace/db", async () => {
  const actual =
    await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["from", "limit"]) {
    c[m] = () => c;
  }
  // orderBy is RECORDED, not discarded. Which row the claim picks is part of
  // the state machine: a job that has already had a run must go behind work
  // that has not, or a requeued job re-claims itself ahead of everyone else.
  c.orderBy = (...args: unknown[]) => {
    orderBys.push(args);
    return c;
  };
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
  c.returning = () => {
    if (returningQueue.length === 0) return Promise.resolve(claimReturns);
    const next = returningQueue.shift()!;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  c.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
    onSelect?.();
    const failure = thenErrors[selectIndex];
    const results = selectResults[selectIndex] ?? [];
    selectIndex++;
    if (failure && reject) reject(failure);
    else resolve(results);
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

// Sentry, stubbed so a requeue can assert it reported NOTHING. A retry that
// works is not an error, and an error event per successful retry is how a real
// signal gets tuned out.
const captureJobError = vi.hoisted(() => vi.fn());
vi.mock("./observability", () => ({ captureJobError }));

// The logger, stubbed for ONE assertion: the requeue's warn line is the ONLY
// consumer of `GeminiDeadlineError.phase`, which gemini-errors.ts says exists
// "for the log line only". Without this the field can be threaded through
// three files and then dropped at the single place it is read with nothing
// going red.
const logger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./logger", () => ({ logger }));

let tempDir: string;
const priorDataDir = process.env.DATA_DIR;
tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-runner-test-"));
process.env.DATA_DIR = tempDir;

const {
  kickJobRunner,
  reconcileInterruptedJobs,
  sweepOrphanedVideos,
  claimableNow,
  heldBack,
  cancelScheduledWakeForTests,
  RETRY_BACKOFF_MS,
} = await import("./job-runner");
const { MAX_REPORT_JOB_ATTEMPTS, reportJobsTable } =
  await import("@workspace/db");
// The REAL class, not a stand-in. See the note in the deadline block below.
const { GeminiDeadlineError } = await import("./gemini");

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

/**
 * The same, for a test that drives the db-write retry loop.
 *
 * That loop backs off 250ms then 500ms, so a 20ms settle returns while the
 * drain is still running and its writes land during the NEXT test. Measured:
 * eight unrelated tests failed that way before this existed.
 */
const settleRetries = () => new Promise((r) => setTimeout(r, 1200));

beforeEach(() => {
  selectResults = [];
  selectIndex = 0;
  updates.length = 0;
  claimReturns = [];
  returningQueue = [];
  orderBys.length = 0;
  onSelect = null;
  thenErrors = [];
  runReportPipeline.mockReset();
  captureJobError.mockReset();
  logger.warn.mockReset();
  logger.info.mockReset();
  logger.error.mockReset();
  runReportPipeline.mockResolvedValue({ reportId: 7, projectName: "Perry's" });
  // A wake left armed by one test would fire a drain into the NEXT test's
  // fixtures, which is the same cross-test bleed `settleRetries` exists for.
  cancelScheduledWakeForTests();
});

afterEach(() => cancelScheduledWakeForTests());

describe("the runner, when Gemini's shared budget passes its deadline", () => {
  // THE CLASS ITSELF, imported, never a hand-built stand-in with the same
  // name or message. The two halves of this feature live in different files
  // and are tested behind different mocks: `gemini.test.ts` proves the error
  // is thrown, this file proves the runner acts on it. Nothing else asserts
  // they are the same type, so a stand-in here would let a `gemini.ts` that
  // throws a plain Error pass both suites with the feature off in production.
  it("puts the job back in the queue and KEEPS the video, under the cap", async () => {
    const queued = job();
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settle();

    const requeue = updates.find((u) => u.values.status === "queued");
    expect(requeue).toBeDefined();
    // `stage` nulled: a queued row still carrying "analyzing" is a state the
    // PM's panel does not model.
    expect(requeue!.values.stage).toBeNull();
    // No error written. This is not a failure the PM should be told about; the
    // job is going round again.
    expect(requeue!.values).not.toHaveProperty("error");
    expect(updates.some((u) => u.values.status === "failed")).toBe(false);

    // THE POINT OF THE WHOLE CARD. Without this the deadline TAKES the PM's
    // upload: `failed` is terminal, there is no retry control anywhere, and a
    // jobsite re-upload of 500MB over cellular is the expensive part of this
    // product. A version that requeues the row and still discards the video
    // passes every other assertion in this block.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  // ONE POLICY FOR ALL THREE PHASES, and this is the test that says the
  // runner must not learn to tell them apart.
  //
  // The budget is shared across the upload, the wait for ACTIVE and the
  // analysis call, so `GeminiDeadlineError` arrives carrying any of the three.
  // The right answer is identical in each case: requeue, keep the video, spend
  // one attempt. A future reader who adds `err.phase === "poll"` to the
  // condition in `job-runner.ts` would silently make an upload deadline
  // terminal, which DELETES the PM's 500MB walkthrough and asks a project
  // manager to drive back to the jobsite. That edit passes every other test in
  // this block, because every other one raises the poll phase.
  it.each(["upload", "analysis"] as const)(
    "requeues and keeps the video when the %s phase runs out of budget too",
    async (phase) => {
      const queued = job();
      const claimed = { ...queued, status: "running", attempts: 1 };
      selectResults = [[queued], []];
      claimReturns = [claimed];
      runReportPipeline.mockRejectedValue(new GeminiDeadlineError(phase));

      kickJobRunner();
      await settle();

      expect(updates.find((u) => u.values.status === "queued")).toBeDefined();
      expect(updates.some((u) => u.values.status === "failed")).toBe(false);
      expect(fs.existsSync(claimed.videoPath)).toBe(true);

      // AND the phase reaches the log, which is the only thing that reads it.
      // A deadline that names the wrong call is the difference between "the
      // upload is slow" and "Gemini is slow", and this is where somebody looks.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ phase }),
        expect.stringContaining("deadline"),
      );
    },
  );

  // AT THE CAP THE JOB DIES, AND THE VIDEO DOES NOT.
  //
  // This assertion is INVERTED from what it said before the budget was shared,
  // and the inversion is the point rather than a relaxation. It used to require
  // the video be freed here, on the reasoning that a job which will never run
  // again has no use for it.
  //
  // What changed is what "reaching the cap" now means. Two ways the last
  // attempt dies through no fault of the walkthrough, both found by review:
  // the abandoned upload of attempt 1 is not cancellable, so attempt 2 competes
  // with its corpse for one jobsite uplink and is MORE likely to expire; and a
  // deadline can beat a response that already arrived, discarding an analysis
  // Gemini completed. In both, deleting the video destroys a 500MB upload the
  // PM cannot re-send from the office, to save an hour of disk.
  //
  // Bounded, not hoarded: the row is `failed`, so `sweepOrphanedVideos` stops
  // protecting it and reclaims it within VIDEO_SWEEP_GRACE_MS. And it is
  // narrow: only a GeminiDeadlineError sets `keepVideo`, so an ordinary
  // terminal failure still frees the file immediately (the test below).
  it("fails it for good at the cap, and KEEPS the video then", async () => {
    const queued = job({ id: 2, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    // The PM-facing sentence, and never the interrupted-by-restart one: this
    // job was not interrupted by a restart.
    expect(terminal!.values.error).toMatch(/upload it again/);
    expect(terminal!.values.error).not.toMatch(/server restart/);
    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  // THE OTHER HALF, and the one that stops the rule above becoming "never
  // delete anything". A failure that is not a deadline is a failure of the
  // WORK, so retrying it would fail the same way and the video is dead weight.
  // Without this, widening `keepVideo` to every terminal failure passes every
  // other assertion in this block while filling a 10GB disk.
  it("still frees the video when the terminal failure is not a deadline", async () => {
    const queued = job({ id: 21, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(
      new Error("Empty response from Gemini"),
    );

    kickJobRunner();
    await settle();

    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  // THE COMPARE-AND-SWAP, not just the values. Two mutants survived the first
  // version of this block: dropping the status guard so the requeue stomps a
  // row in any state, and dropping the attempts guard so the outgoing process
  // of a deploy can move a row the incoming process already claimed.
  it("moves back only the run it claimed", async () => {
    const queued = job({ id: 6 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settle();

    const requeue = updates.find((u) => u.values.status === "queued");
    // COLUMN NAMES, which is all this helper can see: the bound values are
    // parameters and render empty. That is enough to kill both mutants, since
    // each removes a whole comparison rather than changing a value.
    const cond = describeSql(requeue!.where);
    expect(cond).toContain("id");
    expect(cond).toContain("status");
    expect(cond).toContain("attempts");
  });

  // Its twin `writeTerminalState` has a test for exactly this failure; the
  // requeue had none, so a version that gave up after one try, or that
  // swallowed the failure, was invisible. Swallowing is the bad one: the row
  // stays `running` and the PM watches a job nothing is working on.
  it("keeps the video when the requeue write will not land", async () => {
    const queued = job({ id: 7 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));
    // The claim wins, then every requeue write rejects so the retry loop is
    // exhausted. Through `returningQueue`, NOT `thenErrors`: the requeue reads
    // its result with `.returning()`, which never goes through `c.then`, so
    // `thenErrors` could not reach it. Measured before this was corrected, by
    // deleting the injection outright and watching the test still pass: it was
    // asserting the SUCCESS path under a failure-path name.
    returningQueue = [
      [claimed],
      new Error("db down"),
      new Error("db down"),
      new Error("db down"),
    ];

    kickJobRunner();
    await settleRetries();

    // Nothing terminal was written, and the video is still there for the boot
    // reconcile to act on.
    expect(updates.some((u) => u.values.status === "failed")).toBe(false);
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
    // And the failure REACHED the finalize catch rather than being swallowed,
    // which is what separates this from the success path it used to assert.
    expect(captureJobError).toHaveBeenCalledWith(
      expect.anything(),
      "job_finalize",
      claimed.id,
    );
  });

  // The compare-and-swap must be able to report its OWN miss. A WHERE that
  // matches nothing succeeds, so without reading the result the runner would
  // treat a requeue that never happened as done, skip `discardVideo`, and
  // leave a 500MB file with no row pointing at it.
  it("treats a requeue that matched nothing as a failure", async () => {
    const queued = job({ id: 8 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    // The claim wins; every requeue attempt matches no row.
    returningQueue = [[claimed], [], [], []];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settleRetries();

    // The row is left `running` for the boot reconcile, and the video with it.
    expect(updates.some((u) => u.values.status === "failed")).toBe(false);
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
    expect(captureJobError).toHaveBeenCalledWith(
      expect.anything(),
      "job_finalize",
      claimed.id,
    );
  });

  // A brief database blip must not cost the retry. Written so a version that
  // gives up after ONE attempt fails: the first write rejects, the second
  // lands. Asserting only the all-attempts-fail case passes at any attempt
  // count, because one failure and three failures end identically.
  it("rides out a database blip on the requeue write", async () => {
    const queued = job({ id: 9 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    returningQueue = [[claimed], new Error("db blip"), [claimed]];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settleRetries();

    // THE OUTCOME, not the attempt. The fake records an UPDATE's values when
    // `.set()` is called, so "a queued write exists" is satisfied by a write
    // that then REJECTED, and a version giving up after one attempt passes it.
    // A requeue that actually landed reports nothing to Sentry; one that ran
    // out of attempts lands in the finalize catch.
    expect(captureJobError).not.toHaveBeenCalled();
    expect(updates.some((u) => u.values.status === "queued")).toBe(true);
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  // NOT the off-by-one guard, despite where it sits: the `<` boundary is what
  // the at-the-cap test above pins, because with `<=` that job requeues instead
  // of failing. What this one covers is a row that is somehow ALREADY past the
  // cap, which a hand-edit or an interrupted reconcile can leave behind, and
  // which must not become a job that retries for ever on a queue that runs one
  // at a time.
  it("refuses a row that is already past the cap", async () => {
    const queued = job({ id: 3, attempts: MAX_REPORT_JOB_ATTEMPTS });
    selectResults = [[queued], []];
    claimReturns = [
      { ...queued, status: "running", attempts: MAX_REPORT_JOB_ATTEMPTS + 1 },
    ];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settle();

    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
    expect(updates.some((u) => u.values.status === "failed")).toBe(true);
  });

  // Only THIS error retries. Everything else here is terminal, and a
  // classifier that widened to any error would turn every genuine failure into
  // two runs of a one-at-a-time queue and leave a video on the disk for ever.
  it("does not retry any other failure", async () => {
    const queued = job({ id: 4 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(
      new Error("Gemini file processing failed"),
    );

    kickJobRunner();
    await settle();

    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  // The requeued job is BY CONSTRUCTION the oldest queued row, so an ordering
  // that starts at createdAt re-claims it on the very next pass of the drain
  // loop, ahead of every upload that arrived while it was failing. With
  // concurrency of one, a PM who uploaded a minute into a ten minute deadline
  // would then wait out both of its attempts before their own report started.
  it("claims the oldest job that is allowed to start, and nothing else", async () => {
    selectResults = [[], []];

    kickJobRunner();
    await settle();

    expect(orderBys.length).toBeGreaterThan(0);
    // Selected by identity rather than by position, for the reason spelled out
    // on the held query's own ordering assertion further down. This used to
    // read `orderBys[0]`, which was safe while a drain asked exactly one
    // ordered question; it now asks two, so a lagging drain from an earlier
    // test can put its entry first.
    const claims = orderBys
      .map((o) => o.map((c) => describeSql(c)))
      .filter((o) => o.length > 1);
    expect(claims).not.toHaveLength(0);
    const columns = claims[0];
    // THE WHOLE LIST, exactly: position, DIRECTION and the tiebreaker.
    // Measured, because an earlier version of this assertion was
    // `toContain("attempts")` and a mutation to `desc(attempts)` passed all 18
    // tests in this file at the time. The id tiebreaker is in the same call
    // and had never been asserted at all, because the fake used to discard
    // orderBy entirely.
    //
    // `attempts` has since LEFT this list, and its absence is now half the
    // assertion. It used to
    // lead, so a requeued job went behind every fresh upload; that bounded the
    // retry's wait by nothing except the queue draining. The gate in
    // `claimableNow` replaced it, and the two must never both be in force:
    // expressed together they are two scheduling rules that can disagree, and
    // the loser would do it silently. Putting `attempts` back here fails this.
    expect(columns).toEqual(["created_at asc", "id asc"]);
  });

  // A requeue is the mechanism WORKING. Reporting it to Sentry would mean an
  // error event every time this feature does its job, which is how a real
  // signal gets tuned out.
  it("reports nothing to Sentry when it requeues", async () => {
    const queued = job({ id: 5 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("poll"));

    kickJobRunner();
    await settle();

    expect(captureJobError).not.toHaveBeenCalled();
  });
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
    //
    // An idle pass now asks TWO questions, not one: nothing claimable, then
    // whether anything is merely held back. So the window is two round trips
    // wide and the fixture spends two empty results on the first pass. The
    // late job is claimed on the second pass, which is the flag working.
    const late = job({ id: 12 });
    selectResults = [[], [], [late], []];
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

describe("the runner, when the database will not take the result", () => {
  it("keeps the video so the boot reconcile can still act on the job", async () => {
    const queued = job({ id: 13 });
    selectResults = [[queued]];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    // Every attempt of writeTerminalState fails. The claim SELECT is index 0, so
    // the three retries are 1, 2 and 3.
    thenErrors = [
      null,
      new Error("blip"),
      new Error("blip"),
      new Error("blip"),
    ];

    kickJobRunner();
    // writeTerminalState backs off between attempts, so this waits longer.
    await new Promise((r) => setTimeout(r, 1200));

    // The row is still `running`, so the reconcile will either promote it or
    // requeue it. A requeued job whose video was deleted fails instantly on
    // ENOENT, which turns a recoverable database blip into a lost upload.
    expect(fs.existsSync(queued.videoPath)).toBe(true);
  });
});

describe("the boot reconcile", () => {
  it("promotes a running job that already has a report instead of re-running it", async () => {
    // Its work finished and only the status write failed. Re-running would bill
    // Gemini twice and produce a second report for one upload.
    const promoted = job({ id: 14, status: "running", reportId: 7 });
    claimReturns = [promoted];
    selectResults = [[]];

    const result = await reconcileInterruptedJobs();

    expect(result.recovered).toBe(1);
    expect(updates[0].values.status).toBe("succeeded");

    // Its work is finished, so the video is dead weight and this is the only
    // place that will ever free it.
    expect(fs.existsSync(promoted.videoPath)).toBe(false);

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
    // The PM has to be told something, or the upload just vanishes. NOT the
    // word "restart" any more: since a Gemini deadline spends the same
    // attempts budget, this sentence is reachable for a job a restart
    // interrupted exactly once, and naming a cause that did not happen is
    // worse than naming none.
    expect(String(failure?.values.error)).toMatch(/too many attempts/i);
    expect(String(failure?.values.error)).not.toMatch(/restart/i);

    // Without the cap, a video that kills the process is restarted on every
    // boot for ever: one bad upload becomes a production crash loop.
    expect(fs.existsSync(doomed.videoPath)).toBe(false);
  });
});

// multer writes the upload to disk BEFORE the handler runs. A process that dies
// between that write and the job insert, or a deploy that interrupts a 500MB
// upload, leaves a file nothing in the database points at and nothing would ever
// clean up. On a 10GB disk holding files of up to 500MB, a handful of those
// fills the disk and a full disk takes the whole service down.
describe("the orphaned video sweep", () => {
  const videosDir = path.join(tempDir, "uploads", "videos");

  /** A file old enough that it cannot be an upload still in progress. */
  const aged = (name: string) => {
    const file = path.join(videosDir, name);
    fs.writeFileSync(file, "x");
    const twoHoursAgo = Date.now() / 1000 - 2 * 60 * 60;
    fs.utimesSync(file, twoHoursAgo, twoHoursAgo);
    return file;
  };

  beforeEach(() => {
    fs.rmSync(videosDir, { recursive: true, force: true });
    fs.mkdirSync(videosDir, { recursive: true });
  });

  it("removes a video that no unfinished job refers to", async () => {
    const orphan = aged("orphan.mov");
    const referenced = aged("referenced.mov");
    selectResults = [[{ videoPath: referenced }]];

    const removed = await sweepOrphanedVideos();

    expect(removed).toBe(1);
    expect(fs.existsSync(orphan)).toBe(false);
    // The other half of the assertion, and the more important one: sweeping a
    // video a queued job still needs would destroy an upload the PM cannot
    // recreate without walking the site again.
    expect(fs.existsSync(referenced)).toBe(true);
  });

  it("leaves a recent file alone, because it may still be uploading", async () => {
    const fresh = path.join(videosDir, "fresh.mov");
    fs.writeFileSync(fresh, "x");
    selectResults = [[]];

    const removed = await sweepOrphanedVideos();

    // The sweep runs once the server is already listening, so an upload can be
    // mid-write. Losing an orphan until the next restart is cheap; deleting a
    // PM's in-flight 500MB upload is not.
    expect(removed).toBe(0);
    expect(fs.existsSync(fresh)).toBe(true);
  });
});

describe("the gate that decides a job may start yet", () => {
  // The real dialect, no database. `sqlToQuery` is the same call drizzle makes
  // on the way to the driver, so this is the condition Postgres would receive.
  //
  // THIS FILE'S FAKE CANNOT SEE THIS CONDITION. It records an UPDATE's WHERE
  // and discards a SELECT's, so every test below that goes through
  // `kickJobRunner` returns whatever `selectResults` says no matter what the
  // claim asked for. Measured rather than assumed: deleting the gate from
  // `claimNextJob` outright leaves the rest of this file green. That is why
  // the condition is built by an exported function and pinned here instead.
  const render = (now: Date) => new PgDialect().sqlToQuery(claimableNow(now)!);

  it("renders the whole condition, operator and null arm included", () => {
    const now = new Date("2026-02-01T10:00:00Z");
    const { sql: text, params } = render(now);

    // THE WHOLE STATEMENT, not a fragment of it, and that is a correction
    // borrowed from `dropbox-sync-sql.test.ts`: `toContain("not_before")`
    // passes for `>=` as readily as `<=`, and those two differ by claiming
    // exactly the rows that are still serving their backoff. There is one
    // correct spelling, so pinning it costs nothing.
    expect(text).toBe(
      '("report_jobs"."status" = $1 and ("report_jobs"."not_before" is null' +
        ' or "report_jobs"."not_before" <= $2))',
    );
    // The instant is a bound parameter rather than text, and it arrives as
    // drizzle's mapping of the COLUMN rather than as a raw Date. That mapping
    // is the whole reason this column can be compared safely: `not_before` is
    // a naive `timestamp`, so Postgres reads whatever wall clock it is handed
    // and `toISOString` makes that wall clock UTC. The two writers of the
    // column go through the same mapper, so the comparison and the writes
    // cannot disagree about what time it is. A `now()` on either side would
    // be read in the SESSION timezone instead, and the client is in Houston.
    expect(params).toEqual(["queued", now.toISOString()]);
    expect(String(params[1])).toMatch(/Z$/);
  });

  it("keeps the held query to QUEUED rows, whole condition pinned", () => {
    // The second invisible SELECT condition. Deleting either clause from it
    // left every test in this file green, so it gets the same treatment as
    // the gate above rather than a comment promising it is fine.
    //
    // The status clause is the one that matters. A row can sit `running`
    // indefinitely when its finalising write will not land, and it used to
    // keep the `not_before` it was requeued with. Without this clause the
    // query returns that row with an instant already in the past, the wake is
    // scheduled for zero, and the timer kicks a drain that finds nothing and
    // asks again: an unbounded loop on the one instance whose concurrency is
    // one so the health check is not starved.
    const { sql: text, params } = new PgDialect().sqlToQuery(heldBack()!);

    expect(text).toBe(
      '("report_jobs"."status" = $1 and "report_jobs"."not_before" is not null)',
    );
    expect(params).toEqual(["queued"]);
  });

  it("lets a row with no recorded delay through, which is every upload", () => {
    // The null arm carries the entire normal path: nothing writes
    // `not_before` at enqueue, so a gate without it would hold every upload
    // this product receives. Dropping the arm changes the rendered text, which
    // is what the assertion above would catch; this one says why it matters.
    //
    // Said as "no recorded delay" rather than "never lost a run" on purpose.
    // They come apart for one deploy: the migration lands before the new
    // image, so the old code requeues without writing the column and those
    // rows reach the gate as nulls. `claimableNow` carries the reasoning for
    // why that is accepted; nothing here can test it, because the row is
    // written by a build this suite cannot run.
    const { sql: text } = render(new Date());

    expect(text).toContain('"report_jobs"."not_before" is null or');
  });
});

describe("what a not_before survives a round trip as", () => {
  // `heldUntil` is the only value in this feature that is read back out of the
  // database and then used in ARITHMETIC, against `Date.now()`, so it is the
  // only one where a wrong instant becomes a wrong delay rather than a wrong
  // label. `created_at` and `updated_at` have the same type and have never
  // been exposed this way.
  //
  // This suite pins TZ to America/Chicago (see `vitest.config.ts`), which is
  // what gives the test teeth: under UTC a mapper that parsed the naive text
  // in LOCAL time would agree with a correct one and this would prove nothing.
  const column = reportJobsTable.notBefore;

  it("is the same instant going out and coming back, five hours from UTC", () => {
    const written = new Date("2026-08-26T08:00:00.000Z");

    // Out: drizzle sends the UTC ISO string, so the naive column stores UTC
    // wall clock. Postgres ignores the offset for a `timestamp`, which is
    // exactly why the string has to be UTC in the first place.
    expect(column.mapToDriverValue(written)).toBe("2026-08-26T08:00:00.000Z");

    // Back: `pg` hands a naive timestamp over as TEXT with no zone, because
    // drizzle replaces the driver's own parser for this type. A bare
    // `new Date` on that text reads it in the process timezone, which is the
    // failure this asserts against: it would land five hours out and the wake
    // would be scheduled for an instant nobody is waiting on.
    // `mapFromDriverValue` is declared `unknown` on the base column type, so
    // the cast is unavoidable rather than lazy. The assertions below are what
    // check it really is a Date, which is why they call Date methods on it.
    const fromDriver = column.mapFromDriverValue("2026-08-26 08:00:00") as Date;
    expect(fromDriver).toBeInstanceOf(Date);
    expect(fromDriver.toISOString()).toBe("2026-08-26T08:00:00.000Z");
    expect(fromDriver.getTime()).toBe(written.getTime());
  });

  it("would be five hours out if the text were parsed locally, which proves the above", () => {
    // The CONTROL. Without it the assertion above passes on any machine whose
    // clock happens to be UTC, and would say nothing about the hazard.
    const locallyParsed = new Date("2026-08-26 08:00:00");

    expect(locallyParsed.toISOString()).not.toBe("2026-08-26T08:00:00.000Z");
  });
});

describe("the wait a requeued job serves", () => {
  /**
   * Asserts the delay from the ROW, never from a clock this test read.
   *
   * The first version compared `not_before` against a `Date.now()` taken
   * before the kick, and asserted a window rather than a value. An exact
   * difference is strictly better: it owes nothing to when this test happened
   * to run, and there is no tolerance for anyone to argue about later.
   *
   * Both requeue paths take ONE clock reading and write it to `updated_at`
   * while writing `reading + RETRY_BACKOFF_MS` to `not_before`, so the
   * difference between the two columns is exact and owes nothing to when this
   * test happened to run. It is also a stronger claim than the window it
   * replaced: it pins the sign and the size together, which is what a
   * mutation flipping `+` to `-` was getting past.
   */
  function expectRequeueDelay() {
    const requeues = updates.filter((u) => u.values.status === "queued");
    // EXACTLY one. A stale write bleeding in from another test would otherwise
    // be picked up by `find` and silently become the thing measured below,
    // which is how the flaky version stayed confusing for as long as it did.
    expect(requeues).toHaveLength(1);

    const { notBefore, updatedAt } = requeues[0].values as {
      notBefore: Date;
      updatedAt: Date;
    };
    expect(notBefore).toBeInstanceOf(Date);
    expect(updatedAt).toBeInstanceOf(Date);
    // Derived from the constant, never restated, so this cannot disagree with
    // the runner about the size of the wait. The value itself is pinned
    // separately, because a derived assertion passes for ANY value and zero is
    // the one that hands back the immediate re-claim.
    expect(notBefore.getTime() - updatedAt.getTime()).toBe(RETRY_BACKOFF_MS);
  }

  it("is a real delay, on the deadline path", async () => {
    const queued = job({ id: 41 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("upload"));

    kickJobRunner();
    await settle();

    expectRequeueDelay();
  });

  it("is a real delay on the boot reconcile too", async () => {
    const interrupted = job({
      id: 42,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS - 1,
    });
    claimReturns = [];
    selectResults = [[interrupted]];

    await reconcileInterruptedJobs();

    // The reconcile is not waiting out a stalled transfer, nothing survives
    // the process that was running it. It waits for a different reason: with
    // `attempts` no longer ordering the queue this row is the oldest and would
    // otherwise take the whole drain first, so a video that kills the process
    // would starve every healthy upload on the next boot as well.
    expectRequeueDelay();
  });

  it("is a minute, and this is the assertion that a zero would fail", () => {
    // The only place the number appears twice on purpose. Everything else
    // derives from the constant, which means everything else stays green if
    // someone sets it to 0 and hands every retry back the immediate re-claim
    // this column exists to remove.
    expect(RETRY_BACKOFF_MS).toBe(60_000);
  });
});

describe("waking up for a job that is only waiting on the clock", () => {
  /**
   * Captures the runner's own timers without fake timers.
   *
   * Fake timers are not an option here: every test in this file settles on
   * wall clock through real `setTimeout`, so freezing it deadlocks the drain
   * rather than advancing it. The wake is identified by its delay, which the
   * test chooses, and no other timer in the runner shares that value.
   */
  function captureWake(delayNear: number) {
    const calls: Array<{
      delay: number;
      fire: () => void;
      handle: { unrefed: boolean };
    }> = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      delay?: number,
    ) => {
      if (typeof delay === "number" && Math.abs(delay - delayNear) <= 50) {
        // A handle that RECORDS `.unref()` and never fires on its own, so
        // the test decides when the wake happens.
        const handle = {
          unrefed: false,
          unref: () => {
            handle.unrefed = true;
          },
        };
        calls.push({ delay, fire: fn, handle });
        return handle as unknown as ReturnType<typeof setTimeout>;
      }
      return real(fn, delay);
    }) as typeof setTimeout);
    return { calls, restore: () => spy.mockRestore() };
  }

  it("schedules a wake when the only queued work is held back", async () => {
    const heldUntil = new Date(Date.now() + 5_000);
    // Nothing claimable, then the held row the second query finds.
    selectResults = [[], [{ notBefore: heldUntil }]];
    const wake = captureWake(5_000);

    kickJobRunner();
    await settle();
    wake.restore();

    // Without this the row sits queued until an unrelated upload happens to
    // wake the runner or the service restarts, which is the same "progress bar
    // that never moves" the drain-crash retry already exists to prevent. The
    // delay is the row's own instant, not a fixed poll.
    expect(wake.calls).toHaveLength(1);
    expect(wake.calls[0].delay).toBeGreaterThan(4_000);
    expect(wake.calls[0].delay).toBeLessThanOrEqual(5_000);
    // Unref'd, which the runner states as a guarantee and nothing observed.
    // A pending sixty second wake that keeps the event loop alive outlives the
    // host's shutdown grace and turns a clean stop into a kill.
    expect(wake.calls[0].handle.unrefed).toBe(true);
  });

  it("wakes for the job that becomes claimable FIRST, not the oldest", async () => {
    // The held query orders by the wait, not by age, and the two disagree
    // whenever a young job's backoff expires before an old job's. Waking for
    // the wrong one leaves the ready job waiting on a timer set to somebody
    // else's clock, which is the original bug with a longer fuse.
    //
    // THE RECORDED CLAUSE IS THE ASSERTION, not the two rows. The fake hands
    // back whatever the fixture says no matter what was ordered, so a
    // descending sort would still return the near row here and the delay
    // assertion alone would pass it. The rows are there to make the case
    // concrete for a reader; only the clause can fail.
    const soon = new Date(Date.now() + 5_000);
    selectResults = [
      [],
      [{ notBefore: soon }, { notBefore: new Date(Date.now() + 10_000) }],
    ];
    const wake = captureWake(5_000);

    kickJobRunner();
    await settle();
    wake.restore();

    expect(wake.calls).toHaveLength(1);
    // Selected by WHAT IT IS, not by position. `orderBys` is shared across
    // every query the runner makes and is filled asynchronously, so reading
    // the last entry assumes the held query was the last thing to run. It is
    // not reliably: a drain still in flight appends its own claim after this
    // one, which made an earlier version of this assertion fail about one run
    // in three under the workspace suite while passing every time the file ran
    // alone. Requiring exactly one matching entry keeps the mutation this
    // exists for failing: a descending sort renders `not_before desc` and
    // matches nothing.
    const orderings = orderBys.map((o) => o.map((c) => describeSql(c)).join());
    expect(orderings.filter((o) => o === "not_before asc")).toHaveLength(1);
  });

  it("replaces the pending wake rather than adding to it", async () => {
    // Two idle drains in a row each want a wake for the same row. Without the
    // replacement every drain that ends idle leaves another live timer behind,
    // and every one of them kicks: a burst of uploads settling at once would
    // arm a burst of redundant drains. Harmless individually, unbounded in
    // aggregate, and invisible without this.
    const heldUntil = new Date(Date.now() + 5_000);
    selectResults = [
      [],
      [{ notBefore: heldUntil }],
      [],
      [{ notBefore: heldUntil }],
    ];
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const wake = captureWake(5_000);

    kickJobRunner();
    await settle();
    kickJobRunner();
    await settle();
    wake.restore();
    const clearCount = cleared.mock.calls.length;
    cleared.mockRestore();

    expect(wake.calls).toHaveLength(2);
    // The second scheduling cleared the first. Not "at least one": a runner
    // that cleared on every pass including the first would also pass a
    // >= assertion, and that one is a different bug.
    expect(clearCount).toBe(1);
  });

  it("schedules nothing when the queue is simply empty", async () => {
    // THE CONTROL. Without it the test above passes for a runner that arms a
    // timer on every idle drain, which is a poll wearing a wake's clothes.
    selectResults = [[], []];
    const wake = captureWake(5_000);

    kickJobRunner();
    await settle();
    wake.restore();

    expect(wake.calls).toHaveLength(0);
  });

  it("starts the job when the wake fires", async () => {
    const heldUntil = new Date(Date.now() + 5_000);
    const held = job({ id: 43, attempts: 1 });
    selectResults = [[], [{ notBefore: heldUntil }]];
    const wake = captureWake(5_000);

    kickJobRunner();
    await settle();
    expect(wake.calls).toHaveLength(1);

    // The clock has moved on as far as the runner is concerned: the row is
    // claimable now, so the next pass finds it.
    selectResults = [[held], []];
    selectIndex = 0;
    updates.length = 0;
    claimReturns = [{ ...held, status: "running", attempts: 2 }];
    wake.calls[0].fire();
    await settle();
    wake.restore();

    // A wake that does not actually start the work is the same outage with an
    // extra timer in it.
    expect(updates.some((u) => u.values.status === "running")).toBe(true);
  });
});
