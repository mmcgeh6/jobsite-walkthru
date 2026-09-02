/**
 * The arithmetic and the vocabulary behind the in-browser compression
 * measurement. Pure: nothing here touches a browser global, so all of it runs
 * under vitest while the parts that need a real codec live in
 * `compression-run.ts`.
 *
 * WHAT THIS MEASUREMENT IS FOR. The architecture record says the answer to
 * large walkthrough uploads is compressing them on the phone before they leave.
 * Nobody had checked the phone can do it. Two of the three original reasons to
 * want it have since closed on their own: the server no longer buffers a whole
 * video (it streams by path, so peak memory is flat in file size), and the
 * client's storage is not scarce. What is left is time to finish on a jobsite
 * connection, which is the only thing this measures.
 *
 * WHY A BANDWIDTH AND NOT A RATIO. Compression makes finishing SLOWER before it
 * makes it faster, because every encode second is paid before a byte leaves the
 * phone. So a ratio cannot answer the question and a bandwidth can: below some
 * link speed the bytes saved are worth the wait, above it they are not. A 4x
 * ratio is worthless if the encode takes three minutes; 1.5x is decisive if it
 * takes eight seconds.
 *
 * THE TRAP THIS MODULE EXISTS TO PRINT RATHER THAN HIDE. See
 * `looksLikeSourceBitrate`. When the frame driver runs at playback speed, the
 * pipelined crossover degenerates into the source file's own average bitrate,
 * identically, and stops describing the device at all. Measured against the six
 * real walkthroughs it agreed to two decimal places in all six. That is why the
 * synthetic ceiling pass, not the file pass, is what a negative verdict may be
 * concluded from.
 */

/** Bits in a byte, named because the report mixes both units. */
const BITS_PER_BYTE = 8;
const BITS_PER_MEGABIT = 1_000_000;

/**
 * How complete a pass must be before its numbers may be read at all.
 *
 * Dropped frames shrink the encoded total, and the encoded total is in the
 * numerator of the sequential crossover, so an incomplete pass reports a BETTER
 * result than a complete one. That is the wrong direction for a defect to fail
 * in, and it is why this gate refuses rather than annotates.
 */
export const MIN_FRAME_COVERAGE = 0.95;

/**
 * Within this fraction, the crossover and the source bitrate are the same
 * number and the pass has measured its own apparatus.
 *
 * 2% rather than an exact equality because the frame driver misses the first
 * and last frame boundaries, so the agreement is arithmetic rather than
 * bit-exact.
 */
export const BITRATE_DEGENERACY_TOLERANCE = 0.02;

/**
 * Encoder configurations to try, in order, and the order carries information.
 *
 * H.264 Main is first because it is the one measured to work: probed in real
 * Chromium on 2026-09-02, `avc1.4D401F` reported supported and
 * `avc1.42E01E` (Baseline) did NOT. Baseline being the more conservative
 * profile makes that backwards from the obvious guess, which is exactly why
 * this is a list to walk rather than a constant to assume.
 */
export const ENCODER_CANDIDATES: readonly EncoderCandidate[] = [
  { codec: "avc1.4D401F", label: "H.264 Main" },
  { codec: "avc1.640028", label: "H.264 High" },
  { codec: "avc1.42E01E", label: "H.264 Baseline" },
  { codec: "hvc1.1.6.L93.B0", label: "HEVC Main" },
];

export type EncoderCandidate = { codec: string; label: string };

/**
 * The two encode policies, pinned.
 *
 * Before this was pinned the encoded size was a free parameter, which made the
 * whole verdict a function of an unwritten choice: any answer could be produced
 * by picking a bitrate.
 *
 * WHAT IS ACTUALLY MEASURED AT EACH, because an earlier version of this comment
 * claimed both were measured in full while nothing in the app could reach B at
 * all. The CEILING runs at both, since it is a fixed frame count and costs
 * seconds. The FILE pass runs at A only, since it costs the length of the video
 * and the tester has one run on a real device. So B answers "is the encoder
 * fast enough at the larger policy" and A answers everything else.
 */
export const ENCODE_SETTINGS = {
  a: { name: "A", maxEdge: 1280, bitrate: 4_000_000, keyframeIntervalMs: 2000 },
  b: { name: "B", maxEdge: 1920, bitrate: 8_000_000, keyframeIntervalMs: 2000 },
} as const;

export type EncodeSetting =
  (typeof ENCODE_SETTINGS)[keyof typeof ENCODE_SETTINGS];

/**
 * Whether a pass may be read, kept deliberately separate from what it decided.
 *
 * These two axes collided in an earlier draft, where one section said REFUSED
 * for the conditions another called INVALID or PARTIAL. Splitting them makes
 * the one outcome that closes this work cleanly, a trustworthy pass that says
 * compression does not pay, expressible without looking like a failure.
 */
export type RunStatus = "VALID" | "INVALID" | "PARTIAL" | "RECOVERED_PARTIAL";

/** What a readable pass concluded. `REFUSED` is what an unreadable one yields. */
export type DecisionVerdict = "VIABLE" | "CAVEAT" | "NOT_VIABLE" | "REFUSED";

/**
 * A discriminated union rather than two independent fields, so the combination
 * that must never exist cannot be built.
 *
 * `VALID` carries a real verdict; anything else carries `REFUSED` and no
 * crossover at all. Writing it this way means a caller cannot construct
 * "invalid, and also viable" even by accident, which a pair of loose fields
 * would allow and only a test would catch.
 */
export type Outcome =
  | { status: "VALID"; verdict: Exclude<DecisionVerdict, "REFUSED"> }
  | {
      status: Exclude<RunStatus, "VALID">;
      verdict: "REFUSED";
      /** Why it may not be read, in the tester's words, not an error code. */
      reason: string;
    };

/**
 * The size and shape of a target frame, or null when the source told us nothing
 * usable.
 */
export type TargetDimensions = { width: number; height: number };

/**
 * Scale a source frame to fit inside `maxEdge`, without ever growing it.
 *
 * NEVER UPSCALES, and that is not defensive tidiness. Five of the six client
 * walkthroughs are 1920x1080 but the sixth is 352x200, and a fixed 1280 target
 * would enlarge it, produce an encoded file LARGER than its source, and make
 * that row's crossover meaningless while still looking like a measurement.
 *
 * Both edges are rounded to even numbers because H.264's chroma planes are
 * half resolution, so an odd edge is either rejected outright or silently
 * padded, and a silent pad changes the pixel count the ratio is computed over.
 *
 * A zero or non-finite dimension returns null instead of a 0x0 frame:
 * `videoWidth === 0` is precisely what a video the device cannot decode looks
 * like, and that has to surface as a refusal rather than encode an empty
 * surface and report a wonderful compression ratio.
 */
export function targetDimensions(
  srcWidth: number,
  srcHeight: number,
  maxEdge: number,
): TargetDimensions | null {
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    !Number.isFinite(maxEdge) ||
    srcWidth <= 0 ||
    srcHeight <= 0 ||
    maxEdge <= 0
  ) {
    return null;
  }

  const longEdge = Math.max(srcWidth, srcHeight);
  // Never above 1: that is the no-upscale rule, and it is the whole reason the
  // 352x200 sample stays 352x200.
  const scale = Math.min(1, maxEdge / longEdge);

  const width = toEvenAtLeastTwo(srcWidth * scale);
  const height = toEvenAtLeastTwo(srcHeight * scale);
  return { width, height };
}

/**
 * Round down to an even number, with a floor of 2.
 *
 * DOWN rather than to nearest, and a mutation battery corrected which half of
 * that matters. The long edge maps onto `maxEdge` exactly, so rounding can
 * never push THAT over and the upscale rule is not what is at stake. What
 * nearest-rounding distorts is the SHORT edge, which comes out above its exact
 * scaled size, misstates the aspect ratio, and inflates the pixel count the
 * compression ratio is computed over. An earlier version of this comment named
 * the wrong risk and had no fixture that could tell the two apart.
 *
 * The floor of 2 stops a very small source scaling to zero, which would be a
 * 0x0 encode wearing a valid-looking result.
 */
function toEvenAtLeastTwo(value: number): number {
  const floored = Math.floor(value);
  const even = floored - (floored % 2);
  return Math.max(2, even);
}

/**
 * Walk the candidates and return the first the device accepts.
 *
 * Takes the probe as an argument rather than reaching for `VideoEncoder`, which
 * is what lets the walk be tested without a codec.
 *
 * A THROWN rejection counts as unsupported and the walk continues. Engines
 * disagree here: some answer an unrecognised codec string with
 * `{supported: false}` and some throw a TypeError, and if one behaviour aborted
 * the walk then a device that supports the third candidate would be reported as
 * having no encoder at all.
 */
export async function pickEncoderConfig(
  isSupported: (config: {
    codec: string;
    width: number;
    height: number;
    bitrate: number;
    framerate?: number;
  }) => Promise<{ supported?: boolean } | undefined>,
  dims: TargetDimensions,
  bitrate: number,
  candidates: readonly EncoderCandidate[] = ENCODER_CANDIDATES,
): Promise<EncoderCandidate | null> {
  for (const candidate of candidates) {
    try {
      const answer = await isSupported({
        codec: candidate.codec,
        width: dims.width,
        height: dims.height,
        bitrate,
      });
      if (answer?.supported === true) {
        return candidate;
      }
    } catch {
      // An unrecognised codec string. Not this device's answer for the whole
      // list, so keep walking.
    }
  }
  return null;
}

/** Everything a completed pass measured, before any verdict is drawn from it. */
export type Measurement = {
  /** Bytes of the file the tester picked. */
  rawBytes: number;
  /** Summed encoded chunk bytes. NOT an on-wire size, see `formatReport`. */
  encodedBytes: number;
  /** Milliseconds of PRODUCTIVE time, hidden-and-idle intervals excluded. */
  transcodeMs: number;
  /** Source duration in seconds, as the container reported it. */
  durationSeconds: number;
  framesEncoded: number;
  framesExpected: number;
  /** Highest number of `VideoFrame`s alive at once, the memory question. */
  peakOpenFrames: number;
};

/**
 * Bytes per second below which compressing then uploading SEQUENTIALLY beats
 * uploading raw.
 *
 * Raw finishes in `R/B`. Encode-then-upload finishes in `T + E/B`. Compression
 * wins when `T + E/B < R/B`, so `T < (R-E)/B`, so `B < (R-E)/T`.
 *
 * `encodedBytes >= rawBytes` returns 0, meaning "wins at no bandwidth at all",
 * which is the truth for a file that grew. A negative number would be
 * arithmetically consistent and would read as a speed.
 *
 * A non-positive `transcodeMs` returns null. A zero denominator is a broken
 * measurement, not an infinite crossover, and the difference matters because
 * infinity would render as an unbeatable result.
 */
export function sequentialCrossoverBytesPerSecond(
  m: Pick<Measurement, "rawBytes" | "encodedBytes" | "transcodeMs">,
): number | null {
  if (!positiveFinite(m.transcodeMs)) return null;
  if (!nonNegativeFinite(m.rawBytes) || !nonNegativeFinite(m.encodedBytes)) {
    return null;
  }
  if (m.encodedBytes >= m.rawBytes) return 0;
  return (m.rawBytes - m.encodedBytes) / (m.transcodeMs / 1000);
}

/**
 * Bytes per second below which a PIPELINED implementation beats raw upload.
 *
 * An implementation that muxes incrementally and uploads while it encodes
 * finishes in about `max(T, E/B)` rather than the sum. In the encode-bound
 * regime that wins when `T < R/B`, so `B < R/T`. Note `E` is absent: once the
 * upload overlaps the encode, the bytes saved stop being what decides it and
 * the wait becomes the whole story.
 *
 * READ `looksLikeSourceBitrate` BEFORE TRUSTING THIS NUMBER. `R/T` is the
 * source bitrate whenever `T` is the playback duration, which is what a
 * `<video>`-driven pass produces, and then this says nothing about the device.
 */
export function pipelinedCrossoverBytesPerSecond(
  m: Pick<Measurement, "rawBytes" | "transcodeMs">,
): number | null {
  if (!positiveFinite(m.transcodeMs)) return null;
  if (!nonNegativeFinite(m.rawBytes)) return null;
  return m.rawBytes / (m.transcodeMs / 1000);
}

/** What the synthetic no-decode benchmark measured. */
export type Ceiling = {
  framesEncoded: number;
  elapsedMs: number;
  encodedBytes: number;
};

/**
 * Frames per second the encoder managed with nothing else in its way.
 *
 * The synthetic pass feeds it generated frames, so no decoder, no container and
 * no file reading are in the number. It is the encoder's own throughput.
 */
export function ceilingFramesPerSecond(c: Ceiling): number | null {
  if (!positiveFinite(c.elapsedMs)) return null;
  if (!positiveFinite(c.framesEncoded)) return null;
  return c.framesEncoded / (c.elapsedMs / 1000);
}

/**
 * The crossover a file WOULD have if only the encoder's speed limited it.
 *
 * This is the number the verdict reads, and the derivation is the point. A file
 * of duration `D` at `F` frames per second holds `D*F` frames. An encoder that
 * manages `ceilingFps` clears them in `T_min = D*F/ceilingFps`, which is the
 * fastest any design on this device could go, demux path included. Feed that
 * `T_min` into the pipelined form and the crossover is `R/T_min`.
 *
 * WHY THIS AND NOT THE FILE PASS. `R/T` from a playback-driven pass equals the
 * source bitrate identically, so it cannot say anything about the device. This
 * one has the device's own measured throughput in it, and no playback duration,
 * so it moves when the phone is faster and does not move when the video is
 * longer.
 *
 * It is an UPPER BOUND, deliberately. A real implementation also has to decode,
 * and decoding is not free. So a value here below the not-viable band is
 * decisive against compression, while a value above the viable band only says
 * the encoder is not what would stop it.
 */
export function ceilingCrossoverBytesPerSecond(
  ceiling: Ceiling,
  file: { rawBytes: number; durationSeconds: number; sourceFps: number },
): number | null {
  const fps = ceilingFramesPerSecond(ceiling);
  if (fps === null) return null;
  if (
    !positiveFinite(file.durationSeconds) ||
    !positiveFinite(file.sourceFps) ||
    !nonNegativeFinite(file.rawBytes)
  ) {
    return null;
  }
  const minimumSeconds = (file.durationSeconds * file.sourceFps) / fps;
  if (!positiveFinite(minimumSeconds)) return null;
  return file.rawBytes / minimumSeconds;
}

/**
 * The source file's own average bitrate, in bytes per second.
 *
 * Present so the report can print it beside the crossover. It is the control
 * that reveals a degenerate measurement, and without it a table of six source
 * bitrates is indistinguishable from a table of six results.
 */
export function sourceBitrateBytesPerSecond(
  m: Pick<Measurement, "rawBytes" | "durationSeconds">,
): number | null {
  if (!positiveFinite(m.durationSeconds)) return null;
  if (!nonNegativeFinite(m.rawBytes)) return null;
  return m.rawBytes / m.durationSeconds;
}

/**
 * Whether the pipelined crossover has collapsed into the source bitrate.
 *
 * True means the pass measured how long the video is, not how fast the phone
 * is, and the number must not be read as a result. Verified against the real
 * corpus: with a playback-rate driver the two agreed to two decimals on all six
 * walkthroughs.
 */
export function looksLikeSourceBitrate(
  crossover: number | null,
  sourceBitrate: number | null,
  tolerance: number = BITRATE_DEGENERACY_TOLERANCE,
): boolean {
  if (crossover === null || sourceBitrate === null) return false;
  if (sourceBitrate <= 0) return false;
  return Math.abs(crossover - sourceBitrate) / sourceBitrate <= tolerance;
}

/** Fraction of the frames the pass was expected to encode that it did encode. */
export function frameCoverage(
  m: Pick<Measurement, "framesEncoded" | "framesExpected">,
): number | null {
  if (!positiveFinite(m.framesExpected)) return null;
  if (!nonNegativeFinite(m.framesEncoded)) return null;
  return m.framesEncoded / m.framesExpected;
}

/**
 * Why the FILE measurement may not be read, separately from the verdict.
 *
 * THESE TWO WERE ONE CHECK AND THAT WAS WRONG. The verdict rests on the
 * synthetic benchmark, which needs no decoding; the file numbers rest on a
 * decode that may drop frames. Coupling them meant a dropped frame in the file
 * pass threw away a benchmark that had measured perfectly, and the page then
 * reported nothing at all.
 *
 * Measured on production 2026-09-02: four runs in a row, frame coverage 75 to
 * 91 percent, every one returning NOT A RESULT while the ceiling read a clean
 * 22.84 Mbit/s each time. The tester would have sent back four refusals and
 * the question would still be open.
 *
 * So a short file pass now suppresses the FILE lines and leaves the verdict
 * standing on the ceiling, which is exactly what this module already said in
 * words: the file pass may downgrade a verdict, never establish one.
 */
export type FileRefusalInput = {
  coverage: number | null;
  /** True when any interval was hidden with no chunk arriving in it. */
  hadUnproductiveHiddenTime: boolean;
  encoderErrored: boolean;
  flushRejected: boolean;
};

/**
 * Why the FILE numbers may not be read, or null when they may.
 *
 * Ordered most-fundamental first so the message names the root fault rather
 * than a consequence of it: an encoder that errored also has poor coverage, and
 * reporting the coverage would send the reader after the wrong thing.
 *
 * A reason here suppresses the file lines. It does NOT refuse the verdict: see
 * `ceilingRefusalReason` for what does.
 */
export function refusalReason(input: FileRefusalInput): string | null {
  if (input.encoderErrored) {
    return "The encoder reported an error part way through, so the byte total is short and the result would read better than the truth.";
  }
  if (input.flushRejected) {
    return "The encoder did not finish writing its last frames, so the byte total is incomplete.";
  }
  if (input.hadUnproductiveHiddenTime) {
    return "The screen switched away while nothing was being encoded, so the elapsed time includes waiting that was not work.";
  }
  if (input.coverage === null) {
    return "The number of frames to expect could not be worked out, so there is nothing to check the result against.";
  }
  if (input.coverage < MIN_FRAME_COVERAGE) {
    return `Only ${(input.coverage * 100).toFixed(1)} percent of the frames were encoded, which usually means this phone could not decode the video as fast as it plays. The encoder speed below is still good; a shorter clip may complete.`;
  }
  return null;
}

/** Why the VERDICT may not be read. Only the synthetic benchmark can spoil it. */
export type CeilingRefusalInput = {
  measured: boolean;
  hadUnproductiveHiddenTime: boolean;
  encoderErrored: boolean;
  flushRejected: boolean;
};

/**
 * Why the verdict may not be read, or null when it may.
 *
 * Deliberately narrow. The benchmark encodes generated frames, so nothing about
 * the picked video, its container, its frame rate or how fast this device can
 * DECODE it can reach these numbers. Only the benchmark's own faults can.
 */
export function ceilingRefusalReason(
  input: CeilingRefusalInput,
): string | null {
  if (input.encoderErrored) {
    return "The encoder reported an error during the benchmark, so its speed reads higher than the truth.";
  }
  if (input.flushRejected) {
    return "The encoder did not finish writing the benchmark's last frames.";
  }
  if (input.hadUnproductiveHiddenTime) {
    return "The screen switched away during the benchmark while nothing was being encoded, so its elapsed time includes waiting that was not work.";
  }
  if (!input.measured) {
    return "The benchmark did not produce a measurement on this device.";
  }
  return null;
}

/**
 * The bands, written down BEFORE any number existed, so the verdict could not
 * be picked to suit the measurement.
 *
 * Judged on the CEILING crossover rather than the file pass. That is a change
 * from the first draft and it needs its reason on the record: `R/T` from a
 * playback-driven pass is the source bitrate identically, by algebra and
 * regardless of outcome, so it cannot inform the decision under any result.
 * Dropping a quantity that provably carries no information is not moving the
 * threshold, and no threshold moved.
 */
export const VERDICT_BANDS = {
  /** At or above this, compression wins on essentially any mobile link. */
  viableMbit: 50,
  /** Below this, it only helps where the upload was failing anyway. */
  notViableMbit: 10,
} as const;

/**
 * Turn a ceiling crossover into a verdict.
 *
 * `null` is `NOT_VIABLE` only when the ceiling itself could not be measured,
 * which is a real answer about the device, and callers pass the refusal path
 * instead when the pass was unreadable.
 */
export function verdictFromCeiling(
  ceilingMbit: number | null,
): Exclude<DecisionVerdict, "REFUSED"> {
  if (ceilingMbit === null) return "NOT_VIABLE";
  if (ceilingMbit >= VERDICT_BANDS.viableMbit) return "VIABLE";
  if (ceilingMbit < VERDICT_BANDS.notViableMbit) return "NOT_VIABLE";
  return "CAVEAT";
}

/**
 * The verdict a whole run supports: the ceiling band, floored by whether the
 * encode actually made the file smaller.
 *
 * THE CEILING ALONE IS NOT ENOUGH, and reading it alone was a real defect. The
 * crossover asks whether the device is fast enough; it does not ask whether
 * there are any bytes to save. Those come apart on a file already smaller than
 * the target bitrate would produce, which is not hypothetical: the 352x200
 * walkthrough in the corpus stays 352x200 by the no-upscale rule and is then
 * re-encoded at 4 Mbit/s, far above what it carries, so the output GROWS.
 *
 * When the output is at least as large as the input, uploading it cannot beat
 * uploading the original at ANY bandwidth, so no encoder speed can rescue it
 * and the honest answer is NOT VIABLE however fast the phone turned out to be.
 * Without this the page could print VIABLE, whose band is documented as
 * "compression wins on essentially any mobile link", about a file compression
 * makes bigger.
 *
 * A run with no file measurement (the device could not decode it) falls back to
 * the ceiling alone, which is the most that can be said.
 */
export function verdictForRun(
  ceilingMbit: number | null,
  measurement: Pick<Measurement, "rawBytes" | "encodedBytes"> | null,
): Exclude<DecisionVerdict, "REFUSED"> {
  const fromCeiling = verdictFromCeiling(ceilingMbit);
  if (measurement === null) return fromCeiling;
  if (!Number.isFinite(measurement.encodedBytes)) return fromCeiling;
  if (measurement.encodedBytes <= 0) return fromCeiling;
  if (measurement.encodedBytes >= measurement.rawBytes) return "NOT_VIABLE";
  return fromCeiling;
}

export function bytesPerSecondToMbit(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return (value * BITS_PER_BYTE) / BITS_PER_MEGABIT;
}

function positiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function nonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMbit(value: number | null): string {
  const mbit = bytesPerSecondToMbit(value);
  return mbit === null ? "not reported" : `${mbit.toFixed(2)} Mbit/s`;
}

/** What the picked file said about itself, printed so a substitution shows up. */
export type PickedFileFacts = {
  name: string;
  type: string;
  size: number;
  lastModified: number;
};

export type ReportInput = {
  outcome: Outcome;
  userAgent: string;
  webCodecsPresent: boolean;
  secureContext: boolean;
  /** The encoder the FILE pass accepted. May differ from the ceiling's. */
  encoder: EncoderCandidate | null;
  /**
   * The encoder the CEILING pass accepted, reported separately.
   *
   * The two passes probe at different shapes, a square at the setting's long
   * edge against a source-shaped frame, and the candidate list is walked per
   * call, so a device whose support depends on shape can legitimately land on
   * different codecs. Collapsing them into one field attributed the file pass's
   * encoder to a verdict computed from the ceiling's.
   */
  ceilingEncoder: EncoderCandidate | null;
  setting: EncodeSetting;
  frameFormat: string | null;
  file: PickedFileFacts | null;
  measurement: Measurement | null;
  /**
   * Why the file numbers were suppressed, when they were.
   *
   * Separate from the outcome's own reason: the file pass can be unusable while
   * the verdict stands, which is the common case on a device that decodes
   * slower than it plays.
   */
  fileRefusal: string | null;
  /** Ceiling pass, bytes per second, from the synthetic no-decode benchmark. */
  ceilingBytesPerSecond: number | null;
  /** The same benchmark at the larger pinned policy, for comparison only. */
  ceilingBytesPerSecondB: number | null;
  /** Ceiling pass encoded output, for the record. */
  ceilingEncodedBytes: number | null;
  hiddenMs: number;
};

/**
 * The one block of text the tester copies out and pastes into a card.
 *
 * THE REFUSAL IS THE FIRST LINE, not page decoration. Page chrome does not
 * survive a copy, and the copy is the only part of this that travels anywhere,
 * so a caveat rendered next to the text would be lost at exactly the moment it
 * mattered.
 *
 * A refused pass prints no crossover at all. `CROSSOVER: NOT REPORTED` rather
 * than a number with a warning beside it, because a number in a paste is read
 * as a result no matter what surrounds it.
 *
 * Carries no cookie, no session and no identity. It is pasted into a shared
 * board.
 */
export function formatReport(input: ReportInput): string {
  const lines: string[] = [];
  const { outcome, measurement } = input;

  if (outcome.status !== "VALID") {
    lines.push(`NOT A RESULT (${outcome.status}): ${outcome.reason}`);
    lines.push("");
  }

  lines.push(`RUN STATUS:      ${outcome.status}`);
  lines.push(`VERDICT:         ${outcome.verdict} (performance only)`);
  lines.push("QUALITY:         NOT MEASURED");
  lines.push("");
  lines.push(
    "MEASURES VIDEO ONLY. The analysis treats the spoken narration as",
  );
  lines.push(
    "its primary signal, and this pass encodes picture only, discarding",
  );
  lines.push("any sound the file carries. So a size saving reported here is");
  lines.push("not achievable as it stands: a real implementation has to carry");
  lines.push(
    "the audio track through, and that costs some of the saving back.",
  );
  lines.push("");

  lines.push(`DEVICE:          ${input.userAgent}`);
  lines.push(
    `WEBCODECS:       ${input.webCodecsPresent ? "present" : "ABSENT"}`,
  );
  lines.push(`SECURE CONTEXT:  ${input.secureContext ? "yes" : "NO"}`);
  lines.push(
    `ENCODER (file):  ${input.encoder ? `${input.encoder.label} (${input.encoder.codec})` : "none accepted"}`,
  );
  lines.push(
    `ENCODER (ceil):  ${input.ceilingEncoder ? `${input.ceilingEncoder.label} (${input.ceilingEncoder.codec})` : "none accepted"}`,
  );
  lines.push(
    `SETTING:         ${input.setting.name}, long edge ${input.setting.maxEdge}, ${input.setting.bitrate / 1_000_000} Mbit/s`,
  );
  lines.push(`FRAME FORMAT:    ${input.frameFormat ?? "unknown"}`);
  lines.push("");

  if (input.file) {
    lines.push(`FILE:            ${input.file.name}`);
    lines.push(
      `FILE TYPE:       ${input.file.type || "(the phone said nothing)"}`,
    );
    lines.push(
      `FILE BYTES:      ${input.file.size} (${formatMegabytes(input.file.size)})`,
    );
    lines.push(
      `FILE MODIFIED:   ${new Date(input.file.lastModified).toISOString()}`,
    );
    lines.push("");
  }

  const ceilingMbit = bytesPerSecondToMbit(input.ceilingBytesPerSecond);
  lines.push("ENCODER CEILING (synthetic frames, no decoding involved)");
  lines.push(`  CROSSOVER:     ${formatMbit(input.ceilingBytesPerSecond)}`);
  lines.push(
    `  CEILING BYTES: ${input.ceilingEncodedBytes === null ? "not measured" : String(input.ceilingEncodedBytes)}`,
  );
  lines.push(
    `  AT SETTING ${ENCODE_SETTINGS.b.name}:  ${formatMbit(input.ceilingBytesPerSecondB)} (${ENCODE_SETTINGS.b.maxEdge} long edge, ${ENCODE_SETTINGS.b.bitrate / 1_000_000} Mbit/s)`,
  );
  lines.push("  This is the fastest this device could go under any design, so");
  lines.push("  it is the only number a NOT VIABLE verdict may rest on.");
  lines.push("");

  if (measurement && outcome.status === "VALID") {
    const seq = sequentialCrossoverBytesPerSecond(measurement);
    const pipe = pipelinedCrossoverBytesPerSecond(measurement);
    const source = sourceBitrateBytesPerSecond(measurement);
    const coverage = frameCoverage(measurement);

    lines.push("THIS FILE");
    lines.push(`  RAW BYTES:     ${measurement.rawBytes}`);
    lines.push(`  ENCODED BYTES: ${measurement.encodedBytes}`);
    lines.push(
      "  (encoded is summed chunk payload: no container, no audio, no framing,",
    );
    lines.push("   while raw is a whole QuickTime file. Not an on-wire size.)");
    lines.push(
      `  RATIO:         ${measurement.encodedBytes > 0 ? `${(measurement.rawBytes / measurement.encodedBytes).toFixed(2)}x` : "not computed"}`,
    );
    lines.push(
      `  PRODUCTIVE:    ${(measurement.transcodeMs / 1000).toFixed(1)} s`,
    );
    lines.push(`  HIDDEN:        ${(input.hiddenMs / 1000).toFixed(1)} s`);
    lines.push(`  DURATION:      ${measurement.durationSeconds.toFixed(1)} s`);
    lines.push(
      `  FRAMES:        ${measurement.framesEncoded} of ${measurement.framesExpected} expected` +
        (coverage === null ? "" : ` (${(coverage * 100).toFixed(1)} percent)`),
    );
    lines.push(
      "  (frames expected is duration times frame rate. No browser API",
    );
    lines.push("   reports a file's true frame count, so this is arithmetic.)");
    lines.push(`  PEAK FRAMES:   ${measurement.peakOpenFrames} open at once`);
    lines.push(`  SEQUENTIAL:    ${formatMbit(seq)}`);
    lines.push(`  PIPELINED:     ${formatMbit(pipe)}`);
    lines.push(`  SOURCE RATE:   ${formatMbit(source)}`);

    if (looksLikeSourceBitrate(pipe, source)) {
      lines.push("");
      lines.push(
        "  !! THE PIPELINED NUMBER EQUALS THE SOURCE RATE. That happens when",
      );
      lines.push(
        "     the frames arrive at playback speed, and it makes the pipelined",
      );
      lines.push(
        "     figure a restatement of how long the video is rather than",
      );
      lines.push("     anything about this phone. Read the ceiling instead.");
    }
    lines.push("");
  } else {
    lines.push("THIS FILE");
    lines.push("  CROSSOVER:     NOT REPORTED");
    if (input.fileRefusal) {
      lines.push(`  WHY:           ${input.fileRefusal}`);
    }
    lines.push("");
  }

  lines.push(
    `DECISION BANDS:  viable at or above ${VERDICT_BANDS.viableMbit} Mbit/s, not viable below ${VERDICT_BANDS.notViableMbit} Mbit/s`,
  );
  if (ceilingMbit !== null) {
    lines.push(`CEILING READS:   ${ceilingMbit.toFixed(2)} Mbit/s`);
  }

  return lines.join("\n");
}

/**
 * Everything the decision needs from the two passes, and nothing else.
 *
 * WHY THIS EXISTS AS A FUNCTION. Every defect an independent review found in
 * this feature lived in the wiring between the passes and the verdict, and that
 * wiring sat inside a React callback that needs a real `VideoEncoder` to reach.
 * So the most defect-dense code in the feature was the only code with no tests.
 * Moving it here does not make it prettier; it makes it reachable.
 */
export type DecisionInput = {
  /** The benchmark that decides the verdict. */
  ceiling: Ceiling | null;
  ceilingFault: CeilingRefusalInput;
  /** The comparison benchmark. Feeds a printed line and nothing else. */
  ceilingB: Ceiling | null;
  /**
   * Whether the comparison benchmark is trustworthy.
   *
   * Its faults deliberately cannot refuse the verdict, since it feeds no part
   * of one. But dropping them entirely left a failed pass printing its number
   * with nothing saying it was short, which is the quiet kind of wrong this
   * whole feature keeps producing. It is suppressed instead.
   */
  ceilingBFault: CeilingRefusalInput;
  /** Null when the device could not decode the file at all. */
  measurement: Measurement | null;
  /** Null when fewer than two frames arrived, so no rate was observed. */
  observedFps: number | null;
  undecodable: boolean;
  fileFault: FileRefusalInput;
};

export type Decision = {
  outcome: Outcome;
  /** Suppressed file numbers, or null when they may be read. */
  fileRefusal: string | null;
  /** What `formatReport` should print, already gated. */
  measurement: Measurement | null;
  ceilingBytesPerSecond: number | null;
  ceilingBytesPerSecondB: number | null;
};

export function decideOutcome(input: DecisionInput): Decision {
  const fileRefusal = input.undecodable
    ? "This phone could not decode the video at all, which is itself an answer."
    : refusalReason(input.fileFault);

  /**
   * The crossover needs a DESCRIBABLE file, not a completely encoded one.
   *
   * The benchmark measures frames per second. Turning that into a bandwidth for
   * this file needs the file's size, its duration and its frame rate, and the
   * rate has to be one actually observed. A fallback rate invented to keep a
   * coverage ratio sane is not an observation, and feeding it here inflated the
   * crossover by orders of magnitude when a file pass died on its first frame.
   */
  const shape =
    input.measurement && input.observedFps !== null
      ? {
          rawBytes: input.measurement.rawBytes,
          durationSeconds: input.measurement.durationSeconds,
          sourceFps: input.observedFps,
        }
      : null;

  const ceilingBytesPerSecond =
    input.ceiling && shape
      ? ceilingCrossoverBytesPerSecond(input.ceiling, shape)
      : null;
  const ceilingBytesPerSecondB =
    input.ceilingB &&
    shape &&
    ceilingRefusalReason(input.ceilingBFault) === null
      ? ceilingCrossoverBytesPerSecond(input.ceilingB, shape)
      : null;

  const benchmarkFault = ceilingRefusalReason(input.ceilingFault);

  /**
   * A missing crossover is refused rather than read as a negative result.
   *
   * `verdictFromCeiling` answers NOT_VIABLE for a null, and its contract says
   * that means the BENCHMARK could not be measured. Here the benchmark can be
   * perfect while the missing piece is a description of the file, which is a
   * different situation and the opposite of a negative finding. Without this
   * the strongest available conclusion reached the tester as trustworthy.
   */
  const noCrossover =
    ceilingBytesPerSecond === null
      ? "The benchmark ran, but this video never played far enough to say how many frames a second it holds, so the benchmark cannot be turned into a figure for this file."
      : null;

  if (benchmarkFault !== null) {
    return {
      outcome: {
        status: "INVALID",
        verdict: "REFUSED",
        reason: benchmarkFault,
      },
      fileRefusal,
      measurement: fileRefusal === null ? input.measurement : null,
      ceilingBytesPerSecond,
      ceilingBytesPerSecondB,
    };
  }

  if (noCrossover !== null) {
    return {
      // PARTIAL, not INVALID: the benchmark worked and the file did not, which
      // is exactly the distinction this vocabulary was introduced to carry.
      outcome: { status: "PARTIAL", verdict: "REFUSED", reason: noCrossover },
      fileRefusal,
      measurement: fileRefusal === null ? input.measurement : null,
      ceilingBytesPerSecond,
      ceilingBytesPerSecondB,
    };
  }

  return {
    outcome: {
      status: "VALID",
      /**
       * The measurement is passed even when the file numbers are suppressed.
       *
       * Its only effect is the grown-file floor, and a short pass UNDER-reports
       * the encoded size, so a total that already exceeds the source on a
       * partial pass exceeds it on a complete one too. Withholding it threw
       * away a conclusive downgrade and let a fast encoder report VIABLE for a
       * file compression had already made bigger.
       */
      verdict: verdictForRun(
        bytesPerSecondToMbit(ceilingBytesPerSecond),
        input.measurement,
      ),
    },
    fileRefusal,
    measurement: fileRefusal === null ? input.measurement : null,
    ceilingBytesPerSecond,
    ceilingBytesPerSecondB,
  };
}
