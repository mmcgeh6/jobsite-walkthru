import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  GENERIC_MIME_TYPES,
  MAX_WALKTHROUGH_BYTES,
  MAX_WALKTHROUGH_LABEL,
  mibLabel,
  VIDEO_ACCEPT_ATTRIBUTE,
  VIDEO_EXTENSION_MIME_TYPES,
  isAcceptableVideoUpload,
  normalizeMimeType,
  videoExtensionOf,
  videoMimeTypeForFilename,
  ceilMibLabel,
  isOversizedWalkthrough,
  OVERSIZED_WALKTHROUGH_MESSAGE,
} from "@workspace/video-upload";
import {
  EXPECTED_ACCEPT_ATTRIBUTE,
  EXPECTED_EXTENSION_MIME_TYPES,
  EXPECTED_GENERIC_MIME_TYPES,
  VIDEO_UPLOAD_CASES,
} from "@workspace/video-upload/test-cases";

/**
 * Unit coverage for the shared upload rule.
 *
 * It lives in the API package rather than in lib/video-upload on purpose. This
 * package's tsconfig is `include: ["src"]` with no `exclude`, so a .test.ts here
 * is already typechecked. Putting these in the lib would drag them into
 * `tsc --build`, make vitest a devDependency of a library, and need a `test`
 * script in that package or the root `pnpm -r --if-present run test` would never
 * run them at all.
 *
 * The two gate files assert that the CONSUMERS call this. This file asserts what
 * it answers.
 */

// The set the extension map must stay inside. Imported from gemini.ts rather
// than copied, which is the whole point of the assertion below.
vi.mock("@google/genai", () => ({ GoogleGenAI: vi.fn(() => ({})) }));

describe("normalizeMimeType", () => {
  it("drops a parameter suffix", () => {
    expect(normalizeMimeType("video/webm; codecs=vp9")).toBe("video/webm");
  });

  it("lowercases, so a non-browser client shouting a type still matches", () => {
    expect(normalizeMimeType("VIDEO/MP4")).toBe("video/mp4");
  });

  it("trims, because a parameter split leaves whitespace behind", () => {
    expect(normalizeMimeType("  video/mp4  ")).toBe("video/mp4");
  });

  it("leaves an empty label empty rather than inventing one", () => {
    expect(normalizeMimeType("")).toBe("");
  });
});

describe("videoExtensionOf", () => {
  it("reads the extension after the LAST dot", () => {
    expect(videoExtensionOf("site walk 2026.08.28.mov")).toBe("mov");
  });

  it("lowercases it, because phones shout filenames", () => {
    expect(videoExtensionOf("WALKTHROUGH.MOV")).toBe("mov");
  });

  it("returns null for a name with no dot at all", () => {
    expect(videoExtensionOf("walkthrough")).toBeNull();
  });

  it("returns null for a trailing dot, there is no extension after it", () => {
    expect(videoExtensionOf("walkthrough.mov.")).toBeNull();
  });

  it("returns null when the name is ONLY an extension", () => {
    // The case where node:path and a naive lastIndexOf slice disagree:
    // path.extname(".mov") is "" while the slice is "mov". Decided here so the
    // two ends cannot answer it differently.
    expect(videoExtensionOf(".mov")).toBeNull();
  });

  it("returns null for an extension that is not on the list", () => {
    expect(videoExtensionOf("walkthrough.exe")).toBeNull();
  });

  it("trims the name before reading it", () => {
    // Deliberately here and not in the shared gate table: testing-library
    // normalizes whitespace in both the matcher and the element text, so the
    // front end cannot express this case. Without the trim a padded name is
    // refused, and File.name is OS-supplied.
    expect(videoExtensionOf("  walkthrough.mov  ")).toBe("mov");
    expect(
      isAcceptableVideoUpload({
        filename: "  walkthrough.mov  ",
        mimeType: "",
      }),
    ).toBe(true);
  });
});

describe("the extension map is pinned, not merely self-consistent", () => {
  it("is exactly the hand-written table, in both directions", () => {
    // Both directions on purpose. Iterating the production map and checking it
    // against itself stays green when an extension is DELETED, and green when
    // one is repointed at a different-but-still-supported type. Only an
    // independent table can catch either.
    expect(VIDEO_EXTENSION_MIME_TYPES).toEqual(EXPECTED_EXTENSION_MIME_TYPES);
    expect(Object.keys(VIDEO_EXTENSION_MIME_TYPES).sort()).toEqual(
      Object.keys(EXPECTED_EXTENSION_MIME_TYPES).sort(),
    );
  });

  it("declares no container as a type it is not", () => {
    // The rule that keeps .mkv and .3g2 out. Every entry is the container's
    // true type, so a future extension cannot be admitted by pointing it at a
    // near neighbour that happens to be on Gemini's list.
    expect(VIDEO_EXTENSION_MIME_TYPES).not.toHaveProperty("mkv");
    expect(VIDEO_EXTENSION_MIME_TYPES).not.toHaveProperty("3g2");
  });

  it("maps every extension to a type the analysis call can declare", async () => {
    process.env.GEMINI_API_KEY ??= "test-key";
    const { SUPPORTED_VIDEO_MIME_TYPES } = await import("./gemini");

    // Load-bearing rather than tidy. This map feeds resolveVideoMimeType, so a
    // value outside the supported set would change what is DECLARED for files
    // that already work. Together with the true-type rule above this is what
    // leaves .mkv and .3g2 out: their real types are absent from Gemini's list,
    // and the only way in would be to declare them as something they are not.
    for (const [extension, mimeType] of Object.entries(
      VIDEO_EXTENSION_MIME_TYPES,
    )) {
      expect(
        SUPPORTED_VIDEO_MIME_TYPES.has(mimeType),
        `.${extension} maps to ${mimeType}, which Gemini does not document`,
      ).toBe(true);
    }
  });
});

describe("isAcceptableVideoUpload, over the shared table", () => {
  for (const testCase of VIDEO_UPLOAD_CASES) {
    it(`${testCase.accept ? "takes" : "refuses"} ${testCase.filename} labelled "${testCase.label}" — ${testCase.why}`, () => {
      expect(
        isAcceptableVideoUpload({
          filename: testCase.filename,
          mimeType: testCase.label,
        }),
      ).toBe(testCase.accept);
    });
  }
});

describe("the rule itself", () => {
  it("takes any video/ label whatever the name, exactly as before", () => {
    // The old behaviour, unchanged: this is not a content check and the card
    // does not make it one.
    expect(
      isAcceptableVideoUpload({ filename: "notes.txt", mimeType: "video/mp4" }),
    ).toBe(true);
  });

  it("refuses a label that is wrong rather than missing", () => {
    // text/plain is not in the generic set, so there is no fall-through to the
    // extension. A wrong label is a different thing from an absent one.
    expect(
      isAcceptableVideoUpload({
        filename: "walkthrough.mov",
        mimeType: "text/plain",
      }),
    ).toBe(false);
  });

  it("is exactly the hand-written set of generic labels", () => {
    // Iterating the production set only ever catches a DELETION. An ADDITION is
    // caught by nothing, and membership here is an argued decision: text/plain
    // is deliberately out. Same pin the extension map carries.
    expect([...GENERIC_MIME_TYPES].sort()).toEqual(
      [...EXPECTED_GENERIC_MIME_TYPES].sort(),
    );
  });

  it("treats every generic spelling the same way", () => {
    for (const generic of GENERIC_MIME_TYPES) {
      expect(
        isAcceptableVideoUpload({
          filename: "walkthrough.mov",
          mimeType: generic,
        }),
      ).toBe(true);
    }
  });
});

describe("videoMimeTypeForFilename", () => {
  it("gives Gemini's spelling for an iPhone container, not the browser's", () => {
    expect(videoMimeTypeForFilename("walkthrough.mov")).toBe("video/mov");
  });

  it("gives null when there is nothing to read", () => {
    expect(videoMimeTypeForFilename("walkthrough")).toBeNull();
  });
});

describe("VIDEO_ACCEPT_ATTRIBUTE", () => {
  it("is exactly the hand-written string", () => {
    // Pinned as a literal, because every other assertion on this constant
    // compares it to itself. Changing the separator, or dropping an entry,
    // survives `split(",")[0]` and `toContain`.
    expect(VIDEO_ACCEPT_ATTRIBUTE).toBe(EXPECTED_ACCEPT_ATTRIBUTE);
  });

  it("keeps the wildcard FIRST, which is the floor", () => {
    // Ordering is load-bearing: whatever a picker does with the extension
    // tokens, the attribute is never narrower than the one this input carried
    // before the change.
    expect(VIDEO_ACCEPT_ATTRIBUTE.split(",")[0]).toBe("video/*");
    for (const extension of Object.keys(VIDEO_EXTENSION_MIME_TYPES)) {
      expect(VIDEO_ACCEPT_ATTRIBUTE).toContain(`.${extension}`);
    }
  });
});

describe("MAX_WALKTHROUGH_LABEL", () => {
  it("is exactly the string three screens show today", () => {
    // The ONE place the current wording is pinned as a literal. Every other
    // assertion on this label derives it, which is right for them (the point
    // of the constant is that the ceiling can move and the copy follows) and
    // is exactly why one of them has to be a literal: a suite that only ever
    // compares the label to itself passes on "0MB".
    expect(MAX_WALKTHROUGH_LABEL).toBe("500MB");
  });

  it("rounds a ceiling that is not a whole number of mebibytes", () => {
    // Drives the PRODUCT function over an input, which is the only way this
    // can fail. An earlier version re-derived `Math.round(...)` over a local
    // value and asserted that Math.round rounds: a mutation run confirmed that
    // deleting the round from the product left it green, under a docblock
    // arguing the round was load-bearing.
    //
    // The round is invisible at the shipped ceiling, because 500 MiB divides
    // exactly and both forms give "500MB". It becomes visible the moment a
    // ceiling does not divide, which is what this drives.
    expect(mibLabel(786_432_000)).toBe("750MB");
    expect(mibLabel(750 * 1000 * 1000)).toBe("715MB");
    // Half rounds up, so the boundary is a decision rather than whatever the
    // language does with .5 (it rounds toward +Infinity, including for .5).
    expect(mibLabel(1024 * 1024 * 1.5)).toBe("2MB");
    expect(mibLabel(1024 * 1024 * 1.4)).toBe("1MB");
  });

  it("never renders a fraction, whatever the ceiling", () => {
    // The output bound, over inputs chosen to be awkward rather than
    // convenient. This is what a dropzone reading "715.2559356689453MB"
    // would fail.
    for (const bytes of [1, 999, 750 * 1000 * 1000, 3_221_225_473]) {
      expect(mibLabel(bytes), `${bytes} bytes`).toMatch(/^\d+MB$/);
    }
  });

  it("describes the ceiling it is derived from, not some other number", () => {
    // Bounds the OUTPUT rather than restating the expression: the label has to
    // name a whole number of MiB that is within half a MiB of the real ceiling.
    // A label built from the wrong constant, or in the wrong unit, fails here
    // without this test knowing how the label is spelled.
    //
    // `^\d+MB$` is also the only thing standing between a retuned ceiling and a
    // dropzone reading "715.2559356689453MB", since no test can see a missing
    // round while the ceiling divides cleanly. Do not relax it to allow a
    // decimal point.
    const mib = Number(MAX_WALKTHROUGH_LABEL.replace(/MB$/, ""));
    expect(MAX_WALKTHROUGH_LABEL).toMatch(/^\d+MB$/);
    expect(Number.isInteger(mib)).toBe(true);
    expect(Math.abs(mib * 1024 * 1024 - MAX_WALKTHROUGH_BYTES)).toBeLessThan(
      1024 * 1024 * 0.5,
    );
  });
});

describe("ceilMibLabel, the size of the file that was refused", () => {
  /**
   * The whole reason this is not `mibLabel`.
   *
   * `mibLabel` rounds, which is right for the ceiling and wrong for the
   * offender: every refused file under 500.5 MiB would render as the ceiling
   * itself, so the refusal would read "exceeds the 500MB upload limit. This
   * one is 500MB." That is the band where trimming a few seconds is enough,
   * which is the band the second number exists for.
   *
   * Driven with inputs rather than asserted on a constant, because a module
   * constant cannot test its own rounding: at today's ceiling the division is
   * exact and round, ceil and floor all produce the same string.
   */
  it("rounds UP, where mibLabel rounds to nearest", () => {
    expect(ceilMibLabel(MAX_WALKTHROUGH_BYTES + 1)).toBe("501MB");
    expect(mibLabel(MAX_WALKTHROUGH_BYTES + 1)).toBe("500MB");
  });

  it("never renders a refused file as the ceiling's own label", () => {
    // Every size that mibLabel would round DOWN to the ceiling: one byte over,
    // and just under half a mebibyte over.
    for (const over of [1, 1024, 512 * 1024 - 1]) {
      const bytes = MAX_WALKTHROUGH_BYTES + over;
      expect(isOversizedWalkthrough(bytes)).toBe(true);
      expect(ceilMibLabel(bytes), `${bytes} bytes`).not.toBe(
        MAX_WALKTHROUGH_LABEL,
      );
    }
  });

  it("emits whole mebibytes, like every other size this product prints", () => {
    for (const bytes of [1, 999, 750 * 1000 * 1000, 3_221_225_473]) {
      expect(ceilMibLabel(bytes), `${bytes} bytes`).toMatch(/^\d+MB$/);
    }
  });
});

describe("isOversizedWalkthrough", () => {
  /**
   * `>`, and the boundary case is the entire point.
   *
   * multer hands busboy `fileSize + 1`, so the server accepts a file of
   * exactly the ceiling and refuses one byte over.
   * reports-video-upload-gate.test.ts proves that against a real multer; this
   * pins the client to the same answer. Written `>=`, the browser would refuse
   * a file the server takes; written `>` against a server that refused at the
   * ceiling, that one file would upload in full over jobsite cellular and be
   * refused on arrival. Both halves below are needed to place the boundary.
   */
  it("accepts a file of exactly the ceiling, because the server does too", () => {
    expect(isOversizedWalkthrough(MAX_WALKTHROUGH_BYTES)).toBe(false);
  });

  it("refuses a file one byte over the ceiling", () => {
    expect(isOversizedWalkthrough(MAX_WALKTHROUGH_BYTES + 1)).toBe(true);
  });

  it("accepts one byte under, so the guard is not off by a whole file", () => {
    expect(isOversizedWalkthrough(MAX_WALKTHROUGH_BYTES - 1)).toBe(false);
  });

  it("accepts an ordinary walkthrough", () => {
    // The largest walkthrough this product has actually archived.
    expect(isOversizedWalkthrough(165_041_638)).toBe(false);
  });
});

describe("OVERSIZED_WALKTHROUGH_MESSAGE", () => {
  it("states the ceiling this product enforces", () => {
    expect(OVERSIZED_WALKTHROUGH_MESSAGE).toContain(MAX_WALKTHROUGH_LABEL);
  });

  /**
   * No trailing period, and this is not style.
   *
   * The upload screen writes a second sentence after this one and supplies the
   * separator itself. A period added here renders as two, in the copy a
   * project manager reads at the moment their upload was refused.
   */
  it("carries no terminal punctuation, because the screen adds its own", () => {
    expect(OVERSIZED_WALKTHROUGH_MESSAGE).not.toMatch(/[.!]$/);
  });
});

describe("the refusal sentence is written once, not retyped", () => {
  /**
   * The property the shared constant exists for, and the only thing that pins
   * it.
   *
   * Every assertion elsewhere compares TEXT: the error handler's test retypes
   * the sentence, and so does the upload screen's. All of them stay green if
   * somebody inlines the template back into either consumer, and the API's
   * refusal and the screen's refusal can then drift apart in silence the next
   * time the ceiling is retuned.
   *
   * A source rule is the instrument, so it reads the file and says so: the
   * positive control below fails if the read returned nothing, which is how a
   * scan like this otherwise passes by scanning air.
   */
  it("error-handler.ts imports the constant rather than building the sentence", () => {
    const src = readFileSync(
      new URL("../middlewares/error-handler.ts", import.meta.url),
      "utf8",
    );
    // Positive control: prove the scan is reading the file it thinks it is.
    expect(src).toContain("LIMIT_FILE_SIZE");
    expect(src).toContain("OVERSIZED_WALKTHROUGH_MESSAGE");
    expect(src).not.toMatch(/Video exceeds the \$\{/);
  });
});
