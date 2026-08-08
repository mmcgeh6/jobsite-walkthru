import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ProofreadTextResponse,
  proofreadTextResponseEditsMax,
  proofreadTextResponseEditsItemBeforeMax,
  proofreadTextResponseEditsItemAfterMax,
  proofreadTextResponseEditsItemReasonMax,
} from "@workspace/api-zod";
import {
  guardEdits,
  proofreadText,
  MAX_EDITS_PER_FIELD,
  MAX_OCCURRENCES_PER_SUGGESTION,
  PROOFREAD_FIELDS,
  type ModelEdit,
} from "./proofread";

// The Gemini SDK, stubbed for the whole file. Copied deliberately from
// gemini.test.ts rather than invented: one mocking style for one dependency.
const genai = vi.hoisted(() => ({
  generateContent: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: vi.fn(() => ({
    files: { upload: vi.fn(), get: vi.fn(), delete: vi.fn() },
    models: { generateContent: genai.generateContent },
  })),
}));

beforeEach(() => {
  genai.generateContent.mockReset();
});

/** Shorthand for what the model hands back, before the guard sees it. */
const edit = (
  field: (typeof PROOFREAD_FIELDS)[number],
  before: string,
  after: string,
): ModelEdit => ({ field, before, after, reason: null });

/**
 * True when the string contains half of a surrogate pair on its own, which is
 * what slicing a string mid-emoji produces.
 *
 * Spelled out rather than using String.prototype.isWellFormed: that is ES2024
 * and this package's `lib` predates it, so the version using it PASSED at
 * runtime under Node 22 and failed `pnpm run typecheck`. Writing it out also
 * says what the test means by well formed, which the method name does not.
 */
const hasLoneSurrogate = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const modelAnswers = (edits: unknown) =>
  genai.generateContent.mockResolvedValue({
    text: JSON.stringify({ edits }),
  });

describe("guardEdits, the guarantee", () => {
  it("drops a suggestion whose before text the PM never wrote", () => {
    const { edits } = guardEdits({ title: "Panel not tied in" }, [
      edit("title", "Panel not tied in", "Panel is not connected to the main"),
      edit("title", "Sprinklers missing", "Sprinklers are missing"),
    ]);

    // The first is a reword of real text and IS allowed through: it names a
    // span that exists. The second names text that appears nowhere, which is
    // the model putting words in a PM's mouth, and is the case this exists for.
    expect(edits).toHaveLength(1);
    expect(edits[0].before).toBe("Panel not tied in");
  });

  it("keeps nothing at all when the model answers about a different report", () => {
    const { edits } = guardEdits({ description: "Floor not poured" }, [
      edit("description", "Roof leaking badly", "Roof is leaking badly"),
    ]);
    expect(edits).toEqual([]);
  });

  it("ignores an edit for a field the request did not carry", () => {
    // The model is told the field names, so it can name one that was not sent.
    // Indexing into an absent field would throw or, worse, silently treat
    // undefined as "".
    const { edits } = guardEdits({ title: "prose the change" }, [
      edit("description", "prose", "propose"),
    ]);
    expect(edits).toEqual([]);
  });

  it("drops an empty before instead of matching at every index", () => {
    const description = "x".repeat(500);
    const { edits } = guardEdits({ description }, [
      edit("description", "", "something"),
    ]);
    // indexOf("") matches everywhere, so without the check this is 501 edits.
    expect(edits).toEqual([]);
  });

  it("drops a no-op edit", () => {
    const { edits } = guardEdits({ title: "Panel" }, [
      edit("title", "Panel", "Panel"),
    ]);
    expect(edits).toEqual([]);
  });
});

describe("guardEdits, counting occurrences", () => {
  it("does not report overlapping matches of the same span", () => {
    // "aa" in "aaaa" is two things a PM could accept, at 0 and 2. Scanning by
    // one character would offer three, the middle of which overlaps both.
    const { edits } = guardEdits({ title: "aaaa" }, [
      edit("title", "aa", "bb"),
    ]);
    expect(edits.map((e) => e.offset)).toEqual([0, 2]);
  });

  it("keeps a suggestion occurring exactly at the addressability limit", () => {
    const description = Array(MAX_OCCURRENCES_PER_SUGGESTION)
      .fill("teh")
      .join(" ");
    const { edits } = guardEdits({ description }, [
      edit("description", "teh", "the"),
    ]);
    expect(edits).toHaveLength(MAX_OCCURRENCES_PER_SUGGESTION);
  });

  it("caps a suggestion that occurs too often, rather than dropping it", () => {
    // The realistic bad case: the model decides every "e" should be "é". Legal,
    // survives every other check, and would hand a PM a screenful of
    // single-letter toggles on a phone.
    //
    // Capped and FLAGGED, not dropped. An earlier version dropped the whole
    // suggestion, which the client reads as "checked, nothing wrong" and saves
    // silently; see the repair test at the bottom of this file for what that
    // cost. Keeping the first few is the version a PM can act on.
    const description = Array(MAX_OCCURRENCES_PER_SUGGESTION + 1)
      .fill("teh")
      .join(" ");
    const { edits, truncated } = guardEdits({ description }, [
      edit("description", "teh", "the"),
    ]);
    expect(edits).toHaveLength(MAX_OCCURRENCES_PER_SUGGESTION);
    expect(truncated).toBe(true);
  });
});

describe("guardEdits, overlap resolution", () => {
  it("keeps a later edit that a pairwise rule would lose to a dropped one", () => {
    // The chain case, and the reason this sweeps rather than comparing pairs.
    // A spans 0-10, B spans 5-15, C spans 12-20. B loses to A. C overlaps B but
    // NOT A, so C must survive. A rule that drops "the later of any overlapping
    // pair" kills C via B before B is itself dropped.
    const title = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const { edits } = guardEdits({ title }, [
      edit("title", title.slice(0, 10), "a"),
      edit("title", title.slice(5, 15), "b"),
      edit("title", title.slice(12, 20), "c"),
    ]);

    expect(edits.map((e) => e.offset)).toEqual([0, 12]);
    expect(edits.map((e) => e.after)).toEqual(["a", "c"]);
  });

  it("is deterministic when the model proposes two replacements for one span", () => {
    const forward = guardEdits({ title: "teh" }, [
      edit("title", "teh", "the"),
      edit("title", "teh", "then"),
    ]);
    const reversed = guardEdits({ title: "teh" }, [
      edit("title", "teh", "then"),
      edit("title", "teh", "the"),
    ]);
    // Array.sort is stable, so without a final tiebreak on `after` the answer
    // would depend on the order the model happened to emit them.
    expect(forward.edits).toEqual(reversed.edits);
    expect(forward.edits).toHaveLength(1);
  });
});

describe("guardEdits, fields are independent", () => {
  it("does not treat equal offsets in different fields as overlapping", () => {
    // Offsets from different fields are not comparable. A merged sweep would
    // see two edits at offset 0 and drop one of them.
    const { edits } = guardEdits({ title: "teh panel", location: "teh roof" }, [
      edit("title", "teh", "the"),
      edit("location", "teh", "the"),
    ]);

    expect(edits).toHaveLength(2);
    expect(edits.map((e) => e.field).sort()).toEqual(["location", "title"]);
    expect(edits.every((e) => e.offset === 0)).toBe(true);
  });

  it("caps per field, so a long description cannot starve a short title", () => {
    // Six distinct suggestions, ten occurrences each, is sixty in one field.
    const tokens = ["aa", "bb", "cc", "dd", "ee", "ff"];
    const description = tokens
      .flatMap((t) => Array(MAX_OCCURRENCES_PER_SUGGESTION).fill(t))
      .join(" ");
    const { edits, truncated } = guardEdits({ description, title: "teh" }, [
      ...tokens.map((t) => edit("description", t, t.toUpperCase())),
      edit("title", "teh", "the"),
    ]);

    const byField = (f: string) => edits.filter((e) => e.field === f);
    expect(byField("description")).toHaveLength(MAX_EDITS_PER_FIELD);
    expect(truncated).toBe(true);
    // The title's single edit survives. Under a global cap that kept the lowest
    // offsets, description's offsets 0..60 would have consumed the whole
    // budget and this would be 0.
    expect(byField("title")).toHaveLength(1);
  });

  it("reports truncated false when nothing was dropped for space", () => {
    const { truncated } = guardEdits({ title: "teh" }, [
      edit("title", "teh", "the"),
    ]);
    expect(truncated).toBe(false);
  });
});

describe("guardEdits, context", () => {
  it("distinguishes repeats even when both windows cover the whole field", () => {
    // This is the case that broke the first implementation, and it is not
    // exotic: at 43 characters this description is shorter than most real ones.
    // A single 40-character window either side spans the entire field for BOTH
    // occurrences, so one combined context string is byte-identical for the two
    // and the PM sees two rows they cannot tell apart.
    const description = "Panel teh east wall. Conduit teh west wall.";
    const { edits } = guardEdits({ description }, [
      edit("description", "teh", "the"),
    ]);

    expect(edits).toHaveLength(2);
    expect(edits[0].context_before).toBe("Panel ");
    expect(edits[1].context_before).toBe("Panel teh east wall. Conduit ");
    // The pair, not either half, is what makes them different.
    expect([edits[0].context_before, edits[0].context_after]).not.toEqual([
      edits[1].context_before,
      edits[1].context_after,
    ]);
  });

  it("excludes the span itself from both sides", () => {
    // The client renders context_before + the change + context_after. If the
    // span were included in either window it would be printed twice.
    const { edits } = guardEdits({ title: "a teh b" }, [
      edit("title", "teh", "the"),
    ]);
    expect(edits[0].context_before).toBe("a ");
    expect(edits[0].context_after).toBe(" b");
  });

  it("never cuts an emoji in half", () => {
    // A PM dictating on a phone. The emoji occupies indices 0 and 1, and the
    // window for a span at 41 starts at index 1, which is the LOW half. Slicing
    // there puts a lone surrogate on the wire and a replacement character on
    // the PM's screen.
    const description = "\u{1F600}" + "a".repeat(39) + "prose it";
    const { edits } = guardEdits({ description }, [
      edit("description", "prose", "propose"),
    ]);

    expect(edits).toHaveLength(1);
    expect(hasLoneSurrogate(edits[0].context_before)).toBe(false);
    expect(hasLoneSurrogate(edits[0].context_after)).toBe(false);
    // The emoji is dropped from the window rather than half-included.
    expect(edits[0].context_before.startsWith("a")).toBe(true);
    // And the guard's own index is untouched by any of that.
    expect(description.slice(edits[0].offset, edits[0].offset + 5)).toBe(
      "prose",
    );
  });
});

describe("proofreadText", () => {
  it("POSITIVE CONTROL: the SDK mock is actually intercepting", async () => {
    // Every "the model's answer did not get through" assertion in this file is
    // also what a DEAD mock produces. This test fails if the interception stops
    // working, which is the only thing that makes the others mean anything.
    // gemini.test.ts shipped an unfalsifiable negative assertion for exactly
    // this reason; see its fsReads comment.
    modelAnswers([{ field: "title", before: "teh", after: "the" }]);

    const result = await proofreadText({ title: "teh panel" });

    expect(genai.generateContent).toHaveBeenCalledTimes(1);
    expect(result.edits).toHaveLength(1);
    expect(result.edits[0].after).toBe("the");
  });

  it("asks for no thinking, because the client gives up after 8 seconds", async () => {
    modelAnswers([]);
    await proofreadText({ title: "fine" });

    const config = genai.generateContent.mock.calls[0][0].config;
    // With default thinking a structured call over a long description routinely
    // exceeds the budget, which would make fail-open the normal path and the
    // feature would silently do nothing.
    expect(config.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(config.responseMimeType).toBe("application/json");
  });

  it("passes an abort signal through to the SDK when given one", async () => {
    modelAnswers([]);
    const controller = new AbortController();
    await proofreadText({ title: "fine" }, controller.signal);

    expect(genai.generateContent.mock.calls[0][0].config.abortSignal).toBe(
      controller.signal,
    );
  });

  it("applies the guard to what the model returned", async () => {
    modelAnswers([
      { field: "title", before: "teh", after: "the" },
      { field: "title", before: "never written", after: "anything" },
    ]);

    const result = await proofreadText({ title: "teh panel" });

    expect(result.edits).toHaveLength(1);
    expect(result.edits[0].before).toBe("teh");
  });

  it("throws rather than leaking raw model output when the JSON is malformed", async () => {
    genai.generateContent.mockResolvedValue({ text: "{not json" });

    // The message must not carry the model's text: a JSON.parse SyntaxError
    // embeds a snippet of its input, and that input derives from what a PM
    // typed about a client's jobsite.
    await expect(proofreadText({ title: "x" })).rejects.toThrow(
      "Gemini returned a malformed response",
    );
    await expect(proofreadText({ title: "x" })).rejects.not.toThrow("not json");
  });

  it("throws when the model answers in an unexpected shape", async () => {
    genai.generateContent.mockResolvedValue({
      text: JSON.stringify({ edits: [{ field: "title", before: 7 }] }),
    });
    await expect(proofreadText({ title: "x" })).rejects.toThrow(
      "unexpected shape",
    );
  });

  it("throws on an empty response rather than reporting no suggestions", async () => {
    genai.generateContent.mockResolvedValue({ text: "" });
    // "Nothing came back" and "nothing is wrong" must not collapse into the
    // same answer: the client has to tell the PM which one happened.
    await expect(proofreadText({ title: "x" })).rejects.toThrow(
      "Empty response",
    );
  });
});

// The guard and the contract it has to satisfy, checked against each other.
//
// This block exists because nothing did. guardEdits enforced none of the bounds
// openapi.yaml declares, so three shapes of ORDINARY model output produced a
// result the route's own outgoing parse rejected: the request 500d and every
// good correction in it was lost. The unit tests passed throughout, because
// they call the guard directly and never meet the schema.
describe("guardEdits respects the response contract", () => {
  const reasoned = (
    field: (typeof PROOFREAD_FIELDS)[number],
    before: string,
    after: string,
    reason: string | null,
  ): ModelEdit => ({ field, before, after, reason });

  it("keeps its own cap below what the schema will accept", () => {
    // The coupling that already caused one 500. Adding a fifth field, or
    // raising the per-field cap, goes red here instead of in production.
    expect(MAX_EDITS_PER_FIELD * PROOFREAD_FIELDS.length).toBeLessThanOrEqual(
      proofreadTextResponseEditsMax,
    );
  });

  it("drops a span longer than the schema allows", () => {
    // Easy on a 5000 character description: a model correcting a long run-on
    // returns a `before` that occurs exactly once and survives every other step.
    const long = "x".repeat(proofreadTextResponseEditsItemBeforeMax + 1);
    const { edits } = guardEdits({ description: `a ${long} b` }, [
      reasoned("description", long, "short", null),
    ]);
    expect(edits).toEqual([]);
  });

  it("drops a replacement longer than the schema allows", () => {
    const long = "y".repeat(proofreadTextResponseEditsItemAfterMax + 1);
    const { edits } = guardEdits({ title: "teh" }, [
      reasoned("title", "teh", long, null),
    ]);
    expect(edits).toEqual([]);
  });

  it("drops a deletion rather than emitting an empty replacement", () => {
    // `after: ""` is how a model naturally encodes "remove this duplicated
    // word". A real correction, but not one this card scoped, and the schema
    // requires a non-empty replacement.
    const { edits } = guardEdits({ description: "the the panel" }, [
      reasoned("description", "the ", "", null),
    ]);
    expect(edits).toEqual([]);
  });

  it("truncates a chatty reason instead of losing the correction", () => {
    // Nothing tells the model this field is short, so a whole sentence is the
    // expected answer. Dropping the edit over its label would be the wrong trade.
    const essay = "z".repeat(proofreadTextResponseEditsItemReasonMax + 40);
    const { edits } = guardEdits({ title: "teh" }, [
      reasoned("title", "teh", "the", essay),
    ]);
    expect(edits).toHaveLength(1);
    expect(edits[0].reason).toHaveLength(
      proofreadTextResponseEditsItemReasonMax,
    );
  });

  it("produces output the response schema accepts, even at full capacity", () => {
    // The end-to-end version of all of the above, and the assertion that would
    // have caught every one of them: whatever the guard emits must survive the
    // parse the route performs on it.
    const token = (i: number) => `w${i}`;
    const text = Array.from({ length: 40 }, (_, i) => token(i)).join(" ");
    const submitted = {
      title: text,
      location: text,
      description: text,
      trade: text,
    };
    const modelEdits = PROOFREAD_FIELDS.flatMap((field) =>
      Array.from({ length: 20 }, (_, i) =>
        reasoned(field, token(i), token(i).toUpperCase(), "spelling"),
      ),
    );

    const guarded = guardEdits(submitted, modelEdits);
    expect(guarded.truncated).toBe(true);
    expect(guarded.edits.length).toBe(
      MAX_EDITS_PER_FIELD * PROOFREAD_FIELDS.length,
    );
    expect(() => ProofreadTextResponse.parse(guarded)).not.toThrow();
  });
});

describe("guardEdits, defects found in the repairs themselves", () => {
  const reasoned = (reason: string): ModelEdit => ({
    field: "title",
    before: "teh",
    after: "the",
    reason,
  });

  it("does not cut a chatty reason in the middle of a character", () => {
    // A plain slice(0, 80) is the same bug toCodePointBoundary exists to
    // prevent a hundred lines up, and it slips past the outgoing zod too: half
    // an emoji is still one unit long, so .max(80) accepts it and a
    // replacement character reaches the PM. The earlier test used only
    // "z".repeat(), which is pure ASCII and can never catch this.
    const essay =
      "z".repeat(proofreadTextResponseEditsItemReasonMax - 1) + "\u{1F600}";
    const { edits } = guardEdits({ title: "teh" }, [reasoned(essay)]);

    expect(edits).toHaveLength(1);
    expect(hasLoneSurrogate(edits[0].reason ?? "")).toBe(false);
    expect((edits[0].reason ?? "").length).toBeLessThanOrEqual(
      proofreadTextResponseEditsItemReasonMax,
    );
  });

  it("says it stopped counting rather than dropping a very common typo", () => {
    // MAX_OCCURRENCES_PER_SUGGESTION and MAX_EDITS_PER_FIELD are both 10, and
    // the first version dropped the whole suggestion past the occurrence cap.
    // The client reads an empty edits array as "checked, nothing wrong" and
    // saves without a word, so a PM who made the same typo ELEVEN times
    // instead of ten got a silent save with eleven misspellings.
    const once = Array(MAX_OCCURRENCES_PER_SUGGESTION).fill("teh").join(" ");
    const again = Array(MAX_OCCURRENCES_PER_SUGGESTION + 1)
      .fill("teh")
      .join(" ");
    const model: ModelEdit[] = [
      { field: "description", before: "teh", after: "the", reason: null },
    ];

    const atCap = guardEdits({ description: once }, model);
    const overCap = guardEdits({ description: again }, model);

    expect(atCap.edits).toHaveLength(MAX_OCCURRENCES_PER_SUGGESTION);
    expect(atCap.truncated).toBe(false);
    // One more occurrence must not invert the outcome into silence.
    expect(overCap.edits.length).toBeGreaterThan(0);
    expect(overCap.truncated).toBe(true);
  });
});
