import {
  ApiError,
  getGenerateReportUrl,
  type ReportJobAccepted,
} from "@workspace/api-client-react";

/**
 * The walkthrough upload, and the ONLY request in this product that does not go
 * through `customFetch`.
 *
 * WHY IT IS NOT `fetch`. `fetch` cannot report how much of a request body has
 * been sent. Streaming a request body needs `duplex: "half"` over HTTP/2 and is
 * Chromium-only, so there is no cross-browser way to count bytes leaving a
 * phone; `XMLHttpRequest.upload` is the only universal one. Everything else in
 * the app stays on `customFetch`, which is why this file borrows rather than
 * reimplements: the URL comes from the generated `getGenerateReportUrl()` and
 * failures are the generated client's own `ApiError`, so status handling, the
 * message text and `error.data.error` are identical to every other call.
 *
 * WHAT IT IS FOR, which is not mainly the progress bar. Nothing in this product
 * can currently measure an upload at all: a `report_jobs` row is written AFTER
 * the video is stored, so a failed upload leaves no trace in any table, log or
 * screen. Counting bytes here is the only instrument that could ever say how a
 * jobsite link behaves.
 */

/** Sending bytes, or the body is gone and the server has not answered yet. */
export type UploadPhase = "sending" | "finishing";

export type UploadProgress = {
  phase: UploadPhase;
  loaded: number;
  /** Null when the transport cannot say, which is `lengthComputable` false. */
  total: number | null;
  percent: number | null;
};

/**
 * Whole percent, floored, or null when there is nothing to divide by.
 *
 * A FUNCTION RATHER THAN AN EXPRESSION AT THE CALL SITE, because arithmetic
 * inlined into a component cannot be driven directly and cannot be mutation
 * tested. This repository has already had a `Math.round` survive a mutation run
 * for exactly that reason.
 *
 * FLOOR, NOT ROUND, and it is load bearing rather than a taste call. Rounding
 * shows 100% at 99.6% of the body, and 100% is the number a person reads as
 * "it all went". The transport phase never derives from this value either way,
 * for the same reason.
 */
export function percentOf(loaded: number, total: number | null): number | null {
  if (total === null || total <= 0) return null;
  return Math.floor((loaded / total) * 100);
}

export type WalkthroughUploadInput = {
  /**
   * A `File`, deliberately narrower than the generated `ReportGenerateInput`,
   * whose `video` is typed `Blob`. A plain Blob is uploaded with the filename
   * "blob", and the server stores `original_filename` to decide what the
   * analysis is told the file is when the phone supplied no type. Narrowing
   * here is what stops that being reachable.
   */
  video: File;
  projectId?: number;
  newProjectName?: string;
  /**
   * What makes a resend safe: the server answers a key it has already accepted
   * with the job that key created, instead of queueing a second report.
   *
   * Optional in the type because the contract has it optional, and the contract
   * has it optional because this API deploys ahead of the static site.
   */
  idempotencyKey?: string;
};

export type UploadOptions = {
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
};

/**
 * The link died before the server answered.
 *
 * `bodyFullySent` IS THE SAFETY ARGUMENT OF THIS WHOLE CARD, so read how it is
 * derived before trusting it. It comes from the `load` event on `xhr.upload`,
 * which is the browser's actual "the body is gone" signal, and NOT from the
 * last progress sample: a browser is not obliged to deliver a final sample at
 * `loaded === total`, so inferring completion from progress can report a fully
 * sent body as a partial one.
 *
 * That direction is the dangerous one. A partial body cannot have created a
 * job, so retrying is provably safe; a full body may have created one, and
 * retrying puts a second report in the general contractor's Dropbox, which
 * nothing in the app can undo (`dismissReportJob` accepts only a FAILED job).
 * So this FAILS CLOSED: false means "known not to have been fully sent", and
 * anything unknown must be treated as possibly received.
 */
export class UploadTransportError extends Error {
  readonly name = "UploadTransportError";
  readonly bytesSent: number;
  readonly bytesTotal: number | null;
  readonly bodyFullySent: boolean;

  constructor(
    bytesSent: number,
    bytesTotal: number | null,
    bodyFullySent: boolean,
  ) {
    super("The upload did not reach the server");
    Object.setPrototypeOf(this, new.target.prototype);
    this.bytesSent = bytesSent;
    this.bytesTotal = bytesTotal;
    this.bodyFullySent = bodyFullySent;
  }
}

/**
 * The browser could not read the file that was picked.
 *
 * iOS can reclaim the bytes behind a `File` while a tab is backgrounded, and a
 * multi minute upload is exactly when a phone gets pocketed. Telling somebody
 * to retry a file the operating system has thrown away is a loop with no exit,
 * so it gets its own message.
 *
 * IT IS INFERRED, NOT REPORTED. A generic XHR `error` event carries no cause,
 * so this is raised when `send()` throws synchronously, which also covers
 * invalid-state bugs. The copy therefore names both possibilities rather than
 * asserting a cause the browser never gave us.
 */
export class UploadFileUnavailableError extends Error {
  readonly name = "UploadFileUnavailableError";
  constructor() {
    super("The video could not be read from this device");
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function abortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Aborted", "AbortError");
  }
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Built by hand because the generated `generateReport` takes no transport.
 * `upload-walkthrough-contract.test.ts` reads the generated source and fails if
 * this stops matching the fields it appends, in the exact multiset: appending
 * one twice is a 400 the server raises on repeated multipart fields, and a set
 * comparison cannot see it.
 */
export function buildWalkthroughFormData(
  input: WalkthroughUploadInput,
): FormData {
  const formData = new FormData();
  formData.append("video", input.video);
  if (input.projectId !== undefined) {
    formData.append("project_id", input.projectId.toString());
  }
  if (input.newProjectName !== undefined) {
    formData.append("new_project_name", input.newProjectName);
  }
  if (input.idempotencyKey !== undefined) {
    formData.append("idempotency_key", input.idempotencyKey);
  }
  return formData;
}

function parseBody(raw: string): unknown {
  if (raw.trim() === "") return null;
  try {
    return JSON.parse(raw);
  } catch {
    // Not JSON. `ApiError` then builds its message from the status alone, which
    // is the right answer: a proxy's HTML error page must never become the
    // sentence a project manager reads.
    return raw;
  }
}

export function uploadWalkthrough(
  input: WalkthroughUploadInput,
  options: UploadOptions = {},
): Promise<ReportJobAccepted> {
  const { onProgress, signal } = options;
  const url = getGenerateReportUrl();

  return new Promise<ReportJobAccepted>((resolve, reject) => {
    // Checked synchronously because `addEventListener("abort")` on a signal
    // that has ALREADY aborted never fires. `custom-fetch.ts` documents the
    // same trap at length after two reviewers found it independently.
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const xhr = new XMLHttpRequest();
    let bytesSent = 0;
    let bytesTotal: number | null = null;
    let bodyFullySent = false;
    // One-shot latch. Every listener below can still fire after the promise has
    // settled: `abort()` delivers asynchronously and a queued progress event
    // can land behind it. Without this a stopped upload paints its failure over
    // whatever the person started next.
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onSignalAbort);
      xhr.upload.removeEventListener("progress", onUploadProgress);
      xhr.upload.removeEventListener("load", onBodySent);
      xhr.removeEventListener("load", onLoad);
      xhr.removeEventListener("error", onError);
      xhr.removeEventListener("abort", onAbortEvent);
    };

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      settle();
    };

    function onUploadProgress(event: ProgressEvent) {
      if (settled) return;
      bytesSent = event.loaded;
      bytesTotal = event.lengthComputable ? event.total : null;
      onProgress?.({
        // Derived from the latch, never from the byte counts, for the reason
        // written on `UploadTransportError`.
        phase: bodyFullySent ? "finishing" : "sending",
        loaded: event.loaded,
        total: bytesTotal,
        percent: percentOf(event.loaded, bytesTotal),
      });
    }

    /** The browser's own "the body is gone" signal. */
    function onBodySent() {
      if (settled) return;
      bodyFullySent = true;
      onProgress?.({
        phase: "finishing",
        loaded: bytesTotal ?? bytesSent,
        total: bytesTotal,
        percent: bytesTotal === null ? null : 100,
      });
    }

    function onLoad() {
      finish(() => {
        const data = parseBody(xhr.responseText);
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data as ReportJobAccepted);
          return;
        }
        // A real `Response` so `ApiError` builds exactly the message it would
        // have built for the same reply arriving through `customFetch`.
        const response = new Response(xhr.responseText || null, {
          status: xhr.status,
          statusText: xhr.statusText,
        });
        reject(new ApiError(response, data, { method: "POST", url }));
      });
    }

    function onError() {
      finish(() => {
        reject(new UploadTransportError(bytesSent, bytesTotal, bodyFullySent));
      });
    }

    function onAbortEvent() {
      finish(() => reject(abortError()));
    }

    function onSignalAbort() {
      xhr.abort();
    }

    xhr.upload.addEventListener("progress", onUploadProgress);
    xhr.upload.addEventListener("load", onBodySent);
    xhr.addEventListener("load", onLoad);
    xhr.addEventListener("error", onError);
    xhr.addEventListener("abort", onAbortEvent);
    signal?.addEventListener("abort", onSignalAbort);

    xhr.open("POST", url);
    // Parity with `customFetch`, which sets no `credentials` and so gets
    // `same-origin`. Same-origin XHR already sends cookies, so this changes
    // nothing today; it is written down because the day the API moves to
    // another origin, both transports have to change together.
    xhr.withCredentials = false;

    try {
      xhr.send(buildWalkthroughFormData(input));
    } catch {
      finish(() => reject(new UploadFileUnavailableError()));
    }
  });
}
