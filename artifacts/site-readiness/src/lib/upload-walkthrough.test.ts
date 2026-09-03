import { describe, it, expect, vi } from "vitest";
import { ApiError } from "@workspace/api-client-react";
import { stubXhr } from "@/test/utils";
import {
  percentOf,
  uploadWalkthrough,
  buildWalkthroughFormData,
  UploadTransportError,
  UploadFileUnavailableError,
  type UploadProgress,
} from "./upload-walkthrough";

const video = () =>
  new File([new Uint8Array(10)], "walkthrough.mov", {
    type: "video/quicktime",
  });

describe("percentOf", () => {
  it("floors rather than rounding", () => {
    // The case the whole rule exists for: rounding renders 100 here, and 100 is
    // the number a person reads as "it all went".
    expect(percentOf(996, 1000)).toBe(99);
    expect(percentOf(999, 1000)).toBe(99);
    expect(percentOf(1000, 1000)).toBe(100);
  });

  it("has no answer when there is nothing to divide by", () => {
    expect(percentOf(0, null)).toBeNull();
    expect(percentOf(0, 0)).toBeNull();
    expect(percentOf(5, -1)).toBeNull();
  });

  it("starts at zero", () => {
    expect(percentOf(0, 1000)).toBe(0);
  });
});

describe("buildWalkthroughFormData", () => {
  it("sends the project id as a string, matching the generated client", () => {
    const form = buildWalkthroughFormData({ video: video(), projectId: 7 });
    expect(form.get("project_id")).toBe("7");
    expect(form.get("new_project_name")).toBeNull();
  });

  it("sends exactly one project selector", () => {
    const form = buildWalkthroughFormData({
      video: video(),
      newProjectName: "Baytown",
    });
    expect(form.getAll("project_id")).toEqual([]);
    expect(form.getAll("new_project_name")).toEqual(["Baytown"]);
  });

  it("appends each field exactly once", () => {
    // A set comparison cannot see a field appended twice, and the server
    // rejects repeated multipart fields with a 400.
    const form = buildWalkthroughFormData({ video: video(), projectId: 7 });
    expect(form.getAll("video")).toHaveLength(1);
    expect(form.getAll("project_id")).toHaveLength(1);
  });

  it("preserves the filename", () => {
    const form = buildWalkthroughFormData({ video: video(), projectId: 1 });
    const sent = form.get("video") as File;
    expect(sent.name).toBe("walkthrough.mov");
  });
});

describe("uploadWalkthrough", () => {
  it("resolves the job the server accepted", async () => {
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 3 });
    xhr.last().respond(202, { job_id: 12, status: "queued" });
    await expect(promise).resolves.toEqual({ job_id: 12, status: "queued" });
  });

  it("posts to the generated URL with the generated field names", async () => {
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 3 });
    const sent = xhr.last();
    expect(sent.method).toBe("POST");
    expect(sent.url).toBe("/api/reports/generate");
    expect(sent.form).toMatchObject({
      video: { filename: "walkthrough.mov" },
      project_id: "3",
    });
    sent.respond(202, { job_id: 1, status: "queued" });
    await promise;
  });

  it("reports progress with a floored percentage", async () => {
    const xhr = stubXhr();
    const seen: UploadProgress[] = [];
    const promise = uploadWalkthrough(
      { video: video(), projectId: 1 },
      { onProgress: (p) => seen.push(p) },
    );
    xhr.last().uploadProgress(500, 1000);
    xhr.last().uploadProgress(996, 1000);
    expect(seen.map((p) => p.percent)).toEqual([50, 99]);
    expect(seen.every((p) => p.phase === "sending")).toBe(true);
    xhr.last().respond(202, { job_id: 1, status: "queued" });
    await promise;
  });

  it("has no percentage when the total is not computable", async () => {
    const xhr = stubXhr();
    const seen: UploadProgress[] = [];
    const promise = uploadWalkthrough(
      { video: video(), projectId: 1 },
      { onProgress: (p) => seen.push(p) },
    );
    xhr.last().uploadProgress(500, null);
    expect(seen[0].percent).toBeNull();
    expect(seen[0].total).toBeNull();
    expect(Number.isNaN(seen[0].percent as unknown as number)).toBe(false);
    xhr.last().respond(202, { job_id: 1, status: "queued" });
    await promise;
  });

  it("enters the finishing phase from the body-sent event, not from the byte counts", async () => {
    // The defect this pins: a browser need not deliver a final sample at
    // loaded === total, so inferring completion from progress can report a
    // fully sent body as a partial one. Note there is NO progress sample at
    // 1000 here, deliberately.
    const xhr = stubXhr();
    const seen: UploadProgress[] = [];
    const promise = uploadWalkthrough(
      { video: video(), projectId: 1 },
      { onProgress: (p) => seen.push(p) },
    );
    xhr.last().uploadProgress(999, 1000);
    expect(seen.at(-1)?.phase).toBe("sending");
    xhr.last().uploadComplete();
    expect(seen.at(-1)?.phase).toBe("finishing");
    expect(seen.at(-1)?.percent).toBe(100);
    xhr.last().respond(202, { job_id: 1, status: "queued" });
    await promise;
  });

  it("rejects a refusal as an ApiError carrying the server's own sentence", async () => {
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 1 });
    xhr.last().respond(400, { error: "Video exceeds the 500MB upload limit" });
    await expect(promise).rejects.toBeInstanceOf(ApiError);
    await promise.catch((err: ApiError<{ error: string }>) => {
      expect(err.status).toBe(400);
      expect(err.data?.error).toBe("Video exceeds the 500MB upload limit");
    });
  });

  it("survives an error body that is not JSON", async () => {
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 1 });
    xhr.last().respond(502, "<html>gateway</html>");
    await expect(promise).rejects.toBeInstanceOf(ApiError);
    await promise.catch((err: ApiError) => {
      expect(err.status).toBe(502);
      // `data` is the raw string rather than an object, so `data.error` is
      // undefined and the panel falls back to its own sentence. That is what
      // keeps a proxy's HTML off the screen, and it is PARITY with
      // `customFetch`, which builds exactly this shape for the same reply.
      // Verified rather than assumed: `err.message` DOES carry the raw text
      // here, so a panel reading `message` would print the gateway page.
      expect(typeof err.data).toBe("string");
      expect((err.data as unknown as { error?: string }).error).toBeUndefined();
    });
    expect.assertions(4);
  });

  it("says the body was NOT fully sent when the link dies mid transfer", async () => {
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 1 });
    xhr.last().uploadProgress(400, 1000);
    xhr.last().failTransport();
    await promise.catch((err: UploadTransportError) => {
      expect(err).toBeInstanceOf(UploadTransportError);
      expect(err.bodyFullySent).toBe(false);
      expect(err.bytesSent).toBe(400);
      expect(err.bytesTotal).toBe(1000);
    });
    expect.assertions(4);
  });

  it("says the body WAS fully sent when the link dies after the body is gone", async () => {
    // The dangerous direction: this is the case that may already have created a
    // job, so it must never be reported as safe to retry.
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 1 });
    xhr.last().uploadProgress(1000, 1000);
    xhr.last().uploadComplete();
    xhr.last().failTransport();
    await promise.catch((err: UploadTransportError) => {
      expect(err.bodyFullySent).toBe(true);
    });
    expect.assertions(1);
  });

  it("fails closed: no body-sent signal means not-fully-sent is never claimed falsely", async () => {
    // Positive control for the pairing above. Without the uploadComplete()
    // call the latch stays false, so the caller warns rather than reassures,
    // which is the conservative direction.
    const xhr = stubXhr();
    const promise = uploadWalkthrough({ video: video(), projectId: 1 });
    xhr.last().uploadProgress(1000, 1000);
    xhr.last().failTransport();
    await promise.catch((err: UploadTransportError) => {
      expect(err.bodyFullySent).toBe(false);
    });
    expect.assertions(1);
  });

  it("aborts the request when the signal aborts", async () => {
    const xhr = stubXhr();
    const controller = new AbortController();
    const promise = uploadWalkthrough(
      { video: video(), projectId: 1 },
      { signal: controller.signal },
    );
    controller.abort();
    await promise.catch((err: Error) => {
      expect(err.name).toBe("AbortError");
    });
    expect(xhr.last().aborted).toBe(true);
    expect.assertions(2);
  });

  it("rejects immediately for a signal that has already aborted, and sends nothing", async () => {
    // addEventListener("abort") on a spent signal never fires; this repo has
    // been bitten by exactly that once already.
    const xhr = stubXhr();
    const controller = new AbortController();
    controller.abort();
    const promise = uploadWalkthrough(
      { video: video(), projectId: 1 },
      { signal: controller.signal },
    );
    await promise.catch((err: Error) => {
      expect(err.name).toBe("AbortError");
    });
    expect(xhr.instances).toHaveLength(0);
    expect.assertions(2);
  });

  it("does not re-settle when a progress event lands after the request finished", async () => {
    const xhr = stubXhr();
    const seen: UploadProgress[] = [];
    const promise = uploadWalkthrough(
      { video: video(), projectId: 1 },
      { onProgress: (p) => seen.push(p) },
    );
    const sent = xhr.last();
    sent.respond(202, { job_id: 9, status: "queued" });
    await expect(promise).resolves.toEqual({ job_id: 9, status: "queued" });
    // The double refuses to drive a finished request, which is itself the
    // assertion: the product detached its listeners.
    expect(() => sent.uploadProgress(1, 2)).toThrow(/already finished/);
    expect(seen).toHaveLength(0);
  });

  it("names an unreadable file when send() throws", async () => {
    const xhr = stubXhr();
    void xhr;
    const original = globalThis.XMLHttpRequest;
    class Throwing extends (original as unknown as { new (): XMLHttpRequest }) {
      send() {
        throw new DOMException(
          "The operation is insecure",
          "InvalidStateError",
        );
      }
    }
    vi.stubGlobal("XMLHttpRequest", Throwing);
    await expect(
      uploadWalkthrough({ video: video(), projectId: 1 }),
    ).rejects.toBeInstanceOf(UploadFileUnavailableError);
  });
});
