import { z } from "zod/v4";
import {
  proofreadTextResponseEditsItemBeforeMax,
  proofreadTextResponseEditsItemAfterMax,
  proofreadTextResponseEditsItemReasonMax,
} from "@workspace/api-zod";
import { ai } from "./gemini";
import { logger } from "./logger";

/**
 * Spelling and grammar checking for text a PM typed by hand, card 86bb0vkb3.
 *
 * The scope was decided by the client on 2026-08-05: NEW text only, and the PM
 * confirms every change before anything saves. Nothing here applies a
 * correction. It proposes them, and `routes/reports.ts` returns them.
 *
 * **The shape of the answer is the safety property.** The model is never asked
 * for corrected prose, only for substitutions naming a span the PM actually
 * typed, so `guardEdits` below can check every span against the submitted text
 * and drop anything it cannot find. A whole-value contract would have left "do
 * not reword this finding" as a sentence in a prompt, with nothing in the
 * codebase able to assert it.
 *
 * What that proves is narrow and worth stating exactly: **a PM is never SHOWN a
 * suggestion that attributes to them words they did not write.** It says
 * nothing about what is stored. The client applies accepted edits itself and
 * posts ordinary text to createFinding, which knows nothing about this module.
 * That is deliberate rather than a gap: an authenticated PM may write any
 * finding they like, so there is no hostile-client threat here to defend
 * against, and the guard exists to defend against an erratic MODEL.
 */

/** Fields this can check. Matches ProofreadEdit.field in openapi.yaml. */
export const PROOFREAD_FIELDS = [
  "title",
  "location",
  "description",
  "trade",
] as const;

export type ProofreadField = (typeof PROOFREAD_FIELDS)[number];

export type SubmittedText = Partial<Record<ProofreadField, string>>;

/**
 * The most edits returned for one field.
 *
 * Per FIELD, not per response. A global cap that kept the lowest offsets would
 * systematically starve `description`, whose offsets run to 5000, in favour of
 * the three fields whose offsets cannot exceed 200.
 *
 * Ten, not fifty, and the number is a product decision rather than a technical
 * one. Fifty per field is two hundred suggestion cards, each with its own
 * toggle, on a 390px screen, which is not a confirmation flow anybody completes
 * standing on a jobsite. It also made the worst-case response 99KB over
 * cellular. The `truncated` flag and its "save these and check again" copy
 * already carry the rest, so the cost of stopping earlier is one more round
 * trip in a case that should be vanishingly rare.
 *
 * openapi.yaml's maxItems MUST be at least this times PROOFREAD_FIELDS.length,
 * and proofread.test.ts asserts exactly that: the response schema and this
 * constant disagreeing is what already produced one 500 on a legal result.
 */
export const MAX_EDITS_PER_FIELD = 10;

/**
 * A suggestion occurring more often than this in one field is dropped whole.
 *
 * Not a performance guard. A model that decides `before: "e"`, `after: "é"` on
 * a long description produces a legal suggestion that survives every other
 * check and hands the PM fifty single-letter toggles on a 390px screen. That is
 * not a confirmation flow, it is a denial of service made of checkboxes. The
 * cost is losing the occasional real correction that happens to be phrased as a
 * very common span, which is the right trade for a control a person has to use
 * standing on a jobsite.
 */
export const MAX_OCCURRENCES_PER_SUGGESTION = 10;

/** Characters of surrounding text returned on each side of a span. */
export const CONTEXT_WINDOW = 40;

/** How long the model gets before the server stops waiting. */
export const PROOFREAD_TIMEOUT_MS = 7_000;

const PROMPT = `You are proofreading a note written by a construction project manager on a phone, often dictated by voice. It will be printed and sent to a general contractor.

Return ONLY corrections of spelling, grammar, and words that are clearly the wrong word. The classic case is a dictation error where both words are real: "prose" typed for "propose", "your" for "you're", "there" for "their", "sight" for "site", "bass" for "base".

Rules you must follow:
- Do NOT reword, shorten, expand, or improve anything. If the text is understandable and correctly spelled, return no edit for it, even if you could phrase it better.
- Do NOT change construction terminology, trade names, abbreviations, measurements, or anything in capitals. A PM writing "sheetrock", "code base", "rough-in", "walk-in", "MEP" or "3/4 inch" means it.
- Do NOT correct capitalisation or punctuation on its own.
- Each edit's "before" MUST be copied EXACTLY from the text you were given, character for character. Do not normalise it, do not trim it, do not fix its case. If you cannot copy it exactly, omit the edit.
- Keep "before" as short as possible while still being the thing that is wrong. Usually one word.
- If nothing is wrong, return an empty edits array. That is the expected answer most of the time.`;

/** What the model is asked to produce. Deliberately has no offset field. */
export const PROOFREAD_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: { type: "string", enum: [...PROOFREAD_FIELDS] },
          before: { type: "string" },
          after: { type: "string" },
          reason: { type: "string", nullable: true },
        },
        required: ["field", "before", "after"],
      },
    },
  },
  required: ["edits"],
};

/**
 * Runtime validation of what the model returned. The sibling of
 * PROOFREAD_RESPONSE_SCHEMA above, describing the same contract from the other
 * side, and the two MUST be edited together.
 *
 * `field` is checked against the enum here rather than being taken on trust,
 * because it indexes into the submitted text in guardEdits.
 */
export const ModelEditSchema = z.object({
  field: z.enum(PROOFREAD_FIELDS),
  before: z.string(),
  after: z.string(),
  reason: z.string().nullable().default(null),
});

export const ModelProofreadSchema = z.object({
  edits: z.array(ModelEditSchema),
});

export type ModelEdit = z.infer<typeof ModelEditSchema>;

export interface GuardedEdit {
  field: ProofreadField;
  before: string;
  after: string;
  offset: number;
  context_before: string;
  context_after: string;
  reason?: string;
}

export interface GuardedResult {
  edits: GuardedEdit[];
  truncated: boolean;
}

/**
 * Move an index off the low half of a surrogate pair, so a slice cannot split
 * one. `direction` says which way there is room to move.
 *
 * `offset` itself never needs this: it can only ever land where a whole
 * substring matched, so it is already on a code point boundary. The context
 * window does, because it is cut at a fixed distance either side of the span
 * and lands wherever that happens to be. A split pair reaches the wire as a
 * lone surrogate and a PM's screen as a replacement character.
 *
 * Code points, not grapheme clusters. A combining mark orphaned onto the
 * character before it renders oddly; a lone surrogate is invalid text. The
 * first is cosmetic and the second is a bug, so this fixes the second. Node 22
 * has Intl.Segmenter if the cosmetic case ever matters enough.
 */
function toCodePointBoundary(
  text: string,
  index: number,
  direction: "forward" | "back",
): number {
  const code = text.charCodeAt(index);
  const isLowSurrogate = code >= 0xdc00 && code <= 0xdfff;
  if (!isLowSurrogate || index <= 0 || index >= text.length) return index;
  const previous = text.charCodeAt(index - 1);
  const followsHighSurrogate = previous >= 0xd800 && previous <= 0xdbff;
  if (!followsHighSurrogate) return index;
  return direction === "forward" ? index + 1 : index - 1;
}

/**
 * The text immediately either side of a span, as two separate strings.
 *
 * Two rather than one window with the span inside it, because a single window
 * does not do the job it exists for. `title` and `location` cap at 200
 * characters, so a 40 character window on each side usually spans the whole
 * field, and every occurrence of a repeated word comes back with an IDENTICAL
 * string. The first version of this returned one window and the test for
 * "repeats are distinguishable" failed on a 43 character description, which is
 * shorter than most real ones.
 *
 * Splitting also means the client never slices this text, so it cannot
 * reintroduce the surrogate problem below.
 */
/**
 * Cut model prose to the length the response contract allows, without splitting
 * a character in half.
 *
 * A plain `.slice(80)` is the same bug `toCodePointBoundary` exists to prevent
 * a hundred lines above, and it slips past the outgoing zod as well: a string
 * ending in half an emoji is still 80 units long, so `.max(80)` passes it and a
 * replacement character reaches the PM's screen. Spread first so the cut lands
 * on code points, then re-check the length, because a code point can be two
 * units and the spread alone can still leave the string over the cap.
 */
function truncateReason(reason: string): string {
  if (reason.length <= proofreadTextResponseEditsItemReasonMax) return reason;
  const points = [...reason];
  let out = "";
  for (const point of points) {
    if (out.length + point.length > proofreadTextResponseEditsItemReasonMax) {
      break;
    }
    out += point;
  }
  return out;
}

function contextAround(
  text: string,
  offset: number,
  length: number,
): { before: string; after: string } {
  const rawStart = Math.max(0, offset - CONTEXT_WINDOW);
  const rawEnd = Math.min(text.length, offset + length + CONTEXT_WINDOW);
  return {
    before: text.slice(toCodePointBoundary(text, rawStart, "forward"), offset),
    after: text.slice(
      offset + length,
      toCodePointBoundary(text, rawEnd, "back"),
    ),
  };
}

/**
 * Every occurrence of `needle` in `haystack`, scanning forward by the needle's
 * own length so matches cannot overlap each other.
 *
 * Advancing by 1 instead would report "aa" three times in "aaaa" at offsets 0,
 * 1 and 2, which is not three separate things a PM could sensibly accept.
 */
function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return found;
    found.push(at);
    from = at + needle.length;
  }
}

/**
 * Turn what the model said into what the PM is allowed to see.
 *
 * Pure, exported, and tested step by step, because this is the part of the
 * feature that carries the guarantee. Every step runs WITHIN ONE FIELD: offsets
 * from different fields are not comparable, so a merged list would treat offset
 * 40 in `title` and offset 40 in `description` as overlapping, and would drop a
 * real correction to prove it.
 */
export function guardEdits(
  submitted: SubmittedText,
  modelEdits: readonly ModelEdit[],
): GuardedResult {
  const edits: GuardedEdit[] = [];
  let truncated = false;

  for (const field of PROOFREAD_FIELDS) {
    const text = submitted[field];
    // Step 1: a field the request did not carry cannot be corrected. Checked by
    // the presence of the submitted text rather than by a separate list, so the
    // two cannot disagree.
    if (text === undefined) continue;

    const forField: GuardedEdit[] = [];

    for (const edit of modelEdits) {
      if (edit.field !== field) continue;

      // Step 2. An empty `before` is not a curiosity: indexOf("") matches at
      // every index, so a 5000 character description would expand to 5001
      // edits, each proposing to insert something at a different place.
      if (edit.before === "" || edit.before === edit.after) continue;

      // Step 2b. THE BOUNDS THE RESPONSE CONTRACT DECLARES, enforced here
      // because this is the only place that can.
      //
      // openapi.yaml caps `before` and `after` at 120 and requires both to be
      // non-empty, and the route parses its own response against that. Nothing
      // between the model and here checked any of it, so three shapes of
      // ORDINARY model output turned a set of good corrections into a 500 that
      // lost all of them: a `before` longer than 120 (easy on a 5000 character
      // description), an `after` longer than 120, and `after: ""`, which is
      // how a model naturally encodes "delete this duplicated word".
      //
      // Deliberately dropped rather than accepted: a deletion is a real
      // proofreading correction, but it is not what this card scoped, and the
      // panel renders `before` struck through followed by `after`, which for an
      // empty `after` shows a change to nothing. Worth its own card rather than
      // arriving as a side effect of a bounds check.
      //
      // The limits come from the generated constants rather than being retyped,
      // so openapi.yaml stays the single source and a spec change cannot leave
      // this behind.
      if (edit.after === "") continue;
      if (
        edit.before.length > proofreadTextResponseEditsItemBeforeMax ||
        edit.after.length > proofreadTextResponseEditsItemAfterMax
      ) {
        continue;
      }

      // Step 3. Zero occurrences means the model produced text the PM did not
      // write. THIS IS THE GUARD; everything else here is hygiene.
      //
      // The guarantee lives in `occurrences` returning an empty list and the
      // loop below iterating zero times, NOT in the early continue: mutation
      // testing showed deleting that line changes no behaviour and no test,
      // because an empty list pushes nothing either way. It is kept for
      // readability. What DOES break three tests is making `occurrences`
      // answer with a position it did not find, which is the real failure this
      // exists to stop.
      const at = occurrences(text, edit.before);
      if (at.length === 0) continue;
      // Too common to be addressable one at a time. Keep the first few and SAY
      // SO rather than dropping the suggestion whole: silently returning no
      // edits makes the client read "checked, nothing wrong" and save without a
      // word, so a PM who made the same typo eleven times instead of ten got a
      // silent save with eleven misspellings. A silent drop is the one outcome
      // this card treats as worse than the typo.
      const capped = at.slice(0, MAX_OCCURRENCES_PER_SUGGESTION);
      if (capped.length < at.length) truncated = true;

      for (const offset of capped) {
        const context = contextAround(text, offset, edit.before.length);
        forField.push({
          field,
          before: edit.before,
          after: edit.after,
          offset,
          context_before: context.before,
          context_after: context.after,
          // Truncated rather than dropped, unlike the spans above. `reason` is
          // a label beside the change, so losing a real correction because the
          // model was chatty about it would be the wrong trade. Nothing in the
          // prompt or the response schema tells the model this field is short,
          // so a whole explanatory sentence is the expected answer rather than
          // an aberration.
          ...(edit.reason !== null
            ? {
                reason: truncateReason(edit.reason),
              }
            : {}),
        });
      }
    }

    // Step 4: resolve overlaps by SWEEPING, holding the end of the last edit
    // kept. Comparing pairs is wrong for chains: with A(0-10), B(5-15) and
    // C(12-20), a pairwise rule drops C because B eliminates it before B is
    // itself dropped, losing a correction that does not overlap anything kept.
    //
    // The sort needs all three keys to be a total order. Array.sort is stable,
    // so with only offset and length the result would depend on the order the
    // model happened to emit two different replacements for one span, which is
    // arbitrary and would make the response unreproducible.
    forField.sort(
      (a, b) =>
        a.offset - b.offset ||
        b.before.length - a.before.length ||
        (a.after < b.after ? -1 : a.after > b.after ? 1 : 0),
    );

    const kept: GuardedEdit[] = [];
    let sweptTo = -1;
    for (const edit of forField) {
      if (edit.offset < sweptTo) continue;
      kept.push(edit);
      sweptTo = edit.offset + edit.before.length;
    }

    // Step 5. A span like a double space can legitimately occur many times
    // across several suggestions, so the cap is real even after step 3. Saying
    // nothing about it would read as "we found 50 problems" rather than "we
    // stopped counting".
    if (kept.length > MAX_EDITS_PER_FIELD) {
      truncated = true;
      kept.length = MAX_EDITS_PER_FIELD;
    }
    edits.push(...kept);
  }

  return { edits, truncated };
}

/**
 * Ask Gemini for corrections to text a PM typed, and return only the ones that
 * survive the guard.
 *
 * `thinkingBudget: 0` is not a micro-optimisation. This runs inside a request a
 * person is waiting on, on jobsite cellular, and the client gives up after 8
 * seconds. With default thinking a structured-output call over a 5000 character
 * description routinely takes longer than that, which would make the fail-open
 * path the normal path and the feature would quietly do nothing at all.
 *
 * The caller is expected to treat a throw as "no suggestions" and carry on.
 * Recording what a PM saw on a site is never blocked by a spellchecker.
 */
export async function proofreadText(
  submitted: SubmittedText,
  signal?: AbortSignal,
): Promise<GuardedResult> {
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [
      {
        role: "user",
        parts: [{ text: PROMPT }, { text: JSON.stringify(submitted) }],
      },
    ],
    config: {
      responseMimeType: "application/json",
      responseSchema: PROOFREAD_RESPONSE_SCHEMA,
      thinkingConfig: { thinkingBudget: 0 },
      ...(signal ? { abortSignal: signal } : {}),
    },
  });

  const text = response.text;
  if (!text) {
    throw new Error("Empty response from Gemini");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // Do NOT log `err` directly: a JSON.parse SyntaxError message embeds a
    // snippet of the invalid input, which here is raw model output derived from
    // text a PM typed about a client's jobsite.
    logger.error(
      {
        errorName: err instanceof Error ? err.name : typeof err,
        textLength: text.length,
      },
      "Gemini returned non-JSON output while proofreading",
    );
    throw new Error("Gemini returned a malformed response");
  }

  const validation = ModelProofreadSchema.safeParse(parsed);
  if (!validation.success) {
    logger.error(
      { issues: validation.error.issues },
      "Proofread response failed schema validation",
    );
    throw new Error("Gemini returned a response in an unexpected shape");
  }

  const guarded = guardEdits(submitted, validation.data.edits);
  logger.info(
    {
      proposed: validation.data.edits.length,
      kept: guarded.edits.length,
      truncated: guarded.truncated,
    },
    "Proofread complete",
  );
  return guarded;
}
