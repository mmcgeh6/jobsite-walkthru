/**
 * The measuring pass itself: the two ledgers that decide whether a number may
 * be trusted, and the thin glue that drives a real encoder.
 *
 * THE SPLIT HERE IS DELIBERATE. Everything that can silently produce a WRONG
 * number lives in `VisibilityLedger` and `FrameLedger`, which are pure and
 * fully exercised. The glue that talks to `VideoEncoder` and a video element is
 * as thin as it can be, because none of it can be run honestly outside a real
 * browser and a fake proving a fake behaved is worth naming as such rather than
 * counting as coverage.
 *
 * Nothing in this module is registered as a global test shim, on purpose. These
 * APIs are the subject under measurement; faking them process-wide would make
 * every later test in this package run in a browser that does not exist, and it
 * would delete the one terminal state that matters most, the device that has no
 * encoder at all.
 */

import {
  MIN_FRAME_COVERAGE,
  pickEncoderConfig,
  targetDimensions,
  type Ceiling,
  type EncodeSetting,
  type EncoderCandidate,
  type Measurement,
  type TargetDimensions,
} from "./compression-probe";

/**
 * Elapsed time, split into what was productive and what was merely waiting.
 *
 * WHY THIS IS NOT A STOPWATCH. iOS hides the page when the phone locks, and a
 * pass on a four minute walkthrough will outlive the default auto-lock. The
 * encoder stops while hidden but a wall clock does not, so a plain stopwatch
 * would count lock-screen seconds as transcode time, make the phone look slower
 * than it is, and drag the crossover down. Refusing every hidden run instead
 * would be safe and would void nearly every real attempt.
 *
 * WHY IT IS NOT SIMPLY "SUBTRACT HIDDEN TIME" EITHER, which is the trap the
 * first version of this fell into. Work submitted while visible can complete
 * while hidden, and the final flush can run entirely hidden. Subtracting all
 * hidden time therefore removes PRODUCTIVE seconds, shrinks the denominator and
 * inflates the crossover, which is a wrong number in the flattering direction
 * and invisible to a frame-count check.
 *
 * So productivity is OBSERVED rather than assumed: a hidden stretch in which
 * encoded chunks arrived was work and is counted; one in which nothing arrived
 * was waiting and is both excluded and recorded as a reason to refuse.
 */
export class VisibilityLedger {
  private visibleMs = 0;
  private productiveHiddenMs = 0;
  private unproductiveHiddenMs = 0;
  private hidden: boolean;
  private markAt: number;
  private chunksThisSegment = 0;
  private closed = false;

  constructor(
    private readonly now: () => number,
    startHidden = false,
  ) {
    this.hidden = startHidden;
    this.markAt = now();
  }

  /** Call on every encoded chunk. It is what makes hidden time provable. */
  noteChunk(): void {
    this.chunksThisSegment += 1;
  }

  /** Call on every visibility transition. Repeated same-state calls are ignored. */
  setHidden(hidden: boolean): void {
    if (this.closed || hidden === this.hidden) return;
    this.closeSegment();
    this.hidden = hidden;
  }

  /** Call once when the pass ends, so the final segment is accounted for. */
  finish(): void {
    if (this.closed) return;
    this.closeSegment();
    this.closed = true;
  }

  private closeSegment(): void {
    const at = this.now();
    // A non-monotonic clock would otherwise subtract time. Clamp rather than
    // trust, because the number this feeds is the one the decision reads.
    const elapsed = Math.max(0, at - this.markAt);
    if (!this.hidden) {
      this.visibleMs += elapsed;
    } else if (this.chunksThisSegment > 0) {
      this.productiveHiddenMs += elapsed;
    } else {
      this.unproductiveHiddenMs += elapsed;
    }
    this.markAt = at;
    this.chunksThisSegment = 0;
  }

  /** Milliseconds that were demonstrably work. The crossover's denominator. */
  get productiveMs(): number {
    return this.visibleMs + this.productiveHiddenMs;
  }

  /** Every hidden millisecond, productive or not, for the report. */
  get hiddenMs(): number {
    return this.productiveHiddenMs + this.unproductiveHiddenMs;
  }

  /** True when some hidden stretch produced nothing, which refuses the pass. */
  get hadUnproductiveHiddenTime(): boolean {
    return this.unproductiveHiddenMs > 0;
  }
}

/**
 * Frames in flight, and the high-water mark.
 *
 * PEAK, NOT TOTAL, and that distinction is the whole reason this exists. A
 * count of frames closed equals the count created for code that holds all seven
 * thousand five hundred decoded surfaces and closes them in a loop at the end,
 * which is precisely the exhaustion this instrument is supposed to detect. Only
 * the high-water mark can tell those apart, and tab survival is half of what
 * this pass is asked to find out.
 */
export class FrameLedger {
  private open = 0;
  private peak = 0;
  private created = 0;
  private closedCount = 0;

  opened(): void {
    this.open += 1;
    this.created += 1;
    if (this.open > this.peak) this.peak = this.open;
  }

  closed(): void {
    this.open -= 1;
    this.closedCount += 1;
  }

  get peakOpen(): number {
    return this.peak;
  }

  get stillOpen(): number {
    return this.open;
  }

  get createdCount(): number {
    return this.created;
  }

  get closedTotal(): number {
    return this.closedCount;
  }

  /** Every frame created was released. A leak is a defect in this module. */
  get balanced(): boolean {
    return this.open === 0 && this.created === this.closedCount;
  }
}

/** The slice of `VideoEncoder` this pass uses. */
export type EncoderLike = {
  configure(config: EncoderConfigLike): void;
  encode(frame: FrameLike, options?: { keyFrame?: boolean }): void;
  flush(): Promise<void>;
  close(): void;
  readonly encodeQueueSize: number;
};

export type EncoderConfigLike = {
  codec: string;
  width: number;
  height: number;
  bitrate: number;
  framerate?: number;
};

/** The slice of `VideoFrame` this pass uses. */
export type FrameLike = { close(): void; format?: string | null };

/** Where frames are drawn before being handed to the encoder. */
export type SurfaceLike = { width: number; height: number };

/**
 * Everything the pass reaches outside itself, in one object.
 *
 * Injected rather than imported so the traps below can be driven without a
 * codec. The real implementations live in `compression-lab.tsx`, which is the
 * only place in this repository that touches `VideoEncoder`.
 */
export type PassSeams = {
  now(): number;
  isConfigSupported(
    config: EncoderConfigLike,
  ): Promise<{ supported?: boolean } | undefined>;
  createEncoder(handlers: {
    onChunk(byteLength: number): void;
    onError(error: unknown): void;
  }): EncoderLike;
  createSurface(dims: TargetDimensions): SurfaceLike;
  createFrame(surface: SurfaceLike, timestampMicros: number): FrameLike;
  /** Current visibility, read once at the start. */
  isHidden(): boolean;
  /** Subscribe to transitions. Returns an unsubscribe. */
  onVisibilityChange(listener: (hidden: boolean) => void): () => void;
};

/** How deep the encoder queue may get before the loop waits for it. */
export const MAX_ENCODE_QUEUE = 8;

/**
 * A frame rate to work with until a real one is observed.
 *
 * Only ever used for the keyframe spacing of the first frames and for the
 * progress denominator before any frame has landed. It never reaches the
 * coverage gate, which is what makes assuming it harmless here after it was
 * harmful as a fact.
 */
export const PROVISIONAL_FPS = 30;

/**
 * Wait until the encoder has drained below the queue bound.
 *
 * WITHOUT THIS THE INSTRUMENT MEASURES ITSELF. Submitting frames as fast as a
 * frame callback fires lets the queue grow without limit, and the tab then dies
 * of our own queueing rather than of the workload. Since "did the tab survive"
 * is half the question this pass answers, an unbounded queue would manufacture
 * the failure it is meant to observe.
 */
async function awaitQueueSpace(
  encoder: EncoderLike,
  yieldControl: () => Promise<void>,
): Promise<void> {
  let guard = 0;
  while (encoder.encodeQueueSize >= MAX_ENCODE_QUEUE) {
    await yieldControl();
    // A queue that never drains means the encoder has stopped. Give up rather
    // than spin for ever, and let the error latch report why.
    guard += 1;
    if (guard > 10_000) return;
  }
}

/**
 * Hand control back to the event loop, as a MACROTASK.
 *
 * This is the default because the microtask version silently disarms the
 * backpressure above, and it did: one call site passed a real
 * `setTimeout`-based yield and the other relied on the default, so the pass
 * that ran against the client's actual footage, the one that matters, was the
 * unbraked one.
 *
 * `Promise.resolve()` drains within the SAME task, and `encodeQueueSize` is
 * decremented by the browser between tasks, so a loop awaiting it spins its
 * whole guard budget without the queue ever moving and then submits anyway.
 * That converts the guard from a bound into a delay and hands the instrument
 * exactly the failure it exists to observe.
 *
 * Living here rather than at each call site is the point: a caller cannot
 * forget it.
 */
const macroTask = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

export type CeilingResult = {
  ceiling: Ceiling | null;
  encoder: EncoderCandidate | null;
  frameFormat: string | null;
  errored: boolean;
  flushRejected: boolean;
  frames: FrameLedger;
  /**
   * True when the screen went away during the benchmark with nothing being
   * encoded, which makes its elapsed time include waiting that was not work.
   *
   * THE CEILING NEEDS THIS MORE THAN THE FILE PASS DOES, and an earlier version
   * had it only on the file pass. The verdict rests entirely on this number, so
   * a phone locking here inflates the elapsed time, lowers the measured
   * throughput and can print NOT VIABLE about a device that is perfectly fast,
   * with no refusal anywhere because the refusal only ever looked at the other
   * pass. The page's own first instruction tells the tester to stop the screen
   * locking, which is an admission that locking is expected.
   */
  hadUnproductiveHiddenTime: boolean;
  hiddenMs: number;
};

/**
 * The synthetic pass: encode generated frames with no decoding at all.
 *
 * THIS IS THE NUMBER THE VERDICT READS. It measures the encoder's own
 * throughput, so it moves when the phone is faster and does not move when the
 * video is longer, which is exactly what the file pass cannot do. It also needs
 * no HEVC decode, so it still returns a figure on a device that refuses the
 * client's footage outright, and the eight hours cannot come back empty.
 *
 * It encodes at the SETTING'S OWN dimensions, not at 1080p. Benchmarking a size
 * the decision does not use would measure nothing the decision needs.
 */
export async function runCeilingPass(
  seams: PassSeams,
  setting: EncodeSetting,
  frameCount: number,
  /**
   * Draw something the encoder cannot throw away, once per frame.
   *
   * REQUIRED, not optional, and it has no default on purpose. A blank surface
   * compresses to almost nothing, so an unpainted ceiling pass reports a
   * throughput no real footage could ever reach. That is a fake ceiling, and
   * since the ceiling is the number the verdict reads, a fake one is worse than
   * having none at all. Making the caller pass it means forgetting is a type
   * error rather than a quietly flattering result.
   */
  paint: (surface: SurfaceLike, index: number) => void,
  yieldControl: () => Promise<void> = macroTask,
): Promise<CeilingResult> {
  const frames = new FrameLedger();
  // The verdict is drawn from THIS pass, so its elapsed time has to exclude
  // stretches where the screen was away and nothing was being encoded. Same
  // ledger, same rule, same reason as the file pass.
  const ledger = new VisibilityLedger(seams.now, seams.isHidden());
  const unsubscribe = seams.onVisibilityChange((hidden) =>
    ledger.setHidden(hidden),
  );
  const abandon = (over: Partial<CeilingResult> = {}): CeilingResult => {
    ledger.finish();
    unsubscribe();
    return {
      ceiling: null,
      encoder: null,
      frameFormat: null,
      errored: false,
      flushRejected: false,
      frames,
      hadUnproductiveHiddenTime: ledger.hadUnproductiveHiddenTime,
      hiddenMs: ledger.hiddenMs,
      ...over,
    };
  };
  /**
   * The SHAPE the real encode targets, not a square at its long edge.
   *
   * A square was the first version and it was wrong twice over. It is 1.78
   * times the pixel count of the 16:9 frame the decision is actually about, so
   * it understated the device throughout, and at the larger setting it is
   * 1920x1920, which exceeds the level every candidate codec declares. No
   * encoder accepted it, so that whole benchmark reported nothing in every
   * production run.
   *
   * The second half is what made this urgent rather than untidy: a hardware
   * encoder strict enough to refuse 1280x1280 would have taken the smaller
   * benchmark out too, and a missing benchmark now refuses the verdict, so a
   * single run on a real phone could have come back with no answer at all.
   *
   * WHAT THIS STILL DOES NOT GUARANTEE, stated because the obvious reading is
   * wrong. The benchmark is a FIXED frame while the file pass scales to the
   * source, so the benchmark can still be the larger of the two: for a source
   * more elongated than 16:9, and more sharply for a small source, which the
   * no-upscale rule leaves at native size. The 352x200 walkthrough in the
   * corpus encodes 70,400 pixels while this benchmarks 921,600, thirteen times
   * more. A device that accepted that file encode could refuse this, and a
   * missing benchmark refuses the verdict.
   *
   * Left as it is deliberately. Closing it means reading the file's metadata
   * before benchmarking, which trades away the reason the benchmark runs first:
   * a tab that dies during the file pass still leaves a number behind. The
   * residual bias is conservative, since a larger benchmark understates the
   * device, and the target handset encodes 1080p without difficulty.
   *
   * Five of the six client walkthroughs are 16:9; the sixth is 352x200, which
   * is 1.76:1. An earlier version of this comment said all six, and that sample
   * is exactly the one the paragraph above is about.
   */
  const dims = targetDimensions(
    setting.maxEdge,
    Math.round((setting.maxEdge * 9) / 16),
    setting.maxEdge,
  );
  if (dims === null) {
    return abandon({ errored: true });
  }

  const candidate = await pickEncoderConfig(
    seams.isConfigSupported,
    dims,
    setting.bitrate,
  );
  if (candidate === null) {
    return abandon();
  }

  let encodedBytes = 0;
  let errored = false;
  let flushRejected = false;
  let frameFormat: string | null = null;

  const encoder = seams.createEncoder({
    onChunk: (byteLength) => {
      encodedBytes += byteLength;
      ledger.noteChunk();
    },
    // The error callback is asynchronous and does NOT reject the awaited loop,
    // so it is latched and read afterwards. Left unlatched, a mid-pass encoder
    // failure lands as a short byte total and a crossover that reads better
    // than the truth, with nothing anywhere reporting a problem.
    onError: () => {
      errored = true;
    },
  });

  const surface = seams.createSurface(dims);

  try {
    encoder.configure({
      codec: candidate.codec,
      width: dims.width,
      height: dims.height,
      bitrate: setting.bitrate,
      framerate: PROVISIONAL_FPS,
    });

    const keyframeEvery = Math.max(
      1,
      Math.round((setting.keyframeIntervalMs / 1000) * PROVISIONAL_FPS),
    );

    for (let i = 0; i < frameCount && !errored; i += 1) {
      await awaitQueueSpace(encoder, yieldControl);
      paint(surface, i);
      const frame = seams.createFrame(
        surface,
        Math.round((i * 1_000_000) / PROVISIONAL_FPS),
      );
      frames.opened();
      if (frameFormat === null && frame.format) frameFormat = frame.format;
      try {
        encoder.encode(frame, { keyFrame: i % keyframeEvery === 0 });
      } finally {
        // Closed immediately, never batched. A held frame is a whole decoded
        // surface, and holding them is the exhaustion being measured.
        frame.close();
        frames.closed();
      }
    }

    // Awaited before the total is read. Chunks are queued, so reading early
    // undercounts the output and overstates the crossover.
    try {
      await encoder.flush();
    } catch {
      flushRejected = true;
    }
  } finally {
    try {
      encoder.close();
    } catch {
      // An encoder already torn down by its own error path. Nothing to add.
    }
    ledger.finish();
    unsubscribe();
  }

  // PRODUCTIVE time, not wall clock. A phone that locks mid-benchmark would
  // otherwise report an encoder several times slower than it is, and the
  // verdict is drawn from this number alone.
  return {
    ceiling: {
      framesEncoded: frames.createdCount,
      elapsedMs: ledger.productiveMs,
      encodedBytes,
    },
    encoder: candidate,
    frameFormat,
    errored,
    flushRejected,
    frames,
    hadUnproductiveHiddenTime: ledger.hadUnproductiveHiddenTime,
    hiddenMs: ledger.hiddenMs,
  };
}

/**
 * What a video element told us about the file, once it managed to read it.
 *
 * NO FRAME RATE HERE, deliberately, and this was a real bug before it was
 * removed. No browser API reports a file's frame rate at metadata time, so an
 * earlier version assumed 30. Five of the six client walkthroughs are 30fps and
 * the sixth is 15, so that assumption computed twice the true frame count for
 * that file, put its coverage near 0.5, and REFUSED the one outlier in the
 * corpus while reporting a plausible reason. The rate is observed during the
 * pass instead, from the frame callback's own counter.
 */
export type SourceFacts = {
  width: number;
  height: number;
  durationSeconds: number;
};

/**
 * The video element, behind a seam.
 *
 * `load` must REJECT rather than hang when the device cannot decode the file.
 * Measured on this machine: a browser with no HEVC support fires no
 * `loadedmetadata` at all and leaves `videoWidth` at 0 indefinitely, so a
 * promise waiting on the event never settles. A hang looks identical to a slow
 * phone; a rejection is an answer.
 */
export type VideoSourceLike = {
  load(): Promise<SourceFacts>;
  /**
   * Drive one callback per presented frame. Resolves at end of playback.
   *
   * `presentedFrames` is the browser's own running count and `mediaTimeSeconds`
   * is the position it corresponds to. Together they give the observed frame
   * rate, which is the only honest source for one.
   */
  eachFrame(
    onFrame: (
      mediaTimeSeconds: number,
      presentedFrames: number,
    ) => Promise<void>,
  ): Promise<void>;
  drawTo(surface: SurfaceLike): void;
  dispose(): void;
};

export type FilePassResult = {
  measurement: Measurement | null;
  encoder: EncoderCandidate | null;
  frameFormat: string | null;
  errored: boolean;
  flushRejected: boolean;
  hadUnproductiveHiddenTime: boolean;
  hiddenMs: number;
  frames: FrameLedger;
  /** Set when the device could not decode this file, which is a real answer. */
  undecodable: boolean;
  /**
   * The source frame rate actually OBSERVED, or null when none could be.
   *
   * Null means fewer than two frames arrived, so there was no interval to
   * measure a rate over. It matters far outside this module: the benchmark's
   * throughput is frames per second, and turning that into a bandwidth for a
   * particular file needs that file's rate. Without it there is no crossover to
   * report, and an invented one is worse than none.
   */
  observedFps: number | null;
};

/**
 * The file pass: decode the tester's own walkthrough and re-encode it.
 *
 * WHAT THIS IS AND IS NOT FOR. It answers whether the device decodes this
 * footage at all, whether the tab survives a full length clip, and what ratio
 * the encode achieves. It does NOT answer how fast, because a video element
 * presents frames at playback speed and the resulting crossover collapses into
 * the file's own bitrate. The ceiling pass owns speed.
 */
export async function runFilePass(
  seams: PassSeams,
  source: VideoSourceLike,
  setting: EncodeSetting,
  rawBytes: number,
  onProgress: (framesEncoded: number, framesExpected: number) => void,
  yieldControl: () => Promise<void> = macroTask,
): Promise<FilePassResult> {
  const frames = new FrameLedger();
  const ledger = new VisibilityLedger(seams.now, seams.isHidden());
  const unsubscribe = seams.onVisibilityChange((hidden) =>
    ledger.setHidden(hidden),
  );

  const empty = (over: Partial<FilePassResult> = {}): FilePassResult => {
    ledger.finish();
    unsubscribe();
    source.dispose();
    return {
      measurement: null,
      encoder: null,
      frameFormat: null,
      errored: false,
      flushRejected: false,
      hadUnproductiveHiddenTime: ledger.hadUnproductiveHiddenTime,
      hiddenMs: ledger.hiddenMs,
      frames,
      undecodable: false,
      observedFps: null,
      ...over,
    };
  };

  let facts: SourceFacts;
  try {
    facts = await source.load();
  } catch {
    return empty({ undecodable: true });
  }

  // videoWidth of 0 is what an undecodable file looks like even when metadata
  // arrived. Encoding it would produce a 0x0 output and a magnificent ratio.
  const dims = targetDimensions(facts.width, facts.height, setting.maxEdge);
  if (dims === null) {
    return empty({ undecodable: true });
  }

  const candidate = await pickEncoderConfig(
    seams.isConfigSupported,
    dims,
    setting.bitrate,
  );
  if (candidate === null) {
    return empty();
  }

  let encodedBytes = 0;
  let errored = false;
  let flushRejected = false;
  let frameFormat: string | null = null;

  const encoder = seams.createEncoder({
    onChunk: (byteLength) => {
      encodedBytes += byteLength;
      // Attributing chunk ARRIVALS to visibility, not just submissions, is
      // what makes a hidden stretch provably productive rather than assumed so.
      ledger.noteChunk();
    },
    onError: () => {
      errored = true;
    },
  });

  const surface = seams.createSurface(dims);

  /**
   * A working frame rate, replaced by the observed one as soon as a frame
   * arrives.
   *
   * Used only for the keyframe interval and the progress denominator while the
   * first frames land, never for the coverage gate, which is computed at the
   * end from what was actually seen.
   */
  let observedFps = PROVISIONAL_FPS;
  let lastMediaTime = 0;
  let lastPresentedFrames = 0;
  /**
   * The first frame's position and counter, because the rate lives in the
   * INTERVALS between frames and not in the counts themselves.
   *
   * Frame N of a 30fps file arrives at media time (N-1)/30 with the counter at
   * N, so dividing the count by the time gives 30N/(N-1): 37.5 over five
   * frames, 31.03 over thirty, and only approaching 30 for very long runs. The
   * subtraction removes that bias and makes the estimate exact from the second
   * frame onward.
   */
  let firstMediaTime: number | null = null;
  let firstPresentedFrames = 0;

  try {
    encoder.configure({
      codec: candidate.codec,
      width: dims.width,
      height: dims.height,
      bitrate: setting.bitrate,
      // NO framerate hint. It is optional, and at this point the real rate is
      // not known: the observed value below is still the provisional 30 and is
      // only corrected once frames start arriving, after configure has already
      // run. Passing 30 here told the encoder's rate control the wrong thing
      // for every source that is not 30fps, including the 15fps walkthrough in
      // the corpus, and contradicted the provisional value's own docblock.
    });

    let index = 0;
    await source.eachFrame(async (mediaTimeSeconds, presentedFrames) => {
      if (errored) return;
      await awaitQueueSpace(encoder, yieldControl);

      if (firstMediaTime === null) {
        firstMediaTime = mediaTimeSeconds;
        firstPresentedFrames = presentedFrames;
      }
      lastMediaTime = mediaTimeSeconds;
      lastPresentedFrames = presentedFrames;
      // Frames elapsed over time elapsed: the browser's own counter, measured
      // across intervals so the first frame does not bias it upward.
      const spanSeconds = mediaTimeSeconds - firstMediaTime;
      const spanFrames = presentedFrames - firstPresentedFrames;
      if (spanSeconds > 0 && spanFrames > 0) {
        observedFps = spanFrames / spanSeconds;
      }

      source.drawTo(surface);
      const frame = seams.createFrame(
        surface,
        Math.round(mediaTimeSeconds * 1_000_000),
      );
      frames.opened();
      if (frameFormat === null && frame.format) frameFormat = frame.format;
      const keyframeEvery = Math.max(
        1,
        Math.round((setting.keyframeIntervalMs / 1000) * observedFps),
      );
      try {
        encoder.encode(frame, { keyFrame: index % keyframeEvery === 0 });
      } finally {
        frame.close();
        frames.closed();
      }
      index += 1;
      onProgress(
        index,
        Math.max(1, Math.round(facts.durationSeconds * observedFps)),
      );
    });

    try {
      await encoder.flush();
    } catch {
      flushRejected = true;
    }
  } finally {
    try {
      encoder.close();
    } catch {
      // Already torn down by its own error path.
    }
    ledger.finish();
    unsubscribe();
    source.dispose();
  }

  /**
   * How many frames the whole file held, from the rate the browser actually
   * presented rather than from a guess.
   *
   * Computed HERE, after the pass, on purpose. The coverage gate divides the
   * frames encoded by this, so it ends up measuring how much of the video was
   * got through: a stall or a dying tab leaves the media time short of the
   * duration and coverage falls, while a 15fps file and a 30fps file both read
   * near 1.0 when they complete. Assuming a rate up front got that wrong in the
   * one direction that matters, refusing the 15fps outlier with a plausible
   * sounding reason.
   */
  const spanSeconds =
    firstMediaTime === null ? 0 : lastMediaTime - firstMediaTime;
  const spanFrames = lastPresentedFrames - firstPresentedFrames;
  const framesExpected =
    spanSeconds > 0 && spanFrames > 0
      ? Math.max(
          1,
          Math.round(facts.durationSeconds * (spanFrames / spanSeconds)),
        )
      : // Fewer than two frames arrived, so there is no interval to measure a
        // rate over. Leave it at the frames we have so coverage reads 1.0
        // rather than inventing a denominator, and let the frame count itself
        // be the thing that looks wrong.
        Math.max(1, frames.createdCount);

  return {
    measurement: {
      rawBytes,
      encodedBytes,
      transcodeMs: ledger.productiveMs,
      durationSeconds: facts.durationSeconds,
      framesEncoded: frames.createdCount,
      framesExpected,
      peakOpenFrames: frames.peakOpen,
    },
    encoder: candidate,
    frameFormat,
    errored,
    flushRejected,
    hadUnproductiveHiddenTime: ledger.hadUnproductiveHiddenTime,
    hiddenMs: ledger.hiddenMs,
    frames,
    undecodable: false,
    // Null unless a real interval was measured. The fallback above keeps
    // framesExpected sane for the coverage ratio, but it is NOT an observation
    // and must never be passed off as one.
    observedFps:
      spanSeconds > 0 && spanFrames > 0 ? spanFrames / spanSeconds : null,
  };
}

/** Re-exported so the screen imports one coverage floor, not two. */
export { MIN_FRAME_COVERAGE };
