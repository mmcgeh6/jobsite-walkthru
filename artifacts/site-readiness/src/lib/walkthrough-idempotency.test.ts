import { describe, it, expect, beforeEach } from "vitest";
import {
  clearHeldKey,
  keyForSubmission,
  keySurvivesFailure,
  mintKey,
  readHeldKey,
  submissionSignature,
  writeHeldKey,
  type SubmissionInput,
} from "./walkthrough-idempotency";
import { clearAllDrafts, ownerPrefix } from "./draft-stash";

const VIDEO = {
  name: "walkthrough.mov",
  size: 301_000_000,
  lastModified: 1000,
};

function submission(over: Partial<SubmissionInput> = {}): SubmissionInput {
  return {
    file: VIDEO,
    project: { kind: "existing", id: 7 },
    ...over,
  };
}

/**
 * A mint that is counted, so "did it mint again" is observable rather than
 * inferred from the value.
 *
 * NOT `Object.assign` with a getter. That INVOKES the getter and copies its
 * value, so `calls` became a plain property frozen at 0 and every count
 * assertion read zero for ever. The full suite caught it; the two tests it
 * broke are the only ones that read the counter, so nothing was passing
 * vacuously off it, but the shape is worth never writing again.
 */
function countingMint() {
  const state = { calls: 0 };
  const mint = () => `key-${++state.calls}`;
  return { mint, state };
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

  it("trims a new jobsite name, because the route stores it trimmed", () => {
    // WITHOUT THE TRIM THIS IS A DUPLICATE REPORT, not a cosmetic difference.
    // The route stores `newProjectName.trim()`, so "Perry " and "Perry" are one
    // stored jobsite. If the signature kept the raw string they would be two
    // keys, the second send would not conflict, and a second report would reach
    // the general contractor for the same walkthrough.
    expect(
      submissionSignature(
        submission({ project: { kind: "new", name: "Perry " } }),
      ),
    ).toBe(
      submissionSignature(
        submission({ project: { kind: "new", name: "Perry" } }),
      ),
    );
    expect(
      submissionSignature(
        submission({ project: { kind: "new", name: "  Perry" } }),
      ),
    ).toBe(
      submissionSignature(
        submission({ project: { kind: "new", name: "Perry" } }),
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
    const { mint, state } = countingMint();
    const signature = submissionSignature(submission());
    const first = keyForSubmission(null, signature, mint);
    const second = keyForSubmission(first, signature, mint);
    expect(second.key).toBe(first.key);
    expect(state.calls).toBe(1);
  });

  it("mints a new key when the submission changed", () => {
    const { mint, state } = countingMint();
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
    expect(state.calls).toBe(2);
  });

  it("mints when there is nothing held", () => {
    const { mint } = countingMint();
    expect(keyForSubmission(null, "sig", mint).key).toBe("key-1");
  });
});

describe("keySurvivesFailure", () => {
  it("holds the key when the transport died, which is the whole point", () => {
    // These two are the ONLY outcomes where "did the server receive it" is
    // still open, and they are exactly what the fence is for.
    expect(keySurvivesFailure("receipt-unknown")).toBe(true);
    expect(keySurvivesFailure("incomplete")).toBe(true);
  });

  it("spends the key on anything the server answered", () => {
    expect(keySurvivesFailure("refused")).toBe(false);
    expect(keySurvivesFailure("unauthorized")).toBe(false);
  });

  it("spends the key on a jobsite conflict, or the recovery is a loop", () => {
    // The 409's recovery is choosing the video again. Holding the key through
    // that re-sends the same conflicting key and earns the same 409, after
    // another full upload over a jobsite link.
    expect(keySurvivesFailure("jobsite-conflict")).toBe(false);
  });

  it("holds an unknown kind rather than spending it", () => {
    // A new failure kind added later defaults to the SAFE side: keeping a key
    // that should have been spent costs a refusal the PM can act on, while
    // spending one that should have been kept costs a duplicate report to the
    // general contractor, which nothing can undo.
    expect(keySurvivesFailure("file-unavailable")).toBe(true);
    expect(keySurvivesFailure("something-invented-later")).toBe(true);
  });
});

describe("the held key across a page that went away", () => {
  const USER = 3;
  beforeEach(() => clearHeldKey(USER));

  it("comes back after the component is gone", () => {
    // The event that produces the failure, a phone locking or losing signal
    // mid-upload, is the same event that discards the tab. A key that lived
    // only in component state would be forgotten in the highest-probability
    // variant of the exact case it exists for.
    const held = { signature: "sig", key: "key-1" };
    writeHeldKey(USER, held);
    expect(readHeldKey(USER)).toEqual(held);
  });

  it("is scoped to the signed-in person", () => {
    writeHeldKey(USER, { signature: "sig", key: "key-1" });
    expect(readHeldKey(99)).toBeNull();
  });

  it("is gone once cleared", () => {
    writeHeldKey(USER, { signature: "sig", key: "key-1" });
    clearHeldKey(USER);
    expect(readHeldKey(USER)).toBeNull();
  });

  it("refuses a malformed entry instead of sending undefined as a key", () => {
    // A stored value from an older shape would otherwise be cast straight onto
    // the wire, where `key: undefined` is a 400 on every upload with nothing
    // on screen explaining why.
    window.sessionStorage.setItem(
      `tme.report-draft:u${USER}:walkthrough-idempotency`,
      JSON.stringify({ signature: "sig" }),
    );
    expect(readHeldKey(USER)).toBeNull();
  });

  it("lives where the shared sign-out sweep can see it", () => {
    // NOT decoration. `clearDraftsExcept` and `clearAllDrafts` drop everything
    // under the draft stash's owned prefix, which is how a phone handed to the
    // next project manager stops carrying the previous one's session data. A
    // key stored under its own private prefix would be invisible to both and
    // would sit in the tab across a sign out.
    writeHeldKey(USER, { signature: "sig", key: "key-1" });
    const stored = Object.keys(window.sessionStorage).filter((k) =>
      k.includes("walkthrough-idempotency"),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]).toBe(`${ownerPrefix(USER)}walkthrough-idempotency`);
    // And the real sweep removes it, rather than a prefix that merely looks right.
    clearAllDrafts();
    expect(readHeldKey(USER)).toBeNull();
  });

  it("survives storage throwing, which Safari private mode does", () => {
    const original = window.sessionStorage.getItem;
    window.sessionStorage.getItem = () => {
      throw new Error("SecurityError");
    };
    try {
      expect(readHeldKey(USER)).toBeNull();
    } finally {
      window.sessionStorage.getItem = original;
    }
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
