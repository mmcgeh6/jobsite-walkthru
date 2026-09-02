import { describe, expect, it, vi } from "vitest";
import { ENCODE_SETTINGS } from "./compression-probe";
import {
  FrameLedger,
  MAX_ENCODE_QUEUE,
  PROVISIONAL_FPS,
  VisibilityLedger,
  runCeilingPass,
  runFilePass,
  type EncoderLike,
  type FrameLike,
  type PassSeams,
  type SourceFacts,
  type SurfaceLike,
  type VideoSourceLike,
} from "./compression-run";

/** A clock the test drives by hand, so no test waits on real time. */
function fakeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/**
 * A painter that records it was called. The ceiling pass requires one, because
 * an unpainted surface encodes to almost nothing and reports a fake ceiling.
 */
function paintSpy() {
  const calls: number[] = [];
  const fn = (_surface: SurfaceLike, index: number) => {
    calls.push(index);
  };
  return Object.assign(fn, { calls });
}

describe("VisibilityLedger", () => {
  it("counts visible time as productive", () => {
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    clock.advance(1_000);
    ledger.finish();
    expect(ledger.productiveMs).toBe(1_000);
    expect(ledger.hiddenMs).toBe(0);
    expect(ledger.hadUnproductiveHiddenTime).toBe(false);
  });

  it("EXCLUDES hidden time in which nothing was encoded", () => {
    // This is the lock screen. A plain stopwatch would count these seconds as
    // transcode time and make the phone look slower than it is.
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    clock.advance(1_000);
    ledger.setHidden(true);
    clock.advance(30_000);
    ledger.setHidden(false);
    clock.advance(1_000);
    ledger.finish();
    expect(ledger.productiveMs).toBe(2_000);
    expect(ledger.hiddenMs).toBe(30_000);
    expect(ledger.hadUnproductiveHiddenTime).toBe(true);
  });

  it("COUNTS hidden time in which chunks arrived, because that was work", () => {
    // The trap the first version fell into: subtracting all hidden time removes
    // productive seconds, shrinks the denominator and INFLATES the crossover.
    // A frame-count check cannot see it, because no frames went missing.
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    ledger.setHidden(true);
    clock.advance(5_000);
    ledger.noteChunk();
    ledger.setHidden(false);
    ledger.finish();
    expect(ledger.productiveMs).toBe(5_000);
    expect(ledger.hiddenMs).toBe(5_000);
    expect(ledger.hadUnproductiveHiddenTime).toBe(false);
  });

  it("judges each hidden stretch on its own, not on the run as a whole", () => {
    // One productive hidden stretch must not launder a later dead one.
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    ledger.setHidden(true);
    clock.advance(4_000);
    ledger.noteChunk();
    ledger.setHidden(false);
    clock.advance(1_000);
    ledger.setHidden(true);
    clock.advance(9_000);
    ledger.setHidden(false);
    ledger.finish();
    expect(ledger.productiveMs).toBe(5_000);
    expect(ledger.hiddenMs).toBe(13_000);
    expect(ledger.hadUnproductiveHiddenTime).toBe(true);
  });

  it("accounts for a pass that ENDS while hidden", () => {
    // flush() can run entirely hidden, so the last segment must be closed out
    // or its productive time is lost.
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    ledger.setHidden(true);
    clock.advance(3_000);
    ledger.noteChunk();
    ledger.finish();
    expect(ledger.productiveMs).toBe(3_000);
  });

  it("loses the final hidden stretch when it produced nothing", () => {
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    ledger.setHidden(true);
    clock.advance(3_000);
    ledger.finish();
    expect(ledger.productiveMs).toBe(0);
    expect(ledger.hadUnproductiveHiddenTime).toBe(true);
  });

  it("handles a run that STARTS hidden", () => {
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now, true);
    clock.advance(2_000);
    ledger.setHidden(false);
    clock.advance(1_000);
    ledger.finish();
    expect(ledger.productiveMs).toBe(1_000);
    expect(ledger.hadUnproductiveHiddenTime).toBe(true);
  });

  it("ignores a repeated transition to the state it is already in", () => {
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    clock.advance(1_000);
    ledger.setHidden(false);
    ledger.setHidden(false);
    clock.advance(1_000);
    ledger.finish();
    expect(ledger.productiveMs).toBe(2_000);
  });

  it("ignores transitions after finish, so a late event cannot rewrite it", () => {
    const clock = fakeClock();
    const ledger = new VisibilityLedger(clock.now);
    clock.advance(1_000);
    ledger.finish();
    // ORDER IS THE INSTRUMENT. An earlier version advanced the clock AFTER
    // setHidden, so setHidden closed a zero-length segment and the assertion
    // depended only on finish()'s own guard: deleting the guard inside
    // setHidden left every assertion green. Advancing first makes the late
    // event carry 50 seconds, which is what it would wrongly absorb.
    clock.advance(50_000);
    ledger.setHidden(true);
    expect(ledger.productiveMs).toBe(1_000);
    expect(ledger.hiddenMs).toBe(0);
    expect(ledger.hadUnproductiveHiddenTime).toBe(false);
  });

  it("clamps a clock that goes backwards rather than subtracting time", () => {
    let t = 1_000;
    const ledger = new VisibilityLedger(() => t);
    t = 400;
    ledger.finish();
    expect(ledger.productiveMs).toBe(0);
  });
});

describe("FrameLedger", () => {
  it("tracks the PEAK open, not just the total closed", () => {
    // The distinction is the point: code that holds every frame and closes them
    // at the end has a perfect closed total and is the exhaustion being
    // measured. Only the high-water mark separates the two.
    const held = new FrameLedger();
    for (let i = 0; i < 100; i += 1) held.opened();
    for (let i = 0; i < 100; i += 1) held.closed();

    const streamed = new FrameLedger();
    for (let i = 0; i < 100; i += 1) {
      streamed.opened();
      streamed.closed();
    }

    expect(held.closedTotal).toBe(streamed.closedTotal);
    expect(held.createdCount).toBe(streamed.createdCount);
    expect(held.balanced).toBe(true);
    expect(streamed.balanced).toBe(true);
    // Identical on every other measure, and 100 against 1 on the one that matters.
    expect(held.peakOpen).toBe(100);
    expect(streamed.peakOpen).toBe(1);
  });

  it("reports an imbalance when a frame is never closed", () => {
    const ledger = new FrameLedger();
    ledger.opened();
    ledger.opened();
    ledger.closed();
    expect(ledger.balanced).toBe(false);
    expect(ledger.stillOpen).toBe(1);
  });
});

// --------------------------------------------------------------------------
// Pass-level tests.
//
// These drive the real control flow against fake codec objects. Read them for
// what they are: they prove the ORDER and the BOOKKEEPING are right, which is
// where the silent wrong numbers live. They cannot prove a real VideoEncoder
// behaves as the fake does, and no test in this package can.
// --------------------------------------------------------------------------

type FakeEncoderOptions = {
  /** Emit this many bytes per encode call, queued until flush. */
  bytesPerFrame?: number;
  /** Emit some chunks only on flush, which real encoders do. */
  holdBackForFlush?: number;
  errorAfter?: number;
  rejectFlush?: boolean;
  throwOnConfigure?: boolean;
};

function fakeEncoder(opts: FakeEncoderOptions = {}) {
  const bytesPerFrame = opts.bytesPerFrame ?? 100;
  const holdBack = opts.holdBackForFlush ?? 0;
  let onChunk: (n: number) => void = () => {};
  let onError: (e: unknown) => void = () => {};
  const state = {
    configured: 0,
    encoded: 0,
    closed: 0,
    flushed: 0,
    queue: 0,
    pending: 0,
  };

  const encoder: EncoderLike = {
    configure() {
      if (opts.throwOnConfigure) throw new Error("bad config");
      state.configured += 1;
    },
    encode() {
      state.encoded += 1;
      if (state.encoded > holdBack) {
        onChunk(bytesPerFrame);
      } else {
        state.pending += bytesPerFrame;
      }
      if (opts.errorAfter !== undefined && state.encoded === opts.errorAfter) {
        onError(new Error("encoder died"));
      }
    },
    async flush() {
      state.flushed += 1;
      if (opts.rejectFlush) throw new Error("flush failed");
      // GENUINELY ASYNCHRONOUS, and this line is the whole instrument.
      // Without it the held-back chunks arrive synchronously on the call, so
      // dropping the `await` in the product changes nothing observable and
      // both "awaits flush before reading the total" tests pass against code
      // that does not. A mutation battery caught exactly that: the flush
      // mutant died only to an unrelated test about a rejected flush.
      await Promise.resolve();
      if (state.pending > 0) {
        onChunk(state.pending);
        state.pending = 0;
      }
    },
    close() {
      state.closed += 1;
    },
    get encodeQueueSize() {
      return state.queue;
    },
  };

  return {
    encoder,
    state,
    bind(handlers: { onChunk(n: number): void; onError(e: unknown): void }) {
      onChunk = handlers.onChunk;
      onError = handlers.onError;
      return encoder;
    },
  };
}

function fakeSeams(
  over: Partial<PassSeams> & { encoder?: ReturnType<typeof fakeEncoder> } = {},
) {
  const clock = fakeClock();
  const frames: FrameLike[] = [];
  const enc = over.encoder ?? fakeEncoder();
  let visibilityListener: ((hidden: boolean) => void) | null = null;
  let unsubscribed = 0;

  const seams: PassSeams = {
    now: () => {
      clock.advance(1);
      return clock.now();
    },
    isConfigSupported: vi.fn(async () => ({ supported: true })),
    createEncoder: (handlers) => enc.bind(handlers),
    createSurface: vi.fn((dims): SurfaceLike => ({ ...dims })),
    createFrame: () => {
      const frame: FrameLike = { close: vi.fn(), format: "I420" };
      frames.push(frame);
      return frame;
    },
    isHidden: () => false,
    onVisibilityChange: (listener) => {
      visibilityListener = listener;
      return () => {
        unsubscribed += 1;
      };
    },
    ...over,
  };

  return {
    seams,
    enc,
    frames,
    clock,
    fireVisibility: (hidden: boolean) => visibilityListener?.(hidden),
    unsubscribeCount: () => unsubscribed,
  };
}

function fakeSource(
  facts: SourceFacts,
  frameTimes: number[],
  over: Partial<VideoSourceLike> = {},
) {
  const state = { disposed: 0, drawn: 0 };
  const source: VideoSourceLike = {
    load: async () => facts,
    eachFrame: async (onFrame) => {
      // presentedFrames is the browser's own 1-based running counter.
      let presented = 0;
      for (const t of frameTimes) {
        presented += 1;
        await onFrame(t, presented);
      }
    },
    drawTo: () => {
      state.drawn += 1;
    },
    dispose: () => {
      state.disposed += 1;
    },
    ...over,
  };
  return { source, state };
}

describe("runCeilingPass", () => {
  it("awaits flush BEFORE the byte total is read", async () => {
    // A real encoder queues chunks. Reading the total before flush resolves
    // undercounts the output, which OVERSTATES the crossover. The fake holds
    // the first five chunks back specifically to catch that ordering.
    const enc = fakeEncoder({ bytesPerFrame: 100, holdBackForFlush: 5 });
    const { seams } = fakeSeams({ encoder: enc });
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      10,
      paintSpy(),
    );
    expect(enc.state.flushed).toBe(1);
    // 10 frames at 100 bytes: nothing may be missing.
    expect(result.ceiling?.encodedBytes).toBe(1_000);
  });

  it("closes every frame it opens, and never holds more than one", async () => {
    const { seams, frames } = fakeSeams();
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      20,
      paintSpy(),
    );
    expect(frames).toHaveLength(20);
    for (const frame of frames) expect(frame.close).toHaveBeenCalledTimes(1);
    expect(result.frames.balanced).toBe(true);
    expect(result.frames.peakOpen).toBe(1);
  });

  it("closes the encoder even when configure throws", async () => {
    const enc = fakeEncoder({ throwOnConfigure: true });
    const { seams } = fakeSeams({ encoder: enc });
    await expect(
      runCeilingPass(seams, ENCODE_SETTINGS.a, 5, paintSpy()),
    ).rejects.toThrow("bad config");
    expect(enc.state.closed).toBe(1);
  });

  it("latches an encoder error and stops submitting", async () => {
    // The error callback is asynchronous and does NOT reject the awaited loop.
    // Unlatched, this lands as a short byte total and a flattering crossover
    // with nothing reporting a fault. Highest-value assertion in the file.
    const enc = fakeEncoder({ errorAfter: 3 });
    const { seams } = fakeSeams({ encoder: enc });
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      100,
      paintSpy(),
    );
    expect(result.errored).toBe(true);
    expect(enc.state.encoded).toBe(3);
  });

  it("reports a rejected flush rather than swallowing it", async () => {
    const enc = fakeEncoder({ rejectFlush: true });
    const { seams } = fakeSeams({ encoder: enc });
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      5,
      paintSpy(),
    );
    expect(result.flushRejected).toBe(true);
    expect(enc.state.closed).toBe(1);
  });

  it("returns no ceiling and no error when the device accepts no encoder", async () => {
    // A real answer about the device, not a fault. Distinguished from an error
    // so the report can say "no encoder on this device" rather than "refused".
    const { seams } = fakeSeams({
      isConfigSupported: vi.fn(async () => ({ supported: false })),
    });
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      5,
      paintSpy(),
    );
    expect(result.ceiling).toBeNull();
    expect(result.encoder).toBeNull();
    expect(result.errored).toBe(false);
  });

  it("benchmarks the SHAPE the real encode targets, at both settings", async () => {
    // Two defects in one line, both found in production rather than here.
    //
    // The first version asserted only the probe config, so the pass could
    // probe one size and draw its frames from another with the suite green,
    // which is exactly the mismatch the name warns about. It now asserts the
    // SURFACE too, and both settings, so a hardcoded constant cannot satisfy
    // it.
    //
    // The second is the shape itself. It used to be a square at the long
    // edge: 1.78 times the pixel count of the 16:9 frame the decision is
    // about, and at the larger setting 1920x1920, which exceeds the level
    // every candidate codec declares. Nothing accepted it, so that benchmark
    // reported nothing in every production run, and a phone strict enough to
    // refuse the smaller square would have produced no verdict at all.
    for (const setting of [ENCODE_SETTINGS.a, ENCODE_SETTINGS.b]) {
      const probe = vi.fn(async () => ({ supported: true }));
      const { seams } = fakeSeams({ isConfigSupported: probe });
      await runCeilingPass(seams, setting, 2, paintSpy());
      const expected = {
        width: setting.maxEdge,
        height: Math.round((setting.maxEdge * 9) / 16),
      };
      expect(probe).toHaveBeenCalledWith(expect.objectContaining(expected));
      expect(seams.createSurface).toHaveBeenCalledWith(expected);
    }
  });

  it("benchmarks the literal 16:9 frames, pinned rather than recomputed", async () => {
    // PINNED LITERALS on purpose. Deriving the expectation from the same
    // formula the code uses would let a drift to 4:3 or 3:2 satisfy both
    // sides at once, which is the derived-input trap this repository keeps
    // recording. These two numbers are the shapes the client's footage
    // actually has.
    //
    // The name no longer claims a relationship to the FILE pass, because this
    // does not measure one: the benchmark is a fixed frame and the file pass
    // scales to its source, so for a small or elongated source the benchmark
    // is the larger of the two. That residual is documented where it lives.
    for (const [setting, width, height] of [
      [ENCODE_SETTINGS.a, 1280, 720],
      [ENCODE_SETTINGS.b, 1920, 1080],
    ] as const) {
      const { seams } = fakeSeams();
      await runCeilingPass(seams, setting, 1, paintSpy());
      expect(seams.createSurface).toHaveBeenCalledWith({ width, height });
    }
  });

  it("waits for the encoder queue to drain instead of unbounded submission", async () => {
    // Without backpressure the tab dies of our queueing rather than the
    // workload, which manufactures the tab-survival failure being measured.
    const enc = fakeEncoder();
    const { seams } = fakeSeams({ encoder: enc });
    // Hold the queue above the bound for the first few polls, then release.
    let polls = 0;
    Object.defineProperty(enc.encoder, "encodeQueueSize", {
      get: () => {
        polls += 1;
        return polls < 4 ? MAX_ENCODE_QUEUE : 0;
      },
    });
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      3,
      paintSpy(),
    );
    expect(polls).toBeGreaterThan(3);
    expect(result.ceiling?.framesEncoded).toBe(3);
  });

  it("paints every frame, because a blank surface is a fake ceiling", async () => {
    // An unpainted surface compresses to almost nothing and reports a
    // throughput no real footage could reach. The ceiling is the number the
    // verdict reads, so a flattering fake one is worse than none.
    const { seams } = fakeSeams();
    const paint = paintSpy();
    await runCeilingPass(seams, ENCODE_SETTINGS.a, 7, paint);
    expect(paint.calls).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("EXCLUDES hidden time from the ceiling, which the verdict rests on", async () => {
    // The ceiling pass had no visibility ledger at all while being the only
    // number the verdict reads, so a phone locking mid-benchmark inflated its
    // elapsed time, lowered the measured throughput, and could print NOT
    // VIABLE about a fast device with nothing refusing.
    const ctx = fakeSeams();
    const enc = fakeEncoder();
    const ctx2 = fakeSeams({ encoder: enc });
    // Lock the screen with nothing being encoded, part way through.
    const paint = (_s: SurfaceLike, index: number) => {
      if (index === 2) {
        ctx2.fireVisibility(true);
        ctx2.clock.advance(30_000);
        ctx2.fireVisibility(false);
      }
    };
    const result = await runCeilingPass(
      ctx2.seams,
      ENCODE_SETTINGS.a,
      5,
      paint,
    );
    expect(result.hadUnproductiveHiddenTime).toBe(true);
    expect(result.hiddenMs).toBeGreaterThanOrEqual(30_000);
    // The dead 30 seconds must not be in the number the throughput divides by.
    expect(result.ceiling!.elapsedMs).toBeLessThan(30_000);
    void ctx;
  });

  it("POSITIVE CONTROL: an unlocked ceiling reports no unproductive hidden time", async () => {
    const { seams } = fakeSeams();
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      5,
      paintSpy(),
    );
    expect(result.hadUnproductiveHiddenTime).toBe(false);
    expect(result.hiddenMs).toBe(0);
  });

  it("unsubscribes from visibility even when it accepts no encoder", async () => {
    const ctx = fakeSeams({
      isConfigSupported: vi.fn(async () => ({ supported: false })),
    });
    const result = await runCeilingPass(
      ctx.seams,
      ENCODE_SETTINGS.a,
      5,
      paintSpy(),
    );
    expect(result.ceiling).toBeNull();
    expect(ctx.unsubscribeCount()).toBe(1);
  });

  it("records the frame format it actually saw", async () => {
    const { seams } = fakeSeams();
    const result = await runCeilingPass(
      seams,
      ENCODE_SETTINGS.a,
      2,
      paintSpy(),
    );
    expect(result.frameFormat).toBe("I420");
  });
});

describe("runFilePass", () => {
  const facts: SourceFacts = {
    width: 1920,
    height: 1080,
    durationSeconds: 10,
  };
  const times = Array.from({ length: 300 }, (_, i) => i / 30);

  it("measures a clean pass and balances every frame", async () => {
    const { seams, frames } = fakeSeams();
    const { source, state } = fakeSource(facts, times.slice(0, 30));
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      100_000_000,
      () => {},
    );
    expect(result.measurement).not.toBeNull();
    expect(result.measurement!.framesEncoded).toBe(30);
    // 30 frames presented by media time 29/30s is 30fps observed, over a 10s
    // duration: 300. Derived, not assumed.
    expect(result.measurement!.framesExpected).toBe(300);
    expect(result.measurement!.rawBytes).toBe(100_000_000);
    expect(result.frames.balanced).toBe(true);
    expect(result.frames.peakOpen).toBe(1);
    expect(frames).toHaveLength(30);
    expect(state.disposed).toBe(1);
  });

  it("refuses a file the device cannot decode, rather than hanging", async () => {
    // Measured on this machine: a browser with no HEVC support fires no
    // loadedmetadata and leaves videoWidth at 0 for ever. A hang looks like a
    // slow phone; a rejection is an answer.
    const { seams } = fakeSeams();
    const { source, state } = fakeSource(facts, times, {
      load: async () => {
        throw new Error("no loadedmetadata inside the timeout");
      },
    });
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.undecodable).toBe(true);
    expect(result.measurement).toBeNull();
    expect(state.disposed).toBe(1);
  });

  it("refuses a source reporting zero width even when metadata arrived", async () => {
    const { seams } = fakeSeams();
    const { source } = fakeSource({ ...facts, width: 0 }, times);
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.undecodable).toBe(true);
    expect(result.measurement).toBeNull();
  });

  it("subtracts a dead hidden stretch from the measured time", async () => {
    const enc = fakeEncoder();
    const ctx = fakeSeams({ encoder: enc });
    const { source } = fakeSource(facts, times.slice(0, 4), {
      eachFrame: async (onFrame) => {
        await onFrame(0, 1);
        // The phone locks with nothing being encoded.
        ctx.fireVisibility(true);
        ctx.clock.advance(30_000);
        ctx.fireVisibility(false);
        await onFrame(1 / 30, 2);
      },
    });
    const result = await runFilePass(
      ctx.seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.hadUnproductiveHiddenTime).toBe(true);
    expect(result.hiddenMs).toBeGreaterThanOrEqual(30_000);
    expect(result.measurement!.transcodeMs).toBeLessThan(30_000);
  });

  it("KEEPS hidden time in which chunks arrived", async () => {
    // The chunk arrival is what proves the hidden stretch was work. Without
    // this attribution the productive seconds are thrown away and the
    // crossover is inflated.
    const ctx = fakeSeams();
    const { source } = fakeSource(facts, times.slice(0, 2), {
      eachFrame: async (onFrame) => {
        ctx.fireVisibility(true);
        ctx.clock.advance(5_000);
        // Encoding one frame emits a chunk while still hidden.
        await onFrame(1 / 30, 1);
        ctx.fireVisibility(false);
      },
    });
    const result = await runFilePass(
      ctx.seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.hadUnproductiveHiddenTime).toBe(false);
    expect(result.measurement!.transcodeMs).toBeGreaterThanOrEqual(5_000);
  });

  it("unsubscribes from visibility and disposes the source on the error path", async () => {
    const enc = fakeEncoder({ throwOnConfigure: true });
    const ctx = fakeSeams({ encoder: enc });
    const { source, state } = fakeSource(facts, times.slice(0, 2));
    await expect(
      runFilePass(ctx.seams, source, ENCODE_SETTINGS.a, 1, () => {}),
    ).rejects.toThrow("bad config");
    expect(enc.state.closed).toBe(1);
    expect(state.disposed).toBe(1);
    expect(ctx.unsubscribeCount()).toBe(1);
  });

  it("reports progress per frame so a multi-minute run is not silent", async () => {
    const { seams } = fakeSeams();
    const { source } = fakeSource(facts, times.slice(0, 5));
    const onProgress = vi.fn();
    await runFilePass(seams, source, ENCODE_SETTINGS.a, 1, onProgress);
    expect(onProgress).toHaveBeenCalledTimes(5);
    expect(onProgress).toHaveBeenLastCalledWith(5, 300);
  });

  it("awaits flush before reading the total, same as the ceiling pass", async () => {
    const enc = fakeEncoder({ bytesPerFrame: 50, holdBackForFlush: 3 });
    const { seams } = fakeSeams({ encoder: enc });
    const { source } = fakeSource(facts, times.slice(0, 6));
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(enc.state.flushed).toBe(1);
    expect(result.measurement!.encodedBytes).toBe(300);
  });

  it("latches an encoder error mid-file and stops submitting", async () => {
    const enc = fakeEncoder({ errorAfter: 2 });
    const { seams } = fakeSeams({ encoder: enc });
    const { source } = fakeSource(facts, times.slice(0, 50));
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.errored).toBe(true);
    expect(enc.state.encoded).toBe(2);
  });

  it("does NOT assert a frame rate it has not observed", async () => {
    // configure() ran before any frame arrived, so the only rate available was
    // the provisional 30. Passing it told the encoder's rate control the wrong
    // thing for every source that is not 30fps, including the 15fps file in
    // the corpus, and contradicted the provisional value's own docblock.
    const enc = fakeEncoder();
    const configs: unknown[] = [];
    enc.encoder.configure = (config: unknown) => {
      configs.push(config);
    };
    const { seams } = fakeSeams({ encoder: enc });
    const { source } = fakeSource(facts, times.slice(0, 4));
    await runFilePass(seams, source, ENCODE_SETTINGS.a, 1, () => {});
    expect(configs).toHaveLength(1);
    expect(configs[0]).not.toHaveProperty("framerate");
  });

  it("OBSERVES the source rate, and reports null when it could not", async () => {
    // The single expression the whole verdict path rests on, and it had no test
    // of its own: the decision-level tests exercise the CONSUMER of this field
    // and would all pass against a producer that returned a made-up rate.
    const { seams } = fakeSeams();
    const { source } = fakeSource(facts, times.slice(0, 30));
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    // 29 intervals over 29/30 seconds is exactly 30fps.
    expect(result.observedFps).toBeCloseTo(30, 6);
  });

  it("observes 15fps on a 15fps source, not the provisional 30", async () => {
    // A rate returned as the provisional constant would pass the test above by
    // coincidence, because that source really is 30fps.
    const { seams } = fakeSeams();
    const fifteen = Array.from({ length: 30 }, (_, i) => i / 15);
    const { source } = fakeSource(facts, fifteen);
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.observedFps).toBeCloseTo(15, 6);
    expect(result.observedFps).not.toBe(PROVISIONAL_FPS);
  });

  it("reports NULL when only one frame arrived, since there is no interval", async () => {
    // The case that inflated a crossover by orders of magnitude: an encoder
    // dying on the first frame left a fallback count that read as a fraction
    // of a frame per second over a multi-minute clip.
    const { seams } = fakeSeams();
    const { source } = fakeSource(facts, times.slice(0, 1));
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.observedFps).toBeNull();
  });

  it("reports NULL when no frame arrived at all", async () => {
    const { seams } = fakeSeams();
    const { source } = fakeSource(facts, []);
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.observedFps).toBeNull();
  });

  it("reports NULL on every early exit, not just on a short frame run", async () => {
    const { seams } = fakeSeams();
    const { source } = fakeSource(facts, times, {
      load: async () => {
        throw new Error("cannot decode");
      },
    });
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    expect(result.undecodable).toBe(true);
    expect(result.observedFps).toBeNull();
  });

  it("keeps the 352x200 walkthrough at its own size", async () => {
    const probe = vi.fn(async () => ({ supported: true }));
    const { seams } = fakeSeams({ isConfigSupported: probe });
    const { source } = fakeSource(
      { width: 352, height: 200, durationSeconds: 212 },
      times.slice(0, 2),
    );
    await runFilePass(seams, source, ENCODE_SETTINGS.a, 14_333_283, () => {});
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ width: 352, height: 200 }),
    );
  });

  it("derives the frame rate from what the browser presented, not from a guess", async () => {
    // The 15fps outlier. An assumed 30 computed twice the true frame count,
    // put coverage near 0.5, and refused the file with a plausible reason.
    // 15fps means frame N lands at media time N/15.
    const { seams } = fakeSeams();
    const fifteen = Array.from({ length: 30 }, (_, i) => i / 15);
    const { source } = fakeSource(
      { width: 352, height: 200, durationSeconds: 212 },
      fifteen,
    );
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      14_333_283,
      () => {},
    );
    // 29 intervals over 29/15 seconds is exactly 15fps, over a 212s duration.
    expect(result.measurement!.framesExpected).toBe(212 * 15);
  });

  it("reads coverage as HOW MUCH of the video was got through", async () => {
    // The property the observed rate buys: a run that stops halfway leaves the
    // media time short of the duration, and coverage falls out of it.
    const { seams } = fakeSeams();
    // 30fps source, 10s long, but playback stops at 5s.
    const halfway = Array.from({ length: 150 }, (_, i) => i / 30);
    const { source } = fakeSource(facts, halfway);
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    const coverage =
      result.measurement!.framesEncoded / result.measurement!.framesExpected;
    expect(coverage).toBeLessThan(0.55);
    expect(coverage).toBeGreaterThan(0.45);
  });

  it("reads coverage near 1.0 for a COMPLETE 15fps file, not near 0.5", async () => {
    // The positive control for the bug above: without the observed rate this
    // assertion is what failed, and it failed for a file that was perfect.
    const { seams } = fakeSeams();
    const complete = Array.from({ length: 150 }, (_, i) => i / 15);
    const { source } = fakeSource(
      { width: 352, height: 200, durationSeconds: 10 },
      complete,
    );
    const result = await runFilePass(
      seams,
      source,
      ENCODE_SETTINGS.a,
      1,
      () => {},
    );
    const coverage =
      result.measurement!.framesEncoded / result.measurement!.framesExpected;
    expect(coverage).toBeGreaterThan(0.95);
  });
});
