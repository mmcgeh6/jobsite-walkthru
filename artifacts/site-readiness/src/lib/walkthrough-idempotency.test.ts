import { describe, it, expect } from "vitest";
import {
  bumpEpoch,
  keyForSubmission,
  mintKey,
  submissionSignature,
  type SubmissionInput,
} from "./walkthrough-idempotency";

const VIDEO = {
  name: "walkthrough.mov",
  size: 301_000_000,
  lastModified: 1000,
};

function submission(over: Partial<SubmissionInput> = {}): SubmissionInput {
  return {
    file: VIDEO,
    project: { kind: "existing", id: 7 },
    epoch: 0,
    ...over,
  };
}

/** A mint that is counted, so "did it mint again" is observable rather than inferred. */
function countingMint() {
  let n = 0;
  return Object.assign(() => `key-${++n}`, {
    get calls() {
      return n;
    },
  });
}

describe("submissionSignature", () => {
  it("is stable across a resend of the same thing", () => {
    expect(submissionSignature(submission())).toBe(
      submissionSignature(submission()),
    );
  });

  it("survives the same video being picked again", () => {
    // THE CASE A TEST THAT REUSES ONE `File` CANNOT SEE. Picking the same video
    // from the camera roll yields a NEW File object, so a signature built from
    // object identity would mint a new key here and drop the fence on the
    // ordinary Remove File and re-pick recovery. Two distinct objects carrying
    // equal metadata is exactly what the phone hands over.
    const a = submission({ file: { ...VIDEO } });
    const b = submission({ file: { ...VIDEO } });
    expect(a.file).not.toBe(b.file);
    expect(submissionSignature(a)).toBe(submissionSignature(b));
  });

  it("changes when any part of the file changes", () => {
    const base = submissionSignature(submission());
    expect(
      submissionSignature(
        submission({ file: { ...VIDEO, name: "other.mov" } }),
      ),
    ).not.toBe(base);
    expect(
      submissionSignature(submission({ file: { ...VIDEO, size: 1 } })),
    ).not.toBe(base);
    expect(
      submissionSignature(submission({ file: { ...VIDEO, lastModified: 2 } })),
    ).not.toBe(base);
  });

  it("changes when the jobsite changes", () => {
    expect(
      submissionSignature(submission({ project: { kind: "existing", id: 8 } })),
    ).not.toBe(submissionSignature(submission()));
  });

  it("tells two jobsites with the SAME NAME apart", () => {
    // Names are legally non-unique in this product: several distinct sites are
    // called "Perry's" and the contract says clients must key on id. A
    // signature that encoded the name would give two different jobsites one
    // key, and the second one's report would never be created.
    const a = submission({ project: { kind: "existing", id: 1 } });
    const b = submission({ project: { kind: "existing", id: 2 } });
    expect(submissionSignature(a)).not.toBe(submissionSignature(b));
  });

  it("tells an existing jobsite apart from a new one that shares its name", () => {
    const existing = submission({ project: { kind: "existing", id: 1 } });
    const created = submission({ project: { kind: "new", name: "1" } });
    expect(submissionSignature(existing)).not.toBe(
      submissionSignature(created),
    );
  });

  it("does NOT fold case or punctuation in a new jobsite name", () => {
    // Deliberately narrower than the picker's `normaliseProjectName`. The route
    // compares with a plain trim, so folding here would keep one key while
    // storing a different string, and the server would answer 409 on an
    // ordinary path. Narrower fence, no false refusal.
    expect(
      submissionSignature(
        submission({ project: { kind: "new", name: "Perry" } }),
      ),
    ).not.toBe(
      submissionSignature(
        submission({ project: { kind: "new", name: "perry" } }),
      ),
    );
  });

  it("cannot be confused by a delimiter inside a file name", () => {
    // Joined strings would collide here. The tuple encoding cannot.
    const a = submission({
      file: { ...VIDEO, name: "a", size: 1, lastModified: 1 },
      project: { kind: "new", name: "b" },
    });
    const b = submission({
      file: { ...VIDEO, name: 'a",1,1,"new', size: 1, lastModified: 1 },
      project: { kind: "new", name: "b" },
    });
    expect(submissionSignature(a)).not.toBe(submissionSignature(b));
  });
});

describe("keyForSubmission", () => {
  it("reuses the held key when nothing changed, so a resend is a resend", () => {
    const mint = countingMint();
    const signature = submissionSignature(submission());
    const first = keyForSubmission(null, signature, mint);
    const second = keyForSubmission(first, signature, mint);
    expect(second.key).toBe(first.key);
    expect(mint.calls).toBe(1);
  });

  it("mints a new key when the submission changed", () => {
    const mint = countingMint();
    const first = keyForSubmission(
      null,
      submissionSignature(submission()),
      mint,
    );
    const second = keyForSubmission(
      first,
      submissionSignature(submission({ project: { kind: "existing", id: 9 } })),
      mint,
    );
    expect(second.key).not.toBe(first.key);
    expect(mint.calls).toBe(2);
  });

  it("mints when there is nothing held", () => {
    const mint = countingMint();
    expect(keyForSubmission(null, "sig", mint).key).toBe("key-1");
  });
});

describe("bumpEpoch", () => {
  it("spends the key when a job was actually queued", () => {
    // Without this the fence swallows a REAL second walkthrough: a successful
    // upload clears the form, so picking the same file for the same jobsite
    // again rebuilds the same signature, sends the same key, and the server
    // answers with the first job. No second report, and nothing says so.
    expect(bumpEpoch(0, false)).toBe(1);
  });

  it("leaves the key alive on a replay", () => {
    // Bumping here would retire the key at the exact moment it did its job, so
    // the next press would queue the duplicate it had just prevented.
    expect(bumpEpoch(3, true)).toBe(3);
  });

  it("changes the signature once spent", () => {
    const before = submissionSignature(submission({ epoch: 0 }));
    const after = submissionSignature(
      submission({ epoch: bumpEpoch(0, false) }),
    );
    expect(after).not.toBe(before);
  });
});

describe("mintKey", () => {
  it("produces something the server will accept", () => {
    // The contract's character class. A mint that produced anything else would
    // 400 every upload, and no other test here would notice: they all use a
    // fake mint.
    for (let i = 0; i < 20; i++) {
      expect(mintKey()).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it("does not repeat itself", () => {
    const seen = new Set(Array.from({ length: 50 }, () => mintKey()));
    expect(seen.size).toBe(50);
  });
});
