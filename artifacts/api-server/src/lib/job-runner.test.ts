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
import { CHECK_VIOLATION } from "./pg-error";
import { isRefusedWalkthroughMessage } from "./refused-walkthrough";
import type { FailedVideoRow } from "./failed-video-retention";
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
// Every SELECT's WHERE, in call order. See the note on `pending` below.
const selectWheres: unknown[] = [];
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
  // An UPDATE's WHERE is recorded against its payload; a SELECT's is recorded
  // separately. `select` clears the pending entry so a later select's WHERE
  // cannot attach itself to the previous update.
  //
  // Selects used to be DISCARDED, and that was a hole rather than a
  // simplification: every condition on a read was invisible, so replacing the
  // reclaim's staleness gate with a bare `status = 'running'` left the whole
  // file green while restoring the deploy overlap the gate exists to stop.
  // Measured, not reasoned about.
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
    } else {
      selectWheres.push(cond);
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

/**
 * Retention, stubbed, and the stub is what makes this file honest again.
 *
 * The real module issues its own SELECT, and the recording fake answers every
 * SELECT from one queue in call order. With it live, `selectResults` entries
 * written for the sweep were consumed by retention instead, and the sweep test
 * that proves a queued job's upload survives PASSED FOR THE WRONG REASON: the
 * file was protected as a retained failure rather than as live work. Measured
 * before the stub went in.
 *
 * What this file still owns, and asserts below, is the job runner's half of the
 * contract: that a recorded failure calls this, that the sweep unions what it
 * returns into its keep set, and that a throw out of it stops the sweep
 * deleting anything. The module's own rules (the budget, the ordering, the
 * containment refusal) are `failed-video-retention.test.ts`, and the fact that
 * the DEFAULT is the real module rather than the stub is the last test in the
 * sweep block.
 */
const enforceFailedVideoRetention = vi.hoisted(() =>
  vi.fn<
    () => Promise<
      import("./failed-video-retention").FailedVideoRetentionOutcome
    >
  >(async () => ({
    retained: new Set<string>(),
    removed: 0,
    removedRefused: 0,
    removedDismissed: 0,
  })),
);
vi.mock("./failed-video-retention", () => ({ enforceFailedVideoRetention }));

/**
 * The archive step, stubbed so its ORDER against the unlink can be pinned here.
 *
 * `isWalkthroughArchiveRunning` is deliberately the REAL one, imported through
 * `importActual`. If it were stubbed too, the runner's branch would be driven
 * entirely by this file and nothing would prove the runner consults the signal
 * the boot maintains: a mutation replacing that call with a bare `true` would
 * archive on every deploy where the feature is off, and no assertion anywhere
 * would go red.
 *
 * What the stub records is whether the walkthrough was STILL ON DISK when it
 * ran. That is the ordering assertion in its honest form: "was called" is true
 * for an archive that runs after the unlink, which is the arrangement that
 * uploads nothing and reports success.
 */
const archiveWalkthrough = vi.hoisted(() =>
  // TYPED AS THE PRODUCT'S OWN UNION, not inferred from the default return.
  // Inferring gives the literal `"archived"`, which then refuses
  // `mockResolvedValue("failed")` and, worse, makes the `"skipped"` arm
  // impossible to write a test for at all. A mock narrower than the thing it
  // stands in for is a hole in the shape of whatever it cannot express.
  vi.fn<
    (subject: {
      videoPath: string;
    }) => Promise<"archived" | "skipped" | "failed">
  >(async () => "archived"),
);
vi.mock("./walkthrough-archive", async () => ({
  ...(await vi.importActual<typeof import("./walkthrough-archive")>(
    "./walkthrough-archive",
  )),
  archiveWalkthrough,
}));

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
  reclaimableRunning,
  writeHeartbeat,
  RETRY_BACKOFF_MS,
  retryDelayMs,
  MAX_RETRY_DELAY_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_AFTER_MS,
} = await import("./job-runner");
const {
  MAX_REPORT_JOB_ATTEMPTS,
  reportJobsTable,
  REPORT_JOB_FAILED_HOLDS_NO_REPORT,
} = await import("@workspace/db");
// The REAL class, not a stand-in. See the note in the deadline block below.
const { GeminiDeadlineError, GeminiFileRejectedError } =
  await import("./gemini");
const { PROVIDER_INVALID_ARGUMENT } = await import("./gemini-errors");
const { setWalkthroughArchiveDestination } =
  await import("./walkthrough-archive");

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
    dismissedAt: null,
    createdBy: 3,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

/**
 * A CHECK violation shaped the way one really arrives here.
 *
 * WRAPPED, with the driver's error on `.cause` and nothing useful on the error
 * that is actually thrown. That is not decoration: drizzle wraps what the
 * driver threw, so `code` and `constraint` are one level down, and a
 * recogniser reading the top-level error finds neither. This repo has already
 * paid for that once, when every delete refusal in the product answered 500.
 * A fixture that put the code on the top error would make the runner's
 * recogniser look correct while the real one never fired.
 */
function checkViolation(
  constraint: string = REPORT_JOB_FAILED_HOLDS_NO_REPORT,
  code: string = CHECK_VIOLATION,
  /**
   * A code on the WRAPPER, which is the shape that separates a walk asking the
   * caller's question at each link from one that stops at the first coded link
   * and judges it afterwards. Nothing else in this file, or at either of the
   * other two call sites, ever put one there, so the property the walk was
   * rewritten to have was unfalsifiable everywhere it is actually used.
   */
  wrapperCode?: string,
): Error {
  const wrapper = new Error(
    'Failed query: update "report_jobs" set "status" = $1',
  );
  if (wrapperCode !== undefined) {
    (wrapper as { code?: string }).code = wrapperCode;
  }
  (wrapper as { cause?: unknown }).cause = Object.assign(
    new Error(
      `new row for relation "report_jobs" violates check constraint "${constraint}"`,
    ),
    { code, constraint },
  );
  return wrapper;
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
  selectWheres.length = 0;
  onSelect = null;
  thenErrors = [];
  runReportPipeline.mockReset();
  captureJobError.mockReset();
  // mockReset, then restore the implementation. `mockClear` alone would leave a
  // rejection armed by the fail-closed test for every case after it, and a
  // reset with no implementation returns undefined, which the sweep then reads
  // `.retained` off.
  enforceFailedVideoRetention.mockReset();
  enforceFailedVideoRetention.mockResolvedValue({
    retained: new Set<string>(),
    removed: 0,
    removedRefused: 0,
    removedDismissed: 0,
  });
  logger.warn.mockReset();
  logger.info.mockReset();
  logger.error.mockReset();
  runReportPipeline.mockResolvedValue({ reportId: 7, projectName: "Perry's" });
  // A wake left armed by one test would fire a drain into the NEXT test's
  // fixtures, which is the same cross-test bleed `settleRetries` exists for.
  cancelScheduledWakeForTests();
});

afterEach(() => cancelScheduledWakeForTests());

/**
 * THE OTHER WAY A RUN STOPS WITHOUT DYING, and the one nothing could see.
 *
 * Gemini was bounded first, so every remaining stall lived in a statement. A
 * process waiting on one is alive and writing heartbeats, so the watchdog reads
 * an owned row and leaves it; concurrency is one, so every report queued behind
 * it waits with it, indefinitely. The pool's `statement_timeout` is what ends
 * that, and these are the tests that the runner then does the right thing with
 * the error rather than treating it as the walkthrough's fault.
 *
 * The error is built in the shape production produces, WRAPPED, because that is
 * where the whole thing can silently fail: drizzle puts the driver's SQLSTATE
 * on `cause` and leaves the top-level `code` undefined, so a classifier reading
 * the top level finds nothing, calls a bounded statement an ordinary failure,
 * and deletes the video.
 */
describe("the runner, when the database aborts a statement at its bound", () => {
  const abortedByPostgres = () => {
    const driver = new Error(
      "canceling statement due to statement timeout",
    ) as Error & { code: string };
    driver.code = "57014";
    return new Error("Failed query: update report_jobs", { cause: driver });
  };

  it("puts the job back in the queue and KEEPS the video, under the cap", async () => {
    const queued = job({ id: 41 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(abortedByPostgres());

    kickJobRunner();
    await settle();

    const requeue = updates.find((u) => u.values.status === "queued");
    expect(requeue).toBeDefined();
    expect(requeue!.values.stage).toBeNull();
    expect(updates.some((u) => u.values.status === "failed")).toBe(false);
    // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
    // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
    // full database read plus a stat per failed row on the drain's hot path for
    // every transient failure, and the success control next door does not
    // catch it.
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
    // The whole point. A statement bound that deletes the PM's upload has
    // traded a hang for a worse outcome than the hang.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);

    // THE LOG, because the outcome cannot tell the two bounds apart. A Gemini
    // deadline and an aborted statement produce an identical requeue, so
    // without this the line could name the wrong one, or name nothing, and
    // every assertion above would still pass. This is the only thing that says
    // which bound fired to whoever is reading production at 6am.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "db-bound", phase: undefined }),
      expect.stringContaining("requeueing with the video kept"),
    );
  });

  it("fails it for good at the cap, and KEEPS the video then", async () => {
    const queued = job({ id: 42, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(abortedByPostgres());

    kickJobRunner();
    await settle();

    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  /**
   * THE QUEUE MOVES ON, which is the acceptance criterion in its own words and
   * is not implied by either test above: both assert what happened to ONE job.
   * This drives a first job into the bound and a second, healthy job behind it,
   * and fails if the second never runs. A runner that requeues correctly and
   * still never picks up the next job passes everything else in this block.
   */
  it("lets the report queued behind it run", async () => {
    const stalled = job({ id: 43 });
    const behind = job({ id: 44 });
    const claimedStalled = { ...stalled, status: "running", attempts: 1 };
    const claimedBehind = { ...behind, status: "running", attempts: 1 };
    // Fed through `returningQueue` rather than `claimReturns`, and that is not
    // a style choice. With `returningQueue` empty every `.returning()` resolves
    // to the WHOLE of `claimReturns`, so the second claim would hand back the
    // first job again and this test would measure one job running twice.
    // Measured while writing it.
    // One entry per drain iteration. A SUCCESSFUL claim consumes exactly one:
    // the candidate select. The trailing pair is the final iteration, which
    // finds no candidate and then asks the held-back question, and that is the
    // only iteration that consumes two.
    selectResults = [[stalled], [behind], [], []];
    claimReturns = [];
    returningQueue = [
      [claimedStalled], // the first claim
      [claimedStalled], // its requeue, which has to land or the retry loop runs
      [claimedBehind], // the second claim
      [claimedBehind], // its terminal write
    ];
    runReportPipeline
      .mockRejectedValueOnce(abortedByPostgres())
      .mockResolvedValueOnce({ reportId: 99, projectName: "p" });

    kickJobRunner();
    // The LONG settle, not the short one. The requeue goes through the db-write
    // retry loop, which backs off 250ms then 500ms, so a 20ms wait returns with
    // the drain still running and its next claim landing inside the following
    // test. The harness comment on `settleRetries` records eight tests failing
    // that way; this block reproduced it exactly while being written.
    await settleRetries();

    // THE STALLED JOB'S OWN OUTCOME, first. Measured: without these two the
    // whole test passes with the classifier stubbed to `return false`, because
    // both remaining assertions hold when job 43 fails TERMINALLY instead of
    // requeueing: the pipeline still runs twice and the success still comes
    // from job 44. It passed identically on the commit before this feature
    // existed, which is the definition of a test that measures nothing.
    expect(updates.some((u) => u.values.status === "queued")).toBe(true);
    expect(fs.existsSync(claimedStalled.videoPath)).toBe(true);

    expect(runReportPipeline).toHaveBeenCalledTimes(2);
    expect(updates.some((u) => u.values.status === "succeeded")).toBe(true);
  });

  /**
   * A CONTROL WITH THE SAME SHAPE. An error wrapped exactly the same way, one
   * level down, carrying a code that is a statement about the DATA rather than
   * about a bound. It must stay TERMINAL, which is what this proves: without
   * it, "anything wrapped is retryable" passes every test above.
   *
   * It asserts the file SURVIVES, and that is the change rather than a
   * weakening. Terminal and discarded used to be the same decision; they are
   * separate now, because nothing can tell a data failure from an
   * infrastructure one mechanically and the guess was being made where being
   * wrong destroys a walkthrough. `failed-video-retention.ts` bounds the cost
   * in bytes instead, and a project manager can press retry on what it kept.
   */
  it("gives up at the cap and KEEPS the file when the code is a data failure", async () => {
    const queued = job({ id: 45, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    const driver = new Error("violates foreign key") as Error & {
      code: string;
    };
    driver.code = "23503";
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(
      new Error("Failed query: insert into findings", { cause: driver }),
    );

    kickJobRunner();
    await settle();

    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    // KEPT, and this is the assertion the retry control rests on. A data
    // failure and an infrastructure failure arrive here identically, so a
    // discard keyed on which one we think it is destroys a walkthrough on a
    // guess. Retention decides how long it lives, in bytes.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });
});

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
    // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
    // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
    // full database read plus a stat per failed row on the drain's hot path for
    // every transient failure, and the success control next door does not
    // catch it.
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();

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
      // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
      // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
      // full database read plus a stat per failed row on the drain's hot path for
      // every transient failure, and the success control next door does not
      // catch it.
      expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
      expect(fs.existsSync(claimed.videoPath)).toBe(true);

      // AND the phase reaches the log, which is the only thing that reads it.
      // A deadline that names the wrong call is the difference between "the
      // upload is slow" and "Gemini is slow", and this is where somebody looks.
      expect(logger.warn).toHaveBeenCalledWith(
        // The phase, and the bound that fired. The line is shared with the
        // database bound now, so the sentence alone no longer says which of
        // them this was; `reason` is what carries that and it is asserted here
        // rather than left to the prose.
        expect.objectContaining({ phase, reason: "gemini-deadline" }),
        expect.stringContaining("requeueing with the video kept"),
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
  // narrow: `keepVideo` is set only for a run cut short by a BOUND, the Gemini
  // deadline or a statement the database aborted, so an ordinary terminal
  // failure still frees the file immediately (the test below).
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
    // The PM-facing sentence, and never the too-many-attempts one: this job hit
    // a deadline on its last run rather than being interrupted repeatedly.
    expect(terminal!.values.error).toMatch(/went wrong while building/);
    expect(terminal!.values.error).not.toMatch(/too many attempts/);
    // AND IT PRESCRIBES NOTHING. The row is written once, at failure; whether
    // the retry control is offered depends on whether the walkthrough is still
    // stored, which changes afterwards. A stored "upload it again" goes stale
    // beside a button that would have worked.
    expect(terminal!.values.error).not.toMatch(/upload/i);
    // Negative control for the refusal predicate: this row keeps its Retry.
    expect(isRefusedWalkthroughMessage(String(terminal!.values.error))).toBe(
      false,
    );
    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  // THE OTHER HALF: a failure that is not a bound must not be RETRIED, because
  // retrying reproduces it and burns the attempt budget and Gemini quota.
  //
  // What stops this becoming "never delete anything" is no longer this test.
  // It is the successful path, which still discards the moment a report exists
  // (see "marks a job succeeded"), plus the byte budget in
  // `failed-video-retention.ts`. Those two are what bound the disk; this one
  // bounds the retries.
  it("gives up at the cap and KEEPS the file when it is not a bound", async () => {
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
    // KEPT. An unnamed failure is the population this most matters for: it is
    // the biggest one, and before the retry control existed it was the one
    // whose walkthrough was destroyed on no evidence at all.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  /**
   * A RUN THAT ALREADY BUILT ITS REPORT IS NEVER RECORDED AS FAILED.
   *
   * The pipeline stamps `report_id` INSIDE the transaction that inserts the
   * report and then keeps working, so `ensureFreshPdf` can throw after that
   * commit. Under the cap the requeue's own `report_id IS NULL` clause already
   * refuses such a row and the reconcile promotes it. At the cap there is no
   * requeue, and this write used to stamp `failed` over a row carrying a real
   * report id. Nothing corrects it afterwards, because the reconcile only ever
   * reads `running` rows, so the PM is left with a finished report labelled a
   * failure and the obvious response is to upload the walkthrough again.
   *
   * THE WHOLE STATEMENT, not a regex over it, and that is the correction
   * rather than a preference. This assertion began as two `toMatch` checks for
   * the presence and direction of the null test, and three mutations walked
   * straight through them: `or` in place of `and`, which stamps `failed` over
   * EVERY row in the table whose report id is null including other PMs'
   * queued uploads; dropping `ownedByThisRun` outright, which reopens the
   * deploy race a previous card closed; and collapsing the thrown message.
   * All three were measured passing 79 of 79.
   *
   * The reason the hole opened is worth more than the fix. Both arms used to
   * share ONE `ownedByThisRun(job)` expression, so the full-text assertion on
   * the SUCCESS write ("guards the terminal write on the run, not just the
   * row") transitively covered the failure write too. Splitting the expression
   * to add one clause left the failure arm with nothing pinning it whole. A
   * shared expression carries its assertions with it; a copy does not.
   */
  it("never records a run that already produced a report as failed", async () => {
    const queued = job({ id: 22, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    // The shape this card is about: the report committed, and the step after
    // it threw. An unnamed error, so the outcome is terminal at the cap.
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    const { sql: text, params } = new PgDialect().sqlToQuery(
      terminal!.where as never,
    );
    expect(text).toBe(
      '(("report_jobs"."id" = $1 and "report_jobs"."status" = $2' +
        ' and "report_jobs"."attempts" = $3)' +
        ' and "report_jobs"."report_id" is null)',
    );
    expect(params).toEqual([22, "running", MAX_REPORT_JOB_ATTEMPTS]);
  });

  /**
   * AND THE REFUSAL ITSELF, which is the behaviour the guard exists to create.
   *
   * The fixture above never reaches it: with `returningQueue` empty every
   * `.returning()` hands back the whole of `claimReturns`, so that write LANDS
   * and the run it drives records `failed`. It measures the statement, which is
   * worth doing, and nothing else. An earlier docblock here claimed no fixture
   * could drive the refusal, because the fake does not evaluate a predicate.
   * That is wrong about this harness: the fake takes the match count from
   * `returningQueue`, so the refusal's CONSEQUENCE is reachable even though its
   * CAUSE is not, which is exactly how the requeue's own miss is already driven.
   *
   * TWO ENTRIES PER ATTEMPT now, because a refused failure write is followed by
   * the promotion in the same `withDbRetry` attempt. `[[claimed], [], [claimed]]`
   * is the claim, the refused failure write, then the promotion landing.
   */
  it("records a run that already committed a report as succeeded, not failed", async () => {
    const queued = job({ id: 24, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    returningQueue = [[claimed], [], [claimed]];
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    await settle();

    // THE PROMOTION, and its own WHERE pinned whole. `isNotNull` is the
    // direction that matters: inverted, this would promote precisely the rows
    // that produced nothing.
    const promotion = updates.find((u) => u.values.status === "succeeded");
    expect(promotion).toBeDefined();
    const { sql: text, params } = new PgDialect().sqlToQuery(
      promotion!.where as never,
    );
    expect(text).toBe(
      '(("report_jobs"."id" = $1 and "report_jobs"."status" = $2' +
        ' and "report_jobs"."attempts" = $3)' +
        ' and "report_jobs"."report_id" is not null)',
    );
    expect(params).toEqual([24, "running", MAX_REPORT_JOB_ATTEMPTS]);
    // It must not stamp a report id. This process never learned one: the
    // pipeline threw, so the outcome it handed back was an error.
    expect(promotion!.values).not.toHaveProperty("reportId");
    // And it clears the failure sentence, or the row would read as succeeded
    // while carrying a failure for the PM's panel to render.
    expect(promotion!.values.error).toBeNull();
    expect(promotion!.values.stage).toBeNull();

    // AND THE WALKTHROUGH IS FREED, which is the consequence a comment in the
    // source drifted away from once already. The promotion resolves rather
    // than throwing, so the run reaches the discard decision with the outcome
    // it really had, and a committed report has no further use for its 500MB.
    expect(fs.existsSync(claimed.videoPath)).toBe(false);

    // NOT LEFT `running`, which is the whole reason the promotion is here
    // rather than left to the reconcile: a `running` row disarms both disk
    // reclaimers through `generationInProgress`, protects its own walkthrough
    // in `sweepOrphanedVideos`' keep set, refuses the jobsite's deletion, and
    // leaves a card the PM cannot dismiss.
    //
    // WARN, AND NO `job_finalize` EVENT: the mechanism worked. An alert firing
    // on correct behaviour is how the real `job_finalize` case stops being
    // read. Scoped to that tag rather than asserting the spy was never called,
    // because the run genuinely DID fail and its own `report_generation`
    // capture is correct and must stay. A bare not-called assertion here would
    // have measured that instead, and it did while this test was written.
    expect(captureJobError).not.toHaveBeenCalledWith(
      expect.anything(),
      "job_finalize",
      claimed.id,
    );
    expect(logger.error).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("did not record the final state"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: claimed.id }),
      expect.stringContaining("recorded as succeeded rather than failed"),
    );
  });

  /**
   * THE SAME FACT ARRIVING AS A RAISE INSTEAD OF AS AN EMPTY RESULT.
   *
   * The database now refuses this row too, and a constraint says no by raising
   * rather than by matching nothing. Left to raise it would be a worse outcome
   * than the bad row it forbids: `withDbRetry` would spend three attempts on a
   * refusal that is deterministic and can never come true, and then throw into
   * the finalize catch, which leaves the row `running`. That is the global
   * cleanup kill switch the promotion exists to avoid.
   *
   * Unreachable through today's writers, because the WHERE excludes the row
   * before the constraint is evaluated. The constraint is there for the writer
   * nobody has written yet, and this is the landing that writer gets.
   */
  it("promotes when the DATABASE refuses the failure write, without retrying it", async () => {
    const queued = job({ id: 26, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    // The claim, then the failure write RAISING, then the promotion. Only one
    // entry for the failure write: if the violation were retried this queue
    // would be consumed by the retries and the promotion would never be
    // reached, which is what makes the count below real rather than decorative.
    returningQueue = [[claimed], checkViolation(), [claimed]];
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    await settle();

    const promotion = updates.find((u) => u.values.status === "succeeded");
    expect(promotion).toBeDefined();
    expect(promotion!.values.error).toBeNull();

    // ATTEMPTED ONCE. Three would mean the retry budget was spent on a
    // predicate that will never be true again, which is the waste this
    // function's design note argues against and the reason the violation is
    // caught rather than allowed to propagate.
    const failureWrites = updates.filter((u) => u.values.status === "failed");
    expect(failureWrites).toHaveLength(1);

    // And the run lands where the empty-result miss lands: the walkthrough is
    // freed, the row is not left `running`, and the mechanism working is a warn
    // rather than an alert.
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
    expect(captureJobError).not.toHaveBeenCalledWith(
      expect.anything(),
      "job_finalize",
      claimed.id,
    );
    // AND IT SAYS WHICH REFUSAL THIS WAS. The WHERE miss and the constraint
    // refusal take the same path from here and mean the same fact, but only one
    // of them means a writer got past the guard, and that is the single event
    // this constraint exists to produce. Reported under the sentence the
    // routine path already uses, it would never be read.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: claimed.id,
        refusedByConstraint: true,
      }),
      expect.stringContaining("past its own guard"),
    );
  });

  /**
   * THE WALK'S OWN PROPERTY, driven through the runner rather than through the
   * module that defines it.
   *
   * The recogniser has to find the refusal under a wrapper that carries a code
   * of its own. A walk that stops at the first coded link would find
   * `ECONNRESET`, reject it, and rethrow: the row is then left `running` by the
   * finalize catch, which disarms both disk reclaimers and pins the walkthrough.
   * Pinned at this call site because that is the layer somebody edits, and the
   * property was measured unfalsifiable here before this existed.
   */
  it("finds the refusal under a wrapper carrying a code of its own", async () => {
    const queued = job({ id: 30, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    returningQueue = [
      [claimed],
      checkViolation(
        REPORT_JOB_FAILED_HOLDS_NO_REPORT,
        CHECK_VIOLATION,
        "ECONNRESET",
      ),
      [claimed],
    ];
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    await settle();

    expect(updates.find((u) => u.values.status === "succeeded")).toBeDefined();
    expect(updates.filter((u) => u.values.status === "failed")).toHaveLength(1);
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  /**
   * THE CONTROL, and without it the test above passes against a catch that
   * swallows everything.
   *
   * A bare `catch { rows = [] }` would turn every database error on the failure
   * write into a promotion, which reports a report that may not exist and is
   * the opposite of the guarantee. So a violation of a DIFFERENT constraint
   * must still behave exactly as it did before this landing existed: retried by
   * `withDbRetry`, then thrown, leaving the walkthrough for the reclaim.
   */
  it("rethrows a refusal that is not that constraint, and keeps the walkthrough", async () => {
    const queued = job({ id: 27, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    // The claim, then three attempts, all raising a different constraint.
    returningQueue = [
      [claimed],
      checkViolation("report_jobs_some_other_rule"),
      checkViolation("report_jobs_some_other_rule"),
      checkViolation("report_jobs_some_other_rule"),
    ];
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    // The file's own helper, not a re-inlined 1200. The retry budget is two
    // constants in the product and a literal here is the copy that gets missed.
    await settleRetries();

    // RETRIED, not swallowed: three attempts, and no promotion.
    expect(updates.filter((u) => u.values.status === "failed")).toHaveLength(3);
    expect(
      updates.find((u) => u.values.status === "succeeded"),
    ).toBeUndefined();
    // And the walkthrough survives for the reclaim, which is the whole point of
    // not treating an unknown database failure as a finished report.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  /**
   * THE SECOND CLAUSE OF THE GUARD, which nothing measured until a review
   * mutated it.
   *
   * Deleting `driver?.code !== CHECK_VIOLATION` from the catch left all 82
   * tests in this file green, so any error carrying the right constraint name
   * under ANY code was being converted into a promotion. The name is not the
   * whole key: a unique-violation or a foreign-key refusal naming this
   * constraint is a different fact and must be retried and rethrown like any
   * other database failure.
   */
  it("rethrows a refusal that names the constraint under a different code", async () => {
    const queued = job({ id: 28, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    const wrongCode = () =>
      checkViolation(REPORT_JOB_FAILED_HOLDS_NO_REPORT, "23505");
    returningQueue = [[claimed], wrongCode(), wrongCode(), wrongCode()];
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    await settleRetries();

    expect(updates.filter((u) => u.values.status === "failed")).toHaveLength(3);
    expect(
      updates.find((u) => u.values.status === "succeeded"),
    ).toBeUndefined();
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  /**
   * THE THIRD CLAUSE, and it was unmeasured for the same reason.
   *
   * Deleting `succeeding ||` also left 82 of 82 green. The success arm writes
   * `succeeded` with a report id, which cannot violate this constraint, so a
   * violation arriving there is not this rule firing: it is something else
   * wrong, and swallowing it would record a run as succeeded on the strength of
   * an error nobody understood.
   */
  it("rethrows the same refusal on the SUCCESS arm, which cannot have caused it", async () => {
    const queued = job({ id: 29 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    returningQueue = [
      [claimed],
      checkViolation(),
      checkViolation(),
      checkViolation(),
    ];
    runReportPipeline.mockResolvedValue({ reportId: 77 });

    kickJobRunner();
    await settleRetries();

    // Every succeeded write carried the report id, so the promotion arm never
    // stood in for the write that failed.
    const succeededWrites = updates.filter(
      (u) => u.values.status === "succeeded",
    );
    expect(succeededWrites).toHaveLength(3);
    for (const u of succeededWrites) expect(u.values.reportId).toBe(77);

    // THE ERROR THAT ESCAPED IS THE DRIVER'S OWN, which is the assertion the
    // clause is really for. Reported as anything else, this arrives as a race
    // that did not happen instead of as a constraint refusing a write that
    // cannot violate it.
    expect(captureJobError).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: expect.objectContaining({ code: CHECK_VIOLATION }),
      }),
      "job_finalize",
      claimed.id,
    );

    // And the walkthrough survives, because the run never reached a terminal
    // state it could act on.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
  });

  /**
   * THE OTHER MISS, which the promotion must NOT paper over.
   *
   * A failure write can also match nothing because this run lost its row to a
   * newer process, and that row may be mid-pipeline with no report. Promoting
   * it would report a report that does not exist. One statement answers both:
   * the promotion requires the row to be ours AND to carry a report, so a lost
   * row matches nothing there either and falls through to the throw, and the
   * caller's catch keeps the walkthrough for the reclaim.
   *
   * Seven entries: the claim, then three `withDbRetry` attempts of two
   * statements each, all matching nothing.
   */
  it("keeps the walkthrough when the run lost its row and committed no report", async () => {
    const queued = job({ id: 25, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    returningQueue = [[claimed], [], [], [], [], [], []];
    runReportPipeline.mockRejectedValue(new Error("could not refresh the PDF"));

    kickJobRunner();
    await settleRetries();

    // Nothing terminal landed, and the walkthrough survives for the reclaim.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
    expect(captureJobError).toHaveBeenCalledWith(
      expect.anything(),
      "job_finalize",
      claimed.id,
    );
    // THE MESSAGE, because it is the only thing separating this from the
    // promotion above once both have landed in the log.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: expect.stringContaining("committed no report"),
        }),
      }),
      expect.stringContaining("did not record the final state"),
    );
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
    // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
    // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
    // full database read plus a stat per failed row on the drain's hot path for
    // every transient failure, and the success control next door does not
    // catch it.
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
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
    // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
    // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
    // full database read plus a stat per failed row on the drain's hot path for
    // every transient failure, and the success control next door does not
    // catch it.
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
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
  // `MAX_REPORT_JOB_ATTEMPTS` runs of a one-at-a-time queue and leave a video
  // on the disk for ever. Named rather than counted: the count was 2 when this
  // was written and the cap has moved since.
  /**
   * THE DUPLICATE THAT BROADENING THE RETRY MAKES REACHABLE.
   *
   * The pipeline stamps `report_id` inside the transaction that inserts the
   * report, and then keeps working: `ensureFreshPdf` runs after that commit
   * and can throw on a database error of its own. Retrying there runs the
   * whole pipeline again, so the project manager gets two reports for one
   * walkthrough and the analysis is charged twice.
   *
   * The guard is a clause on the requeue rather than a read, so what this
   * asserts is the rendered statement. Driving the race itself is not possible
   * against a recording fake, and asserting the outcome would pass on a
   * version that read `report_id` in a separate query, which is its own race.
   */
  it("will not requeue a run that already committed a report", async () => {
    const queued = job({ id: 46 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(new Error("pdf write failed"));

    kickJobRunner();
    await settle();

    const requeue = updates.find((u) => u.values.status === "queued");
    expect(requeue).toBeDefined();
    // THE WHOLE STATEMENT. `toContain` on the null test alone survives `or`
    // in place of `and`, which would requeue every row in the table whose
    // report id is null. Measured on the terminal write's copy of this same
    // clause, which is why both are pinned whole rather than only the new one.
    const { sql: text, params } = new PgDialect().sqlToQuery(
      requeue!.where as never,
    );
    expect(text).toBe(
      '(("report_jobs"."id" = $1 and "report_jobs"."status" = $2' +
        ' and "report_jobs"."attempts" = $3)' +
        ' and "report_jobs"."report_id" is null)',
    );
    expect(params).toEqual([46, "running", 1]);
  });

  /**
   * THE POLICY INVERTED, and this test is where it is stated.
   *
   * It used to assert that a failure the runner could not NAME was terminal at
   * once, spending no retry. That was the wrong shape: an empty response from
   * the analysis and a connection that died under a query are both plain
   * errors with no code, so the condition could not tell a broken report from
   * a blip, and it resolved every blip by deleting the walkthrough.
   *
   * Under the cap the answer is now retry. What bounds it is the cap itself,
   * which the test below drives.
   */
  it("retries a failure it cannot name, rather than ending it at once", async () => {
    const queued = job({ id: 4 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(
      new Error("Empty response from Gemini"),
    );

    kickJobRunner();
    await settle();

    const requeue = updates.find((u) => u.values.status === "queued");
    expect(requeue).toBeDefined();
    expect(updates.some((u) => u.values.status === "failed")).toBe(false);
    // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
    // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
    // full database read plus a stat per failed row on the drain's hot path for
    // every transient failure, and the success control next door does not
    // catch it.
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
    // Kept while a retry is actually pending, which is the only state in which
    // a kept file has a consumer.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);

    // AND THE LOG SAYS IT WAS UNCLASSIFIED. Broadening the retry made most
    // requeues failures nobody has named, and the line reported them all as
    // `db-bound`, which puts a name on ENOSPC and a malformed analysis
    // response alike. This is the population the branch newly covers, so it is
    // the one an operator most needs to be able to see.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "unknown" }),
      expect.stringContaining("requeueing with the video kept"),
    );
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

  // AT THE CAP, because that is the only way to reach a terminal row now: a
  // failure under the cap is retried whatever it is.
  it("marks a job failed without leaking the real error, and keeps the video", async () => {
    const queued = job({ id: 2, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    selectResults = [[queued], []];
    claimReturns = [
      { ...queued, status: "running", attempts: MAX_REPORT_JOB_ATTEMPTS },
    ];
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

    // The walkthrough stays, so the PM's recovery is a button rather than a
    // second drive to the jobsite. Paired with the succeeded case above, which
    // still discards: that pair is what stops "keep on failure" becoming "never
    // delete anything".
    expect(fs.existsSync(queued.videoPath)).toBe(true);
    // AND THE BUDGET IS ENFORCED HERE, not only on the hourly pass. Without
    // this call several worst-case failures can land between two passes and
    // the disk is over budget for up to an hour, which is the window a full
    // disk takes the whole service down in.
    expect(enforceFailedVideoRetention).toHaveBeenCalledTimes(1);
  });

  /**
   * A SUCCESS DOES NOT ENFORCE, and this is the control for the assertion
   * above rather than a second version of it.
   *
   * `toHaveBeenCalled` on the failure path alone passes if the call is made
   * unconditionally, and an unconditional call means every finished report
   * pays for a scan of the failed population. The pairing is what pins the
   * branch.
   */
  it("does not enforce the walkthrough budget when a job succeeds", async () => {
    const queued = job({ id: 22 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];

    kickJobRunner();
    await settle();

    expect(updates.find((u) => u.values.status === "succeeded")).toBeDefined();
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
  });

  /**
   * ENFORCEMENT CANNOT BREAK THE QUEUE, and the cost of getting this wrong is
   * not the file, it is every report behind this one.
   *
   * A rejection out of the cleanup reaches `drain`'s catch, which stops the
   * loop for DRAIN_RETRY_MS. The hourly sweep runs the same pass, so losing
   * this one enforces the budget late rather than not at all, which is the
   * cheaper of the two failures by a wide margin.
   */
  it("still records the failure when the budget pass throws, and the QUEUE KEEPS MOVING", async () => {
    const failing = job({ id: 23, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
    const next = job({ id: 24 });
    // Two passes of the drain loop: the failing job, then the one behind it.
    selectResults = [[failing], [next], []];
    claimReturns = [];
    // Four RETURNING calls, in the order one pass of the drain makes them: the
    // claim, then that job's terminal write, twice.
    returningQueue = [
      [{ ...failing, status: "running", attempts: MAX_REPORT_JOB_ATTEMPTS }],
      [{ id: failing.id }],
      [{ ...next, status: "running", attempts: 1 }],
      [{ id: next.id }],
    ];
    runReportPipeline
      .mockRejectedValueOnce(new Error("Empty response"))
      .mockResolvedValue({ reportId: 7, projectName: "Perry's" });
    enforceFailedVideoRetention.mockRejectedValue(new Error("disk is gone"));

    kickJobRunner();
    await settle();

    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    // The walkthrough is still there: the budget being enforced late is not a
    // reason to have destroyed it.
    expect(fs.existsSync(failing.videoPath)).toBe(true);

    // THE ASSERTION THAT MAKES THIS TEST WORTH HAVING. Without the second job
    // the whole thing passes with the production catch deleted: the rejection
    // reaches `drain`, stops the loop for DRAIN_RETRY_MS, and both assertions
    // above are already true by then. The queue stalling is the expensive
    // failure here, not the file.
    expect(updates.some((u) => u.values.status === "succeeded")).toBe(true);
    expect(runReportPipeline).toHaveBeenCalledTimes(2);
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
    // Driven through RETURNING, not through the plain await. The terminal
    // write is a compare-and-swap now, so it reads its own match count and a
    // `thenErrors` entry would never reach it: the write would "succeed",
    // the video would be deleted, and this test would have gone green while
    // measuring nothing. First entry is the claim, then its three retries.
    returningQueue = [
      [{ ...queued, status: "running", attempts: 1 }],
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

    // THE VIDEO SURVIVES, and that is a reversal. This arm used to unlink it
    // here. On a timer that is a destructive act taken on a suspicion: the row
    // is reclaimable because nobody spoke for it in ninety seconds, not
    // because the owner is provably gone, and a run that has stamped its
    // report id can still be inside the render. `sweepOrphanedVideos` frees it
    // instead, behind an hour of mtime grace.
    expect(fs.existsSync(promoted.videoPath)).toBe(true);

    // The condition itself, not just the payload. Without this the test passes
    // whether the sweep targets jobs that HAVE a report or jobs that do not, and
    // getting that backwards re-runs finished work: a second Gemini bill and two
    // reports for one upload.
    const cond = describeSql(updates[0].where);
    expect(cond).toContain("report_id");
    expect(cond).toContain(" is not null");
  });

  it("requeues an interrupted job that is under the attempt cap", async () => {
    // The write is a compare-and-swap now, so it reads its own match count.
    // One row back means it landed on the run this pass decided was gone.
    claimReturns = [{ id: 10 }];
    const interrupted = job({ id: 10, status: "running", attempts: 1 });
    selectResults = [[interrupted]];

    const result = await reconcileInterruptedJobs();

    expect(result.requeued).toBe(1);
    expect(result.failed).toBe(0);
    const requeue = updates.find((u) => u.values.status === "queued");
    expect(requeue).toBeDefined();
    // THE RUN, not the row. This is the writer with the widest race window in
    // the whole mechanism: the SELECT that decided the row was abandoned and
    // this write are two statements with a gap between them, and on a timer
    // the owner can beat and finish inside it. Matched on the id alone, the
    // reclaim moves a `succeeded` row back to `queued` and it runs a third
    // time. Measured: with the guard replaced by an id match, every other test
    // in this file stayed green.
    const { sql: text, params } = new PgDialect().sqlToQuery(
      requeue!.where as never,
    );
    // THREE facts rechecked, not one. The run token cannot see a heartbeat
    // landing in the gap or a report committing in it, because neither moves
    // `attempts`: without the other two a recovered beat does not save its own
    // run, and a pipeline that committed gets requeued into a second report
    // over the same video.
    // The last two carry the cutoff, a live clock, so the SHAPE is pinned
    // rather than the instant: four literals, then one cutoff spent twice by
    // the two arms of `reclaimableRunning`.
    expect(params.slice(0, 4)).toEqual([10, "running", 1, "running"]);
    expect(params).toHaveLength(6);
    expect(params[4]).toBe(params[5]);
    expect(text).toContain('"report_jobs"."heartbeat_at" is null');
    expect(text).toContain('"report_jobs"."report_id" is null');
    // The video is what makes the retry free for the PM: they do not upload the
    // 174MB again.
    expect(fs.existsSync(interrupted.videoPath)).toBe(true);
  });

  it("fails an interrupted job that has hit the attempt cap, and KEEPS its video", async () => {
    claimReturns = [{ id: 11 }];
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
    expect(String(failure?.values.error)).toMatch(/stopped before/i);
    // PRESCRIBES NOTHING, held to the same rule as its sibling. A stored
    // instruction goes stale beside a Retry button whose availability changes
    // after the row is written.
    expect(String(failure?.values.error)).not.toMatch(/upload/i);
    expect(String(failure?.values.error)).not.toMatch(/restart/i);
    // Negative control for the refusal predicate: an interrupted walkthrough is
    // still on disk and still worth sending again, so it keeps its Retry.
    expect(isRefusedWalkthroughMessage(String(failure?.values.error))).toBe(
      false,
    );

    // Guarded on the run here too, and this is the arm where a miss used to
    // cost a file rather than a counter.
    const { params } = new PgDialect().sqlToQuery(failure!.where as never);
    expect(params.slice(0, 4)).toEqual([
      11,
      "running",
      MAX_REPORT_JOB_ATTEMPTS,
      "running",
    ]);

    // Without the cap, a video that kills the process is restarted on every
    // boot for ever: one bad upload becomes a production crash loop. The cap
    // still holds; what changed is that reaching it no longer destroys the
    // upload from here.
    //
    // `report_id IS NULL` is exactly the phase in which a run READS the video,
    // so this arm was unlinking a 500MB jobsite walkthrough out from under a
    // pipeline whose only crime was a lapsed heartbeat. The deadline path a
    // few hundred lines up already refuses to destroy an upload at this same
    // cap; the two are now symmetric, and `sweepOrphanedVideos` reclaims it.
    expect(fs.existsSync(doomed.videoPath)).toBe(true);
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

  /**
   * THE KEEP SET'S OWN CONDITION, pinned as rendered SQL rather than trusted.
   *
   * This is the load-bearing half of the argument that a kept walkthrough
   * costs bounded disk, and it was free to move in BOTH directions. Measured
   * against the whole api-server suite before this existed: adding "failed" to
   * the list passed 1876 of 1876, and so did dropping "queued". The first makes
   * every kept file permanent and collapses the bound entirely; the second
   * deletes a live upload out from under a job that is waiting to run.
   *
   * The fixtures below feed `selectResults` straight into the recording fake,
   * so they never look at the WHERE at all. Same shape as the reclaim's own
   * SELECT test above, and for the same reason: pinning the behaviour of a
   * statement nobody asserts is pinning the fixture.
   */
  it("asks for exactly the two statuses whose videos must survive", async () => {
    selectResults = [[]];

    await sweepOrphanedVideos();

    expect(selectWheres).toHaveLength(1);
    const { sql: text, params } = new PgDialect().sqlToQuery(
      selectWheres[0] as never,
    );
    expect(text).toBe('"report_jobs"."status" in ($1, $2)');
    expect(params).toEqual(["queued", "running"]);
    // STILL TWO, not three. Retention holds the failed walkthroughs and hands
    // this pass its answer; adding "failed" here as well would make every kept
    // file permanent by putting it outside the budget's reach.
  });

  /**
   * THE THIRD CLASS IN THE KEEP SET, and it is the retry control's whole
   * foundation on this side.
   *
   * `queued` and `running` are live work. This one is a walkthrough retention
   * chose to hold so a project manager can press retry on it, and the sweep
   * has to take that answer rather than forming its own. Deleting the union
   * from the keep set leaves every other test in this block green while the
   * next hourly pass removes every file the retry control offers.
   */
  it("keeps a failed walkthrough that retention chose to hold", async () => {
    const retained = aged("retained-failure.mov");
    const evicted = aged("evicted-failure.mov");
    enforceFailedVideoRetention.mockResolvedValue({
      retained: new Set([retained]),
      removed: 0,
      removedRefused: 0,
      removedDismissed: 0,
    });
    selectResults = [[]];

    const removed = await sweepOrphanedVideos();

    expect(fs.existsSync(retained)).toBe(true);
    // The control, and it is what stops this passing with the sweep disabled
    // outright: a file retention did NOT hold is still reclaimed.
    expect(fs.existsSync(evicted)).toBe(false);
    expect(removed).toBe(1);
  });

  /**
   * A PASS THAT CANNOT READ WHAT IT PROTECTS DELETES NOTHING.
   *
   * An empty keep set is permission to delete everything, so retention throwing
   * has to abort this pass rather than be caught and treated as "nothing is
   * retained". That is the same rule the artifact sweeper states for its own
   * population, and the direction of the mistake is a project manager's
   * walkthrough.
   */
  it("deletes nothing when retention cannot answer", async () => {
    const orphan = aged("orphan-during-outage.mov");
    enforceFailedVideoRetention.mockRejectedValue(
      new Error("database is gone"),
    );
    selectResults = [[]];

    await expect(sweepOrphanedVideos()).rejects.toThrow("database is gone");

    expect(fs.existsSync(orphan)).toBe(true);
  });

  /**
   * THE DEFAULT IS THE REAL MODULE, asked without the stub in the way.
   *
   * Everything above drives a stub, so all of it would pass with the import
   * removed and the union deleted. This imports the production module and
   * asserts the sweep reaches it, by the one effect visible through the
   * recording fake: retention's own SELECT, on `failed`, arriving BEFORE the
   * keep set's. Order matters as well as presence, because retention has to
   * have answered before the sweep decides anything.
   */
  it("reaches the real retention module, which really decides what survives", async () => {
    vi.doUnmock("./failed-video-retention");
    vi.resetModules();
    const { sweepOrphanedVideos: realSweep } = await import("./job-runner");

    // Two failed rows and a budget that cannot hold both. Asking only for the
    // query parameters, which an earlier version of this test did, passes with
    // every line of the real selection and unlinking deleted.
    const newest = aged("real-newest.mov");
    const oldest = aged("real-oldest.mov");
    // Live work first, then the failed rows retention reads. The order is the
    // production order and it is asserted below.
    selectResults = [
      [],
      [
        {
          videoPath: newest,
          failedAt: new Date("2026-08-29T11:00:00Z"),
          error: null,
          dismissedAt: null,
        },
        {
          videoPath: oldest,
          failedAt: new Date("2026-08-29T09:00:00Z"),
          error: null,
          dismissedAt: null,
        },
      ] satisfies FailedVideoRow[],
    ];

    // A CONTROL, and without it this test passes with the sweep's unlink loop
    // deleted outright: an aged file that belongs to no row at all.
    const orphan = aged("real-orphan.mov");

    const removed = await realSweep();

    // Both fixtures are a byte each and any ordinary machine has more than the
    // reserve free, so the real budget holds both. Saying that plainly rather
    // than claiming an eviction this test does not cause: the eviction ORDER is
    // driven where it can be, in `failed-video-retention.test.ts`.
    expect(fs.existsSync(newest)).toBe(true);
    expect(fs.existsSync(oldest)).toBe(true);
    // And the control: the real module's answer reached the keep set, rather
    // than the sweep keeping everything.
    expect(fs.existsSync(orphan)).toBe(false);
    expect(removed).toBe(1);

    // And the order of the two reads, which is a correctness property rather
    // than a detail: a row moving from `running` to `failed` between them is in
    // the live set only if the live set was read first.
    expect(selectWheres.length).toBeGreaterThanOrEqual(2);
    const first = new PgDialect().sqlToQuery(selectWheres[0] as never);
    expect(first.params).toEqual(["queued", "running"]);
    const second = new PgDialect().sqlToQuery(selectWheres[1] as never);
    expect(second.params).toEqual(["failed"]);

    vi.doMock("./failed-video-retention", () => ({
      enforceFailedVideoRetention,
    }));
    vi.resetModules();
  });

  /**
   * And the outcome that condition exists to produce, which nothing proved
   * either: a report that has finished failing gets its walkthrough back.
   * Without this the sweep could be asking the right question and keeping the
   * answer, and every other test here would still pass.
   */
  it("reclaims the video of a job that has finished failing", async () => {
    const failed = aged("failed-job.mov");
    // The keep set is what the query RETURNS, and a `failed` row is outside it.
    selectResults = [[]];

    const removed = await sweepOrphanedVideos();

    expect(fs.existsSync(failed)).toBe(false);
    expect(removed).toBe(1);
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
   * while writing `reading + retryDelayMs(attempts)` to `not_before`, so the
   * difference between the two columns is exact and owes nothing to when this
   * test happened to run. The expected value is a PARAMETER rather than the
   * base constant because that delay is now a curve: a helper that assumed the
   * base would only ever check the first attempt, which is the one case where
   * hard-coding the wrong thing still measures green. It is also a stronger claim than the window it
   * replaced: it pins the sign and the size together, which is what a
   * mutation flipping `+` to `-` was getting past.
   */
  function expectRequeueDelay(expected: number) {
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
    expect(notBefore.getTime() - updatedAt.getTime()).toBe(expected);
  }

  it("is a real delay, on the deadline path", async () => {
    const queued = job({ id: 41 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockRejectedValue(new GeminiDeadlineError("upload"));

    kickJobRunner();
    await settle();

    // The FIRST failure, so the wait is the base and nothing about the
    // abandoned-transfer argument that sized it has changed.
    expectRequeueDelay(RETRY_BACKOFF_MS);
  });

  it("is a real delay on the boot reconcile too", async () => {
    // ATTEMPTS IS STATED, not derived from the cap. It used to be
    // `MAX_REPORT_JOB_ATTEMPTS - 1`, and once the wait grew with the attempt
    // that fixture started measuring whichever wait the cap happened to land
    // on. A fixture built out of the constant under test moves with it.
    const interrupted = job({
      id: 42,
      status: "running",
      attempts: 1,
    });
    claimReturns = [];
    selectResults = [[interrupted]];

    await reconcileInterruptedJobs();

    // The reconcile is not waiting out a stalled transfer, nothing survives
    // the process that was running it. It waits for a different reason: with
    // `attempts` no longer ordering the queue this row is the oldest and would
    // otherwise take the whole drain first, so a video that kills the process
    // would starve every healthy upload on the next boot as well.
    expectRequeueDelay(RETRY_BACKOFF_MS);
  });

  /**
   * THE RECLAIM ASKS WITH THE ROW'S OWN COUNT TOO, and this is a separate
   * assertion from the runner's because it is a separate call site. With only
   * the first-attempt case above, hard-coding a 1 at either site measures
   * green: the base is what a first attempt is supposed to get.
   *
   * It also matters most here. This is the path a video that kills the process
   * takes, and the growing wait is the whole reason the attempt cap could be
   * raised: each extra boot is bought at a wider spacing, so more healthy work
   * gets through between them than the flat minute allowed.
   */
  it("waits longer on the reconcile when the row has failed before", async () => {
    // ON THE SLOPE, NOT THE FLAT. An `attempts: 3` fixture asks for the widest
    // wait, and the widest wait is also the ceiling, so it passes for ANY
    // argument at or above 3 and cannot see an off-by-one. Two is the deepest
    // attempt whose delay is still unique.
    const interrupted = job({ id: 46, status: "running", attempts: 2 });
    claimReturns = [];
    selectResults = [[interrupted]];

    await reconcileInterruptedJobs();

    expectRequeueDelay(RETRY_BACKOFF_MS * 2);
  });

  it("is a minute, and this is the assertion that a zero would fail", () => {
    // The only place the number appears twice on purpose. Everything else
    // derives from the constant, which means everything else stays green if
    // someone sets it to 0 and hands every retry back the immediate re-claim
    // this column exists to remove.
    expect(RETRY_BACKOFF_MS).toBe(60_000);
  });

  /**
   * THE CURVE ITSELF. Written as explicit multiples of the base rather than as
   * literals: a literal restates the constant and passes on the day someone
   * changes it, and deriving the EXPECTATION from `retryDelayMs` would just
   * compare the function to itself.
   */
  it("doubles with each failure, so a later blip waits longer", () => {
    expect(retryDelayMs(1)).toBe(RETRY_BACKOFF_MS);
    expect(retryDelayMs(2)).toBe(RETRY_BACKOFF_MS * 2);
    expect(retryDelayMs(3)).toBe(RETRY_BACKOFF_MS * 4);
  });

  /**
   * BOTH ENDS OF THE CLAMP, and the assertion is a RANGE rather than a floor
   * because each end fails differently and a floor alone only sees one of them.
   *
   * Below: a fraction or a negative returns a wait shorter than the base, which
   * hands a retry back the immediate re-claim `not_before` exists to remove.
   * Above: the exponent runs away, so a large `attempts` writes a `not_before`
   * decades out and strands the row `queued` for ever.
   *
   * `NaN` is in the list because it is the one value arithmetic carries all the
   * way through to `new Date`, where it becomes an Invalid Date rather than an
   * error. `Infinity` is there for the opposite reason: it must come out as the
   * CEILING. A guard that caught both by name sent it to the floor instead, so
   * the largest input asked for the shortest wait, and nothing here could see
   * that because 60s is a curve member too.
   *
   * Membership alone cannot pin the ROUNDING either, which is why the exact
   * cases below exist. Measured: swapping `Math.floor` for `round` or `ceil`
   * survived every range and membership assertion in this file, because both
   * 60s and 120s are on the curve. Naming the value catches both.
   *
   * `trunc` still survives, and that one is not a gap. It differs from `floor`
   * only on negatives, and the `Math.max(1, ...)` beside it sends every
   * negative to 1 regardless, so no input can tell them apart. An equivalent
   * mutant is worth writing down rather than chasing, so the next person
   * measuring this file does not go looking for the assertion that would kill
   * it.
   */
  it("stays on the policy's own curve, whatever it is handed", () => {
    // MEMBERSHIP, not just range, and that is what pins the rounding. A range
    // alone leaves `Math.floor` untestable: without it `retryDelayMs(1.9)` is
    // 2^0.9 of the base, about 111.8 seconds, which is finite, above the base
    // and below the widest, so every range assertion passes on a delay that is
    // not a wait this policy can produce.
    const curve = Array.from(
      { length: Math.max(1, MAX_REPORT_JOB_ATTEMPTS - 1) },
      (_, i) => retryDelayMs(i + 1),
    );
    for (const odd of [0, -1, -1000, 0.5, 1.9, NaN, Infinity, -Infinity, 40]) {
      const delay = retryDelayMs(odd);
      expect(Number.isFinite(delay)).toBe(true);
      expect(curve).toContain(delay);
      expect(delay).toBeGreaterThanOrEqual(RETRY_BACKOFF_MS);
      expect(delay).toBeLessThanOrEqual(MAX_RETRY_DELAY_MS);
      // The value a caller would actually write. An Invalid Date stringifies
      // rather than throwing, so assert the instant is real.
      expect(Number.isNaN(new Date(Date.now() + delay).getTime())).toBe(false);
    }

    // The exact cases, because the loop above passes for the wrong reasons.
    expect(retryDelayMs(1.9)).toBe(RETRY_BACKOFF_MS);
    expect(retryDelayMs(2.9)).toBe(RETRY_BACKOFF_MS * 2);
    expect(retryDelayMs(Infinity)).toBe(MAX_RETRY_DELAY_MS);
    expect(retryDelayMs(-Infinity)).toBe(RETRY_BACKOFF_MS);
    expect(retryDelayMs(NaN)).toBe(RETRY_BACKOFF_MS);

    // NOT A NUMBER AT ALL, which is what the signature cannot enforce on a
    // caller that ignores it. An earlier guard used `Number.isNaN`, which is
    // true only for `NaN` itself, so `undefined` walked past it into the
    // arithmetic and came out `NaN` regardless. A bigint is here because it
    // would THROW inside `Math.floor` rather than returning anything.
    for (const notANumber of [undefined, null, "3", {}, [], 3n]) {
      expect(retryDelayMs(notANumber as unknown as number)).toBe(
        RETRY_BACKOFF_MS,
      );
    }
  });

  /**
   * THE WHOLE POINT OF THE CARD, as arithmetic rather than as a comment.
   *
   * A report is failed on the run that reaches the cap, so the waits it can
   * actually serve are the ones for attempts 1 through MAX-1. Their sum is the
   * span from the end of its first run to the start of its last, and that span
   * is what has to outlive a database incident. Ninety seconds did not.
   *
   * TWO assertions because they kill the same mutation at different caps, and
   * an earlier version of this comment had them backwards. Deleting the growth
   * leaves a flat backoff totalling `base * (MAX - 1)`. At today's cap of 4
   * that is three minutes, so the absolute floor below is what fails it. Raise
   * the cap past 5 and a flat policy clears five minutes on width alone, and
   * the comparison against `base * (MAX - 1)` is the one still doing the work.
   * Keep both; only the explanation was wrong.
   */
  it("gives a report a window that outlives a short database incident", () => {
    let total = 0;
    for (let attempt = 1; attempt < MAX_REPORT_JOB_ATTEMPTS; attempt++) {
      total += retryDelayMs(attempt);
    }
    expect(total).toBeGreaterThanOrEqual(5 * 60_000);
    expect(total).toBeGreaterThan(
      RETRY_BACKOFF_MS * (MAX_REPORT_JOB_ATTEMPTS - 1),
    );
  });

  /**
   * The cap's own value, for the same reason the base has one. Every other
   * assertion in this file derives from it, so lowering it back to two leaves
   * all of them green over a budget that once again fits inside ninety seconds.
   */
  it("is four attempts, and this is the assertion a two would fail", () => {
    expect(MAX_REPORT_JOB_ATTEMPTS).toBe(4);
  });

  /**
   * THE WAIT'S CEILING IS ABSOLUTE, and this is the pair of assertions that
   * makes it mean something.
   *
   * The first version bounded the ATTEMPT by `MAX_REPORT_JOB_ATTEMPTS` and
   * asserted the result against `retryDelayMs(MAX_REPORT_JOB_ATTEMPTS - 1)`.
   * Both sides of that comparison were derived from the function under test at
   * the cap under test, so it moved with every edit and could not fail in the
   * direction that matters. It is the exact defect the block comment eleven
   * lines above warns about, written by the person who wrote the warning.
   *
   * So: a literal for the ceiling, and an input far past any cap this policy
   * will ever carry. Together they pin the property a future cap raise needs,
   * which is that the tail FLATTENS rather than doubling.
   */
  it("never waits longer than the ceiling, whatever the cap becomes", () => {
    expect(MAX_RETRY_DELAY_MS).toBe(240_000);
    expect(retryDelayMs(50)).toBe(MAX_RETRY_DELAY_MS);
    // The first attempt PAST the cap. Under today's numbers the curve is
    // already flat from attempt 3, so every fixture at 3 asserts on the flat
    // part and passes for any argument at or above it. This is what makes an
    // off-by-one at the deep end visible.
    expect(retryDelayMs(4)).toBe(MAX_RETRY_DELAY_MS);
  });

  /**
   * THE PRODUCT, NOT THE HELPER. Everything above proves `retryDelayMs`
   * computes a curve. This proves the runner ASKS it for one, and asks with the
   * row's own attempt count: passing a literal 1, or leaving the old constant
   * in place, writes the base here and passes every other test in this block.
   */
  /**
   * THE LAST ATTEMPT THE CAP ALLOWS, on the runner's own path, stated as a
   * LITERAL so it cannot travel with the constant.
   *
   * Measured before this existed: narrowing `canRetryJob` to
   * `attempts < MAX_REPORT_JOB_ATTEMPTS - 1`, a silent drop back to a
   * three-start budget that ends a walkthrough one attempt early, left 74 of
   * 75 tests green. Every test whose NAME is the boundary derives both ends
   * from the cap, so all of them move with it and none can see the budget
   * change size. The single red one failed on a count assertion that says
   * nothing about the cap, and only because its fixture happened to sit here.
   *
   * There is a second reason this attempt needs naming. While the cap was 2,
   * `attempts: 1` was at once the FIRST attempt and the LAST retryable one, so
   * roughly ten fixtures at that value were boundary tests for free. At 4 those
   * two things came apart and those fixtures now sit three attempts inside the
   * edge, with names and comments that still read as the edge case. They are
   * not wrong, they just stopped covering this.
   */
  it("still retries on the last attempt the cap allows", async () => {
    const queued = job({ id: 44 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 3 }];
    const driver = new Error(
      "canceling statement due to statement timeout",
    ) as Error & { code: string };
    driver.code = "57014";
    runReportPipeline.mockRejectedValue(
      new Error("Failed query: update report_jobs", { cause: driver }),
    );

    kickJobRunner();
    await settle();

    // Both halves, because either alone passes under a narrowed cap: a run that
    // was failed writes no requeue, and a run that was requeued writes no
    // terminal row.
    expect(updates.some((u) => u.values.status === "failed")).toBe(false);
    // AND NOTHING ENFORCES THE BUDGET ON A REQUEUE. `recorded` is undefined on
    // this path, so `!== "succeeded"` in place of `=== "failed"` would run a
    // full database read plus a stat per failed row on the drain's hot path for
    // every transient failure, and the success control next door does not
    // catch it.
    expect(enforceFailedVideoRetention).not.toHaveBeenCalled();
    expectRequeueDelay(RETRY_BACKOFF_MS * 4);
    // The literal above is only the last retryable attempt while the cap is 4.
    // A cap LOWER is caught twice already; a cap RAISE would leave this test
    // passing three attempts inside the edge, covering nothing, and would let
    // back in the very mutation this test was written to kill.
    expect(MAX_REPORT_JOB_ATTEMPTS - 1).toBe(3);
  });

  it("writes the longer wait when the row has already failed once", async () => {
    const queued = job({ id: 43 });
    selectResults = [[queued], []];
    // A row on its SECOND run. `attempts` is incremented at claim, so this is
    // what the runner's catch sees after the second failure.
    claimReturns = [{ ...queued, status: "running", attempts: 2 }];
    const driver = new Error(
      "canceling statement due to statement timeout",
    ) as Error & { code: string };
    driver.code = "57014";
    runReportPipeline.mockRejectedValue(
      new Error("Failed query: update report_jobs", { cause: driver }),
    );

    kickJobRunner();
    await settle();

    expectRequeueDelay(RETRY_BACKOFF_MS * 2);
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
    // A pending wake that keeps the event loop alive outlives the host's
    // shutdown grace and turns a clean stop into a kill. It is up to
    // `MAX_RETRY_DELAY_MS` now, not the sixty seconds this said when the wait
    // was flat.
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

describe("the heartbeat that says a run is still here", () => {
  it("pins its two numbers, because everything else here is derived from them", () => {
    // A derived assertion passes for any value, including zero. The staleness
    // window is deliberately expressed as a multiple of the beat, so without
    // this both could be set to nothing and every relationship between them
    // would still hold: a zero interval beats continuously, a zero window
    // reclaims a row the instant it is claimed, and the derived checks below
    // would agree with both.
    expect(HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(HEARTBEAT_STALE_AFTER_MS).toBe(90_000);
    expect(HEARTBEAT_STALE_AFTER_MS).toBe(6 * HEARTBEAT_INTERVAL_MS);
  });

  it("writes the heartbeat column and nothing else", async () => {
    claimReturns = [{ id: 5 }];

    await writeHeartbeat({ id: 5, attempts: 2 });

    expect(updates).toHaveLength(1);
    // ONLY that column. Touching `updated_at` here would be the reuse this
    // column exists to avoid: "when did this row last change" would start
    // meaning "when did a timer last tick", and the home page reads that
    // field to decide which jobs are recent.
    expect(Object.keys(updates[0].values)).toEqual(["heartbeatAt"]);
    expect(updates[0].values.heartbeatAt).toBeInstanceOf(Date);
  });

  it("addresses the run, not the row", async () => {
    claimReturns = [{ id: 5 }];

    await writeHeartbeat({ id: 5, attempts: 2 });

    const { sql: text, params } = new PgDialect().sqlToQuery(
      updates[0].where as never,
    );
    // The whole condition. A heartbeat matching on the id alone would keep a
    // row looking alive on behalf of a run that no longer owns it, so the
    // watchdog would never reclaim work the new process had already taken
    // over and the old one was still walking through.
    expect(text).toBe(
      '("report_jobs"."id" = $1 and "report_jobs"."status" = $2' +
        ' and "report_jobs"."attempts" = $3)',
    );
    expect(params).toEqual([5, "running", 2]);
  });

  it("says the run has lost the row when the write matches nothing", async () => {
    claimReturns = [];

    expect(await writeHeartbeat({ id: 5, attempts: 2 })).toBe(false);
  });

  it("does not call a database blip a lost row", async () => {
    returningQueue = [new Error("blip")];

    // A single failed write is not evidence: the window allows six misses.
    // Answering false here would report the row lost, and the run would log
    // that its result is about to be discarded when nothing of the sort
    // happened.
    expect(await writeHeartbeat({ id: 5, attempts: 2 })).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("hands the run token to the pipeline, so its own stamp can refuse", async () => {
    const queued = job({ id: 45 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];

    kickJobRunner();
    await settle();

    // The pipeline's stamp of `report_id` is the fifth writer of a job row and
    // the only one in another file. Its own suite proves it USES the token;
    // nothing proved this call site still sends one, and measured, replacing
    // it with undefined left both files green while the guard fell back to
    // matching on the id alone. That is the whole defect, restored, with the
    // test that exists for it still passing.
    expect(runReportPipeline).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 45, jobAttempts: 1 }),
    );

    // The row's ORIGINAL filename and label, not the stored video path. Since
    // the upload gates accept a walkthrough whose phone attached no type label,
    // the filename decides the MIME type declared to Gemini, and this hop was
    // asserted by nothing: measured, replacing `job.originalFilename` with
    // `job.videoPath` here left the entire api-server suite green.
    const call = vi.mocked(runReportPipeline).mock.calls.at(-1)?.[0];
    expect(call?.originalFilename).toBe("walk.mov");
    expect(call?.mimeType).toBe("video/quicktime");
    expect(call?.originalFilename).not.toBe(call?.videoPath);
  });

  it("stamps a claimed row so the window between the claim and the first beat belongs to somebody", async () => {
    const queued = job({ id: 20 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];

    kickJobRunner();
    await settle();

    const claim = updates.find((u) => u.values.status === "running");
    expect(claim).toBeDefined();
    // The same instant as the claim's own `updated_at`, which is how the test
    // avoids reading a clock of its own. Left unstamped, a first run carries a
    // null for a full beat and a re-run carries the stale value the abandoned
    // run left behind, and both are exactly what `reclaimableRunning` matches.
    expect(claim!.values.heartbeatAt).toBeInstanceOf(Date);
    expect((claim!.values.heartbeatAt as Date).getTime()).toBe(
      (claim!.values.updatedAt as Date).getTime(),
    );
  });
});

describe("the heartbeat timer", () => {
  // Real timers, and no beat ever fires inside a test: the interval is fifteen
  // seconds. What is asserted is that one is ARMED with the right period and
  // DISARMED on every exit, which is the half a payload test cannot see. Fake
  // timers are not used here on purpose; the db fake resolves through a
  // hand-written `then`, and freezing the loop around it turns a missing beat
  // and a hung promise into the same red.
  let armed: Array<{ ms: number; unrefed: boolean; cleared: boolean }>;
  let setSpy: ReturnType<typeof vi.spyOn>;
  let clearSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    armed = [];
    setSpy = vi.spyOn(global, "setInterval").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      // The callback is kept rather than discarded. It used to be discarded,
      // which made the wiring between the timer and `writeHeartbeat`
      // unassertable: measured, arming an empty function passed all 1711
      // api-server tests, and in production that is a run that never says it
      // is there, goes stale at ninety seconds and is requeued while it is
      // still working. The next block fires it.
      void fn;
      const handle = { ms: ms ?? -1, unrefed: false, cleared: false };
      armed.push(handle);
      return {
        unref() {
          handle.unrefed = true;
          return this;
        },
        __handle: handle,
      } as never;
    }) as never);
    clearSpy = vi.spyOn(global, "clearInterval").mockImplementation(((t: {
      __handle?: { cleared: boolean };
    }) => {
      if (t?.__handle) t.__handle.cleared = true;
    }) as never);
  });

  afterEach(() => {
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  it("arms one beat at the interval, unref'd, and stops it when the run ends", async () => {
    const queued = job({ id: 21 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];

    kickJobRunner();
    await settle();

    expect(armed).toHaveLength(1);
    expect(armed[0].ms).toBe(HEARTBEAT_INTERVAL_MS);
    // unref'd like every other timer this file starts, so a pending beat
    // cannot hold the process open through a shutdown.
    expect(armed[0].unrefed).toBe(true);
    // THE HALF THAT MAKES THE COLUMN MEAN ANYTHING. A timer that outlives its
    // run keeps writing a heartbeat for a row nobody is working on, so the
    // watchdog never reclaims it: the stuck row this card exists to end,
    // recreated by the instrument that watches for it.
    expect(armed[0].cleared).toBe(true);
  });

  it("stops the beat when the run throws rather than returns", async () => {
    const queued = job({ id: 22 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    // A failure the runner turns into a terminal state rather than rethrowing
    // still has to reach the same `finally`. So does one that escapes: this
    // fixture rejects the terminal write's RETURNING three times, so `runJob`
    // exits through its own catch.
    runReportPipeline.mockRejectedValue(new Error("pipeline exploded"));
    returningQueue = [
      [{ ...queued, status: "running", attempts: 1 }],
      new Error("blip"),
      new Error("blip"),
      new Error("blip"),
    ];

    kickJobRunner();
    await settleRetries();

    expect(armed).toHaveLength(1);
    expect(armed[0].cleared).toBe(true);
  });
});

describe("only the run that claimed a job may write it", () => {
  it("guards the terminal write on the run, not just the row", async () => {
    const queued = job({ id: 30 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "succeeded");
    expect(terminal).toBeDefined();
    const { sql: text, params } = new PgDialect().sqlToQuery(
      terminal!.where as never,
    );
    // A deploy runs two processes at once. Matched on the id alone, the OLD
    // image's terminal write lands on the NEW image's run: `succeeded` over a
    // row still mid-pipeline, a report id stamped on a run that has not
    // produced one, and then the video deleted out from under it.
    expect(text).toBe(
      '("report_jobs"."id" = $1 and "report_jobs"."status" = $2' +
        ' and "report_jobs"."attempts" = $3)',
    );
    expect(params).toEqual([30, "running", 1]);
  });

  it("guards the stage write the same way", async () => {
    const queued = job({ id: 31 });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockImplementation(
      async ({ onStage }: { onStage: (s: string) => Promise<void> }) => {
        await onStage("extracting");
        return { reportId: 7, projectName: "Perry's" };
      },
    );

    kickJobRunner();
    await settle();

    const stage = updates.find((u) => u.values.stage === "extracting");
    expect(stage).toBeDefined();
    const { params } = new PgDialect().sqlToQuery(stage!.where as never);
    // Cosmetic column, real consequence: an abandoned run still walking its
    // stages writes "Extracting screenshots" over a row a new process has
    // already put back in the queue, so the PM watches progress on work
    // nothing is doing.
    expect(params).toEqual([31, "running", 1]);
  });

  it("keeps the video when the terminal write lands on nobody", async () => {
    const queued = job({ id: 32 });
    selectResults = [[queued], []];
    // The claim wins; every terminal attempt then matches NO row, which is
    // what a run that has lost its job to the watchdog sees. Distinct from
    // the database blip above: nothing errors, the statement simply applies
    // to nothing, so a version that did not read its own match count would
    // sail past and delete the video the new owner is about to read.
    returningQueue = [
      [{ ...queued, status: "running", attempts: 1 }],
      [],
      [],
      [],
    ];

    kickJobRunner();
    await settleRetries();

    expect(fs.existsSync(queued.videoPath)).toBe(true);
    expect(captureJobError).toHaveBeenCalledWith(
      expect.any(Error),
      "job_finalize",
      32,
    );
  });
});

describe("the rows a watchdog may reclaim", () => {
  it("renders the whole condition, both arms included", () => {
    const cutoff = new Date("2026-02-01T10:00:00Z");
    const { sql: text, params } = new PgDialect().sqlToQuery(
      reclaimableRunning(cutoff)!,
    );

    // Pinned whole. `toContain("heartbeat_at")` would pass for `>=` too, and
    // that spelling reclaims exactly the rows that ARE reporting in.
    expect(text).toBe(
      '("report_jobs"."status" = $1 and (("report_jobs"."heartbeat_at" is null' +
        ' and "report_jobs"."updated_at" <= $2)' +
        ' or "report_jobs"."heartbeat_at" <= $3))',
    );
    // ONE cutoff, spent twice. Two parameters carrying the same instant is
    // what makes the null arm mean "as stale as any other stale row" rather
    // than a second window nobody chose.
    expect(params).toEqual([
      "running",
      cutoff.toISOString(),
      cutoff.toISOString(),
    ]);
  });

  it("does not reclaim a row that never reported in but moved recently", () => {
    // The whole deploy-window fix, stated as the thing it refuses to do. A
    // null used to be reclaimable on its own, and the old image claims jobs
    // for the WHOLE window while writing no heartbeat, so the new image's
    // first pass requeued a job it was actively running. Pairing the null with
    // `updated_at`, which that image does stamp, is what holds it off.
    //
    // Asserted through the rendered text because there is no database here:
    // the shape `(heartbeat_at is null AND updated_at <= $)` cannot match a
    // recently-updated row, and the shape it replaced could not fail to.
    const text = new PgDialect().sqlToQuery(
      reclaimableRunning(new Date())!,
    ).sql;
    expect(text).toContain(
      '("report_jobs"."heartbeat_at" is null' +
        ' and "report_jobs"."updated_at" <= $2)',
    );
  });

  it("gates the reclaim's own SELECT on that condition, not just its UPDATE", async () => {
    claimReturns = [];
    selectResults = [[]];

    await reconcileInterruptedJobs();

    // THE STATEMENT, not the function. Pinning `reclaimableRunning` proves the
    // function is right and says nothing about whether this query calls it:
    // measured, rewriting the SELECT as a bare `status = 'running'` left every
    // other test in this file green while restoring the unconditional reclaim.
    expect(selectWheres).toHaveLength(1);
    const { sql: text } = new PgDialect().sqlToQuery(selectWheres[0] as never);
    expect(text).toBe(
      '(("report_jobs"."status" = $1 and (("report_jobs"."heartbeat_at" is null' +
        ' and "report_jobs"."updated_at" <= $2)' +
        ' or "report_jobs"."heartbeat_at" <= $3))' +
        ' and "report_jobs"."report_id" is null)',
    );
  });

  it("looks back exactly one staleness window, and uses one cutoff for both statements", async () => {
    claimReturns = [];
    selectResults = [[]];

    const before = Date.now();
    await reconcileInterruptedJobs();
    const after = Date.now();

    // The promote arm is the only UPDATE a fixture with no interrupted rows
    // produces, and its WHERE carries the cutoff as a parameter.
    const { params } = new PgDialect().sqlToQuery(updates[0].where as never);
    const cutoff = new Date(String(params[1])).getTime();

    // BOTH statements, which is what the title claims. Read twice, a row could
    // be fresh for the promote arm and stale for the select, so it would fall
    // into neither set on the pass that should have caught it. An earlier
    // version of this test read the UPDATE alone and named the SELECT anyway.
    const selectParams = new PgDialect().sqlToQuery(
      selectWheres[0] as never,
    ).params;
    expect(selectParams[1]).toBe(params[1]);
    expect(selectParams[2]).toBe(params[2]);
    // A cutoff of `now` reclaims a row the instant it is claimed. A cutoff
    // built from the wrong constant is the same class of mistake and reads
    // identically in the source.
    expect(before - cutoff).toBeGreaterThanOrEqual(HEARTBEAT_STALE_AFTER_MS);
    expect(after - cutoff).toBeLessThan(HEARTBEAT_STALE_AFTER_MS + 5_000);
  });

  it("does not count or free anything when the requeue lands on nobody", async () => {
    // The pass read this row and decided it was abandoned; by the time it
    // writes, the owner has come back and finished. Two statements with a gap
    // between them, which is new: this used to run only at boot, where the
    // process that owned the row was already dead by construction.
    claimReturns = [];
    const contested = job({ id: 33, status: "running", attempts: 1 });
    selectResults = [[contested]];

    const result = await reconcileInterruptedJobs();

    expect(result.requeued).toBe(0);
    expect(result.failed).toBe(0);
    // AND, above all, the video is still there. `discardVideo` on a row
    // somebody else now owns removes the file that run is reading.
    expect(fs.existsSync(contested.videoPath)).toBe(true);
  });

  it("does not free the video of a capped job whose row moved on", async () => {
    claimReturns = [];
    const doomed = job({
      id: 34,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    });
    selectResults = [[doomed]];

    const result = await reconcileInterruptedJobs();

    expect(result.failed).toBe(0);
    // The capped arm is the one that deletes, so it is the one where a missed
    // match costs a file rather than a counter.
    expect(fs.existsSync(doomed.videoPath)).toBe(true);
  });
});

describe("the beat the timer actually fires", () => {
  // The block above proves a timer is armed at the right period and cleared on
  // every exit. This one proves the thing it is armed WITH does the work, and
  // that the two failures a beat can report are told apart. They were split
  // because the mock that arms the timer has to discard nothing, and an
  // earlier version of it discarded exactly the callback.
  let armed: Array<{ fn: () => void }>;
  let setSpy: ReturnType<typeof vi.spyOn>;
  let clearSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    armed = [];
    setSpy = vi.spyOn(global, "setInterval").mockImplementation(((
      fn: () => void,
    ) => {
      armed.push({ fn });
      return { unref: () => undefined } as never;
    }) as never);
    clearSpy = vi
      .spyOn(global, "clearInterval")
      .mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  /** Claims one job, holds the pipeline open, and hands back the beat. */
  async function claimAndHold(id: number) {
    const queued = job({ id });
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    let release!: () => void;
    runReportPipeline.mockImplementation(
      () =>
        new Promise((r) => {
          release = () => r({ reportId: 7, projectName: "P" });
        }),
    );
    kickJobRunner();
    await settle();
    updates.length = 0;
    // `finish` lets the held pipeline complete AND lets its terminal write
    // match, which is not optional bookkeeping: a terminal write that matches
    // nothing retries with a 250ms and a 500ms backoff, so the drain would
    // still be running when the next test set its fixtures. That is the same
    // cross-test bleed `settleRetries` exists for.
    return {
      beat: armed[0].fn,
      finish: async () => {
        claimReturns = [{ id }];
        returningQueue = [];
        release();
        await settle();
      },
    };
  }

  it("writes the heartbeat for the CLAIMED attempt, not the pre-claim one", async () => {
    const { beat, finish } = await claimAndHold(40);
    claimReturns = [{ id: 40 }];

    beat();
    await settle();

    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0].values)).toEqual(["heartbeatAt"]);
    const { params } = new PgDialect().sqlToQuery(updates[0].where as never);
    // attempts 1, the value the claim WROTE. Beating for the pre-claim value
    // would match nothing for the whole run, so the row would go stale while a
    // process was working on it and the log would claim it had been taken.
    expect(params).toEqual([40, "running", 1]);

    await finish();
  });

  it("reports a lost row once, not once per beat", async () => {
    const { beat, finish } = await claimAndHold(41);
    claimReturns = [];

    beat();
    await settle();
    beat();
    await settle();

    // The only signal a deploy overlap produces. Once, because a lost row
    // stays lost and a line every fifteen seconds for the rest of a ten minute
    // pipeline is how the line that matters gets scrolled past.
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toMatchObject({
      jobId: 41,
      attempt: 1,
    });

    await finish();
  });

  it("stays silent on a beat that lands", async () => {
    const { beat, finish } = await claimAndHold(42);
    claimReturns = [{ id: 42 }];

    beat();
    await settle();

    expect(logger.error).not.toHaveBeenCalled();

    await finish();
  });

  it("warns once on a database error, and does not call it a lost row", async () => {
    const { beat, finish } = await claimAndHold(43);
    returningQueue = [new Error("blip"), new Error("blip")];

    beat();
    await settle();
    beat();
    await settle();

    // A blip is not evidence the row was taken: the window allows six misses.
    // Latched for the same reason the lost-row line is, and it was not: forty
    // identical lines over one pipeline is the flood the sibling latches here
    // exist to prevent.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    await finish();
  });

  it("skips a beat rather than stacking two on a slow database", async () => {
    const { beat, finish } = await claimAndHold(44);
    let releaseBeat!: () => void;
    returningQueue = [];
    claimReturns = [{ id: 44 }];
    // A write that never settles. The pool bounds a real statement now, so in
    // production this shape is a database slow enough to sit near that bound
    // rather than one that hangs for ever; from here the two are the same
    // thing, which is a write whose promise has not resolved.
    const original = returningQueue;
    void original;
    let held = 0;
    const slow = new Promise<unknown[]>((r) => {
      releaseBeat = () => r([{ id: 44 }]);
    });
    returningQueue = [slow as unknown as unknown[]];

    beat();
    await settle();
    held = updates.length;
    beat();
    await settle();

    // Without the guard the second beat issues a second query, and over a ten
    // minute job forty scheduled beats become forty concurrent ones against a
    // pool of ten that also serves every request on this instance.
    expect(updates).toHaveLength(held);

    releaseBeat();
    await settle();
    await finish();
  });
});

describe("a reclaim pass that hits trouble on one row", () => {
  it("carries on, and still reports what it did", async () => {
    // The counts are what make the caller kick the runner. A single row's
    // write rejecting used to reject the whole pass, so rows requeued earlier
    // in the loop were left `queued` with nobody told to claim them, and the
    // next pass could not find them again because they are no longer
    // `running`. That is this function producing the stuck row it exists to
    // end.
    const bad = job({ id: 50, status: "running", attempts: 1 });
    const good = job({ id: 51, status: "running", attempts: 1 });
    // The promote arm's RETURNING comes first, then one entry per row.
    returningQueue = [[], new Error("blip"), [{ id: 51 }]];
    selectResults = [[bad, good]];

    const result = await reconcileInterruptedJobs();

    expect(result.requeued).toBe(1);
    expect(logger.error).toHaveBeenCalled();
  });
});

/**
 * THE ARCHIVE, AND THE UNLINK THAT HAS ALWAYS FOLLOWED IT.
 *
 * The walkthrough is deleted the moment a job records `succeeded`, and that is
 * the last moment the footage exists. Filing it in the client's Dropbox is
 * therefore not an addition to the success path so much as a statement wedged
 * into the only gap where the file is both finished and still present, and the
 * whole feature is that one ordering.
 *
 * Every test here drives the REAL running signal through
 * `setWalkthroughArchiveDestination`, so the branch is exercised the way the
 * boot arms it rather than through a stub of the predicate itself.
 */
describe("filing a finished walkthrough before the video is discarded", () => {
  const destination = {
    videoFolder: "/Site Visit Videos",
    upload: {
      ensureFolder: async () => {},
      uploadLargeFile: async () => ({
        sizeBytes: 1,
        id: "id:abc123",
        rev: "0123456789ab",
        pathRoot: null,
      }),
    },
  };

  beforeEach(() => {
    // The harness resets its mocks by name rather than globally, so this spy
    // keeps its call history across tests unless it is cleared here. Without
    // it the "nothing is configured" control below reads calls made by the
    // tests above it and passes for the wrong reason.
    archiveWalkthrough.mockReset();
    archiveWalkthrough.mockResolvedValue("archived" as const);
  });

  afterEach(() => setWalkthroughArchiveDestination(null));

  /** Drive one job all the way to a recorded `succeeded`. */
  async function runOneToSuccess(id: number) {
    const queued = job({ id });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockResolvedValue({ reportId: 7, projectName: "P" });
    kickJobRunner();
    await settleRetries();
    return claimed;
  }

  it("waits for the archive to finish before discarding the walkthrough", async () => {
    setWalkthroughArchiveDestination(destination);

    // A DEFERRED PROMISE, NOT A SYNCHRONOUS PROBE, and the difference is the
    // whole assertion. A mock that reads `existsSync` on its first statement
    // and resolves immediately runs during the call whether or not the caller
    // awaits it, so `void archiveWalkthrough(...)` in place of `await` passes.
    // That mutation is the one that matters: a real uploader would still be
    // reading the file when `discardVideo` unlinks it.
    //
    // Holding the promise open lets the test assert the file is STILL THERE
    // while the archive is in flight, which no arrangement without an await can
    // satisfy.
    let release!: () => void;
    const inFlight = new Promise<void>((r) => {
      release = r;
    });
    let archiveStarted!: () => void;
    const started = new Promise<void>((r) => {
      archiveStarted = r;
    });
    archiveWalkthrough.mockImplementation(async () => {
      archiveStarted();
      await inFlight;
      return "archived" as const;
    });

    const queued = job({ id: 60 });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockResolvedValue({ reportId: 7, projectName: "P" });

    kickJobRunner();
    await started;

    // Still on disk, with the archive unfinished. This is the line a missing
    // `await` cannot satisfy.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);

    release();
    await settleRetries();

    expect(updates.some((u) => u.values.status === "succeeded")).toBe(true);
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  it("passes the job's own report and file, not a guess at them", async () => {
    setWalkthroughArchiveDestination(destination);
    const claimed = await runOneToSuccess(61);

    expect(archiveWalkthrough).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 61,
        reportId: 7,
        videoPath: claimed.videoPath,
        originalFilename: claimed.originalFilename,
      }),
    );
  });

  /**
   * THE POSITIVE CONTROL, and the one this block would be worthless without.
   *
   * Every assertion above passes for a runner that archives unconditionally.
   * That mutation is invisible in every other way: with no destination
   * configured the upload would fail, be swallowed, and the video would be
   * discarded exactly as expected, so the only symptom in production is a
   * failed Dropbox call per report that nobody is looking for.
   */
  it("does not reach the archiver at all when nothing is configured", async () => {
    setWalkthroughArchiveDestination(null);
    const claimed = await runOneToSuccess(62);

    expect(archiveWalkthrough).not.toHaveBeenCalled();
    // AND the video is still discarded. A change that kept files whenever
    // archiving was off would show up only as a full disk a fortnight later.
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  it("discards the video even when the archive failed", async () => {
    setWalkthroughArchiveDestination(destination);
    archiveWalkthrough.mockResolvedValue("failed" as const);
    const claimed = await runOneToSuccess(63);

    expect(archiveWalkthrough).toHaveBeenCalled();
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  /**
   * The archiver is contracted not to throw, because a rejection from here
   * reaches `drain`'s catch and stops the queue for `DRAIN_RETRY_MS`, which
   * costs every other project manager their report. This proves the runner
   * survives that contract being broken by a later edit rather than trusting it.
   */
  it("survives an archiver that breaks its contract and throws", async () => {
    setWalkthroughArchiveDestination(destination);
    archiveWalkthrough.mockRejectedValue(new Error("contract broken"));
    const claimed = await runOneToSuccess(64);

    expect(updates.some((u) => u.values.status === "succeeded")).toBe(true);
    expect(fs.existsSync(claimed.videoPath)).toBe(false);
  });

  /**
   * A FAILED run is not archived, and this is the assertion that keeps the
   * retention module's population intact: a failed walkthrough is a project
   * manager's Retry button, it is kept on disk under the byte budget, and
   * uploading it would file half-finished footage in the client's account.
   */
  it("does not archive a job that did not succeed", async () => {
    setWalkthroughArchiveDestination(destination);
    const queued = job({ id: 65, attempts: MAX_REPORT_JOB_ATTEMPTS });
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    const driver = new Error("violates foreign key") as Error & {
      code: string;
    };
    driver.code = "23503";
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(
      new Error("Failed query: insert into findings", { cause: driver }),
    );

    kickJobRunner();
    await settleRetries();

    expect(updates.some((u) => u.values.status === "failed")).toBe(true);
    expect(archiveWalkthrough).not.toHaveBeenCalled();
  });
});

describe("the runner, when the provider refuses the walkthrough itself", () => {
  // THE REAL CLASS, imported, for the same reason the deadline block says so:
  // `gemini.test.ts` proves the error is thrown and this file proves the
  // runner acts on it, and nothing else asserts the two are the same type.
  const refusal = () =>
    new GeminiFileRejectedError(
      "status 3, The file failed to be processed.",
      PROVIDER_INVALID_ARGUMENT,
    );

  it("fails on the FIRST attempt instead of spending the budget", async () => {
    const queued = job();
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    // Attempt 1 of 4, so every other failure in this suite requeues here and
    // this one must not. Measured in production before it changed: the budget
    // spent 7m20s reaching an answer the provider gave in 5 seconds, on a
    // queue whose concurrency is 1, with any real walkthrough behind it
    // waiting the same 7m20s.
    //
    // An earlier version of this test also asserted `claimed.attempts` was
    // under the cap. That number is a literal in this file that the runner
    // reads and never writes, so it was `expect(1).toBeLessThan(4)`: it read
    // as proof and asserted nothing.
    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
  });

  it("tells the PM the walkthrough could not be read, not that something went wrong", async () => {
    const queued = job();
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    // THE WHOLE SENTENCE, not a phrase inside it. A substring match passes on
    // copy that has lost its second half, and this string is the only thing
    // the project manager is told about a walkthrough that will never produce
    // a report.
    expect(terminal!.values.error).toBe(
      "This walkthrough could not be read as a video, so no report was built. " +
        "Upload a new recording.",
    );
    expect(terminal!.values.error).not.toMatch(/went wrong while building/);
    // NOTHING OF THE PROVIDER'S OWN WORDS, which is the same boundary
    // `gemini.ts` keeps on the way in. The reason lives in the server log.
    expect(terminal!.values.error).not.toMatch(/status 3/);
    expect(terminal!.values.error).not.toMatch(/Gemini/);
    // AND IT DOES PRESCRIBE, unlike its sibling, because this instruction
    // cannot go stale: the same bytes are refused whenever they are sent. The
    // Retry control sits beside this row and would otherwise be the only thing
    // suggesting a next step, on the one failure where pressing it is certain
    // to fail again.
    expect(terminal!.values.error).toMatch(/upload a new recording/i);
    // THE END OF THE WIRE. `routes/jobs.ts` recognises a refusal by asking this
    // predicate about the stored sentence, so the two have to be pinned to each
    // other rather than each to its own copy of the string: an edit here that
    // left the predicate behind would take a refused row back to offering a
    // Retry that cannot succeed, with both files still green on their own.
    expect(isRefusedWalkthroughMessage(String(terminal!.values.error))).toBe(
      true,
    );
  });

  it("leaves the walkthrough for retention rather than deleting it here", async () => {
    const queued = job();
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    // The runner does not delete a walkthrough on any failure; retention owns
    // that decision for every `failed` row, and it is the pass that drops a
    // refused one. Keeping both rules in one place is the point: a second
    // delete here could only disagree with it, and this is the terminal write
    // rather than the cleanup.
    //
    // Retention is mocked in this file, so this assertion says what the RUNNER
    // did and nothing about what survives on disk.
    expect(fs.existsSync(claimed.videoPath)).toBe(true);
    // PAIRED WITH THE OUTCOME, because the file assertion alone passes with
    // this whole feature reverted: the old code requeued attempt 1 and kept
    // the video too, so the survival proves nothing on its own.
    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    expect(updates.some((u) => u.values.status === "queued")).toBe(false);
  });

  it("raises no Sentry event, because this is an answer and not a fault", async () => {
    const queued = job();
    selectResults = [[queued], []];
    claimReturns = [{ ...queued, status: "running", attempts: 1 }];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    expect(captureJobError).not.toHaveBeenCalled();
    // PAIRED WITH THE OUTCOME for the same reason the video test is: the
    // requeue branch raises no Sentry event either, so with this change
    // reverted an attempt-1 refusal would satisfy the line above by taking
    // the retry it is supposed to have lost.
    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    // The server log still carries it: an operator who wants the population
    // reads the log, and `gemini.ts` writes the provider's own reason there.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 1 }),
      "Report generation failed",
    );
  });

  /**
   * THE POSITIVE CONTROL for the two absence assertions above, and without it
   * they are worth nothing: `captureJobError` is asserted with
   * `"report_generation"` nowhere else in this file, so deleting that call
   * from the runner outright leaves every test here green and makes both
   * `not.toHaveBeenCalled()` lines pass harder.
   */
  it("still reports an UNNAMED terminal failure, which is what makes the silence mean something", async () => {
    const queued = job();
    selectResults = [[queued], []];
    claimReturns = [
      { ...queued, status: "running", attempts: MAX_REPORT_JOB_ATTEMPTS },
    ];
    runReportPipeline.mockRejectedValue(
      new Error("Empty response from Gemini"),
    );

    kickJobRunner();
    await settle();

    expect(captureJobError).toHaveBeenCalledWith(
      expect.any(Error),
      "report_generation",
      1,
    );
  });

  /**
   * THE CONTROL, and the reason the predicate reads a code rather than a
   * class. A refusal carrying any other status is the provider having a bad
   * minute, and the second attempt is exactly what this product wants there.
   * A version that made every rejection terminal passes all four tests above
   * and takes the retries away from a walkthrough that would have gone
   * through.
   */
  it.each([13, 14, undefined])(
    "still requeues a refusal carrying status %s",
    async (code) => {
      const queued = job();
      const claimed = { ...queued, status: "running", attempts: 1 };
      selectResults = [[queued], []];
      claimReturns = [claimed];
      runReportPipeline.mockRejectedValue(
        new GeminiFileRejectedError("status unknown, try again", code),
      );

      kickJobRunner();
      await settle();

      const requeue = updates.find((u) => u.values.status === "queued");
      expect(requeue).toBeDefined();
      expect(updates.some((u) => u.values.status === "failed")).toBe(false);
      expect(fs.existsSync(claimed.videoPath)).toBe(true);
    },
  );

  it("still goes terminal at the cap, where the budget is gone anyway", async () => {
    const queued = job();
    const claimed = {
      ...queued,
      status: "running",
      attempts: MAX_REPORT_JOB_ATTEMPTS,
    };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    expect(terminal!.values.error).toMatch(/could not be read as a video/);
    expect(captureJobError).not.toHaveBeenCalled();
  });
  /**
   * WHAT THE REFUSAL IS ABOUT, recorded once, at the moment the bytes are
   * still on disk and still classified.
   *
   * A refusal can be wrong. The provider can have a bad minute, and this
   * product's own mime fallback can label a recording in a way the provider
   * then rejects. Once the hold expires the file is gone, and without these
   * four values there is nothing left to tell a wrong refusal from a real one:
   * not the size, not the name the phone gave it, and not the label we sent
   * against the label the phone supplied.
   *
   * ALL FOUR IN ONE OBJECT, not four assertions against four calls. The point
   * is a single line an operator can read; four lines scattered through a
   * drain answer nothing about the same walkthrough.
   */
  it("records the size, the name and both mime labels of what was refused", async () => {
    const queued = job();
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 1,
        sizeBytes: fs.statSync(claimed.videoPath).size,
        originalFilename: "walk.mov",
        suppliedMimeType: "video/quicktime",
        // NOT the supplied label. `video/quicktime` is the one Gemini refuses
        // outright, so the resolver rewrites it, and the pair is the only
        // record of what was actually sent.
        resolvedMimeType: "video/mov",
      }),
      expect.stringContaining("refused"),
    );
  });

  /**
   * THE MEASUREMENT IS BEST EFFORT AND THE TERMINAL WRITE IS NOT. A stat that
   * throws here must not cost the project manager their failure row, which is
   * the thing that tells them the walkthrough will never produce a report.
   */
  it("still records the terminal state when the walkthrough cannot be measured", async () => {
    const queued = job({ videoPath: path.join(tempDir, "not-written.mov") });
    const claimed = { ...queued, status: "running", attempts: 1 };
    selectResults = [[queued], []];
    claimReturns = [claimed];
    runReportPipeline.mockRejectedValue(refusal());

    kickJobRunner();
    await settle();

    const terminal = updates.find((u) => u.values.status === "failed");
    expect(terminal).toBeDefined();
    expect(terminal!.values.error).toMatch(/could not be read as a video/);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 1, sizeBytes: null }),
      expect.stringContaining("refused"),
    );
    // THE ASSERTION THAT DISCRIMINATES. The terminal row above is written
    // before the stat, so it survives a rejection that escapes; what does not
    // is the retention pass a few lines below it, which would be skipped and
    // the drain left to its own catch. Without this, deleting the `.catch`
    // costs only a log field.
    expect(enforceFailedVideoRetention).toHaveBeenCalled();
  });

  /**
   * THE CONTROL. Every assertion above fires on a walkthrough the provider
   * refused, so all of them stay green with the guard inverted, and an
   * inverted guard puts "the provider refused this walkthrough" on top of
   * every ordinary failure with a mime label nobody sent. The forensic line is
   * worth only what its absence is worth.
   */
  it("says nothing about a refusal for a failure the provider never refused", async () => {
    const queued = job({ id: 46, attempts: MAX_REPORT_JOB_ATTEMPTS - 1 });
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

    // The row IS terminal, so the block the guard sits in definitely ran.
    expect(updates.find((u) => u.values.status === "failed")).toBeDefined();
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("refused this walkthrough"),
    );
  });
});
