import { describe, it, expect, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  acknowledgeUploadOutcome,
  nextUploadId,
  beginUpload,
  clearUploadActivity,
  clearReceiptDoubt,
  getReceiptDoubtOwners,
  getUploadActivity,
  isUploadInFlight,
  settleUpload,
  subscribeToUploadActivity,
  useReceiptDoubt,
  useUploadActivity,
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
    expect([...getReceiptDoubtOwners()]).toEqual([7]);
  });

  it("is recorded for an outcome no screen was mounted to see", () => {
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    expect([...getReceiptDoubtOwners()]).toEqual([7]);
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
    expect([...getReceiptDoubtOwners()]).toEqual([]);
  });

  it("is cleared only for the person who was owed the answer", () => {
    // A success can land after the tab changed hands. Clearing on somebody
    // else's behalf hands the next person a one-tap resend for a walkthrough
    // that was never theirs.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });

    clearReceiptDoubt(9);
    expect([...getReceiptDoubtOwners()]).toEqual([7]);

    clearReceiptDoubt(7);
    expect([...getReceiptDoubtOwners()]).toEqual([]);
  });
});

describe("the doubt two people can be owed at once", () => {
  it("keeps one person's, when the other's is answered", () => {
    // ONE SLOT IS NOT ENOUGH, and a shared jobsite phone reaches the second
    // one on an ordinary afternoon: one walkthrough's answer is lost, the next
    // person signs in and theirs is lost too. Held in a single slot the second
    // overwrites the first, so the first person comes back to a one-tap
    // Generate over a walkthrough the server may already hold.
    beginUpload(started({ uploadId: 1, ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    acknowledgeUploadOutcome();
    beginUpload(started({ uploadId: 2, ownerId: 9 }));
    settleUpload(2, { kind: "receipt-unknown" });

    expect(getReceiptDoubtOwners().has(7)).toBe(true);
    expect(getReceiptDoubtOwners().has(9)).toBe(true);

    clearReceiptDoubt(9);
    expect(getReceiptDoubtOwners().has(7)).toBe(true);
    expect(getReceiptDoubtOwners().has(9)).toBe(false);
  });

  it("hands out a new snapshot each time, which useSyncExternalStore needs", () => {
    // The set is REPLACED rather than mutated. Mutated in place, the snapshot
    // is the same reference before and after, and a subscriber re-reading it
    // sees no change: the warning above Generate never appears.
    const before = getReceiptDoubtOwners();
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    expect(getReceiptDoubtOwners()).not.toBe(before);
  });
});

describe("the owner filter, which is what the next person is protected by", () => {
  it("answers idle for a record belonging to somebody else", () => {
    beginUpload(started({ ownerId: 7 }));
    const { result } = renderHook(() => useUploadActivity(9));
    expect(result.current.status).toBe("idle");
  });

  it("answers the record to the person it belongs to, which is the control", () => {
    beginUpload(started({ ownerId: 7 }));
    const { result } = renderHook(() => useUploadActivity(7));
    expect(result.current.status).toBe("uploading");
  });

  it("keeps a record whose owner is not the person holding the phone", () => {
    // THE RECORD IS NOT SWEPT ON A HANDOVER, and that is the whole of what
    // makes the answer findable again. A sweep runs on every confirmed
    // session, including the ordinary background probe, so a record retired
    // there is retired one probe after it settles and its owner is left with
    // nothing when they sign back in.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    expect(getUploadActivity().status).toBe("settled");
    expect(renderHook(() => useUploadActivity(9)).result.current.status).toBe(
      "idle",
    );
    expect(renderHook(() => useUploadActivity(7)).result.current.status).toBe(
      "settled",
    );
  });

  it("does not tell the next person somebody else is owed a receipt", () => {
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    expect(renderHook(() => useReceiptDoubt(9)).result.current).toBe(false);
    expect(renderHook(() => useReceiptDoubt(7)).result.current).toBe(true);
  });

  it("survives somebody else signing out", () => {
    // A SIGN OUT IS NOT AN ANSWER FROM THE SERVER, and on a shared phone the
    // person signing out is often not the person owed one. Cleared here, the
    // first person comes back to a one-tap Generate over a walkthrough the
    // server may already hold, which is the second report at the general
    // contractor this doubt exists to prevent.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });

    clearUploadActivity();

    expect(getReceiptDoubtOwners().has(7)).toBe(true);
  });

  it("goes away for a subscriber, not only for the getter", () => {
    // The set is REPLACED on the way out as well as on the way in. Deleted in
    // place, the snapshot is the same reference before and after and
    // `useSyncExternalStore` reports no change, so the warning above Generate
    // stays on screen after the server has answered.
    beginUpload(started({ ownerId: 7 }));
    settleUpload(1, { kind: "receipt-unknown" });
    const { result } = renderHook(() => useReceiptDoubt(7));
    expect(result.current).toBe(true);

    act(() => clearReceiptDoubt(7));

    expect(result.current).toBe(false);
  });
});
