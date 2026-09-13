import { describe, it, expect } from "vitest";
import type { ReportJob } from "@workspace/api-client-react";
import {
  acceptedJobFailed,
  acceptedReportState,
  acceptedJobFailedRowListed,
  acceptedJobNeedsNewRecording,
  nextFailedJobs,
  selectProbedJob,
  shouldKeepProbing,
} from "./accepted-banner";

function job(
  id: number,
  status: ReportJob["status"],
  needsNewRecording = false,
): ReportJob {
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
    needs_new_recording: needsNewRecording,
  };
}

describe("what this screen remembers about failed jobs", () => {
  it("remembers a failure the list is still showing", () => {
    const remembered = nextFailedJobs(new Map(), [job(7, "failed")]);
    expect([...remembered.keys()]).toEqual([7]);
  });

  it("keeps a failure the list has stopped showing", () => {
    // Dismissal is the whole case: the row goes, and with it the only other
    // evidence this screen has.
    const remembered = nextFailedJobs(new Map([[7, false]]), []);
    expect([...remembered.keys()]).toEqual([7]);
  });

  it("forgets a job that came back under another status", () => {
    // A set that only grew would silence the building sentence for ever on a
    // job the server really has put back to work.
    const remembered = nextFailedJobs(new Map([[7, false]]), [
      job(7, "queued"),
    ]);
    expect([...remembered.keys()]).toEqual([]);
  });

  it("keeps whether the failure needs a new recording, past the row's dismissal", () => {
    // The flag is the only thing that separates "send it again" from "record
    // a new one", and the row carrying it is gone the moment it is dismissed.
    const remembered = nextFailedJobs(new Map(), [job(7, "failed", true)]);
    expect(remembered.get(7)).toBe(true);
    expect(nextFailedJobs(remembered, []).get(7)).toBe(true);
  });

  it("moves when a remembered failure changes its answer", () => {
    // Nothing on the server flips this today, and this helper is the memory's
    // only writer, so the memory must not be the thing that stops it.
    const remembered = nextFailedJobs(new Map([[7, false]]), [
      job(7, "failed", true),
    ]);
    expect(remembered.get(7)).toBe(true);
  });

  it("returns the very same set when nothing moved", () => {
    // Identity, not equality: a new object here costs a second render pass on
    // every three second poll that changed a stage or a timestamp.
    const previous = new Map([[7, false]]);
    expect(nextFailedJobs(previous, [job(7, "failed")])).toBe(previous);
    expect(nextFailedJobs(previous, [job(9, "running")])).toBe(previous);
  });
});

describe("whether the accepted walkthrough's job failed", () => {
  it("is false when nothing was accepted", () => {
    expect(
      acceptedJobFailed(null, [job(7, "failed")], new Map([[7, false]])),
    ).toBe(false);
  });

  it("reads the live list before anything has been remembered", () => {
    // The paint between the failed row arriving and the memory catching up.
    expect(acceptedJobFailed(7, [job(7, "failed")], new Map())).toBe(true);
  });

  it("reads the memory once the row has been dismissed", () => {
    expect(acceptedJobFailed(7, [], new Map([[7, false]]))).toBe(true);
  });

  it("ignores a failure belonging to a different job", () => {
    expect(
      acceptedJobFailed(7, [job(9, "failed")], new Map([[9, false]])),
    ).toBe(false);
  });

  it("is false while the accepted job is still working", () => {
    expect(acceptedJobFailed(7, [job(7, "running")], new Map())).toBe(false);
  });
});

describe("what the probe keeps from the row it fetched", () => {
  it("keeps the status and the recovery, and coerces an absent flag to false", () => {
    expect(selectProbedJob(job(7, "failed", true))).toEqual({
      status: "failed",
      needsNewRecording: true,
    });
    const oldApi = { ...job(7, "failed") } as Record<string, unknown>;
    delete oldApi.needs_new_recording;
    expect(selectProbedJob(oldApi as unknown as ReportJob)).toEqual({
      status: "failed",
      needsNewRecording: false,
    });
  });
});

describe("whether the failed walkthrough needs a new recording", () => {
  const none = new Map<number, boolean>();

  it("is unknown when nothing was accepted", () => {
    expect(
      acceptedJobNeedsNewRecording(
        null,
        undefined,
        [job(7, "failed", true)],
        none,
      ),
    ).toBeUndefined();
  });

  it("reads the listed row first", () => {
    expect(
      acceptedJobNeedsNewRecording(
        7,
        undefined,
        [job(7, "failed", true)],
        none,
      ),
    ).toBe(true);
    expect(
      acceptedJobNeedsNewRecording(7, undefined, [job(7, "failed")], none),
    ).toBe(false);
  });

  it("reads the memory once the row has been dismissed", () => {
    expect(
      acceptedJobNeedsNewRecording(7, undefined, [], new Map([[7, true]])),
    ).toBe(true);
  });

  it("reads the probe when the row was never listed", () => {
    // A failure old enough to have aged out of the list, on a screen that was
    // never mounted to see it: the detail route is the only source left.
    expect(acceptedJobNeedsNewRecording(7, true, [], none)).toBe(true);
    expect(acceptedJobNeedsNewRecording(7, false, [], none)).toBe(false);
  });

  it("is unknown, never false, when no source has answered", () => {
    // Unknown must not read as "safe to send again": the probe may still be
    // loading, or another tab dismissed the row and the probe answers 404.
    expect(
      acceptedJobNeedsNewRecording(7, undefined, [], none),
    ).toBeUndefined();
  });

  it("prefers the remembered row over the probe when both have answered", () => {
    expect(
      acceptedJobNeedsNewRecording(7, true, [], new Map([[7, false]])),
    ).toBe(false);
    expect(
      acceptedJobNeedsNewRecording(7, false, [], new Map([[7, true]])),
    ).toBe(true);
  });

  it("ignores a different job's row and memory", () => {
    expect(
      acceptedJobNeedsNewRecording(
        7,
        undefined,
        [job(9, "failed", true)],
        new Map([[9, true]]),
      ),
    ).toBeUndefined();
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
    expect(acceptedJobFailed(7, [], new Map([[7, false]]))).toBe(true);
    expect(acceptedJobFailedRowListed(7, [])).toBe(false);
  });

  it("ignores a failed row belonging to a different job", () => {
    expect(acceptedJobFailedRowListed(7, [job(9, "failed")])).toBe(false);
  });
});

describe("what this screen may truthfully say about the job it accepted", () => {
  const none = new Map<number, boolean>();

  it("says building on the server's own word, before anything else answers", () => {
    expect(acceptedReportState(7, "queued", undefined, [], none)).toBe(
      "building",
    );
  });

  it("says succeeded when the probe says so", () => {
    expect(acceptedReportState(7, "queued", "succeeded", [], none)).toBe(
      "succeeded",
    );
  });

  it("lets a live failure overrule a probe that says succeeded", () => {
    // The ordering bug the other way round: a precedence list that read the
    // probe first would keep "ready" on screen over a list that has just
    // reported the failure.
    expect(
      acceptedReportState(7, "queued", "succeeded", [job(7, "failed")], none),
    ).toBe("failed");
  });

  it("lets the probe overrule a seed that is out of date", () => {
    expect(acceptedReportState(7, "running", "succeeded", [], none)).toBe(
      "succeeded",
    );
  });

  it("says failed on the probe alone, with no row and no memory", () => {
    // The case only the detail route can answer: a failed job old enough to
    // have aged out of the list still answers by id, and this screen was never
    // mounted to see it fail.
    expect(acceptedReportState(7, "queued", "failed", [], none)).toBe("failed");
  });

  it("remembers a failure the list has stopped showing", () => {
    // Dismissal is the case: the row goes and the probe answers 404, so the
    // memory is the only thing left that knows.
    expect(
      acceptedReportState(7, "queued", undefined, [], new Map([[7, false]])),
    ).toBe("failed");
  });

  it("treats an unanswered probe as the server's last word, never as failure", () => {
    // A 404 is indistinguishable from a job belonging to somebody else. Saying
    // "failed" here tells the next person holding the phone that a report they
    // never sent has failed.
    expect(acceptedReportState(7, "running", undefined, [], none)).toBe(
      "building",
    );
  });

  it("says building when there is no job to ask about", () => {
    // The 2xx with an empty body: the server accepted it and named nothing.
    expect(acceptedReportState(null, null, undefined, [], none)).toBe(
      "building",
    );
  });

  it("carries a replay's failed status straight from its 202", () => {
    expect(acceptedReportState(7, "failed", undefined, [], none)).toBe(
      "failed",
    );
  });

  it("ignores a different job's failure", () => {
    expect(
      acceptedReportState(7, "queued", undefined, [job(9, "failed")], none),
    ).toBe("building");
  });
});

describe("whether the probe on the accepted job keeps asking", () => {
  const dropped = new Error("Failed to fetch");
  const answered = (status: number) =>
    Object.assign(new Error("no"), { status });

  it("keeps asking before the first answer", () => {
    expect(shouldKeepProbing(undefined, null)).toBe(true);
  });

  it("keeps asking through a dropped connection", () => {
    // THE STALL THIS SCREEN EXISTS TO REMOVE, one layer down. A jobsite link
    // drops, the retries run out, and a rule that stopped on any error would
    // never ask again: the list cannot answer for a succeeded job, so the
    // building sentence would stand for ever with nothing left to revise it.
    expect(shouldKeepProbing(undefined, dropped)).toBe(true);
    expect(shouldKeepProbing("running", dropped)).toBe(true);
  });

  it("keeps asking when the server said not now", () => {
    expect(shouldKeepProbing(undefined, answered(429))).toBe(true);
    expect(shouldKeepProbing(undefined, answered(408))).toBe(true);
  });

  it("stops when the server has answered about the job itself", () => {
    // A 404 is not proof of failure and never becomes one, but it does end the
    // asking: the id is gone or was never this person's, and neither changes.
    expect(shouldKeepProbing(undefined, answered(404))).toBe(false);
    expect(shouldKeepProbing("queued", answered(404))).toBe(false);
    expect(shouldKeepProbing(undefined, answered(403))).toBe(false);
  });

  it("keeps asking while the job is still working", () => {
    expect(shouldKeepProbing("queued", null)).toBe(true);
    expect(shouldKeepProbing("running", null)).toBe(true);
  });

  it("stops once the job is terminal", () => {
    expect(shouldKeepProbing("succeeded", null)).toBe(false);
    expect(shouldKeepProbing("failed", null)).toBe(false);
  });

  it("stops on a status this bundle does not recognise", () => {
    // Named the two live states rather than the two terminal ones on purpose.
    // A status added server-side reaches a deployed bundle as a word it has
    // never seen, and the safe reading of an unknown word is "stop asking":
    // the other way round polls one id every few seconds for as long as the
    // tab is open, on a phone, and this screen cannot see itself doing it.
    expect(shouldKeepProbing("paused" as ReportJob["status"], null)).toBe(
      false,
    );
  });
});
