import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Copy, Check, Loader2, Gauge } from "lucide-react";
import { Layout } from "@/components/layout";
import { Button } from "@/components/ui/button";
import {
  VIDEO_ACCEPT_ATTRIBUTE,
  isAcceptableVideoUpload,
} from "@workspace/video-upload";
import {
  ENCODE_SETTINGS,
  bytesPerSecondToMbit,
  ceilingCrossoverBytesPerSecond,
  formatReport,
  frameCoverage,
  ceilingRefusalReason,
  refusalReason,
  verdictForRun,
  type EncodeSetting,
  type Outcome,
  type ReportInput,
} from "@/lib/compression-probe";
import {
  PROVISIONAL_FPS,
  runCeilingPass,
  runFilePass,
  type EncoderLike,
  type FrameLike,
  type PassSeams,
  type SourceFacts,
  type SurfaceLike,
  type VideoSourceLike,
} from "@/lib/compression-run";

/**
 * A one-run diagnostic that measures whether this phone can usefully compress a
 * walkthrough before uploading it. Not linked from anywhere, and it says on the
 * page what it is, because the only way to reach it is to have been given the
 * address.
 *
 * IT TOUCHES NO PRODUCT PATH. Nothing here changes what a project manager sees
 * or does; the upload flow is untouched. That is deliberate, and it is what
 * makes shipping an instrument to production a reversible act rather than a
 * product decision.
 *
 * WHY IT HAS TO BE HERE AT ALL. There is no staging environment, and no browser
 * on any machine we own will decode this client's footage: every walkthrough is
 * HEVC 10-bit, and both `VideoDecoder.isConfigSupported` and a plain `<video>`
 * element refuse it locally. Production is the only place the measurement can
 * happen, so the instrument goes where the phone can reach it.
 */

/** How long to wait for a video element to admit it cannot decode something. */
const METADATA_TIMEOUT_MS = 20_000;

/** Frames the synthetic ceiling pass encodes. Enough to average out, quick. */
const CEILING_FRAME_COUNT = 120;

/** Progress repaints per second. A repaint per frame puts React in the number. */
const PROGRESS_INTERVAL_MS = 250;

/** Versioned, so a shape change cannot be read as an old run. */
const PARTIAL_KEY = "compression-lab.partial.v1";

type Phase =
  | { kind: "idle" }
  | { kind: "ceiling" }
  | { kind: "file"; framesEncoded: number; framesExpected: number }
  | { kind: "done"; report: string; outcome: Outcome }
  | { kind: "failed"; message: string; report: string };

/** What is written away as the pass proceeds, so a killed tab still reports. */
type SavedProgress = {
  at: string;
  phase: string;
  framesEncoded: number;
  framesExpected: number;
};

/**
 * Save progress where it survives the tab being killed.
 *
 * `localStorage` and not `sessionStorage`: the requirement is precisely that a
 * tab which DIED leaves evidence, and session storage goes with the tab. Also
 * written on `pagehide` rather than only on a timer, because that is the last
 * event iOS delivers before it reclaims a backgrounded page.
 *
 * Wrapped because a private window, or a browser set to block site data, throws
 * on the accessor rather than returning nothing.
 */
function savePartial(partial: SavedProgress): void {
  try {
    window.localStorage.setItem(PARTIAL_KEY, JSON.stringify(partial));
  } catch {
    // Storage unavailable. The run still works; only the crash evidence is lost.
  }
}

function readPartial(): SavedProgress | null {
  try {
    const raw = window.localStorage.getItem(PARTIAL_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "phase" in parsed &&
      "framesEncoded" in parsed
    ) {
      return parsed as SavedProgress;
    }
    return null;
  } catch {
    return null;
  }
}

function clearPartial(): void {
  try {
    window.localStorage.removeItem(PARTIAL_KEY);
  } catch {
    // Nothing to do, and nothing depends on it.
  }
}

/** Whether this browser exposes the encoder at all, in a secure context. */
function probeSupport(): { webCodecs: boolean; secure: boolean } {
  const secure = typeof window !== "undefined" && window.isSecureContext;
  const webCodecs =
    typeof globalThis.VideoEncoder !== "undefined" &&
    typeof globalThis.VideoFrame !== "undefined";
  return { webCodecs, secure };
}

/**
 * Ask the system to keep the screen awake, and treat failure as normal.
 *
 * A bonus, never the mechanism. The instruction on the page is what actually
 * carries this, because the wake lock is unavailable on several browsers and is
 * released the moment the page is hidden anyway, which is the case it would be
 * needed for.
 */
async function requestWakeLock(): Promise<{ release: () => void }> {
  const nav = navigator as Navigator & {
    wakeLock?: {
      request(type: "screen"): Promise<{ release(): Promise<void> }>;
    };
  };
  try {
    if (!nav.wakeLock) return { release: () => {} };
    const sentinel = await nav.wakeLock.request("screen");
    return {
      release: () => {
        void sentinel.release().catch(() => {});
      },
    };
  } catch {
    return { release: () => {} };
  }
}

/** The real encoder and frame plumbing. The only place this repo touches them. */
function browserSeams(): PassSeams {
  return {
    now: () => performance.now(),
    isConfigSupported: (config) =>
      globalThis.VideoEncoder.isConfigSupported(
        config as VideoEncoderConfig,
      ) as Promise<{ supported?: boolean }>,
    createEncoder: (handlers) => {
      const encoder = new globalThis.VideoEncoder({
        output: (chunk) => handlers.onChunk(chunk.byteLength),
        error: (error) => handlers.onError(error),
      });
      return encoder as unknown as EncoderLike;
    },
    createSurface: (dims) => {
      const canvas = document.createElement("canvas");
      canvas.width = dims.width;
      canvas.height = dims.height;
      return canvas as unknown as SurfaceLike;
    },
    createFrame: (surface, timestampMicros) =>
      new globalThis.VideoFrame(surface as unknown as CanvasImageSource, {
        timestamp: timestampMicros,
      }) as unknown as FrameLike,
    isHidden: () => document.visibilityState === "hidden",
    onVisibilityChange: (listener) => {
      const handler = () => listener(document.visibilityState === "hidden");
      document.addEventListener("visibilitychange", handler);
      return () => document.removeEventListener("visibilitychange", handler);
    },
  };
}

/**
 * Paint synthetic frames that the encoder cannot trivially throw away.
 *
 * A flat fill would compress to almost nothing and report a throughput no real
 * footage could reach, which would be a fake ceiling and worse than no ceiling.
 * Moving blocks of changing colour give it real work per frame.
 */
function paintSynthetic(surface: SurfaceLike, index: number): void {
  const canvas = surface as unknown as HTMLCanvasElement;
  const context = canvas.getContext("2d");
  if (!context) return;
  const step = 24;
  for (let y = 0; y < canvas.height; y += step) {
    for (let x = 0; x < canvas.width; x += step) {
      const value = (x * 7 + y * 13 + index * 29) % 255;
      context.fillStyle = `rgb(${value},${(value * 3) % 255},${(value * 7) % 255})`;
      context.fillRect(x, y, step, step);
    }
  }
}

/**
 * A video element wrapped so the pass can drive it.
 *
 * `load` REJECTS on a timeout as well as on an error event, because a device
 * that cannot decode a container fires no event at all: measured locally, an
 * HEVC file leaves `videoWidth` at 0 and never dispatches `loadedmetadata`. A
 * promise waiting on the event alone would hang for ever, and a hang is
 * indistinguishable from a slow phone.
 *
 * `requestVideoFrameCallback` is REQUIRED rather than optional. The fallbacks
 * (a timer, or seeking frame by frame) do not present frames in step with
 * decode, so they would silently measure something else. Refusing is the honest
 * answer.
 */
function createVideoSource(file: File): VideoSourceLike {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  // Through the global URL so the existing leak counter in the test setup sees
  // it, and so revocation is symmetric.
  const url = URL.createObjectURL(file);
  video.src = url;
  let disposed = false;

  type WithRvfc = HTMLVideoElement & {
    requestVideoFrameCallback?(
      callback: (
        now: number,
        metadata: { mediaTime: number; presentedFrames: number },
      ) => void,
    ): number;
  };

  return {
    load: () =>
      new Promise<SourceFacts>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          reject(
            new Error(
              "This phone did not read the video within 20 seconds, which is what it looks like when it cannot decode the format at all.",
            ),
          );
        }, METADATA_TIMEOUT_MS);

        const settle = () => {
          window.clearTimeout(timer);
          if (!video.videoWidth || !video.videoHeight) {
            reject(
              new Error(
                "This phone reported no picture size for the video, so it cannot decode it.",
              ),
            );
            return;
          }
          resolve({
            width: video.videoWidth,
            height: video.videoHeight,
            durationSeconds: Number.isFinite(video.duration)
              ? video.duration
              : 0,
          });
        };

        video.addEventListener("loadedmetadata", settle, { once: true });
        video.addEventListener(
          "error",
          () => {
            window.clearTimeout(timer);
            reject(new Error("This phone refused the video file."));
          },
          { once: true },
        );
        video.load();
      }),

    eachFrame: (onFrame) =>
      new Promise<void>((resolve, reject) => {
        const withRvfc = video as WithRvfc;
        if (typeof withRvfc.requestVideoFrameCallback !== "function") {
          reject(
            new Error(
              "This browser cannot report video frames as they are shown, and the alternatives would measure something other than what is asked.",
            ),
          );
          return;
        }

        let running = true;
        const stop = () => {
          if (!running) return;
          running = false;
          resolve();
        };
        video.addEventListener("ended", stop, { once: true });
        video.addEventListener(
          "error",
          () => {
            running = false;
            reject(new Error("Playback failed part way through the video."));
          },
          { once: true },
        );

        const step = (
          _now: number,
          metadata: { mediaTime: number; presentedFrames: number },
        ) => {
          if (!running || disposed) {
            stop();
            return;
          }
          void onFrame(metadata.mediaTime, metadata.presentedFrames)
            .then(() => {
              if (running && !disposed) {
                withRvfc.requestVideoFrameCallback?.(step);
              }
            })
            .catch((error: unknown) => {
              running = false;
              reject(error);
            });
        };

        withRvfc.requestVideoFrameCallback(step);
        void video.play().catch((error: unknown) => {
          running = false;
          reject(error);
        });
      }),

    drawTo: (surface) => {
      const canvas = surface as unknown as HTMLCanvasElement;
      const context = canvas.getContext("2d");
      context?.drawImage(video, 0, 0, canvas.width, canvas.height);
    },

    dispose: () => {
      disposed = true;
      try {
        video.pause();
      } catch {
        // Already stopped.
      }
      video.removeAttribute("src");
      URL.revokeObjectURL(url);
    },
  };
}

export default function CompressionLab() {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [file, setFile] = useState<File | null>(null);
  const [copied, setCopied] = useState(false);
  const [support] = useState(probeSupport);
  const [recovered, setRecovered] = useState<SavedProgress | null>(null);
  const progressRef = useRef({ framesEncoded: 0, framesExpected: 0, at: 0 });
  /**
   * Set SYNCHRONOUSLY, before the first await, and that is the whole point.
   *
   * `running` below is derived from state, and the first `setPhase` happens
   * after `await requestWakeLock()`. On a browser that has the wake lock, that
   * await is a real permission-shaped call, so both the guard and the
   * pointer-events class kept reading "not running" for its whole duration. A
   * second tap in that window started a concurrent pair of passes competing
   * for the same encoder. On a phone, tapping again a button that has not
   * visibly changed is the expected thing to do.
   */
  const inFlight = useRef(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const running = phase.kind === "ceiling" || phase.kind === "file";

  useEffect(() => {
    setRecovered(readPartial());
  }, []);

  // The last event iOS delivers before it reclaims a backgrounded page, so it
  // is the only chance to record where a killed run got to.
  useEffect(() => {
    const onHide = () => {
      if (!running) return;
      savePartial({
        at: new Date().toISOString(),
        phase: phase.kind,
        framesEncoded: progressRef.current.framesEncoded,
        framesExpected: progressRef.current.framesExpected,
      });
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [running, phase.kind]);

  const onPick = useCallback((chosen: File | null) => {
    setCopied(false);
    setPhase({ kind: "idle" });
    if (!chosen) {
      setFile(null);
      return;
    }
    // The same rule the real upload uses, rather than a second opinion about
    // what counts as a walkthrough.
    if (
      !isAcceptableVideoUpload({ filename: chosen.name, mimeType: chosen.type })
    ) {
      setFile(null);
      setPhase({
        kind: "failed",
        message: "That file is not a video this app accepts.",
        report: "",
      });
      return;
    }
    setFile(chosen);
  }, []);

  const measure = useCallback(
    async (setting: EncodeSetting) => {
      if (!file || running || inFlight.current) return;
      inFlight.current = true;
      clearPartial();
      // Reset, or the pagehide handler writes the PREVIOUS run's frame counts
      // under this run's phase, and the recovery panel then reports a number
      // no ceiling pass ever reached. This screen exists to produce
      // trustworthy crash evidence, so stale evidence is the one thing it
      // must not manufacture.
      progressRef.current = { framesEncoded: 0, framesExpected: 0, at: 0 };
      setRecovered(null);
      setCopied(false);
      setCopyFailed(false);
      const seams = browserSeams();
      const wakeLock = await requestWakeLock();

      try {
        setPhase({ kind: "ceiling" });
        // Both pinned policies, because the benchmark is a fixed frame count
        // and costs seconds. The file pass below runs at setting A only, since
        // that one costs the length of the video and there is one run to spend.
        const ceilingRun = await runCeilingPass(
          seams,
          setting,
          CEILING_FRAME_COUNT,
          paintSynthetic,
        );
        const ceilingRunB = await runCeilingPass(
          seams,
          ENCODE_SETTINGS.b,
          CEILING_FRAME_COUNT,
          paintSynthetic,
        );

        setPhase({ kind: "file", framesEncoded: 0, framesExpected: 0 });
        const source = createVideoSource(file);
        const filePass = await runFilePass(
          seams,
          source,
          setting,
          file.size,
          (framesEncoded, framesExpected) => {
            progressRef.current.framesEncoded = framesEncoded;
            progressRef.current.framesExpected = framesExpected;
            const now = performance.now();
            // Throttled: a state update per frame would put React's render
            // inside the thing being timed.
            if (now - progressRef.current.at < PROGRESS_INTERVAL_MS) return;
            progressRef.current.at = now;
            savePartial({
              at: new Date().toISOString(),
              phase: "file",
              framesEncoded,
              framesExpected,
            });
            setPhase({ kind: "file", framesEncoded, framesExpected });
          },
        );

        const coverage = filePass.measurement
          ? frameCoverage(filePass.measurement)
          : null;
        // TWO GATES, NOT ONE. The benchmark decides the verdict and needs no
        // decoding; the file numbers need a decode that may drop frames.
        // Coupling them threw away a clean benchmark whenever the decode fell
        // behind, which on production was every run.
        const ceilingRefusal = ceilingRefusalReason({
          measured: ceilingRun.ceiling !== null,
          hadUnproductiveHiddenTime:
            ceilingRun.hadUnproductiveHiddenTime ||
            ceilingRunB.hadUnproductiveHiddenTime,
          encoderErrored: ceilingRun.errored || ceilingRunB.errored,
          flushRejected: ceilingRun.flushRejected || ceilingRunB.flushRejected,
        });

        const fileRefusal = filePass.undecodable
          ? "This phone could not decode the video at all, which is itself an answer."
          : refusalReason({
              coverage,
              // The CEILING's hidden time counts too, and leaving it out was a
              // real hole: the verdict is drawn from that pass alone, so a
              // screen locking during it lowered the measured throughput and
              // could print NOT VIABLE with nothing refusing, because the
              // refusal only ever looked at the file pass.
              hadUnproductiveHiddenTime: filePass.hadUnproductiveHiddenTime,
              encoderErrored: filePass.errored,
              flushRejected: filePass.flushRejected,
            });

        const ceilingBytesPerSecond =
          ceilingRun.ceiling && filePass.measurement
            ? ceilingCrossoverBytesPerSecond(ceilingRun.ceiling, {
                rawBytes: filePass.measurement.rawBytes,
                durationSeconds: filePass.measurement.durationSeconds,
                sourceFps:
                  filePass.measurement.framesExpected /
                  Math.max(1, filePass.measurement.durationSeconds),
              })
            : null;

        const ceilingBytesPerSecondB =
          ceilingRunB.ceiling && filePass.measurement
            ? ceilingCrossoverBytesPerSecond(ceilingRunB.ceiling, {
                rawBytes: filePass.measurement.rawBytes,
                durationSeconds: filePass.measurement.durationSeconds,
                sourceFps:
                  filePass.measurement.framesExpected /
                  Math.max(1, filePass.measurement.durationSeconds),
              })
            : null;

        const outcome: Outcome =
          ceilingRefusal === null
            ? {
                status: "VALID",
                // Gated on the measured file as well as the ceiling: a fast
                // encoder cannot rescue an encode that made the file bigger,
                // which is reachable on the smallest walkthrough in the set.
                verdict: verdictForRun(
                  bytesPerSecondToMbit(ceilingBytesPerSecond),
                  // Only a TRUSTED file measurement may floor the verdict. A
                  // short pass under-reports the encoded size, which would
                  // wrongly look like a file that shrank.
                  fileRefusal === null ? filePass.measurement : null,
                ),
              }
            : {
                status: "INVALID",
                verdict: "REFUSED",
                reason: ceilingRefusal,
              };

        const reportInput: ReportInput = {
          outcome,
          userAgent: navigator.userAgent,
          webCodecsPresent: support.webCodecs,
          secureContext: support.secure,
          encoder: filePass.encoder,
          ceilingEncoder: ceilingRun.encoder,
          setting,
          frameFormat: filePass.frameFormat ?? ceilingRun.frameFormat,
          file: {
            name: file.name,
            type: file.type,
            size: file.size,
            lastModified: file.lastModified,
          },
          measurement: fileRefusal === null ? filePass.measurement : null,
          fileRefusal,
          ceilingBytesPerSecond,
          ceilingBytesPerSecondB,
          ceilingEncodedBytes: ceilingRun.ceiling?.encodedBytes ?? null,
          hiddenMs: filePass.hiddenMs,
        };

        clearPartial();
        setPhase({ kind: "done", report: formatReport(reportInput), outcome });
      } catch (error: unknown) {
        // The failure is about to be reported on screen with its own reason,
        // so leaving a stored partial behind would make the NEXT load open
        // with "a previous run stopped early ... the screen locked or the tab
        // was closed", which is a different and wrong explanation.
        clearPartial();
        const message =
          error instanceof Error
            ? error.message
            : "The measurement stopped and did not say why.";
        // Even a failure carries a copyable block. A terminal state that
        // strands its own answer is the one thing the tester cannot work around.
        setPhase({
          kind: "failed",
          message,
          report: [
            "NOT A RESULT (FAILED): the measurement stopped part way.",
            "",
            `REASON:          ${message}`,
            `DEVICE:          ${navigator.userAgent}`,
            `WEBCODECS:       ${support.webCodecs ? "present" : "ABSENT"}`,
            `SECURE CONTEXT:  ${support.secure ? "yes" : "NO"}`,
            file
              ? `FILE BYTES:      ${file.size} (${file.type || "no type label"})`
              : "FILE:            none picked",
            "CROSSOVER:       NOT REPORTED",
          ].join("\n"),
        });
      } finally {
        wakeLock.release();
        inFlight.current = false;
      }
    },
    [file, running, support],
  );

  const report =
    phase.kind === "done"
      ? phase.report
      : phase.kind === "failed"
        ? phase.report
        : "";

  const onCopy = useCallback(() => {
    // Built already, and written inside the gesture: iOS refuses a clipboard
    // write that arrives after an await.
    if (!report) return;
    if (!navigator.clipboard) {
      setCopyFailed(true);
      return;
    }
    void navigator.clipboard
      .writeText(report)
      .then(() => {
        setCopied(true);
        setCopyFailed(false);
      })
      // Without a visible signal the button simply looks inert, and the tester
      // has no way to know the text is still sitting there to be selected by
      // hand. The box below is always rendered precisely so this path is a
      // detour rather than a dead end.
      .catch(() => {
        setCopied(false);
        setCopyFailed(true);
      });
  }, [report]);

  const blocked = !support.webCodecs
    ? "This browser does not offer the video encoder, so there is nothing to measure. It needs a recent Safari or Chrome, over https."
    : !support.secure
      ? "The encoder is only available over https, and this page was not loaded securely."
      : !file
        ? "Choose a walkthrough video first."
        : null;

  return (
    <Layout>
      <div className="container mx-auto px-4 md:px-8 py-6 max-w-xl">
        <h1 className="text-2xl font-semibold tracking-tight uppercase flex items-center gap-2">
          <Gauge className="w-6 h-6 shrink-0" aria-hidden="true" />
          Compression check
        </h1>

        <p className="mt-3 text-sm text-muted-foreground">
          This is a one-off measurement, not part of the app. It works out
          whether this phone can shrink a walkthrough quickly enough to be worth
          doing before the upload. It changes nothing and sends nothing.
        </p>

        <ol className="mt-5 space-y-2 text-sm list-decimal pl-5">
          <li>
            <strong>Turn Auto-Lock off first</strong>, in Settings, Display and
            Brightness, Auto-Lock, Never. If the screen locks part way the
            measurement still reports, but it may say the result cannot be
            trusted.
          </li>
          <li>Pick a walkthrough video with the Choose File button.</li>
          <li>
            Press Measure and keep this screen on. A 4 minute video takes about
            4 minutes.
          </li>
          <li>Copy the block of text at the end and send it back.</li>
        </ol>

        {recovered && (
          <div
            className="mt-5 flex items-start gap-2 border-2 border-amber-600 bg-amber-50 dark:bg-amber-950/40 p-3 text-sm"
            data-testid="recovered-partial"
          >
            <AlertTriangle
              className="w-4 h-4 mt-0.5 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="font-medium">A previous run stopped early.</p>
              <p className="mt-1 font-mono text-xs break-words">
                {recovered.framesEncoded} of {recovered.framesExpected} frames,{" "}
                {new Date(recovered.at).toLocaleString()}
              </p>
              <p className="mt-1">
                That usually means the screen locked or the tab was closed.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => {
                  clearPartial();
                  setRecovered(null);
                }}
              >
                Discard
              </Button>
            </div>
          </div>
        )}

        <div className="mt-6">
          <label
            htmlFor="walkthrough"
            className="block text-sm font-medium mb-2"
          >
            Walkthrough video
          </label>
          <input
            id="walkthrough"
            type="file"
            accept={VIDEO_ACCEPT_ATTRIBUTE}
            className="block w-full text-base min-h-11 file:min-h-11 file:mr-3 file:rounded-md file:border-2 file:border-border file:bg-secondary file:px-4 file:text-sm"
            onChange={(event) => onPick(event.target.files?.[0] ?? null)}
          />
          {file && (
            <p className="mt-2 text-sm font-mono break-words">
              {file.name}, {(file.size / (1024 * 1024)).toFixed(1)}
              {/* A REAL non-breaking space, written as an escape so it is
                  visible to whoever reads this next. JSX's {" "} is an
                  ORDINARY space, so the familiar spelling lets "3.0" and
                  "MB" land on different lines, which is the one thing it
                  is written to prevent. */}
              {"\u00A0"}MB
            </p>
          )}
        </div>

        <div className="mt-6 flex flex-col gap-3">
          <Button
            // aria-disabled and a guard, never `disabled`: a disabled element
            // cannot hold focus, so disabling it under the finger that just
            // pressed it drops focus to the document body.
            aria-disabled={blocked !== null || running}
            aria-describedby={blocked ? "measure-blocked" : undefined}
            className={
              blocked !== null || running
                ? "opacity-50 pointer-events-none"
                : undefined
            }
            onClick={() => {
              if (blocked !== null || running) return;
              void measure(ENCODE_SETTINGS.a);
            }}
          >
            {running ? (
              <>
                <Loader2
                  className="w-4 h-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                Measuring…
              </>
            ) : (
              "Measure"
            )}
          </Button>
          {blocked && (
            <p id="measure-blocked" className="text-sm text-muted-foreground">
              {blocked}
            </p>
          )}
        </div>

        <p aria-live="polite" className="sr-only">
          {phase.kind === "ceiling"
            ? "Measuring the encoder on its own."
            : phase.kind === "file"
              ? `Encoding the video, ${phase.framesEncoded} frames done.`
              : phase.kind === "done"
                ? phase.outcome.status === "VALID"
                  ? "Measurement finished. The result is below."
                  : "Measurement finished, but the result cannot be trusted. The reason is the first line of the block below."
                : phase.kind === "failed"
                  ? "The measurement stopped."
                  : ""}
        </p>

        {phase.kind === "ceiling" && (
          <p className="mt-5 text-sm" data-testid="phase-ceiling">
            Measuring how fast the encoder runs on its own. This part is quick.
          </p>
        )}

        {phase.kind === "file" && (
          <div className="mt-5 text-sm" data-testid="phase-file">
            <p>Encoding the video itself. Keep this screen on.</p>
            <p className="mt-1 font-mono tabular-nums">
              {phase.framesEncoded}
              {phase.framesExpected > 0
                ? ` of about ${phase.framesExpected}`
                : ""}{" "}
              frames
            </p>
          </div>
        )}

        {phase.kind === "failed" && (
          <div
            className="mt-5 flex items-start gap-2 border-2 border-destructive/40 bg-destructive/5 text-destructive p-3 text-sm"
            data-testid="phase-failed"
          >
            <AlertTriangle
              className="w-4 h-4 mt-0.5 shrink-0"
              aria-hidden="true"
            />
            <span className="min-w-0 break-words">{phase.message}</span>
          </div>
        )}

        {phase.kind === "done" && (
          <p
            className="mt-5 border-2 border-border p-3 text-sm"
            data-testid="phase-done"
          >
            {phase.outcome.status === "VALID"
              ? "Finished. Copy the block below and send it back."
              : "Finished, but the result cannot be trusted. Copy the block below anyway, the first line says why."}
          </p>
        )}

        {report && (
          <div className="mt-5">
            <label htmlFor="report" className="block text-sm font-medium mb-2">
              Result to send back
            </label>
            {/* A permanently visible textarea is the primary way this leaves the
                phone, and the button is the convenience. The clipboard is the
                part that can silently fail; selecting text cannot.
                `md:text-base` overrides the shared control's `md:text-sm`,
                which is 14px and makes iOS zoom the page on focus in landscape. */}
            <textarea
              id="report"
              readOnly
              value={report}
              rows={14}
              // Codec strings, byte counts and status codes: spellcheck would
              // underline nearly every line, and machine translation would
              // garble the identifiers this block exists to carry.
              spellCheck={false}
              translate="no"
              className="w-full rounded-md border-2 border-border bg-card px-3 py-2 font-mono text-base md:text-base"
              data-testid="report-text"
            />
            <Button
              variant="outline"
              className="mt-3"
              onClick={onCopy}
              data-testid="copy-report"
            >
              {copied ? (
                <>
                  <Check className="w-4 h-4" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" aria-hidden="true" />
                  Copy
                </>
              )}
            </Button>
            {copyFailed && (
              <p
                // ANNOUNCED, not just rendered. Without this a screen reader
                // user presses Copy, hears nothing, and walks away believing
                // the block is on the clipboard. `alert` rather than a polite
                // region because the page already has one for progress and a
                // failed copy needs to interrupt rather than queue behind it.
                role="alert"
                className="mt-2 text-sm flex items-start gap-2"
                data-testid="copy-failed"
              >
                <AlertTriangle
                  className="w-4 h-4 mt-0.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="min-w-0">
                  The copy did not go through. Select the text above and copy it
                  by hand.
                </span>
              </p>
            )}
          </div>
        )}

        <p className="mt-8 text-xs text-muted-foreground">
          Diagnostic page. It will be removed once the question it answers is
          settled.
        </p>
      </div>
    </Layout>
  );
}

/** Exported for the test, which drives the synthetic painter directly. */
export { paintSynthetic, PROVISIONAL_FPS };
