import { describe, expect, it, vi } from "vitest";
import {
  BITRATE_DEGENERACY_TOLERANCE,
  ENCODER_CANDIDATES,
  ENCODE_SETTINGS,
  MIN_FRAME_COVERAGE,
  VERDICT_BANDS,
  bytesPerSecondToMbit,
  ceilingCrossoverBytesPerSecond,
  ceilingFramesPerSecond,
  formatReport,
  frameCoverage,
  looksLikeSourceBitrate,
  pickEncoderConfig,
  pipelinedCrossoverBytesPerSecond,
  ceilingRefusalReason,
  decideOutcome,
  refusalReason,
  sequentialCrossoverBytesPerSecond,
  sourceBitrateBytesPerSecond,
  targetDimensions,
  verdictFromCeiling,
  verdictForRun,
  type Measurement,
  type Outcome,
  type ReportInput,
} from "./compression-probe";

describe("targetDimensions", () => {
  it("scales a 1080p source down to the setting's long edge", () => {
    expect(targetDimensions(1920, 1080, 1280)).toEqual({
      width: 1280,
      height: 720,
    });
  });

  it("NEVER upscales, which is what keeps the 352x200 walkthrough honest", () => {
    // Five of the six client files are 1920x1080 and this one is not. A fixed
    // 1280 target would enlarge it and produce an encode bigger than its own
    // source, which still looks like a measurement.
    expect(targetDimensions(352, 200, 1280)).toEqual({
      width: 352,
      height: 200,
    });
  });

  it("bounds the LONG edge, whichever way round the video is", () => {
    // Portrait: a PM holding the phone upright. The 1080 side is the long one.
    expect(targetDimensions(1080, 1920, 1280)).toEqual({
      width: 720,
      height: 1280,
    });
  });

  it("rounds both edges down to even numbers", () => {
    // H.264's chroma planes are half resolution, so an odd edge is rejected or
    // silently padded, and a pad changes the pixel count the ratio covers.
    const dims = targetDimensions(1919, 1081, 1280);
    expect(dims).not.toBeNull();
    expect(dims!.width % 2).toBe(0);
    expect(dims!.height % 2).toBe(0);
  });

  it("rounds DOWN, so a short edge never exceeds its exact scaled size", () => {
    // A battery showed the previous fixtures here were blind: 1919x1081 and
    // 1000x1000 give identical answers under floor and under nearest, so the
    // "down" half of this claim was unproven.
    //
    // It also corrected WHICH half is reachable. The long edge maps onto
    // maxEdge exactly, so rounding cannot push THAT over; what rounding
    // distorts is the SHORT edge, which then misstates the aspect ratio and
    // the pixel count the compression ratio is computed over.
    //
    // 1000x357 at maxEdge 100 scales the short edge to exactly 35.7. Rounding
    // down to even gives 34; rounding to nearest gives 36.
    expect(targetDimensions(1000, 357, 100)).toEqual({
      width: 100,
      height: 34,
    });
  });

  it("keeps a scaled edge within the requested maximum", () => {
    const dims = targetDimensions(1000, 1000, 999);
    expect(dims!.width).toBeLessThanOrEqual(999);
    expect(dims!.height).toBeLessThanOrEqual(999);
  });

  it("refuses a zero dimension rather than encoding an empty surface", () => {
    // videoWidth === 0 is exactly what a file the device cannot decode looks
    // like. A 0x0 encode would report a wonderful compression ratio.
    expect(targetDimensions(0, 1080, 1280)).toBeNull();
    expect(targetDimensions(1920, 0, 1280)).toBeNull();
  });

  it("refuses non-finite input", () => {
    expect(targetDimensions(Number.NaN, 1080, 1280)).toBeNull();
    expect(targetDimensions(1920, Number.POSITIVE_INFINITY, 1280)).toBeNull();
    expect(targetDimensions(1920, 1080, Number.NaN)).toBeNull();
  });

  it("never returns an edge below 2 for a tiny source", () => {
    const dims = targetDimensions(1, 1, 1280);
    expect(dims).toEqual({ width: 2, height: 2 });
  });
});

describe("pickEncoderConfig", () => {
  const dims = { width: 1280, height: 720 };

  it("returns the first candidate the device accepts", async () => {
    const probe = vi.fn(async (config: { codec: string }) => ({
      supported: config.codec === ENCODER_CANDIDATES[0].codec,
    }));
    const picked = await pickEncoderConfig(probe, dims, 4_000_000);
    expect(picked).toEqual(ENCODER_CANDIDATES[0]);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("keeps walking past a candidate that THROWS", async () => {
    // Engines disagree: an unrecognised codec string is answered with
    // {supported:false} by some and a TypeError by others. If a throw aborted
    // the walk, a device supporting only the third candidate would be reported
    // as having no encoder at all.
    const probe = vi.fn(async (config: { codec: string }) => {
      if (config.codec !== ENCODER_CANDIDATES[2].codec) {
        throw new TypeError("unrecognised codec");
      }
      return { supported: true };
    });
    const picked = await pickEncoderConfig(probe, dims, 4_000_000);
    expect(picked).toEqual(ENCODER_CANDIDATES[2]);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("keeps walking past a candidate that answers supported:false", async () => {
    const probe = vi.fn(async (config: { codec: string }) => ({
      supported: config.codec === ENCODER_CANDIDATES[1].codec,
    }));
    expect(await pickEncoderConfig(probe, dims, 4_000_000)).toEqual(
      ENCODER_CANDIDATES[1],
    );
  });

  it("returns null when the device accepts nothing, which is a real answer", async () => {
    const probe = vi.fn(async () => ({ supported: false }));
    expect(await pickEncoderConfig(probe, dims, 4_000_000)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(ENCODER_CANDIDATES.length);
  });

  it("treats a missing supported field as unsupported, not as truthy", async () => {
    const probe = vi.fn(async () => ({}));
    expect(await pickEncoderConfig(probe, dims, 4_000_000)).toBeNull();
  });

  it("treats undefined as unsupported", async () => {
    const probe = vi.fn(async () => undefined);
    expect(await pickEncoderConfig(probe, dims, 4_000_000)).toBeNull();
  });

  it("tries H.264 Main before Baseline, because that is what was measured", () => {
    // Probed in real Chromium 2026-09-02: avc1.4D401F supported,
    // avc1.42E01E NOT. Backwards from the obvious guess, so the order is a
    // finding rather than a preference.
    const main = ENCODER_CANDIDATES.findIndex((c) => c.codec === "avc1.4D401F");
    const baseline = ENCODER_CANDIDATES.findIndex(
      (c) => c.codec === "avc1.42E01E",
    );
    expect(main).toBeGreaterThanOrEqual(0);
    expect(baseline).toBeGreaterThan(main);
  });

  it("passes the requested dimensions and bitrate through to the probe", async () => {
    const probe = vi.fn(async () => ({ supported: true }));
    await pickEncoderConfig(probe, { width: 352, height: 200 }, 4_000_000);
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ width: 352, height: 200, bitrate: 4_000_000 }),
    );
  });
});

describe("sequentialCrossoverBytesPerSecond", () => {
  it("computes (R-E)/T in seconds", () => {
    // 100MB in, 25MB out, 10s of work: 75MB saved over 10s.
    const value = sequentialCrossoverBytesPerSecond({
      rawBytes: 100_000_000,
      encodedBytes: 25_000_000,
      transcodeMs: 10_000,
    });
    expect(value).toBeCloseTo(7_500_000, 0);
  });

  it("returns 0 when the output GREW, meaning it wins at no bandwidth", () => {
    // Reachable for real: the 352x200 sample re-encoded at 4 Mbit/s is larger
    // than its own 14MB source. A negative number is arithmetically consistent
    // and reads as a speed.
    expect(
      sequentialCrossoverBytesPerSecond({
        rawBytes: 14_333_283,
        encodedBytes: 20_000_000,
        transcodeMs: 5_000,
      }),
    ).toBe(0);
  });

  it("returns 0 when input and output are exactly equal", () => {
    expect(
      sequentialCrossoverBytesPerSecond({
        rawBytes: 1_000,
        encodedBytes: 1_000,
        transcodeMs: 1_000,
      }),
    ).toBe(0);
  });

  it("returns null on a zero elapsed time rather than an infinity", () => {
    // Infinity would render as an unbeatable result. A zero denominator is a
    // broken measurement.
    expect(
      sequentialCrossoverBytesPerSecond({
        rawBytes: 100,
        encodedBytes: 1,
        transcodeMs: 0,
      }),
    ).toBeNull();
  });

  it("returns null on a negative elapsed time", () => {
    expect(
      sequentialCrossoverBytesPerSecond({
        rawBytes: 100,
        encodedBytes: 1,
        transcodeMs: -5,
      }),
    ).toBeNull();
  });

  it("returns null on non-finite input", () => {
    expect(
      sequentialCrossoverBytesPerSecond({
        rawBytes: Number.NaN,
        encodedBytes: 1,
        transcodeMs: 10,
      }),
    ).toBeNull();
    expect(
      sequentialCrossoverBytesPerSecond({
        rawBytes: 100,
        encodedBytes: Number.POSITIVE_INFINITY,
        transcodeMs: 10,
      }),
    ).toBeNull();
  });
});

describe("pipelinedCrossoverBytesPerSecond", () => {
  it("computes R/T, with the encoded size deliberately absent", () => {
    // Once the upload overlaps the encode, the bytes saved stop deciding it and
    // the wait becomes the whole story.
    expect(
      pipelinedCrossoverBytesPerSecond({
        rawBytes: 100_000_000,
        transcodeMs: 10_000,
      }),
    ).toBeCloseTo(10_000_000, 0);
  });

  it("returns null on a zero elapsed time", () => {
    expect(
      pipelinedCrossoverBytesPerSecond({ rawBytes: 100, transcodeMs: 0 }),
    ).toBeNull();
  });
});

describe("the degeneracy this instrument exists to print rather than hide", () => {
  // The six real client walkthroughs: bytes and duration in seconds.
  const CORPUS = [
    { name: "1", rawBytes: 181_924_166, durationSeconds: 87 },
    { name: "2", rawBytes: 105_342_787, durationSeconds: 91 },
    { name: "3", rawBytes: 315_919_143, durationSeconds: 250 },
    { name: "4", rawBytes: 134_139_425, durationSeconds: 117 },
    { name: "5", rawBytes: 14_333_283, durationSeconds: 212 },
    { name: "6", rawBytes: 165_041_638, durationSeconds: 149 },
  ];

  it.each(CORPUS)(
    "flags file $name as degenerate when the pass ran at playback speed",
    ({ rawBytes, durationSeconds }) => {
      // A <video>-driven pass finishes in about the video's own duration, so
      // R/T collapses to the source bitrate identically. Every row of a table
      // built this way is a restatement of how long the video is.
      const transcodeMs = durationSeconds * 1000;
      const pipe = pipelinedCrossoverBytesPerSecond({ rawBytes, transcodeMs });
      const source = sourceBitrateBytesPerSecond({ rawBytes, durationSeconds });
      expect(looksLikeSourceBitrate(pipe, source)).toBe(true);
    },
  );

  it("does NOT flag a pass that genuinely beat playback speed", () => {
    // The positive control for the check above. Without it, a matcher that
    // always returned true would pass all six rows.
    const pipe = pipelinedCrossoverBytesPerSecond({
      rawBytes: 315_919_143,
      transcodeMs: 25_000, // ten times faster than the 250s duration
    });
    const source = sourceBitrateBytesPerSecond({
      rawBytes: 315_919_143,
      durationSeconds: 250,
    });
    expect(looksLikeSourceBitrate(pipe, source)).toBe(false);
  });

  it("tolerates the small mismatch a frame driver produces at the boundaries", () => {
    const source = 1_000_000;
    const justInside = source * (1 + BITRATE_DEGENERACY_TOLERANCE * 0.5);
    const justOutside = source * (1 + BITRATE_DEGENERACY_TOLERANCE * 2);
    expect(looksLikeSourceBitrate(justInside, source)).toBe(true);
    expect(looksLikeSourceBitrate(justOutside, source)).toBe(false);
  });

  it("never flags when either number is missing", () => {
    expect(looksLikeSourceBitrate(null, 1_000_000)).toBe(false);
    expect(looksLikeSourceBitrate(1_000_000, null)).toBe(false);
    expect(looksLikeSourceBitrate(1_000_000, 0)).toBe(false);
  });
});

describe("the ceiling, which is what the verdict actually reads", () => {
  it("turns encoder throughput into frames per second", () => {
    expect(
      ceilingFramesPerSecond({
        framesEncoded: 300,
        elapsedMs: 10_000,
        encodedBytes: 1,
      }),
    ).toBeCloseTo(30, 6);
  });

  it("returns null when nothing was encoded or no time passed", () => {
    expect(
      ceilingFramesPerSecond({
        framesEncoded: 0,
        elapsedMs: 10,
        encodedBytes: 0,
      }),
    ).toBeNull();
    expect(
      ceilingFramesPerSecond({
        framesEncoded: 10,
        elapsedMs: 0,
        encodedBytes: 0,
      }),
    ).toBeNull();
  });

  it("MOVES WITH THE DEVICE, which is the whole reason it replaced R/T", () => {
    // The file is identical in both calls; only the encoder's speed differs.
    // The degenerate number could not tell these two phones apart.
    const file = { rawBytes: 315_919_143, durationSeconds: 250, sourceFps: 30 };
    const slow = ceilingCrossoverBytesPerSecond(
      { framesEncoded: 300, elapsedMs: 10_000, encodedBytes: 1 },
      file,
    );
    const fast = ceilingCrossoverBytesPerSecond(
      { framesEncoded: 3_000, elapsedMs: 10_000, encodedBytes: 1 },
      file,
    );
    expect(slow).not.toBeNull();
    expect(fast).not.toBeNull();
    expect(fast!).toBeCloseTo(slow! * 10, 0);
  });

  it("does NOT move when only the video gets longer at the same bitrate", () => {
    // The complement of the test above, and the property R/T lacked: a longer
    // video at the same rate is the same phone, so the ceiling must not budge.
    const ceiling = { framesEncoded: 900, elapsedMs: 10_000, encodedBytes: 1 };
    const short = ceilingCrossoverBytesPerSecond(ceiling, {
      rawBytes: 100_000_000,
      durationSeconds: 100,
      sourceFps: 30,
    });
    const long = ceilingCrossoverBytesPerSecond(ceiling, {
      rawBytes: 200_000_000,
      durationSeconds: 200,
      sourceFps: 30,
    });
    expect(short).toBeCloseTo(long!, 6);
  });

  it("computes an encoder three times playback speed as three times the rate", () => {
    // 30fps source, encoder at 90fps: the transcode takes a third of the
    // duration, so the crossover is three times the source bitrate.
    const value = ceilingCrossoverBytesPerSecond(
      { framesEncoded: 900, elapsedMs: 10_000, encodedBytes: 1 },
      { rawBytes: 315_919_143, durationSeconds: 250, sourceFps: 30 },
    );
    expect(bytesPerSecondToMbit(value)!).toBeCloseTo(10.11 * 3, 1);
  });

  it("returns null on an unusable file description", () => {
    const ceiling = { framesEncoded: 900, elapsedMs: 10_000, encodedBytes: 1 };
    expect(
      ceilingCrossoverBytesPerSecond(ceiling, {
        rawBytes: 1,
        durationSeconds: 0,
        sourceFps: 30,
      }),
    ).toBeNull();
    expect(
      ceilingCrossoverBytesPerSecond(ceiling, {
        rawBytes: 1,
        durationSeconds: 10,
        sourceFps: 0,
      }),
    ).toBeNull();
  });

  it("is never mistaken for the source bitrate at realistic speeds", () => {
    // The degeneracy check must not fire on the ceiling, or the report would
    // warn about the one number it tells the reader to trust.
    const value = ceilingCrossoverBytesPerSecond(
      { framesEncoded: 1_200, elapsedMs: 10_000, encodedBytes: 1 },
      { rawBytes: 315_919_143, durationSeconds: 250, sourceFps: 30 },
    );
    const source = sourceBitrateBytesPerSecond({
      rawBytes: 315_919_143,
      durationSeconds: 250,
    });
    expect(looksLikeSourceBitrate(value, source)).toBe(false);
  });
});

describe("frameCoverage", () => {
  it("is the fraction encoded of expected", () => {
    expect(frameCoverage({ framesEncoded: 95, framesExpected: 100 })).toBe(
      0.95,
    );
  });

  it("returns null when nothing was expected, rather than dividing by zero", () => {
    expect(frameCoverage({ framesEncoded: 0, framesExpected: 0 })).toBeNull();
  });
});

describe("refusalReason", () => {
  const clean = {
    coverage: 1,
    hadUnproductiveHiddenTime: false,
    encoderErrored: false,
    flushRejected: false,
  };

  it("passes a clean pass", () => {
    expect(refusalReason(clean)).toBeNull();
  });

  it("refuses an encoder error, the only silent wrong-number path here", () => {
    // VideoEncoder's error callback does not reject the awaited loop, so a
    // failure would otherwise land as a short byte total and a crossover that
    // reads BETTER than the truth.
    const reason = refusalReason({ ...clean, encoderErrored: true });
    expect(reason).toContain("error");
  });

  it("names the encoder error even when coverage also collapsed", () => {
    // An errored encoder also drops frames. Reporting the coverage would send
    // the reader after a consequence rather than the cause.
    const reason = refusalReason({
      ...clean,
      encoderErrored: true,
      coverage: 0.2,
    });
    expect(reason).toContain("error");
    expect(reason).not.toContain("percent of the frames");
  });

  it("refuses a rejected flush", () => {
    expect(refusalReason({ ...clean, flushRejected: true })).toContain(
      "did not finish writing",
    );
  });

  it("refuses time spent hidden with nothing being encoded", () => {
    expect(
      refusalReason({ ...clean, hadUnproductiveHiddenTime: true }),
    ).toContain("switched away");
  });

  it("refuses coverage below the floor", () => {
    expect(
      refusalReason({ ...clean, coverage: MIN_FRAME_COVERAGE - 0.01 }),
    ).toContain("percent of the frames");
  });

  it("accepts coverage exactly at the floor", () => {
    expect(
      refusalReason({ ...clean, coverage: MIN_FRAME_COVERAGE }),
    ).toBeNull();
  });

  it("refuses when the expected frame count could not be worked out", () => {
    expect(refusalReason({ ...clean, coverage: null })).toContain(
      "could not be worked out",
    );
  });
});

describe("verdictFromCeiling", () => {
  it("is viable at and above the upper band", () => {
    expect(verdictFromCeiling(VERDICT_BANDS.viableMbit)).toBe("VIABLE");
    expect(verdictFromCeiling(VERDICT_BANDS.viableMbit + 1)).toBe("VIABLE");
  });

  it("is not viable below the lower band", () => {
    expect(verdictFromCeiling(VERDICT_BANDS.notViableMbit - 0.01)).toBe(
      "NOT_VIABLE",
    );
  });

  it("is a caveat between the bands, including exactly at the lower one", () => {
    expect(verdictFromCeiling(VERDICT_BANDS.notViableMbit)).toBe("CAVEAT");
    expect(verdictFromCeiling(25)).toBe("CAVEAT");
  });

  it("is not viable when the ceiling could not be measured at all", () => {
    expect(verdictFromCeiling(null)).toBe("NOT_VIABLE");
  });
});

describe("a short file pass must not take the verdict down with it", () => {
  // Found on production 2026-09-02: four runs in a row, frame coverage 75 to
  // 91 percent, every one returning NOT A RESULT while the benchmark read a
  // clean 22.84 Mbit/s each time. The two gates were one gate, so a decode
  // that could not keep up discarded a measurement that had nothing to do
  // with decoding.

  const cleanCeiling = {
    measured: true,
    hadUnproductiveHiddenTime: false,
    encoderErrored: false,
    flushRejected: false,
  };

  it("does not refuse the verdict for poor FILE coverage", () => {
    expect(ceilingRefusalReason(cleanCeiling)).toBeNull();
    // The same conditions that refuse the file numbers.
    expect(
      refusalReason({
        coverage: 0.783,
        hadUnproductiveHiddenTime: false,
        encoderErrored: false,
        flushRejected: false,
      }),
    ).not.toBeNull();
  });

  it("tells the tester what to do about a short pass", () => {
    // A refusal with no next step burns the one run we get on a real device.
    const reason = refusalReason({
      coverage: 0.783,
      hadUnproductiveHiddenTime: false,
      encoderErrored: false,
      flushRejected: false,
    });
    expect(reason).toContain("shorter clip");
    expect(reason).toContain("encoder speed below is still good");
  });

  it("refuses the verdict when the BENCHMARK itself is unusable", () => {
    expect(
      ceilingRefusalReason({ ...cleanCeiling, encoderErrored: true }),
    ).toContain("error");
    expect(
      ceilingRefusalReason({ ...cleanCeiling, flushRejected: true }),
    ).toContain("did not finish");
    expect(
      ceilingRefusalReason({
        ...cleanCeiling,
        hadUnproductiveHiddenTime: true,
      }),
    ).toContain("switched away");
    expect(
      ceilingRefusalReason({ ...cleanCeiling, measured: false }),
    ).toContain("did not produce a measurement");
  });
});

describe("verdictForRun: the ceiling alone is not enough", () => {
  it("refuses a file the encode made BIGGER, however fast the phone is", () => {
    // Reachable, not hypothetical: the 352x200 walkthrough stays 352x200 under
    // the no-upscale rule and is then re-encoded at 4 Mbit/s, far above what it
    // carries, so the output grows. A grown output cannot beat the original at
    // ANY bandwidth, so no encoder speed can rescue it.
    expect(
      verdictForRun(500, { rawBytes: 14_333_283, encodedBytes: 20_000_000 }),
    ).toBe("NOT_VIABLE");
  });

  it("refuses when the output exactly equals the input", () => {
    expect(verdictForRun(500, { rawBytes: 1_000, encodedBytes: 1_000 })).toBe(
      "NOT_VIABLE",
    );
  });

  it("POSITIVE CONTROL: the same ceiling IS viable when the file shrank", () => {
    // Without this, the two assertions above would pass against a function
    // that returned NOT_VIABLE unconditionally.
    expect(
      verdictForRun(500, { rawBytes: 14_333_283, encodedBytes: 4_000_000 }),
    ).toBe("VIABLE");
  });

  it("falls back to the ceiling when no file was measured", () => {
    // A device that cannot decode the footage still measured its encoder, and
    // that is the most that can be said.
    expect(verdictForRun(500, null)).toBe("VIABLE");
    expect(verdictForRun(1, null)).toBe("NOT_VIABLE");
  });

  it("falls back to the ceiling when nothing was encoded", () => {
    expect(verdictForRun(500, { rawBytes: 100, encodedBytes: 0 })).toBe(
      "VIABLE",
    );
  });

  it("still honours the ceiling bands when the file did shrink", () => {
    const shrank = { rawBytes: 100_000_000, encodedBytes: 10_000_000 };
    expect(verdictForRun(5, shrank)).toBe("NOT_VIABLE");
    expect(verdictForRun(25, shrank)).toBe("CAVEAT");
    expect(verdictForRun(500, shrank)).toBe("VIABLE");
  });
});

describe("bytesPerSecondToMbit", () => {
  it("converts using decimal megabits, as link speeds are quoted", () => {
    expect(bytesPerSecondToMbit(1_250_000)).toBeCloseTo(10, 6);
  });

  it("passes null through", () => {
    expect(bytesPerSecondToMbit(null)).toBeNull();
    expect(bytesPerSecondToMbit(Number.NaN)).toBeNull();
  });
});

describe("formatReport", () => {
  const measurement: Measurement = {
    rawBytes: 315_919_143,
    encodedBytes: 60_000_000,
    transcodeMs: 30_000,
    durationSeconds: 250,
    framesEncoded: 7_480,
    framesExpected: 7_500,
    peakOpenFrames: 3,
  };

  function input(over: Partial<ReportInput> = {}): ReportInput {
    return {
      outcome: { status: "VALID", verdict: "CAVEAT" },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)",
      webCodecsPresent: true,
      secureContext: true,
      encoder: { codec: "avc1.4D401F", label: "H.264 Main" },
      ceilingEncoder: { codec: "avc1.4D401F", label: "H.264 Main" },
      setting: ENCODE_SETTINGS.a,
      frameFormat: "I420",
      file: {
        name: "walkthrough.mov",
        type: "video/quicktime",
        size: 315_919_143,
        lastModified: 1_753_000_000_000,
      },
      measurement,
      fileRefusal: null,
      ceilingBytesPerSecond: 3_000_000,
      ceilingBytesPerSecondB: 2_000_000,
      ceilingEncodedBytes: 5_000_000,
      hiddenMs: 0,
      ...over,
    };
  }

  it("names every field the acceptance criteria ask for", () => {
    const text = formatReport(input());
    for (const field of [
      "RUN STATUS",
      "VERDICT",
      "DEVICE",
      "WEBCODECS",
      "ENCODER (file)",
      "ENCODER (ceil)",
      "SETTING",
      "FRAME FORMAT",
      "RAW BYTES",
      "ENCODED BYTES",
      "PRODUCTIVE",
      "FRAMES",
      "PEAK FRAMES",
      "SEQUENTIAL",
      "PIPELINED",
      "SOURCE RATE",
      "ENCODER CEILING",
    ]) {
      expect(text).toContain(field);
    }
  });

  it("prints the file refusal WHY beside the suppressed crossover", () => {
    const text = formatReport(
      input({
        measurement: null,
        fileRefusal: "Only 78.3 percent of the frames were encoded.",
      }),
    );
    expect(text).toContain("CROSSOVER:     NOT REPORTED");
    expect(text).toContain("WHY:           Only 78.3 percent");
  });

  it("still prints the verdict and the ceiling when the file pass was short", () => {
    // The whole point: a run like this is USABLE. It answers the question the
    // spike asks, and only loses the per-file numbers.
    const text = formatReport(
      input({
        outcome: { status: "VALID", verdict: "CAVEAT" },
        measurement: null,
        fileRefusal: "Only 78.3 percent of the frames were encoded.",
      }),
    );
    expect(text).toContain("RUN STATUS:      VALID");
    expect(text).toContain("VERDICT:         CAVEAT");
    expect(text).toContain("ENCODER CEILING");
    expect(text).not.toContain("NOT A RESULT");
  });

  it("does not reference a ratio line that a suppressed file pass never prints", () => {
    // The audio note said "the ratio below", and a refused file pass prints no
    // RATIO line at all, so the sentence pointed at nothing.
    const text = formatReport(
      input({ measurement: null, fileRefusal: "short" }),
    );
    expect(text).not.toContain("ratio below");
  });

  it("says it measured video only, because the analysis reads the narration", () => {
    // gemini.ts: "Treat narration as the primary signal". A canvas pipeline
    // carries no audio, so a good ratio here is not achievable as-is.
    const text = formatReport(input());
    expect(text).toContain("VIDEO ONLY");
    expect(text).toContain("encodes picture only");
    expect(text).toContain("has to carry");
  });

  it("carries no cookie, session or identity, since it is pasted onto a board", () => {
    const text = formatReport(input());
    expect(text.toLowerCase()).not.toContain("cookie");
    expect(text.toLowerCase()).not.toContain("sid=");
    expect(text.toLowerCase()).not.toContain("session");
  });

  it("puts the refusal on the FIRST line, because chrome does not survive a copy", () => {
    const refused: Outcome = {
      status: "INVALID",
      verdict: "REFUSED",
      reason: "The encoder reported an error part way through.",
    };
    const text = formatReport(input({ outcome: refused }));
    expect(text.split("\n")[0]).toContain("NOT A RESULT");
    expect(text.split("\n")[0]).toContain("INVALID");
  });

  it("omits the file crossover entirely when the pass was refused", () => {
    const refused: Outcome = {
      status: "INVALID",
      verdict: "REFUSED",
      reason: "boom",
    };
    const text = formatReport(input({ outcome: refused }));
    // Assert the LABELLED line, not the bare unit: the decision bands and the
    // ceiling both print Mbit/s legitimately, so searching the whole string
    // for a unit would pass no matter what this branch did.
    expect(text).toContain("CROSSOVER:     NOT REPORTED");
    expect(text).not.toMatch(/^\s*SEQUENTIAL:/m);
    expect(text).not.toMatch(/^\s*PIPELINED:/m);
  });

  it("POSITIVE CONTROL: a valid pass DOES print those lines", () => {
    // Without this, the absence assertions above would pass against a
    // formatReport that never printed a crossover under any circumstances.
    const text = formatReport(input());
    expect(text).toMatch(/^\s*SEQUENTIAL:/m);
    expect(text).toMatch(/^\s*PIPELINED:/m);
    expect(text).not.toContain("CROSSOVER:     NOT REPORTED");
  });

  it("warns loudly when the pipelined figure has collapsed into the source rate", () => {
    const degenerate: Measurement = {
      ...measurement,
      transcodeMs: 250 * 1000, // ran at playback speed
    };
    const text = formatReport(input({ measurement: degenerate }));
    expect(text).toContain("EQUALS THE SOURCE RATE");
    expect(text).toContain("Read the ceiling instead");
  });

  it("POSITIVE CONTROL: a fast pass carries no degeneracy warning", () => {
    const text = formatReport(input());
    expect(text).not.toContain("EQUALS THE SOURCE RATE");
  });

  it("prints the picked file's own facts, so a substituted file is visible", () => {
    // iOS can hand the page a system-converted file rather than the original,
    // which would silently change what was measured.
    const text = formatReport(input());
    expect(text).toContain("FILE BYTES:      315919143");
    expect(text).toContain("video/quicktime");
    expect(text).toContain("walkthrough.mov");
  });

  it("says so plainly when the phone attached no type label", () => {
    const text = formatReport(
      input({
        file: {
          name: "walkthrough.mov",
          type: "",
          size: 10,
          lastModified: 0,
        },
      }),
    );
    expect(text).toContain("the phone said nothing");
  });

  it("prints the second pinned policy, which used to be unreachable", () => {
    // The settings docblock claimed both were measured while nothing in the app
    // could reach the larger one at all.
    const text = formatReport(input());
    expect(text).toContain(`AT SETTING ${ENCODE_SETTINGS.b.name}`);
    expect(text).toContain(String(ENCODE_SETTINGS.b.maxEdge));
  });

  it("attributes the ceiling's encoder separately from the file's", () => {
    // The two passes probe at different shapes and can land on different
    // codecs, so one field would credit the verdict to the wrong one.
    const text = formatReport(
      input({
        encoder: { codec: "avc1.640028", label: "H.264 High" },
        ceilingEncoder: { codec: "avc1.4D401F", label: "H.264 Main" },
      }),
    );
    expect(text).toContain("ENCODER (file):  H.264 High");
    expect(text).toContain("ENCODER (ceil):  H.264 Main");
  });

  it("does not print a stray unit when the ratio could not be computed", () => {
    // The suffix sat outside the ternary, so a zero-byte run printed
    // "not computedx" into the one block a tester pastes into a card.
    const text = formatReport(
      input({ measurement: { ...measurement, encodedBytes: 0 } }),
    );
    expect(text).toContain("RATIO:         not computed");
    expect(text).not.toContain("not computedx");
  });

  it("states that the encoded total is not an on-wire size", () => {
    const text = formatReport(input());
    expect(text).toContain("Not an on-wire size");
  });

  it("says the expected frame count is arithmetic, not a reported figure", () => {
    // No browser API reports a source file's true frame count.
    expect(formatReport(input())).toContain("this is arithmetic");
  });

  it("says the ceiling is the only number a NOT VIABLE verdict may rest on", () => {
    expect(formatReport(input())).toContain(
      "only number a NOT VIABLE verdict may rest on",
    );
  });

  it("reports quality as not measured, never as passed", () => {
    expect(formatReport(input())).toContain("QUALITY:         NOT MEASURED");
  });

  it("survives having no file and no measurement, which is the mount state", () => {
    const text = formatReport(
      input({
        outcome: { status: "PARTIAL", verdict: "REFUSED", reason: "not run" },
        file: null,
        measurement: null,
        ceilingBytesPerSecond: null,
        ceilingBytesPerSecondB: null,
        ceilingEncodedBytes: null,
      }),
    );
    expect(text).toContain("NOT A RESULT");
    expect(text).toContain("CROSSOVER:     NOT REPORTED");
    expect(text).toContain("not reported");
  });
});

describe("decideOutcome: the seam where every leak lived", () => {
  // This wiring used to sit inside a React callback that needs a real
  // VideoEncoder to reach, so the most defect-dense code in the feature was the
  // only code with no tests. Two independent reviewers plus a triage pass found
  // four ways a file-side fault reached the verdict. Each is a case below.

  const CLEAN_CEILING = {
    framesEncoded: 900,
    elapsedMs: 10_000,
    encodedBytes: 5_000,
  };
  const NO_FAULT = {
    measured: true,
    hadUnproductiveHiddenTime: false,
    encoderErrored: false,
    flushRejected: false,
  };
  const CLEAN_FILE = {
    coverage: 1,
    hadUnproductiveHiddenTime: false,
    encoderErrored: false,
    flushRejected: false,
  };
  const MEASUREMENT = {
    rawBytes: 315_919_143,
    encodedBytes: 60_000_000,
    transcodeMs: 30_000,
    durationSeconds: 250,
    framesEncoded: 7_480,
    framesExpected: 7_500,
    peakOpenFrames: 3,
  };

  function decide(over = {}) {
    return decideOutcome({
      ceiling: CLEAN_CEILING,
      ceilingFault: NO_FAULT,
      ceilingB: CLEAN_CEILING,
      ceilingBFault: NO_FAULT,
      measurement: MEASUREMENT,
      observedFps: 30,
      undecodable: false,
      fileFault: CLEAN_FILE,
      ...over,
    });
  }

  it("gives a real verdict for a clean run", () => {
    const d = decide();
    expect(d.outcome.status).toBe("VALID");
    // The exact band, not merely "not refused", which three of the four
    // possible values would satisfy.
    expect(d.outcome.verdict).toBe("CAVEAT");
    expect(d.ceilingBytesPerSecond).not.toBeNull();
    expect(d.measurement).not.toBeNull();
  });

  it("KEEPS the verdict when only the file pass was short", () => {
    // The reason this whole change exists. Four production runs in a row lost a
    // clean benchmark to a decode that could not keep up.
    const d = decide({ fileFault: { ...CLEAN_FILE, coverage: 0.783 } });
    expect(d.outcome.status).toBe("VALID");
    expect(d.outcome.verdict).not.toBe("REFUSED");
    expect(d.fileRefusal).toContain("shorter clip");
    // ...and suppresses the untrustworthy file numbers while doing it.
    expect(d.measurement).toBeNull();
    expect(d.ceilingBytesPerSecond).not.toBeNull();
  });

  it("returns PARTIAL and REFUSED, not NOT_VIABLE, when the file could not be described", () => {
    // The regression the first version of this split introduced, and the one
    // both bots missed. A null crossover fell through to verdictFromCeiling,
    // whose contract says null means the BENCHMARK failed, so an undecodable
    // file produced the strongest negative conclusion available, at status
    // VALID, with no crossover printed beside it.
    const d = decide({
      measurement: null,
      observedFps: null,
      undecodable: true,
    });
    expect(d.outcome.status).toBe("PARTIAL");
    expect(d.outcome.verdict).toBe("REFUSED");
    expect(d.ceilingBytesPerSecond).toBeNull();
  });

  it("REFUSES when no source rate was observed, instead of inflating the crossover", () => {
    // A file pass that dies on its first frame leaves an expected-frame count
    // of 1. Over a multi-minute clip that reads as a fraction of a frame per
    // second, which inflates the crossover by orders of magnitude straight
    // into VIABLE.
    const d = decide({
      observedFps: null,
      measurement: { ...MEASUREMENT, framesEncoded: 1, framesExpected: 1 },
      fileFault: { ...CLEAN_FILE, encoderErrored: true },
    });
    expect(d.outcome.verdict).toBe("REFUSED");
    expect(d.ceilingBytesPerSecond).toBeNull();
  });

  it("POSITIVE CONTROL: an observed rate DOES produce a crossover", () => {
    // Without this the two refusals above would pass against a decideOutcome
    // that never computed a crossover at all.
    expect(decide({ observedFps: 30 }).ceilingBytesPerSecond).not.toBeNull();
  });

  it("keeps the grown-file downgrade even when the file pass is untrusted", () => {
    // A short pass UNDER-reports the encoded size, so a total that already
    // exceeds the source on a partial pass exceeds it on a complete one too.
    // Withholding the measurement threw that conclusive downgrade away.
    //
    // THE FIXTURE IS THE INSTRUMENT HERE. An earlier version used a file whose
    // ceiling already landed under the not-viable floor, so this assertion
    // passed whether the downgrade fired or not, and a mutation battery walked
    // two mutants straight past it. These numbers put the two in opposition:
    // the ceiling alone says VIABLE, and only the grown file pulls it down.
    const grown = {
      ...MEASUREMENT,
      rawBytes: 600_000_000,
      encodedBytes: 700_000_000,
    };
    const ceilingAlone = decide({
      measurement: { ...grown, encodedBytes: 1_000 },
    });
    expect(ceilingAlone.outcome.verdict).toBe("VIABLE");

    const d = decide({
      fileFault: { ...CLEAN_FILE, coverage: 0.5 },
      measurement: grown,
    });
    expect(d.outcome.status).toBe("VALID");
    expect(d.outcome.verdict).toBe("NOT_VIABLE");
    // Still suppressed in the report, because the NUMBERS are untrustworthy
    // even though the inequality is not.
    expect(d.measurement).toBeNull();
  });

  it("lets the BENCHMARK's own faults refuse the verdict", () => {
    for (const fault of [
      { encoderErrored: true },
      { flushRejected: true },
      { hadUnproductiveHiddenTime: true },
      { measured: false },
    ]) {
      const d = decide({ ceilingFault: { ...NO_FAULT, ...fault } });
      expect(d.outcome.status).toBe("INVALID");
      expect(d.outcome.verdict).toBe("REFUSED");
    }
  });

  it("names the BENCHMARK as the fault when both refusals apply at once", () => {
    // The shape production actually produces, and the one the loop above
    // cannot: a failed benchmark has no ceiling, so `measured` is false AND
    // the crossover is missing, so both refusals fire together. Reordering
    // them left the status merely wrong and the REASON factually false, since
    // it blamed a video that was fine for a benchmark that never ran.
    const d = decide({
      ceiling: null,
      ceilingFault: { ...NO_FAULT, measured: false, encoderErrored: true },
    });
    expect(d.outcome.status).toBe("INVALID");
    expect(d.outcome.verdict).toBe("REFUSED");
    expect(d.outcome).toHaveProperty("reason");
    const reason = (d.outcome as { reason: string }).reason;
    expect(reason).toContain("during the benchmark");
    expect(reason).not.toContain("never played far enough");
  });

  it("suppresses the comparison number when THAT pass failed", () => {
    // Its faults must not refuse the verdict, and must not print a figure with
    // nothing saying it was short either.
    const d = decide({ ceilingBFault: { ...NO_FAULT, encoderErrored: true } });
    expect(d.outcome.status).toBe("VALID");
    expect(d.ceilingBytesPerSecondB).toBeNull();
    expect(d.ceilingBytesPerSecond).not.toBeNull();
  });

  it("does NOT let the comparison benchmark refuse the verdict", () => {
    // Pass B prints one line and feeds nothing the verdict reads. Letting its
    // faults refuse the answer was the same over-coupling, one level down.
    const d = decide({ ceilingB: null });
    expect(d.outcome.status).toBe("VALID");
    expect(d.ceilingBytesPerSecondB).toBeNull();
    expect(d.ceilingBytesPerSecond).not.toBeNull();
  });

  it("reports the COMPARISON pass's own speed, not a copy of the first", () => {
    // Every fixture handed B the same object as A, so nothing noticed when the
    // comparison line was computed from pass A instead. That prints one number
    // twice under two labels and destroys the only thing the line is for.
    const d = decide({
      ceilingB: { framesEncoded: 450, elapsedMs: 10_000, encodedBytes: 5_000 },
    });
    expect(d.ceilingBytesPerSecond).not.toBeNull();
    expect(d.ceilingBytesPerSecondB).not.toBeNull();
    // Half the frames in the same time is half the throughput.
    expect(d.ceilingBytesPerSecondB!).toBeCloseTo(
      d.ceilingBytesPerSecond! / 2,
      0,
    );
  });

  it("refuses when the container reported no duration", () => {
    const d = decide({ measurement: { ...MEASUREMENT, durationSeconds: 0 } });
    expect(d.outcome.verdict).toBe("REFUSED");
  });
});
