import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import {
  renderWithClient,
  stubFetch,
  stubXhr,
  jsonResponse,
  type FetchStub,
  type XhrStub,
} from "@/test/utils";
import { reportUploadOutcome } from "@/lib/observability";
import { freshMetrics, reportOnce } from "@/lib/use-walkthrough-upload";
import type { UploadOutcome } from "@/lib/observability";

/**
 * What the upload actually reports about itself, driven through the real screen
 * and the real transport double.
 *
 * DRIVEN END TO END ON PURPOSE. The emission reads counts that only the
 * transport produces and an attempt identity that only React Query hands back,
 * so a test that called the hook's pieces directly would be asserting a shape
 * rather than a measurement. Everything below goes through Home, the file
 * picker, the jobsite picker and the XHR double, exactly as
 * `home-upload-progress.test.tsx` does.
 *
 * The observability module is mocked here and NOWHERE else in this suite. What
 * the event looks like once the SDK and the scrub chain have had it is measured
 * against a real Sentry client in `lib/upload-telemetry-dedupe.test.ts`; what
 * this file measures is whether the product calls it, once, with the right
 * numbers, for the right attempt.
 */
vi.mock("@/lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/observability")>()),
  reportUploadOutcome: vi.fn(),
}));

const reported = vi.mocked(reportUploadOutcome);

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };

/** Distinctive on purpose: these strings are what the scans below look for. */
const VIDEO_NAME = "sentinel-walkthrough-zqx.mp4";
const JOBSITE_NAME = "Baytown Shell";

function stubAll(): FetchStub {
  return stubFetch((url) => {
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
        { id: 9, name: JOBSITE_NAME, created_at: "2026-07-02" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({ owners: [], has_unowned: false });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
    return jsonResponse([]);
  });
}

const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

async function startUpload(
  user: ReturnType<typeof userEvent.setup>,
  { project = /Cypress Wood/i } = {},
) {
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: /choose or drag a video here/i }),
    ).toBeTruthy(),
  );
  await user.upload(
    fileInput(),
    new File([new Uint8Array(64)], VIDEO_NAME, { type: "video/mp4" }),
  );
  await screen.findByText(VIDEO_NAME);

  const picker = document.querySelector("#project-picker");
  if (!picker) throw new Error("no project picker rendered");
  await user.click(picker);
  await user.click(await screen.findByRole("option", { name: project }));
  await user.click(
    screen.getByRole("button", {
      name: /generate report|uploading|finishing/i,
    }),
  );
}

async function firstRequest(xhr: XhrStub) {
  await waitFor(() => expect(xhr.instances.length).toBeGreaterThan(0));
  return xhr.last();
}

/** The nth outcome the product reported, waiting for it to arrive. */
async function outcome(n: number): Promise<UploadOutcome> {
  await waitFor(() =>
    expect(reported.mock.calls.length).toBeGreaterThanOrEqual(n),
  );
  const call = reported.mock.calls[n - 1];
  if (!call) throw new Error(`no outcome ${n}`);
  return call[0];
}

beforeEach(() => {
  reported.mockClear();
});

describe("what a finished upload reports", () => {
  it("reports one success, with the FINAL byte count rather than the last sample", async () => {
    // The transport is not obliged to deliver a progress sample at
    // loaded === total, so reading the last `sending` sample reports a fully
    // sent body as a short one. The `finishing` event carries the real figure,
    // and the hook used to return early before recording it.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadProgress(4000, 10000);
    req.uploadComplete();
    req.respond(202, { job_id: 1, status: "queued" });

    const event = await outcome(1);
    expect(event.outcome).toBe("succeeded");
    expect(event.bytesSent).toBe(10000);
    expect(event.percent).toBe(100);
    expect(event.bodyFullySent).toBe(true);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("times the body separately from the answer", async () => {
    // One timer from start to settle spans the transfer AND the server storing
    // several hundred megabytes, so a slow API would read as a slow jobsite
    // link. That inverts the diagnosis this instrument exists to support.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    // Deterministic clock: every reading is 1000 further on than the last, so a
    // stamp taken later is visibly, arithmetically later.
    let ticks = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (ticks += 1000));

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    // Twenty samples AFTER the body is gone. The transport derives the phase
    // from its body-sent latch, so every one of these reports `finishing` too,
    // and re-stamping on each would walk the body clock forward until it met
    // `elapsedMs`. That collapse is the exact distinction this pair of numbers
    // exists to make, so the assertion has to be an absolute bound rather than
    // `elapsed >= bodySent`, which stays true either way.
    for (let i = 0; i < 20; i += 1) req.uploadProgress(10000, 10000);
    req.respond(202, { job_id: 1, status: "queued" });

    const event = await outcome(1);
    expect(event.bodySentMs).not.toBeNull();
    expect(event.elapsedMs).toBeGreaterThan(event.bodySentMs as number);
    // Both bounds are UPPER bounds, and that is the discriminating direction.
    // `??=` does not even read the clock once the stamp exists, so the twenty
    // extra samples cost nothing and the whole upload lands inside a handful of
    // ticks. Re-stamping reads it twenty more times, putting both numbers past
    // 20,000. A `bodySent <= elapsed` assertion stays true either way, which is
    // why an earlier version of this test could not see the defect at all.
    expect(event.bodySentMs as number).toBeLessThan(10_000);
    expect(event.elapsedMs).toBeLessThan(15_000);
  });

  it("reports no byte count at all when the transport never sampled", async () => {
    // A success can arrive with zero progress events: this repo has a measured
    // environment that produces exactly that, which is why `/lab/upload`
    // exists. A hard 0 would say a fully sent body sent nothing, contradict
    // `body_fully_sent` on the same event, and be averaged in as a measurement.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, { job_id: 1, status: "queued" });

    const event = await outcome(1);
    expect(event.outcome).toBe("succeeded");
    expect(event.bodyFullySent).toBe(true);
    expect(event.bytesSent).toBeNull();
  });

  it("leaves the body clock unset when the body never finished", async () => {
    // The discriminating half. Asserting only that `body_sent_ms` is a number
    // on the happy path passes against an implementation that stamps both
    // clocks at settlement, which is exactly the version that cannot tell a
    // slow link from a slow server.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadProgress(3000, 10000);
    req.failTransport();

    const event = await outcome(1);
    expect(event.bodySentMs).toBeNull();
    expect(event.elapsedMs).toBeGreaterThan(0);
  });

  it("marks a replayed report as a duplicate rather than a second submission", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, { job_id: 1, status: "queued", duplicate: true });

    expect((await outcome(1)).duplicate).toBe(true);
    expect(reported).toHaveBeenCalledTimes(1);
  });
});

describe("what a failed upload reports", () => {
  it("reports how far an interrupted upload got", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadProgress(6200, 10000);
    req.failTransport();

    const event = await outcome(1);
    expect(event.outcome).toBe("failed");
    expect(event.failure).toBe("incomplete");
    expect(event.bytesSent).toBe(6200);
    expect(event.percent).toBe(62);
    expect(event.bodyFullySent).toBe(false);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("keeps the HTTP status, which the failure kind throws away", async () => {
    // `classify` folds every refusal that is not a 401 or a 409 into one kind,
    // so an oversized walkthrough and a server fault are the same tag value.
    // The status is the discriminator, and it carries no client data.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(500, { error: "The upload could not be queued." });

    const event = await outcome(1);
    expect(event.failure).toBe("refused");
    expect(event.status).toBe(500);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("never carries the jobsite name, which rides on the refusal sentence", async () => {
    // The 409's message names the jobsite. Only the discriminant kind is ever
    // emitted, and nothing in the scrub chain reads tags, so this is the only
    // place the rule is checked. Scanned over the WHOLE serialized event so a
    // field added later is covered too, and paired with a positive assertion
    // above it so it cannot pass against an event that was never sent.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user, { project: new RegExp(JOBSITE_NAME, "i") });
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(409, {
      error: `This walkthrough was already sent to ${JOBSITE_NAME}. To send it to a different jobsite, remove the video and choose it again.`,
    });

    const event = await outcome(1);
    expect(event.failure).toBe("jobsite-conflict");
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(JOBSITE_NAME);
    expect(serialized).not.toContain(VIDEO_NAME);
    expect(reported).toHaveBeenCalledTimes(1);
  });
});

describe("the outcomes nothing else drives", () => {
  it("reports a lost answer as receipt-unknown, with the body clock set", async () => {
    // The operationally important failure, and the only FAILED outcome where
    // `body_sent_ms` is non-null, which is the pairing that separates a slow
    // link from a slow server. Every other failure here leaves the body unsent,
    // so without this the non-null case is only ever seen on the happy path.
    // It is also the only test that drives `classify` with `bodyFullySent`
    // true, which this change moved from a hook ref to per-attempt metrics.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadProgress(10000, 10000);
    req.uploadComplete();
    req.failTransport();

    const event = await outcome(1);
    expect(event.outcome).toBe("failed");
    expect(event.failure).toBe("receipt-unknown");
    expect(event.bodyFullySent).toBe(true);
    expect(event.bodySentMs).not.toBeNull();
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("treats a 202 with an empty body as the success it is", async () => {
    // `parseBody("")` answers null and the transport casts it to the accepted
    // job type, so `job` can be null however the signature reads. Every other
    // test in the repo responds with a JSON object, so nothing drove this: the
    // unguarded version threw inside `onSuccess`, React Query turned that into
    // an `onError`, and an upload the server accepted was booked as failed.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, undefined);

    const event = await outcome(1);
    expect(event.outcome).toBe("succeeded");
    expect(event.duplicate).toBeUndefined();
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("times the upload off the monotonic clock, not the wall clock", async () => {
    // The docblock on `now()` says a device correcting its time mid-upload must
    // not be able to report a negative duration. Every assertion on the
    // durations is a comparison both clocks satisfy, so swapping in `Date.now`
    // left all of them green and the claim unmeasured.
    //
    // Asserting `Date.now` is never called does NOT work: React Query calls it
    // hundreds of times per mutation. So the monotonic clock is driven to a
    // value the wall clock cannot produce, and the duration has to come back
    // carrying it.
    let ticks = 10_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => (ticks += 1000));
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, { job_id: 1, status: "queued" });

    const event = await outcome(1);
    // A whole number of stubbed ticks. Real wall-clock elapsed for this test is
    // single-digit milliseconds, so this fails on `Date.now`.
    expect(event.elapsedMs).toBeGreaterThanOrEqual(1000);
    expect(event.elapsedMs % 1000).toBe(0);
  });
});

describe("which attempts report, and with whose numbers", () => {
  it("does not carry the previous attempt's bytes into the next one", async () => {
    // The regression this whole change is built around. The counts used to
    // live in refs on the hook, one slot shared by every attempt, so an
    // attempt refused before any progress event reported the PREVIOUS
    // attempt's byte count for a request that sent nothing.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadProgress(6200, 10000);
    first.failTransport();
    expect((await outcome(1)).bytesSent).toBe(6200);

    await user.click(await screen.findByRole("button", { name: /try again/i }));
    await waitFor(() => expect(xhr.instances.length).toBe(2));
    xhr.last().respond(401, { error: "Your session ended." });

    const second = await outcome(2);
    expect(second.failure).toBe("unauthorized");
    // Null rather than 0: the transport reported nothing at all, and a hard
    // zero is a measurement claim this attempt has no basis for. It is also
    // what distinguishes "sent nothing" from "never got a sample".
    expect(second.bytesSent).toBeNull();
    expect(second.bytesTotal).toBeNull();
    expect(second.percent).toBeNull();
  });

  it("reports nothing when the project manager stops the upload", async () => {
    // A stop is not a failure, and counting it would make the failure count a
    // measure of how often somebody changed their mind. It is also the reason
    // the count is only ever a floor.
    //
    // THE STOPPED PANEL IS NOT THE SYNCHRONISATION POINT, and an earlier
    // version of this test used it. `stop()` paints that panel synchronously,
    // before the transport's abort has been delivered and long before React
    // Query has run a callback, so asserting the absence there is asserting it
    // at t=0: it would pass against an implementation that reports every stop.
    // A second upload driven all the way to a success is the wait, and the one
    // event that arrives is the positive control proving the instrument was
    // live the whole time.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadProgress(3000, 10000);
    await user.click(screen.getByRole("button", { name: /stop upload/i }));
    await screen.findByTestId("upload-stopped");

    await user.click(
      screen.getByRole("button", {
        name: /generate report|uploading|finishing/i,
      }),
    );
    await waitFor(() => expect(xhr.instances.length).toBe(2));
    xhr.last().uploadComplete();
    xhr.last().respond(202, { job_id: 2, status: "queued" });

    const only = await outcome(1);
    expect(only.outcome).toBe("succeeded");
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("books one attempt once, even if the success handler throws", async () => {
    // React Query turns a throw from `onSuccess` into a mutation failure and
    // then runs `onError`, so without the latch one accepted upload would be
    // counted as both a success and a failure. That path cannot be produced
    // through this screen, so the latch itself is driven directly.
    const metrics = freshMetrics();
    const shared = {
      bytesSent: 1,
      bytesTotal: 1,
      percent: 100,
      elapsedMs: 1,
      bodySentMs: 1,
      bodyFullySent: true,
    };
    reportOnce(metrics, { ...shared, outcome: "succeeded" });
    reportOnce(metrics, { ...shared, outcome: "failed", failure: "refused" });

    expect(reported).toHaveBeenCalledTimes(1);
    expect((await outcome(1)).outcome).toBe("succeeded");
  });
});
