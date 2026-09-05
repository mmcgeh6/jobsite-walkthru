import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  GeminiDeadlineError,
  GeminiFileRejectedError,
  PROVIDER_INVALID_ARGUMENT,
} from "./gemini-errors";

/**
 * THE BOUNDARY THE RETRY DEPENDS ON, which nothing else can see.
 *
 * `analyzeVideo` raises `GeminiDeadlineError` when the ONE budget shared by
 * the upload, the wait for ACTIVE and the analysis call expires, whichever of
 * the three was running. The phase it carries is irrelevant to this boundary:
 * what has to survive the rethrow is the CLASS.
 *
 * `job-runner.ts` branches on that class to requeue the job and
 * keep the PM's video instead of failing it and deleting it. Between them sits
 * `runReportPipeline`, and its rethrow is what carries the type across.
 *
 * Neither existing suite can hold that. `gemini.test.ts` proves the error is
 * thrown; `job-runner.test.ts` mocks `runReportPipeline` wholesale and rejects
 * with the class directly, so it proves the runner acts on an error the TEST
 * constructed. Wrapping the rethrow here, which is the ordinary way somebody
 * adds context to an error, leaves both of those green while the feature is
 * dead in production: no requeue, and a 500MB jobsite upload deleted.
 *
 * Asserting IDENTITY, never the message, because a wrapper that preserves the
 * text would still break `instanceof`.
 */

const analyzeVideo = vi.hoisted(() => vi.fn());
vi.mock("./gemini", () => ({ analyzeVideo }));

vi.mock("@workspace/db", () => ({
  db: {},
  reportsTable: {},
  findingsTable: {},
  reportJobsTable: {},
  frameStripsTable: {},
  projectsTable: {},
}));
vi.mock("./logger", () => ({
  // `debug` included even though nothing here reaches it: report-pipeline.ts
  // calls it in the strip-capture catch, so the first test in this file that
  // gets past analyzeVideo would fail with "logger.debug is not a function",
  // which reads as a pipeline defect rather than a missing stub.
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { runReportPipeline } = await import("./report-pipeline");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("runReportPipeline, when Gemini's poll passes its deadline", () => {
  it("rethrows the error unchanged, so the runner can still recognise it", async () => {
    analyzeVideo.mockRejectedValue(new GeminiDeadlineError("poll"));

    const call = runReportPipeline({
      videoPath: "/var/data/videos/6f1c2b9e0a",
      mimeType: "video/mp4",
      originalFilename: "walk.mov",
      projectId: 1,
      newProjectName: null,
      createdBy: 3,
      jobId: 9,
      onStage: async () => {},
    });

    await expect(call).rejects.toBeInstanceOf(GeminiDeadlineError);
  });

  // The control. Without it the assertion above is satisfied by a pipeline
  // that rethrows every failure as this one type, which would make EVERY
  // failure retryable and leave a doomed video occupying the queue twice.
  it("does not turn an ordinary failure into that one", async () => {
    analyzeVideo.mockRejectedValue(new Error("Gemini file processing failed"));

    const call = runReportPipeline({
      videoPath: "/var/data/videos/6f1c2b9e0a",
      mimeType: "video/mp4",
      originalFilename: "walk.mov",
      projectId: 1,
      newProjectName: null,
      createdBy: 3,
      jobId: 9,
      onStage: async () => {},
    });

    await expect(call).rejects.not.toBeInstanceOf(GeminiDeadlineError);
  });

  /**
   * THE SECOND CLASS ACROSS THE SAME SEAM, and it needs its own case rather
   * than riding on the one above. The plausible edit here is not a wrapper
   * around everything, which the deadline case already catches: it is a
   * wrapper that special-cases the ONE class this file documents. That leaves
   * every test in this file and in `job-runner.test.ts` green, while in
   * production a refused walkthrough arrives unrecognisable and goes back to
   * costing the project manager four attempts.
   *
   * Identity again, never the message, because the class welds the same
   * sentence to itself and a plain `Error` carrying that text is exactly the
   * impostor the runner must not act on.
   */
  it("rethrows a provider refusal unchanged too", async () => {
    analyzeVideo.mockRejectedValue(
      new GeminiFileRejectedError(
        "status 3, The file failed to be processed.",
        PROVIDER_INVALID_ARGUMENT,
      ),
    );

    const call = runReportPipeline({
      videoPath: "/var/data/videos/6f1c2b9e0a",
      mimeType: "video/mp4",
      originalFilename: "walk.mov",
      projectId: 1,
      newProjectName: null,
      createdBy: 3,
      jobId: 9,
      onStage: async () => {},
    });

    await expect(call).rejects.toBeInstanceOf(GeminiFileRejectedError);
    await expect(call).rejects.toMatchObject({
      code: PROVIDER_INVALID_ARGUMENT,
    });
  });
});
