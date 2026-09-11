import { describe, it, expect, vi } from "vitest";
import {
  acknowledgeUploadOutcome,
  nextUploadId,
  beginUpload,
  clearUploadActivity,
  clearUploadActivityExcept,
  clearReceiptDoubt,
  getReceiptDoubtOwner,
  getUploadActivity,
  isUploadInFlight,
  settleUpload,
  subscribeToUploadActivity,
} from "./upload-activity";

const started = (over: Partial<Parameters<typeof beginUpload>[0]> = {}) => ({
  uploadId: 1,
  ownerId: 7,
  fileName: "walkthrough.mp4",
  projectLabel: "Willow Creek",
  startedAt: 1000,
  ...over,
});

describe("what the store answers about an upload in flight", () => {
  it("is not in flight before anything starts, which is the control", () => {
    expect(isUploadInFlight()).toBe(false);
    expect(getUploadActivity().status).toBe("idle");
  });

  it("is in flight from the moment an upload begins", () => {
    beginUpload(started());
    expect(isUploadInFlight()).toBe(true);
  });

  it("stops being in flight the moment it settles", () => {
    beginUpload(started());
    settleUpload(1, { kind: "failed" });
    expect(isUploadInFlight()).toBe(false);
    expect(getUploadActivity().status).toBe("settled");
  });
});

describe("the attempt fence", () => {
  it("lets the attempt that owns the record retire it", () => {
    beginUpload(started({ uploadId: 4 }));
    settleUpload(4, { kind: "failed" });
    expect(getUploadActivity().status).toBe("settled");
  });

  it("refuses a settle from a superseded attempt", () => {
    // `stop()` and `reset()` bump the token and then abort, so the abort's
    // callback arrives holding the OLD token while a newer attempt is running.
    // Without the fence that late arrival retires the live upload's record, and
    // the returning screen stops saying anything is uploading.
    beginUpload(started({ uploadId: 4 }));
    beginUpload(started({ uploadId: 5 }));
    settleUpload(4, { kind: "stopped" });
    expect(getUploadActivity().status).toBe("uploading");
    expect(isUploadInFlight()).toBe(true);
  });

  it("refuses a settle when nothing is uploading at all", () => {
    settleUpload(1, { kind: "failed" });
    expect(getUploadActivity().status).toBe("idle");
  });

  it("never hands the same id to two uploads", () => {
    // THE FENCE IS ONLY AS GOOD AS THE ID'S UNIQUENESS, and the hook's own
    // attempt counter cannot supply it: it is a ref initialised to zero per
    // instance, so a remount hands the new hook attempt 1 while an old request
    // is still on the wire owning attempt 1 too. The old one settling would
    // then retire the LIVE record, releasing the unload guard and the wake lock
    // mid-transfer.
    const ids = new Set([
      nextUploadId(),
      nextUploadId(),
      nextUploadId(),
      nextUploadId(),
    ]);
    expect(ids.size).toBe(4);
  });

  it("keeps a remounted upload alive when the previous one settles", () => {
    // The whole shape above, driven. Both would be "attempt 1" to the hook.
    const first = nextUploadId();
    beginUpload(started({ uploadId: first }));
    const second = nextUploadId();
    beginUpload(started({ uploadId: second }));

    settleUpload(first, { kind: "failed" });

    expect(isUploadInFlight()).toBe(true);
    const current = getUploadActivity();
    expect(current.status === "uploading" && current.uploadId).toBe(second);
  });
});

describe("acknowledging an outcome", () => {
  it("clears a settled record once a screen has shown it", () => {
    beginUpload(started());
    settleUpload(1, {
      kind: "accepted",
      duplicate: false,
      jobId: 9,
      status: "queued",
    });
    acknowledgeUploadOutcome();
    expect(getUploadActivity().status).toBe("idle");
  });

  it("does NOT clear an upload that is still running", () => {
    // The acknowledgement runs from an effect on every change, so it sees the
    // uploading record too. Retiring that one would take the "still uploading"
    // line off the screen and disarm the unload guard mid-transfer.
    beginUpload(started());
    acknowledgeUploadOutcome();
    expect(getUploadActivity().status).toBe("uploading");
  });
});

describe("signing out", () => {
  it("drops a settled outcome, so the next person never reads it", () => {
    // A walkthrough that settles after a sign out still runs its hook-level
    // callbacks, and this store is invisible to both `queryClient.clear()` and
    // the sessionStorage draft sweep. Without this the previous person's
    // outcome, and the jobsite it names, greets whoever signs in next.
    beginUpload(started());
    settleUpload(1, { kind: "failed" });
    clearUploadActivity();
    expect(getUploadActivity().status).toBe("idle");
  });

  it("drops a record that is still uploading", () => {
    beginUpload(started());
    clearUploadActivity();
    expect(isUploadInFlight()).toBe(false);
  });
});

describe("subscribers", () => {
  it("hears every transition, and stops hearing after unsubscribing", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToUploadActivity(listener);

    beginUpload(started());
    settleUpload(1, { kind: "failed" });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    beginUpload(started({ uploadId: 2 }));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("hands out one stable idle value, which useSyncExternalStore requires", () => {
    // React throws "The result of getSnapshot should be cached" if the snapshot
    // is a fresh object each call, and this store is read through
    // `useSyncExternalStore`. A literal in the idle paths would be a render
    // loop rather than a wrong value, so it fails loudly but far from here.
    const first = getUploadActivity();
    beginUpload(started());
    settleUpload(1, { kind: "failed" });
    acknowledgeUploadOutcome();
    expect(getUploadActivity()).toBe(first);
  });
});

describe("the doubt a receipt-unknown leaves", () => {
  it("outlives the statement, because it is not answering the same question", () => {
    // The statement is one-shot: a screen shows it and it is retired. The doubt
    // is not, because a report may exist on the server for the rest of the
    // session, and the page holding it unmounts the moment the PM leaves the
    // dashboard, which is the gesture the upload is built to survive.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    acknowledgeUploadOutcome();

    expect(getUploadActivity().status).toBe("idle");
    expect(getReceiptDoubtOwner()).toBe(7);
  });

  it("is recorded for an outcome no screen was mounted to see", () => {
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    expect(getReceiptDoubtOwner()).toBe(7);
  });

  it("is not recorded for an outcome that answers the question", () => {
    // The control. Only receipt-unknown leaves it open: an accepted upload and
    // a refusal are both the server answering.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, {
      kind: "accepted",
      duplicate: false,
      jobId: 9,
      status: "queued",
    });
    expect(getReceiptDoubtOwner()).toBeNull();
  });

  it("is cleared only for the person who was owed the answer", () => {
    // A success can land after the tab changed hands. Clearing on somebody
    // else's behalf hands the next person a one-tap resend for a walkthrough
    // that was never theirs.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });

    clearReceiptDoubt(9);
    expect(getReceiptDoubtOwner()).toBe(7);

    clearReceiptDoubt(7);
    expect(getReceiptDoubtOwner()).toBeNull();
  });
});

describe("the owner-aware sweep for a tab that changed hands", () => {
  it("drops a record belonging to somebody else", () => {
    beginUpload(started({ ownerId: 7 }));
    clearUploadActivityExcept(9);
    expect(getUploadActivity().status).toBe("idle");
  });

  it("takes the previous holder's DOUBT even though the record is idle", () => {
    // THE PATH THE GUARD BELOW CANNOT SEE, and the reason the doubt is swept on
    // its own terms. The doubt outlives the record by design, so an idle store
    // is exactly the state a previous holder's doubt is still sitting in. An
    // early return on `idle` hands it to whoever signs in next, and their
    // dashboard offers "Send It Again" for a walkthrough that was never theirs.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    acknowledgeUploadOutcome();
    expect(getUploadActivity().status).toBe("idle");

    clearUploadActivityExcept(9);
    expect(getReceiptDoubtOwner()).toBeNull();
  });

  it("KEEPS the confirmed person's own doubt, which is the control", () => {
    // Without this the fix could be "clear it unconditionally", and a session
    // expiring while the same person signs back in would lose the warning about
    // the walkthrough they are still waiting on.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    acknowledgeUploadOutcome();

    clearUploadActivityExcept(7);
    expect(getReceiptDoubtOwner()).toBe(7);
  });

  it("KEEPS the confirmed person's own record", () => {
    // A session expiring and the same person signing back in must not lose the
    // upload they are watching. This is also why the sweep asks who the record
    // belongs to rather than who held the tab: a 401 sets the remembered holder
    // to null before the next sign in, so a "did somebody else hold this tab"
    // guard is disarmed by exactly the sequence it was written for.
    beginUpload(started({ ownerId: 7 }));
    clearUploadActivityExcept(7);
    expect(isUploadInFlight()).toBe(true);
  });

  it("does nothing when there is no record", () => {
    clearUploadActivityExcept(7);
    expect(getUploadActivity().status).toBe("idle");
  });
});
