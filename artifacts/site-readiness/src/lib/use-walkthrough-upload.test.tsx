import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  detachedOutcomeFor,
  useWalkthroughUpload,
} from "./use-walkthrough-upload";
import { reportUploadOutcome } from "./observability";
import { stubXhr, type XhrStub } from "@/test/utils";
import {
  getReceiptDoubtOwners,
  getUploadActivity,
  resetUploadActivityForTest,
} from "./upload-activity";

/**
 * The one invariant this screen cannot reach, driven at the hook instead.
 *
 * A SUPERSEDED ATTEMPT STILL REPORTS ITS OWN OUTCOME, with its own numbers.
 * That is the argument the denominator rests on: the attempt fence exists to
 * stop a stale attempt painting the screen, and telemetry paints nothing, so
 * dropping a superseded attempt's event would leave the failure count divided
 * by a denominator missing exactly the outcomes nobody was watching.
 *
 * It was asserted in two comments and by nothing else. A mutation battery moved
 * the emission behind the fence and moved the metric recording behind it, and
 * both survived the whole site-readiness suite: one made a superseded failure
 * report NOTHING, the other made it report stale short byte counts. Both bias
 * the count in the direction the module warns about, which is toward the
 * product looking healthier than it is.
 *
 * It needs `renderHook` because the only way to supersede an attempt WITHOUT
 * aborting it is a second `start()` while the first is in flight: `stop()` and
 * `reset()` both abort, and an abort is the one settled attempt that reports
 * nothing on purpose. Home disables Generate while an upload is busy, so that
 * sequence is unreachable through the screen and the invariant is unreachable
 * with it.
 */
vi.mock("./observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./observability")>()),
  reportUploadOutcome: vi.fn(),
}));

const reported = vi.mocked(reportUploadOutcome);

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderUpload(onAccepted: () => void = () => {}) {
  return renderHook(() => useWalkthroughUpload({ onAccepted }), { wrapper });
}

const video = () =>
  new File([new Uint8Array(8)], "w.mp4", { type: "video/mp4" });

async function requestCount(xhr: XhrStub, n: number) {
  await waitFor(() => expect(xhr.instances.length).toBe(n));
}

/** The owner every attempt now carries, captured at start rather than read live. */
const owner = () => ({
  userId: 7,
  fileName: "walkthrough.mp4",
  projectLabel: "Willow Creek",
});

beforeEach(() => {
  reported.mockClear();
  // Module state, so it survives between tests in this file. A latched record
  // would make a later absence assertion pass for the wrong reason.
  resetUploadActivityForTest();
});

describe("a superseded attempt", () => {
  it("still reports its failure, with its own byte counts", async () => {
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const first = xhr.instances[0];
    if (!first) throw new Error("no first request");
    act(() => first.uploadProgress(6200, 10000));

    // A second attempt starts while the first is still open. `start()` does not
    // abort, so the first is superseded rather than cancelled.
    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 2);

    // The superseded attempt keeps recording, then fails on its own.
    act(() => first.uploadProgress(8000, 10000));
    act(() => first.failTransport());

    await waitFor(() => expect(reported).toHaveBeenCalledTimes(1));
    const event = reported.mock.calls[0]?.[0];
    expect(event?.outcome).toBe("failed");
    expect(event?.failure).toBe("incomplete");
    // 8000 rather than 6200: the recording did not stop when the attempt was
    // superseded. Behind the fence it would report the stale figure.
    expect(event?.bytesSent).toBe(8000);
    expect(event?.percent).toBe(80);
  });

  it("still reports its success, so the denominator keeps it", async () => {
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const first = xhr.instances[0];
    if (!first) throw new Error("no first request");

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 2);

    act(() => first.uploadComplete());
    act(() => first.respond(202, { job_id: 7, status: "queued" }));

    await waitFor(() => expect(reported).toHaveBeenCalledTimes(1));
    expect(reported.mock.calls[0]?.[0]?.outcome).toBe("succeeded");
  });

  it("does not paint over the attempt that replaced it", async () => {
    // The other half, and the reason the fence stays where it is. The
    // measurement above escapes the fence; the SCREEN must not.
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const first = xhr.instances[0];
    if (!first) throw new Error("no first request");

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 2);
    const second = xhr.instances[1];
    if (!second) throw new Error("no second request");
    act(() => second.uploadProgress(500, 10000));

    act(() => first.failTransport());

    await waitFor(() => expect(reported).toHaveBeenCalledTimes(1));
    expect(result.current.state.status).toBe("sending");
  });
});

describe("one attempt, one event", () => {
  it("books it once when the accepted callback throws", async () => {
    // React Query treats a throw from `onSuccess` as a mutation failure and
    // then runs `onError`, so without the latch one accepted upload is counted
    // as both a success and a failure. The latch has a direct unit test, but
    // that test cannot see whether the production call sites go through it:
    // swapping `reportOnce` for a bare `reportUploadOutcome` in `onError`
    // double-books and leaves every other test in the suite green.
    const xhr = stubXhr();
    const { result } = renderUpload(() => {
      throw new Error("the consumer blew up");
    });

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    act(() => req.uploadComplete());
    act(() => req.respond(202, { job_id: 7, status: "queued" }));

    await waitFor(() => expect(reported).toHaveBeenCalled());
    await waitFor(() =>
      expect(result.current.state.status).not.toBe("starting"),
    );
    expect(reported.mock.calls.map((c) => c[0]?.outcome)).toEqual([
      "succeeded",
    ]);
  });
});

describe("how a failure reads to somebody who was not watching", () => {
  it("keeps receipt-unknown apart, because a report may already exist", () => {
    expect(detachedOutcomeFor({ kind: "receipt-unknown" })).toEqual({
      kind: "receipt-unknown",
    });
  });

  it("keeps a refusal apart, because repeating it earns the same answer", () => {
    // Both refusal kinds. The 409 is the one `classify` separates for the live
    // panel precisely so nothing offers to send the same body again.
    expect(detachedOutcomeFor({ kind: "refused", message: "no" })).toEqual({
      kind: "refused",
    });
    expect(
      detachedOutcomeFor({ kind: "jobsite-conflict", message: "no" }),
    ).toEqual({ kind: "refused" });
  });

  it("collapses everything that never reached the server", () => {
    // These are the ones where "choose the video again" is the right advice.
    expect(detachedOutcomeFor({ kind: "incomplete", percent: 62 })).toEqual({
      kind: "failed",
    });
    expect(detachedOutcomeFor({ kind: "file-unavailable" })).toEqual({
      kind: "failed",
    });
    expect(detachedOutcomeFor({ kind: "unauthorized" })).toEqual({
      kind: "failed",
    });
  });
});

describe("the doubt a previous attempt left", () => {
  it("is retired by a 2xx WITH NO BODY, like the key beside it", async () => {
    // The clear used to live in the page's `onAccepted`, which only runs for a
    // non-empty body. The comment above the key spend already names that trap
    // for the key; the doubt answers the same question and needed the same
    // home. Left in the page, an empty 2xx put every later walkthrough of the
    // session behind two taps for a question the server had already answered.
    const xhr = stubXhr();
    const { result } = renderUpload();
    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const first = xhr.instances[0];
    if (!first) throw new Error("no first request");
    // The whole body went, and only then did the link die: that is the one
    // outcome that leaves "did they receive it" open.
    act(() => first.uploadComplete());
    act(() => first.failTransport());
    await waitFor(() => expect([...getReceiptDoubtOwners()]).toEqual([7]));

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 2);
    const second = xhr.instances[1];
    if (!second) throw new Error("no second request");
    act(() => second.uploadComplete());
    // A 2xx that parses to null, which is the case `onAccepted` never sees.
    act(() => second.respond(202, null));

    await waitFor(() => expect([...getReceiptDoubtOwners()]).toEqual([]));
    // AND WHAT THE RECORD SAYS ABOUT IT. There is no job id to carry, so the
    // screen has nothing to ask the server about, and the only status it may
    // claim is the one the server's own 202 means: still queued. Any other
    // word here is the screen announcing an outcome nobody reported.
    expect(getUploadActivity()).toMatchObject({
      status: "settled",
      outcome: { kind: "accepted", jobId: null, status: "queued" },
    });
  });

  it("survives a success belonging to somebody else, which is the control", async () => {
    const xhr = stubXhr();
    const { result } = renderUpload();
    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const first = xhr.instances[0];
    if (!first) throw new Error("no first request");
    // The whole body went, and only then did the link die: that is the one
    // outcome that leaves "did they receive it" open.
    act(() => first.uploadComplete());
    act(() => first.failTransport());
    await waitFor(() => expect([...getReceiptDoubtOwners()]).toEqual([7]));

    act(() =>
      result.current.start(
        { video: video(), projectId: 4 },
        { ...owner(), userId: 9 },
      ),
    );
    await requestCount(xhr, 2);
    const second = xhr.instances[1];
    if (!second) throw new Error("no second request");
    act(() => second.uploadComplete());
    act(() => second.respond(202, { job_id: 7, status: "queued" }));

    await waitFor(() => expect(getUploadActivity().status).toBe("settled"));
    expect([...getReceiptDoubtOwners()]).toEqual([7]);
  });
});

describe("Stop, once the whole body has gone", () => {
  it("refuses, keeps listening, and lets the answer land", async () => {
    // The one control on this screen that can be pressed after it stops being
    // able to do what it says. Aborting here cannot un-send a body: it can only
    // destroy the chance of hearing whether the server queued the report, which
    // leaves one building that nobody is waiting for.
    const xhr = stubXhr();
    const accepted = vi.fn();
    const { result } = renderUpload(accepted);

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    act(() => req.uploadComplete());
    act(() => result.current.stop());

    // POSITIVE, never the absence of "stopped": the old path sets that status
    // too, so a mutant that always takes it survives an absence assertion.
    expect(result.current.state).toEqual({
      status: "finishing",
      stopRefused: true,
    });
    expect(result.current.announcement).toBe(
      "Too late to stop. The whole video was sent, so this finishes on its own.",
    );
    expect(req.aborted).toBe(false);

    // The attempt token is intact, which is what "still listening" means: a
    // bump would fence this answer out and the upload would hang on screen for
    // a report that was accepted.
    act(() => req.respond(202, { job_id: 7, status: "queued" }));
    await waitFor(() => expect(accepted).toHaveBeenCalledTimes(1));
    expect(result.current.state.status).toBe("idle");
  });

  it("is not overwritten by the finishing samples that follow it", async () => {
    // The transport reports `finishing` for EVERY sample after the body-sent
    // latch, and it writes the same state object this refusal lives in.
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    act(() => req.uploadComplete());
    act(() => result.current.stop());
    act(() => req.uploadProgress(10000, 10000));

    expect(result.current.state).toEqual({
      status: "finishing",
      stopRefused: true,
    });
    expect(result.current.announcement).toBe(
      "Too late to stop. The whole video was sent, so this finishes on its own.",
    );
  });

  it("does not leave the refusal standing when the answer never comes", async () => {
    // The promise this refusal makes is "this finishes on its own", and the
    // request it declined to abort can still die. Leaving it alive is the whole
    // decision, so the path where that goes wrong is the one that has to be
    // pinned: the body WAS sent, so a job may exist, and the screen must reach
    // the receipt-unknown treatment rather than keep saying it is finishing.
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    act(() => req.uploadComplete());
    act(() => result.current.stop());
    expect(result.current.state).toEqual({
      status: "finishing",
      stopRefused: true,
    });

    act(() => req.failTransport());

    await waitFor(() =>
      expect(result.current.state).toEqual({
        status: "failed",
        failure: { kind: "receipt-unknown" },
      }),
    );
    expect(result.current.announcement).not.toBe(
      "Too late to stop. The whole video was sent, so this finishes on its own.",
    );
  });

  it("still stops an upload whose body is still going, which is the control", async () => {
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    act(() => req.uploadProgress(6200, 10000));
    act(() => result.current.stop());

    expect(result.current.state.status).toBe("stopped");
    expect(result.current.announcement).toBe(
      "Upload stopped. Your video is still attached.",
    );
    expect(req.aborted).toBe(true);
  });

  it("does not inherit the previous attempt's sent body", async () => {
    // The latch is per hook, where the metrics are per attempt, so nothing else
    // clears it: a second walkthrough would be unstoppable from its first byte.
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const first = xhr.instances[0];
    if (!first) throw new Error("no first request");
    act(() => first.uploadComplete());

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 2);
    const second = xhr.instances[1];
    if (!second) throw new Error("no second request");
    act(() => second.uploadProgress(500, 10000));
    act(() => result.current.stop());

    expect(result.current.state.status).toBe("stopped");
    expect(second.aborted).toBe(true);
  });

  it("does not survive a reset either", async () => {
    // `reset()` is the other way out of an upload: picking a different video.
    const xhr = stubXhr();
    const { result } = renderUpload();

    act(() => result.current.start({ video: video(), projectId: 4 }, owner()));
    await requestCount(xhr, 1);
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    act(() => req.uploadComplete());
    act(() => result.current.reset());
    act(() => result.current.stop());

    expect(result.current.state.status).toBe("stopped");
  });
});
