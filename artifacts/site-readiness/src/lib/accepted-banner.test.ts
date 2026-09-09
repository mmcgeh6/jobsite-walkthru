import { describe, it, expect } from "vitest";
import type { ReportJob } from "@workspace/api-client-react";
import {
  acceptedJobFailed,
  acceptedJobFailedRowListed,
  nextFailedJobIds,
} from "./accepted-banner";

function job(id: number, status: ReportJob["status"]): ReportJob {
  return {
    id,
    status,
    stage: "analyzing",
    project_name: "Willow Creek",
    report_id: null,
    error: status === "failed" ? "The analysis did not finish." : null,
    created_at: "2026-09-09T12:00:00",
    updated_at: "2026-09-09T12:00:00",
    can_retry: status === "failed",
    needs_new_recording: false,
  };
}

describe("what this screen remembers about failed jobs", () => {
  it("remembers a failure the list is still showing", () => {
    const remembered = nextFailedJobIds(new Set(), [job(7, "failed")]);
    expect([...remembered]).toEqual([7]);
  });

  it("keeps a failure the list has stopped showing", () => {
    // Dismissal is the whole case: the row goes, and with it the only other
    // evidence this screen has.
    const remembered = nextFailedJobIds(new Set([7]), []);
    expect([...remembered]).toEqual([7]);
  });

  it("forgets a job that came back under another status", () => {
    // Retry re-queues the SAME id, so a set that only grew would silence the
    // building sentence for ever on a job that really is building again.
    const remembered = nextFailedJobIds(new Set([7]), [job(7, "queued")]);
    expect([...remembered]).toEqual([]);
  });

  it("returns the very same set when nothing moved", () => {
    // Identity, not equality: a new object here costs a second render pass on
    // every three second poll that changed a stage or a timestamp.
    const previous = new Set([7]);
    expect(nextFailedJobIds(previous, [job(7, "failed")])).toBe(previous);
    expect(nextFailedJobIds(previous, [job(9, "running")])).toBe(previous);
  });
});

describe("whether the accepted walkthrough's job failed", () => {
  it("is false when nothing was accepted", () => {
    expect(acceptedJobFailed(null, [job(7, "failed")], new Set([7]))).toBe(
      false,
    );
  });

  it("reads the live list before anything has been remembered", () => {
    // The paint between the failed row arriving and the memory catching up.
    expect(acceptedJobFailed(7, [job(7, "failed")], new Set())).toBe(true);
  });

  it("reads the memory once the row has been dismissed", () => {
    expect(acceptedJobFailed(7, [], new Set([7]))).toBe(true);
  });

  it("ignores a failure belonging to a different job", () => {
    expect(acceptedJobFailed(7, [job(9, "failed")], new Set([9]))).toBe(false);
  });

  it("is false while the accepted job is still working", () => {
    expect(acceptedJobFailed(7, [job(7, "running")], new Set())).toBe(false);
  });
});

describe("whether that failure is still listed under Uploads", () => {
  it("is false when nothing was accepted", () => {
    expect(acceptedJobFailedRowListed(null, [job(7, "failed")])).toBe(false);
  });

  it("is true while the failed row is in the list", () => {
    expect(acceptedJobFailedRowListed(7, [job(7, "failed")])).toBe(true);
  });

  it("is false once the row has been dismissed, which the memory cannot see", () => {
    // The whole point of the split: `acceptedJobFailed` is TRUE here, off the
    // remembered half, and the replay panel may not send anyone to a row that
    // has left the list.
    expect(acceptedJobFailed(7, [], new Set([7]))).toBe(true);
    expect(acceptedJobFailedRowListed(7, [])).toBe(false);
  });

  it("ignores a failed row belonging to a different job", () => {
    expect(acceptedJobFailedRowListed(7, [job(9, "failed")])).toBe(false);
  });
});
