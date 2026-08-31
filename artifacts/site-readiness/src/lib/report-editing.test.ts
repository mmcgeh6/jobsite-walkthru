import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { Finding, Report } from "@workspace/api-client-react";
import {
  actionItemsKey,
  actionItemsSaveState,
  applyEdits,
  emptyNewFindingDraft,
  FIELD_LIMITS,
  findingDraftFrom,
  findingKey,
  findingSaveState,
  MAX_ACTION_ITEMS,
  MAX_PHOTO_BYTES,
  newFindingSaveState,
  proofreadableText,
  reportDetailsKey,
  reportDetailsSaveState,
  summaryKey,
  reanchorTo,
  advanceOnOwnWrite,
  UNKNOWN_ANCHOR,
  summarySaveState,
  type OpenedAt,
  type OwnWriteEvent,
  type NewFindingDraft,
} from "./report-editing";

// What this file protects: which fields an edit actually sends, and whether a
// Save button should be live.
//
// Both are invisible when wrong. Sending a field that did not change still
// answers 200, and the only symptom is a revision bumped for nothing and every
// stored PDF marked stale. Sending an untrimmed value stores trailing
// whitespace in a document a general contractor reads. A Save button that is
// dead for a reason the PM cannot see just looks broken.

const report: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [],
  action_items_for_gc: ["Cure the slab", "Clear the east approach"],
  created_at: "2026-01-01T00:00:00.000Z",
  pdf_url: "/api/reports/5/pdf",
  created_by: 3,
  created_by_name: "Garrett Harman",
  revision: 2,
  updated_at: "2026-02-01T00:00:00.000Z",
  updated_by: 3,
  updated_by_name: "Garrett Harman",
  abandoned_copies: [],
};

/**
 * What an editor froze when it opened, for the tests that are not ABOUT the
 * freezing. It matches `report.revision`, so these keep asserting what they
 * always asserted.
 *
 * Note what that means: none of them can tell a frozen token from a live one,
 * because both answer 2 here. The tests that CAN are the four named "carries
 * the token frozen at open", and they are the only reason this parameter is
 * covered at all. Do not read a green suite as proof of the fix without them.
 */
const OPENED: OpenedAt = { key: "irrelevant to these", revision: 2 };

const finding: Finding = {
  id: 91,
  display_order: 1,
  timestamp: "00:42",
  title: "Slab edge undercut",
  location: "East bay",
  description: "The slab edge is undercut by roughly two inches.",
  status: "NOT READY",
  trade: "Concrete",
  screenshot_url: null,
  // The three fields below are REQUIRED by the generated `Finding`, and this
  // fixture went without them through three releases because this file was not
  // typechecked. Nothing in `report-editing.ts` reads any of them, so their
  // absence changed no assertion; what it did was let the annotation on the
  // line above claim a contract the object did not satisfy.
  //
  // The values are the consistent ones for a finding with no picture, not
  // placeholders: an untouched screenshot is 0 degrees, and `extraction_failed`
  // is the schema's own reason for a finding that has no screenshot at all,
  // which is what `screenshot_url: null` says here.
  screenshot_rotation: 0,
  added_on: "2026-08-14",
  frames: { available: false, reason: "extraction_failed" },
};

describe("the field limits stay in step with openapi.yaml", () => {
  // These constants are duplicated in the browser rather than imported, because
  // the runtime copy lives in @workspace/api-zod and pulling that in would put
  // a schema library in the bundle to read five numbers.
  //
  // So the duplication needs a gate. Without one, raising maxLength in the spec
  // leaves the form capping input at the old number (a PM silently cannot type
  // the last 200 characters), and lowering it leaves the form accepting text
  // the server rejects with a generic 400 nobody can act on.
  const specPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../../lib/api-spec/openapi.yaml",
  );
  const spec = fs.readFileSync(specPath, "utf8").split("\n");

  /**
   * Every maxLength declared for a property of this name, anywhere in the spec.
   *
   * Read as a set rather than as "the first one", because these names appear in
   * several schemas: `title` is a property of Finding as well as of
   * FindingUpdateInput. Only the input schemas carry a maxLength, but asserting
   * over all of them means the day someone bounds the response schema too, this
   * notices rather than silently reading whichever came first.
   */
  const declaredMaxLengths = (property: string): number[] => {
    const found: number[] = [];
    spec.forEach((line, idx) => {
      if (!new RegExp(`^\\s+${property}:\\s*$`).test(line)) return;
      for (const next of spec.slice(idx + 1, idx + 6)) {
        const match = /^\s+maxLength:\s*(\d+)\s*$/.exec(next);
        if (match) found.push(Number(match[1]));
        // A new property started; stop before reading its limit as this one's.
        if (/^\s+\w+:\s*$/.test(next)) break;
      }
    });
    return found;
  };

  it.each([
    ["summary", FIELD_LIMITS.summary],
    ["title", FIELD_LIMITS.title],
    ["location", FIELD_LIMITS.location],
    ["description", FIELD_LIMITS.description],
    ["trade", FIELD_LIMITS.trade],
    ["walkthrough_date", FIELD_LIMITS.walkthroughDate],
  ])("bounds %s exactly as the spec does", (property, limit) => {
    const declared = declaredMaxLengths(property);
    // Non-empty, or the scanner silently found nothing and the assertion below
    // would pass against every value.
    expect(declared.length).toBeGreaterThan(0);
    expect([...new Set(declared)]).toEqual([limit]);
  });

  /**
   * The block of spec lines belonging to one named property, from its own line
   * down to the next line at the same or shallower indentation.
   *
   * Needed because action_items_for_gc's limits are NESTED: maxItems on the
   * array and maxLength under `items:`. The flat scanner above keys on
   * `^\s+<property>:$` and structurally could not reach either, so the one
   * limit it silently skipped was the action item, while FIELD_LIMITS' doc
   * comment claimed all of them were covered. Found by the test review.
   */
  const blockFor = (property: string): string[] => {
    const start = spec.findIndex((line) =>
      new RegExp(`^(\\s+)${property}:\\s*$`).test(line),
    );
    if (start === -1) return [];
    const indent = /^(\s*)/.exec(spec[start])![1].length;
    const rest = spec.slice(start + 1);
    const end = rest.findIndex(
      (line) => line.trim() !== "" && /^(\s*)/.exec(line)![1].length <= indent,
    );
    return rest.slice(0, end === -1 ? undefined : end);
  };

  it("caps the action item list at what the spec allows", () => {
    // Anchored to the property rather than to the first maxItems anywhere in
    // the file, which is only correct while exactly one exists.
    const block = blockFor("action_items_for_gc");
    expect(block.length).toBeGreaterThan(0);
    const maxItems = block.find((line) => /^\s+maxItems:\s*\d+\s*$/.test(line));
    expect(maxItems).toBeDefined();
    expect(Number(/(\d+)/.exec(maxItems as string)?.[1])).toBe(
      MAX_ACTION_ITEMS,
    );
  });

  it("bounds a single action item exactly as the spec does", () => {
    const block = blockFor("action_items_for_gc");
    const maxLength = block.find((line) =>
      /^\s+maxLength:\s*\d+\s*$/.test(line),
    );
    expect(maxLength).toBeDefined();
    expect(Number(/(\d+)/.exec(maxLength as string)?.[1])).toBe(
      FIELD_LIMITS.actionItem,
    );
  });
});

describe("summarySaveState", () => {
  it("sends the trimmed value when it changed", () => {
    const state = summarySaveState(
      report,
      "  The slab is cured now.  ",
      OPENED,
    );
    expect(state).toEqual({
      kind: "ready",
      // The concurrency token rides along on every patch: the server refuses
      // the write if the report moved on since this draft was opened.
      patch: {
        expected_revision: report.revision,
        summary: "The slab is cured now.",
      },
    });
  });

  it("blocks an unchanged summary", () => {
    expect(summarySaveState(report, report.summary, OPENED).kind).toBe(
      "blocked",
    );
  });

  it("blocks a summary that differs only by surrounding whitespace", () => {
    // The value would be identical once the server trims nothing and stores it,
    // so this save would bump the revision and mark every PDF of this report
    // stale for an edit that changed no words.
    expect(summarySaveState(report, `  ${report.summary}  `, OPENED).kind).toBe(
      "blocked",
    );
  });

  it("blocks an empty summary and says so", () => {
    const state = summarySaveState(report, "   ", OPENED);
    expect(state.kind).toBe("blocked");
    // The reason is shown next to the disabled button, so it has to name the
    // problem rather than be any non-empty string.
    expect(state.kind === "blocked" && state.reason).toMatch(
      /cannot be empty/i,
    );
  });

  it("blocks a summary past the limit and names the numbers", () => {
    const state = summarySaveState(
      report,
      "x".repeat(FIELD_LIMITS.summary + 1),
      OPENED,
    );
    expect(state.kind).toBe("blocked");
    expect(state.kind === "blocked" && state.reason).toContain(
      String(FIELD_LIMITS.summary),
    );
  });
});

describe("reportDetailsSaveState", () => {
  const draft = {
    overallStatus: report.overall_status,
    walkthroughDate: report.walkthrough_date ?? "",
  };

  it("blocks when nothing changed", () => {
    expect(reportDetailsSaveState(report, draft, OPENED).kind).toBe("blocked");
  });

  it("sends only the status when only the status changed", () => {
    const state = reportDetailsSaveState(
      report,
      {
        ...draft,
        overallStatus: "COMPLETE",
      },
      OPENED,
    );
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, overall_status: "COMPLETE" },
    });
  });

  it("sends an explicit null to clear the walkthrough date", () => {
    const state = reportDetailsSaveState(
      report,
      {
        ...draft,
        walkthroughDate: "   ",
      },
      OPENED,
    );
    // null, not "". The column is nullable, and an empty string would render as
    // a blank labelled row in the PDF rather than as an absent one.
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, walkthrough_date: null },
    });
  });

  it("treats an absent date and an empty field as the same state", () => {
    // walkthrough_date is optional AND nullable in the response, so a report
    // that never had one arrives with the key missing. Without the `?? null`
    // in the comparison, opening this form and saving without touching it
    // would send walkthrough_date: null as though it were a change.
    const dateless: Report = { ...report, walkthrough_date: null };
    expect(
      reportDetailsSaveState(
        dateless,
        {
          overallStatus: dateless.overall_status,
          walkthroughDate: "",
        },
        OPENED,
      ).kind,
    ).toBe("blocked");
  });
});

describe("actionItemsSaveState", () => {
  it("blocks an unchanged list", () => {
    expect(
      actionItemsSaveState(report, [...report.action_items_for_gc], OPENED)
        .kind,
    ).toBe("blocked");
  });

  it("drops blank rows rather than refusing to save", () => {
    // A blank row is what a freshly clicked "Add action item" looks like.
    // Rejecting the save because of one would leave the button dead with no
    // cause the PM could see.
    //
    // The fixture has to carry a REAL edit alongside the blank, or dropping and
    // refusing are indistinguishable: the first version appended a blank to an
    // otherwise unchanged list, so `blocked` was the right answer either way
    // and a mutant that refused on any empty row passed. Proven hollow by the
    // review's mutation run.
    const state = actionItemsSaveState(
      report,
      [...report.action_items_for_gc, "   ", "Re-stake the north line"],
      OPENED,
    );
    expect(state).toEqual({
      kind: "ready",
      patch: {
        expected_revision: 2,
        action_items_for_gc: [
          ...report.action_items_for_gc,
          "Re-stake the north line",
        ],
      },
    });
  });

  it("blocks a list whose only change is a blank row, and says it is unchanged", () => {
    const state = actionItemsSaveState(
      report,
      [...report.action_items_for_gc, "   "],
      OPENED,
    );
    expect(state.kind).toBe("blocked");
    // The REASON matters: "no changes" is right, "an item is empty" would mean
    // the blank was rejected rather than dropped.
    expect(state.kind === "blocked" && state.reason).toMatch(/no changes/i);
  });

  it("trims what it does send", () => {
    const state = actionItemsSaveState(
      report,
      [
        "  Cure the slab  ",
        "Clear the east approach",
        "  Re-stake the north line  ",
      ],
      OPENED,
    );
    expect(state).toEqual({
      kind: "ready",
      patch: {
        expected_revision: 2,
        action_items_for_gc: [
          "Cure the slab",
          "Clear the east approach",
          "Re-stake the north line",
        ],
      },
    });
  });

  it("allows clearing the list entirely", () => {
    const state = actionItemsSaveState(report, [], OPENED);
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, action_items_for_gc: [] },
    });
  });

  it("blocks a list longer than the spec allows", () => {
    const state = actionItemsSaveState(
      report,
      Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, i) => `item ${i}`),
      OPENED,
    );
    expect(state.kind).toBe("blocked");
    expect(state.kind === "blocked" && state.reason).toContain(
      String(MAX_ACTION_ITEMS),
    );
  });

  it("blocks a single item past the per-item limit", () => {
    const state = actionItemsSaveState(
      report,
      ["x".repeat(FIELD_LIMITS.actionItem + 1)],
      OPENED,
    );
    expect(state.kind).toBe("blocked");
  });

  it("notices a reorder, which a length check alone would not", () => {
    const state = actionItemsSaveState(
      report,
      [...report.action_items_for_gc].reverse(),
      OPENED,
    );
    expect(state.kind).toBe("ready");
  });
});

describe("findingSaveState", () => {
  const draft = findingDraftFrom(finding);

  it("turns an absent trade into an empty string", () => {
    // The controlled-input guarantee the next test's comment describes but its
    // fixture (trade: "Concrete") never exercises.
    expect(findingDraftFrom({ ...finding, trade: null }).trade).toBe("");
  });

  it("starts from the finding's current values", () => {
    expect(draft).toEqual({
      title: "Slab edge undercut",
      location: "East bay",
      description: "The slab edge is undercut by roughly two inches.",
      status: "NOT READY",
      // null becomes "" so the input is controlled rather than flipping between
      // uncontrolled and controlled when a trade is typed.
      trade: "Concrete",
    });
  });

  it("blocks when nothing changed", () => {
    expect(findingSaveState(finding, draft, OPENED).kind).toBe("blocked");
  });

  it("sends ONLY the changed field", () => {
    const state = findingSaveState(
      finding,
      {
        ...draft,
        status: "COMPLETE",
      },
      OPENED,
    );
    // The whole point. Sending all five would rewrite four columns that did not
    // change, and would make a "save" with nothing edited still bump the
    // revision and mark the PDF stale.
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, status: "COMPLETE" },
    });
  });

  it("clears the trade with an explicit null", () => {
    const state = findingSaveState(finding, { ...draft, trade: "  " }, OPENED);
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, trade: null },
    });
  });

  it("does not resend an already-absent trade", () => {
    const untraded: Finding = { ...finding, trade: null };
    expect(
      findingSaveState(untraded, { ...findingDraftFrom(untraded) }, OPENED)
        .kind,
    ).toBe("blocked");
  });

  it.each(["title", "location", "description"] as const)(
    "blocks an empty %s and names it",
    (field) => {
      const state = findingSaveState(
        finding,
        {
          ...draft,
          [field]: "  ",
        },
        OPENED,
      );
      expect(state.kind).toBe("blocked");
      expect(state.kind === "blocked" && state.reason).toContain(field);
    },
  );

  it("blocks a title past the limit", () => {
    const state = findingSaveState(
      finding,
      {
        ...draft,
        title: "x".repeat(FIELD_LIMITS.title + 1),
      },
      OPENED,
    );
    expect(state.kind).toBe("blocked");
  });

  it("sends several fields when several changed", () => {
    const state = findingSaveState(
      finding,
      {
        ...draft,
        title: "  Slab edge undercut at grid C4  ",
        status: "PARTIALLY READY",
      },
      OPENED,
    );
    expect(state).toEqual({
      kind: "ready",
      patch: {
        expected_revision: 2,
        title: "Slab edge undercut at grid C4",
        status: "PARTIALLY READY",
      },
    });
  });
});

describe("the photo size limit stays in step with the server", () => {
  it("matches MAX_PHOTO_BYTES in photo-normalizer.ts", () => {
    // Read off disk rather than imported, because api-server is not a
    // dependency of this package and should not become one over a constant.
    // Same technique this file already uses for openapi.yaml.
    //
    // Without this the form happily accepts a photo the server then refuses,
    // and the PM finds out after waiting for the whole upload on jobsite
    // cellular. The limit is not in openapi.yaml because a multipart size cap
    // is enforced by the upload middleware, not by the schema, so there is
    // nothing in the contract for the generated client to carry.
    const normalizerPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../artifacts/api-server/src/lib/photo-normalizer.ts",
    );
    const source = fs.readFileSync(normalizerPath, "utf8");
    const match = source.match(
      /export const MAX_PHOTO_BYTES\s*=\s*([0-9*\s]+);/,
    );
    expect(
      match,
      "MAX_PHOTO_BYTES was renamed or reformatted in photo-normalizer.ts",
    ).not.toBeNull();

    // eslint-disable-next-line no-eval
    const serverValue = Number(
      match![1]
        .split("*")
        .map((n) => Number(n.trim()))
        .reduce((a, b) => a * b, 1),
    );
    expect(serverValue).toBe(MAX_PHOTO_BYTES);
  });
});

describe("newFindingSaveState", () => {
  const report = { revision: 4 } as Report;
  const draft = (over: Partial<NewFindingDraft> = {}): NewFindingDraft => ({
    ...emptyNewFindingDraft(),
    title: "Missing handrail",
    location: "Mezzanine stair",
    description: "No handrail on the east stair.",
    ...over,
  });

  it("defaults a new finding to NOT READY, not to COMPLETE", () => {
    // A PM adding a finding by hand is recording a problem. Defaulting to "this
    // is fine" is the value most likely to be left unchanged by accident, and
    // the one whose being wrong misleads a general contractor rather than
    // merely annoying them.
    expect(emptyNewFindingDraft().status).toBe("NOT READY");
  });

  it("carries the report's revision so the server's guard can fire", () => {
    const state = newFindingSaveState(report, draft());
    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;
    expect(state.patch.expected_revision).toBe(4);
  });

  it("trims the text it sends", () => {
    const state = newFindingSaveState(report, draft({ title: "  Gap  " }));
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.patch.title).toBe("Gap");
  });

  it("sends an absent trade as null rather than as an empty string", () => {
    // trade is nullable, and "" would render as a blank labelled row in the PDF
    // rather than as an absent one.
    const state = newFindingSaveState(report, draft({ trade: "   " }));
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.patch.trade).toBeNull();
  });

  it("sends no photo as undefined, not null", () => {
    // The generated client appends anything that is not undefined, so null
    // would arrive at the server as a file field containing "null".
    const state = newFindingSaveState(report, draft({ photo: null }));
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.patch.photo).toBeUndefined();
  });

  it.each([
    ["title", { title: "  " }, /title cannot be empty/i],
    ["location", { location: "" }, /location cannot be empty/i],
    ["description", { description: " " }, /description cannot be empty/i],
  ])(
    "blocks on an empty %s with a reason a person can read",
    (_n, over, re) => {
      const state = newFindingSaveState(report, draft(over));
      expect(state.kind).toBe("blocked");
      if (state.kind !== "blocked") return;
      expect(state.reason).toMatch(re);
    },
  );

  it("blocks on a title over the limit and says how far over", () => {
    const state = newFindingSaveState(
      report,
      draft({ title: "x".repeat(FIELD_LIMITS.title + 1) }),
    );
    if (state.kind !== "blocked") throw new Error("expected blocked");
    expect(state.reason).toContain(String(FIELD_LIMITS.title + 1));
    expect(state.reason).toContain(String(FIELD_LIMITS.title));
  });

  it("blocks an oversized photo before the upload rather than after it", () => {
    const photo = {
      size: MAX_PHOTO_BYTES + 1,
      name: "huge.jpg",
      type: "image/jpeg",
    } as File;
    const state = newFindingSaveState(report, draft({ photo }));
    if (state.kind !== "blocked") throw new Error("expected blocked");
    expect(state.reason).toMatch(/the limit is 25\s?MB/i);
  });

  it("accepts a photo exactly at the limit", () => {
    // Off-by-one at the boundary is the difference between refusing a photo the
    // server would have taken and accepting one it will not.
    const photo = { size: MAX_PHOTO_BYTES, name: "ok.jpg" } as File;
    expect(newFindingSaveState(report, draft({ photo })).kind).toBe("ready");
  });
});

describe("proofreadableText", () => {
  it("sends the untrimmed values, because offsets are measured against them", () => {
    const draft = { ...emptyNewFindingDraft(), title: "  teh panel  " };
    // newFindingSaveState trims, and it is the trimmed value that saves. If the
    // CHECK were sent the trimmed string, every offset would be measured from a
    // string the client no longer holds and applyEdits would drop them all at
    // its re-verify. This test is the only thing standing between here and that.
    expect(proofreadableText(draft).title).toBe("  teh panel  ");
  });

  it("omits fields the PM left blank rather than sending empty strings", () => {
    const draft = { ...emptyNewFindingDraft(), title: "teh panel" };
    expect(proofreadableText(draft)).toEqual({ title: "teh panel" });
  });
});

describe("applyEdits", () => {
  const at = (
    field: "title" | "location" | "description" | "trade",
    offset: number,
    before: string,
    after: string,
  ) => ({
    field,
    offset,
    before,
    after,
    context_before: "",
    context_after: "",
  });

  it("applies a single accepted edit", () => {
    const draft = { ...emptyNewFindingDraft(), title: "teh panel" };
    const { draft: next, dropped } = applyEdits(draft, [
      at("title", 0, "teh", "the"),
    ]);
    expect(next.title).toBe("the panel");
    expect(dropped).toEqual([]);
  });

  it("applies several edits in one field without invalidating later offsets", () => {
    // Ascending application would break this: replacing "teh" (3 chars) with
    // "the" is length-neutral, but "aa" to "bbbb" is not, and every offset after
    // it would then be two characters out.
    const draft = {
      ...emptyNewFindingDraft(),
      description: "aa middle teh end",
    };
    const { draft: next, dropped } = applyEdits(draft, [
      at("description", 0, "aa", "bbbb"),
      at("description", 10, "teh", "the"),
    ]);
    expect(next.description).toBe("bbbb middle the end");
    expect(dropped).toEqual([]);
  });

  it("does not interleave edits belonging to different fields", () => {
    // A single descending sort across fields would order these 12, 6, 0 and
    // splice each at a position computed against a different string.
    const draft = {
      ...emptyNewFindingDraft(),
      title: "teh panel",
      description: "aa bb teh cc",
    };
    const { draft: next } = applyEdits(draft, [
      at("title", 0, "teh", "the"),
      at("description", 6, "teh", "the"),
      at("description", 0, "aa", "AA"),
    ]);
    expect(next.title).toBe("the panel");
    expect(next.description).toBe("AA bb the cc");
  });

  it("drops, and REPORTS, an edit whose text the PM has since changed", () => {
    // The stale-offset case. The check ran against "teh panel"; the PM then
    // fixed it themselves. Splicing at the recorded offset would corrupt the
    // text, and silently doing nothing would leave the PM believing a change
    // they confirmed was made.
    const draft = { ...emptyNewFindingDraft(), title: "the panel" };
    const edit = at("title", 0, "teh", "the");
    const { draft: next, dropped } = applyEdits(draft, [edit]);
    expect(next.title).toBe("the panel");
    expect(dropped).toEqual([edit]);
  });

  it("still applies the edits that do fit when one is stale", () => {
    const draft = {
      ...emptyNewFindingDraft(),
      description: "changed teh end",
    };
    const stale = at("description", 0, "original", "corrected");
    const { draft: next, dropped } = applyEdits(draft, [
      stale,
      at("description", 8, "teh", "the"),
    ]);
    expect(next.description).toBe("changed the end");
    expect(dropped).toEqual([stale]);
  });

  it("leaves a field with no accepted edits byte for byte alone", () => {
    const draft = {
      ...emptyNewFindingDraft(),
      title: "teh panel",
      description: "  spaced  out  ",
    };
    const { draft: next } = applyEdits(draft, [at("title", 0, "teh", "the")]);
    expect(next.description).toBe("  spaced  out  ");
  });
});

/**
 * The section keys, which decide whether the conflict panel opens.
 *
 * They exist because every editor on the page shares one revision, so the
 * likely conflict is "they edited a different section". Getting a key wrong is
 * silent in both directions and the two directions cost different things: too
 * narrow and the panel says a section did not change when it did, which is the
 * message that talks a PM into overwriting somebody else's work; too wide and
 * the panel opens over identical text, which is the bug they were written to
 * fix.
 */
describe("the section keys", () => {
  const withFinding: Report = { ...report, findings: [finding] };

  it("changes when the summary changes, and not when another section does", () => {
    const base = summaryKey(report);
    expect(summaryKey({ ...report, summary: "Cured now." })).not.toBe(base);
    // Every other editable field on the report, at once. None belongs to this
    // section, so none may move this key.
    expect(
      summaryKey({
        ...report,
        overall_status: "COMPLETE",
        walkthrough_date: "March 2, 2026",
        action_items_for_gc: ["Something else"],
        revision: 99,
      }),
    ).toBe(base);
  });

  it("changes when the details change, and not when another section does", () => {
    const base = reportDetailsKey(report);
    expect(
      reportDetailsKey({ ...report, overall_status: "COMPLETE" }),
    ).not.toBe(base);
    expect(
      reportDetailsKey({ ...report, walkthrough_date: "March 2, 2026" }),
    ).not.toBe(base);
    expect(
      reportDetailsKey({
        ...report,
        summary: "Cured now.",
        action_items_for_gc: ["Something else"],
        revision: 99,
      }),
    ).toBe(base);
  });

  it("treats an absent walkthrough date as an explicit null", () => {
    // Both are the SAME state, exactly as reportDetailsSaveState treats them:
    // the field is optional in the response as well as nullable. Bare
    // interpolation renders them as the distinct strings "undefined" and
    // "null", so a key built that way reports a change on a form nobody
    // touched, and the panel opens over identical text.
    //
    // What this pins is the BEHAVIOUR, not the `?? null` in the source. Inside
    // an array JSON.stringify already writes undefined as null, so deleting
    // that operator leaves this green. Measured, and said here so nobody reads
    // this test as guarding a line it cannot reach.
    const absent: Report = { ...report };
    delete (absent as { walkthrough_date?: string | null }).walkthrough_date;
    const explicitNull: Report = { ...report, walkthrough_date: null };
    expect(reportDetailsKey(absent)).toBe(reportDetailsKey(explicitNull));
    // And an absent date is still not the same as a date.
    expect(reportDetailsKey(absent)).not.toBe(reportDetailsKey(report));
  });

  it("changes when the action items change, and not when another section does", () => {
    const base = actionItemsKey(report);
    expect(
      actionItemsKey({ ...report, action_items_for_gc: ["Cure the slab"] }),
    ).not.toBe(base);
    expect(
      actionItemsKey({
        ...report,
        summary: "Cured now.",
        overall_status: "COMPLETE",
        revision: 99,
      }),
    ).toBe(base);
  });

  it("treats a reordered action item list as a change", () => {
    // Order is content here. `actionItemsSaveState` compares index by index, so
    // swapping two items is a savable edit, and a key that sorted its input
    // before stringifying would call it unchanged. The PM would then be told
    // their edit did not collide, save, and overwrite the other person's
    // ordering. Measured: that spelling leaves every other test in this file
    // and in the component suite green.
    expect(
      actionItemsKey({
        ...report,
        action_items_for_gc: ["Clear the east approach", "Cure the slab"],
      }),
    ).not.toBe(actionItemsKey(report));
  });

  it("tells one merged action item from two separate ones", () => {
    // The reason this is JSON rather than a join. Any delimiter is a character
    // a PM can type: ["a|b"] and ["a","b"] produce the same joined string, so
    // merging two items into one line, or splitting one into two, would read as
    // no change at all. That is the whole content of this editor.
    expect(
      actionItemsKey({ ...report, action_items_for_gc: ["Cure|Clear"] }),
    ).not.toBe(
      actionItemsKey({ ...report, action_items_for_gc: ["Cure", "Clear"] }),
    );
  });

  it("covers every field the finding PATCH can write", () => {
    // The invariant with nothing but this test holding it up. `findingSaveState`
    // patches five fields and the conflict panel used to render three, so a key
    // copied from that markup answers "unchanged" when the other person edited
    // a location or a trade. The PM is then told their edit did not collide,
    // saves a sparse patch, and silently overwrites the field the message just
    // reassured them about.
    const base = findingKey(finding.id)(withFinding);
    const changes: Partial<Finding>[] = [
      { title: "Different title" },
      { location: "West bay" },
      { description: "Different description." },
      { status: "COMPLETE" },
      { trade: "Steel" },
    ];
    for (const change of changes) {
      expect(
        findingKey(finding.id)({
          ...withFinding,
          findings: [{ ...finding, ...change }],
        }),
      ).not.toBe(base);
    }
  });

  it("ignores a finding's position in the list", () => {
    // display_order is NOT an edit to this finding. Since the readiness
    // ordering shipped, a status change on any OTHER finding renumbers this
    // one, which is the single most common way the report moves under a PM.
    // Including it would open the panel over identical text on exactly the case
    // this whole mechanism exists to suppress.
    expect(
      findingKey(finding.id)({
        ...withFinding,
        findings: [{ ...finding, display_order: 7 }],
      }),
    ).toBe(findingKey(finding.id)(withFinding));
  });

  it("does not read a deleted finding as unchanged", () => {
    // Two absences must not compare equal to each other, and a missing finding
    // must not compare equal to a present one. `find(...)?.title ?? ""` fails
    // both ways round; this is why the whole finding is stringified instead.
    const gone: Report = { ...withFinding, findings: [] };
    expect(findingKey(finding.id)(gone)).not.toBe(
      findingKey(finding.id)(withFinding),
    );
    // And a finding whose fields are ALL empty is not the same as no finding.
    //
    // Every field, not just the title. Emptying one still leaves four others to
    // tell the two apart, so that version of this assertion passes against the
    // spelling it exists to reject: optional-chained reads defaulted to "",
    // which render a deleted finding and a blank one identically. A PM would
    // then be told their edit did not collide with a finding that no longer
    // exists to collide with.
    const blank: Finding = {
      ...finding,
      title: "",
      location: "",
      description: "",
      status: "" as Finding["status"],
      trade: "",
    };
    expect(findingKey(finding.id)(gone)).not.toBe(
      findingKey(finding.id)({ ...withFinding, findings: [blank] }),
    );
  });

  it("ignores a finding that is not the one being edited", () => {
    const other: Finding = { ...finding, id: 92, title: "A different finding" };
    expect(
      findingKey(finding.id)({
        ...withFinding,
        findings: [finding, other],
      }),
    ).toBe(findingKey(finding.id)(withFinding));
  });

  it("returns a string from every key", () => {
    // Not an array, not an object. Comparing those with !== happens to give the
    // right answer today only because React Query preserves the identity of
    // untouched subtrees; it turns into "always changed", silently, the day
    // anyone changes that setting.
    for (const key of [
      summaryKey(report),
      reportDetailsKey(report),
      actionItemsKey(report),
      findingKey(finding.id)(withFinding),
    ]) {
      expect(typeof key).toBe("string");
    }
  });
});

describe("the token every edit carries is the one frozen at open", () => {
  // These four are the whole point of the `openedAt` parameter, and they are
  // the only tests in this file that can fail if it is thrown away. Every other
  // save-state test passes `OPENED`, whose revision equals `report.revision`,
  // so reverting to the live value measures green in all of them.
  //
  // What is being protected: the report underneath an open editor moves on its
  // own, for five ordinary reasons (a focus refetch when the PM takes a photo,
  // a reconnect refetch when signal returns, a finding delete, any other
  // section saving, a remount). A save carrying the moved-on token is one the
  // server cannot refuse, so it accepts, and the other person's edit to this
  // section is destroyed with no conflict and no notice.
  //
  // So the fixture is deliberately asymmetric: the editor opened at 2, the
  // report is now at 9, and the patch must say 2. Reading the live value gives
  // 9 and fails. A fixture where the two agree would prove nothing.
  const opened: OpenedAt = { key: "captured at open", revision: 2 };
  const moved: Report = { ...report, revision: 9 };

  it("summary", () => {
    const state = summarySaveState(moved, "The slab is cured now.", opened);
    expect(state.kind === "ready" && state.patch.expected_revision).toBe(2);
  });

  it("report details", () => {
    const state = reportDetailsSaveState(
      moved,
      { overallStatus: "COMPLETE", walkthroughDate: report.walkthrough_date! },
      opened,
    );
    expect(state.kind === "ready" && state.patch.expected_revision).toBe(2);
  });

  it("action items", () => {
    const state = actionItemsSaveState(moved, ["Cure the slab"], opened);
    expect(state.kind === "ready" && state.patch.expected_revision).toBe(2);
  });

  it("a finding", () => {
    const state = findingSaveState(
      finding,
      { ...findingDraftFrom(finding), title: "Slab edge undercut badly" },
      opened,
    );
    expect(state.kind === "ready" && state.patch.expected_revision).toBe(2);
  });

  // The deliberate exception, asserted so that "fixing" it has to be a decision
  // rather than a tidy-up. Adding a finding is ADDITIVE: it cannot overwrite
  // anybody's edit, so the token buys no safety, and freezing it would only
  // manufacture refusals on the one path already known to throw away the photo
  // a PM just took on a jobsite.
  it("EXCEPT adding a finding, which sends the live revision on purpose", () => {
    const state = newFindingSaveState(moved, {
      ...emptyNewFindingDraft(),
      title: "New crack",
      location: "West bay",
      description: "A crack runs the length of the west bay.",
    });
    expect(state.kind === "ready" && state.patch.expected_revision).toBe(9);
  });
});

describe("reanchorTo", () => {
  // Both halves asserted, because only one of them is observable from the UI.
  // Leaving the KEY stale while moving the revision passed the entire component
  // suite, measured by mutation. This is the only place that can catch it, and
  // it is why the function exists instead of two inline object properties.
  const arrived: Report = {
    ...report,
    revision: 7,
    summary: "Marcus rewrote the summary.",
  };

  it("takes the revision from the report that arrived", () => {
    expect(reanchorTo(arrived, summaryKey).revision).toBe(7);
  });

  it("takes the key from the report that arrived, for the section given", () => {
    expect(reanchorTo(arrived, summaryKey).key).toBe(summaryKey(arrived));
  });

  it("uses the section it was handed, not some other section of the report", () => {
    // Guards the wiring rather than the arithmetic: handing a finding editor
    // the summary key would compare the wrong text and report "unchanged" for
    // an edit that landed squarely in the section being edited.
    const withFinding: Report = { ...arrived, findings: [finding] };
    expect(reanchorTo(withFinding, findingKey(finding.id)).key).toBe(
      findingKey(finding.id)(withFinding),
    );
    expect(reanchorTo(withFinding, findingKey(finding.id)).key).not.toBe(
      summaryKey(withFinding),
    );
  });

  it("produces both halves from ONE report, so the pair is one moment", () => {
    const pair = reanchorTo(arrived, summaryKey);
    expect(pair).toEqual({ key: summaryKey(arrived), revision: 7 });
    // Spelled as an exact equality rather than two toBe calls: a third field
    // appearing here without a matching assertion is how the pair quietly stops
    // being a pair.
    expect(Object.keys(pair).sort()).toEqual(["key", "revision"]);
  });
});

describe("advanceOnOwnWrite", () => {
  // The editor opened when the report was at 4, and this page then wrote,
  // carrying 4, and got 5 back. That is the ONLY shape that may advance.
  const frozen: OpenedAt = { key: summaryKey(report), revision: 4 };
  const returned: Report = {
    ...report,
    revision: 5,
    action_items_for_gc: ["Cure the slab"],
  };
  const ownWrite: OwnWriteEvent = {
    reportId: report.id,
    fromRevision: 4,
    updated: returned,
  };

  it("advances to the report that came back, when this page wrote exactly once", () => {
    // The EXACT pair, not "some newer revision". A membership assertion passes
    // on the wrong value, which is the failure UNKNOWN_ANCHOR's own test
    // already recorded once in this file.
    expect(
      advanceOnOwnWrite(frozen, ownWrite, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toEqual({
      key: summaryKey(returned),
      revision: 5,
    });
  });

  it("refuses a write to a DIFFERENT report", () => {
    // The page is reused across report ids without remounting, so a save on one
    // report can resolve after the PM has opened another. The keys collide
    // trivially: two reports with no action items both key as "[]".
    const elsewhere: OwnWriteEvent = { ...ownWrite, reportId: report.id + 4 };
    expect(
      advanceOnOwnWrite(frozen, elsewhere, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("refuses a draft restored with no anchor, on the ANCHOR and nothing else", () => {
    // ISOLATED, and the first version of this test was not. It handed the real
    // `summaryKey`, which returns `JSON.stringify(...)` and so can never equal
    // the empty-string sentinel, meaning the LAST guard refused it and this
    // test passed without the anchor check existing at all. Measured: deleting
    // the anchor check left it green.
    //
    // The stub returns the sentinel key, so every other guard is satisfied and
    // only the anchor check can produce the refusal.
    const unanchored: OpenedAt = { key: UNKNOWN_ANCHOR.key, revision: 4 };
    const sentinelKey = () => UNKNOWN_ANCHOR.key;
    expect(
      advanceOnOwnWrite(unanchored, ownWrite, {
        reportId: report.id,
        sectionKey: sentinelKey,
      }),
    ).toBeNull();
    // The control: the same stub with a REAL anchor does advance, so the
    // refusal above is the anchor and not the stub.
    expect(
      advanceOnOwnWrite({ key: "anchored", revision: 4 }, ownWrite, {
        reportId: report.id,
        sectionKey: () => "anchored",
      }),
    ).toEqual({ key: "anchored", revision: 5 });
  });

  it("refuses a body belonging to another report, however the event is LABELLED", () => {
    // Guard 3b, and nothing else reaches it. The "different report" case above
    // moves `event.reportId`, which is guard 1: this one keeps the label
    // correct and puts another report in the BODY, which is what a second
    // publisher, or a refactor moving the publisher's own id check, would
    // produce. Identity is taken from the payload rather than from a label the
    // caller supplies, and this function is exported and documented as the
    // safety boundary, so the guard has to hold on its own.
    const mislabelled: OwnWriteEvent = {
      reportId: report.id,
      fromRevision: 4,
      updated: { ...returned, id: report.id + 4 },
    };
    expect(
      advanceOnOwnWrite(frozen, mislabelled, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("refuses a write that answered 204, because the section cannot be checked", () => {
    const noBody: OwnWriteEvent = { ...ownWrite, updated: null };
    expect(
      advanceOnOwnWrite(frozen, noBody, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("refuses when something landed between the editor opening and this write", () => {
    // A colleague's edit took the report to 5 before this page wrote from 5 to
    // 6. The editor is still frozen at 4, so the report coming back carries a
    // change it has never seen.
    const later: OwnWriteEvent = {
      reportId: report.id,
      fromRevision: 5,
      updated: { ...returned, revision: 6 },
    };
    expect(
      advanceOnOwnWrite(frozen, later, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("refuses a response that is more than one revision ahead of what was sent", () => {
    // The route writes, then separately builds the body, so another write can
    // land in between. This is the guard that makes safety independent of
    // whether the section keys are complete, and it is the one a tolerant
    // comparison silently removes.
    const jumped: OwnWriteEvent = {
      ...ownWrite,
      updated: { ...returned, revision: 6 },
    };
    expect(
      advanceOnOwnWrite(frozen, jumped, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("refuses a response BEHIND what was sent, so the pair never moves backwards", () => {
    // An out-of-order or stale response. Pinned separately from the case above
    // because `!==` becoming `<` would let this one through.
    const behind: OwnWriteEvent = {
      ...ownWrite,
      updated: { ...returned, revision: 3 },
    };
    expect(
      advanceOnOwnWrite(frozen, behind, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("refuses when this page's own write changed THIS editor's section", () => {
    const summaryMoved: OwnWriteEvent = {
      ...ownWrite,
      updated: { ...returned, summary: "Somebody rewrote the summary." },
    };
    expect(
      advanceOnOwnWrite(frozen, summaryMoved, {
        reportId: report.id,
        sectionKey: summaryKey,
      }),
    ).toBeNull();
  });

  it("advances a finding editor when the write landed in another section", () => {
    // The wiring, not the arithmetic: the guards must be evaluated against the
    // section this editor holds, not against the summary for everyone.
    const withFinding: Report = { ...report, findings: [finding] };
    const frozenFinding: OpenedAt = {
      key: findingKey(finding.id)(withFinding),
      revision: 4,
    };
    const arrived: Report = {
      ...withFinding,
      revision: 5,
      summary: "The PM rewrote the summary.",
    };
    expect(
      advanceOnOwnWrite(
        frozenFinding,
        { reportId: report.id, fromRevision: 4, updated: arrived },
        { reportId: report.id, sectionKey: findingKey(finding.id) },
      ),
    ).toEqual({ key: findingKey(finding.id)(arrived), revision: 5 });
  });

  it("refuses an editor whose finding this write DELETED", () => {
    // `findingKey` answers the string "null" for a finding that is gone, which
    // cannot equal a five-field tuple, so guard 6 catches it. Load-bearing and
    // invisible: the editor for a deleted finding stays on screen holding the
    // PM's text.
    const withFinding: Report = { ...report, findings: [finding] };
    const frozenFinding: OpenedAt = {
      key: findingKey(finding.id)(withFinding),
      revision: 4,
    };
    const deleted: Report = { ...withFinding, revision: 5, findings: [] };
    expect(
      advanceOnOwnWrite(
        frozenFinding,
        { reportId: report.id, fromRevision: 4, updated: deleted },
        { reportId: report.id, sectionKey: findingKey(finding.id) },
      ),
    ).toBeNull();
  });

  it("advances a SURVIVING finding's editor when another finding was deleted", () => {
    // The other half of the same rule, and the reason `findingKey` deliberately
    // excludes display_order: a delete renumbers every finding after it, so a
    // key that included the number would refuse every surviving editor here.
    const other: Finding = { ...finding, id: 92, display_order: 2 };
    const withBoth: Report = { ...report, findings: [finding, other] };
    const frozenFinding: OpenedAt = {
      key: findingKey(finding.id)(withBoth),
      revision: 4,
    };
    const afterDelete: Report = {
      ...withBoth,
      revision: 5,
      findings: [{ ...finding, display_order: 1 }],
    };
    expect(
      advanceOnOwnWrite(
        frozenFinding,
        { reportId: report.id, fromRevision: 4, updated: afterDelete },
        { reportId: report.id, sectionKey: findingKey(finding.id) },
      ),
    ).toEqual({
      key: findingKey(finding.id)(afterDelete),
      revision: 5,
    });
  });
});

describe("every edit sends the frozen token, as a source rule", () => {
  // A scan, because the type system covers exactly one of the four call sites.
  // `findingSaveState` could drop its `report` parameter, so writing
  // `report.revision` there will not compile. The other three still need the
  // report for their own no-change comparison, so the wrong spelling compiles
  // in three of four places and reinstates a silent overwrite past a green
  // typecheck and a green suite. Same shape as the store SQL scan in the API.
  const source = fs.readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "./report-editing.ts",
    ),
    "utf8",
  );

  // COMMENTS ARE STRIPPED FIRST, and that is load-bearing rather than tidy.
  // The comment in `findingSaveState` explains the hazard by naming the wrong
  // spelling, so a scan of the raw text counts the documentation as a
  // violation. The alternative is a rule nobody may write down, which is the
  // same trap the docs-hygiene marker and the Tailwind class names in this repo
  // are described-not-quoted to avoid.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("assigns expected_revision from openedAt everywhere except the one allowed exception", () => {
    const assignments = [...code.matchAll(/expected_revision:\s*([^,\n]+)/g)]
      .map((m) => m[1].trim().replace(/;$/, ""))
      // The type declaration in `newFindingSaveState`'s return type, which
      // declares the field rather than assigning it.
      .filter((value) => value !== "number");
    // Non-empty, or the regex drifted and this passes over nothing. The same
    // failure mode as a gate that reports clean because it scanned no files.
    expect(assignments.length).toBeGreaterThanOrEqual(4);
    // And the stripping actually stripped: if the comment survived, the count
    // above still passes while this pins the exact population.
    expect(assignments).toHaveLength(5);

    const frozen = assignments.filter((v) => v === "openedAt.revision");
    const live = assignments.filter((v) => v === "report.revision");
    // Exactly one live read is allowed: adding a finding is additive, so it
    // cannot overwrite anybody's edit and freezing it would only manufacture
    // refusals on the path that loses the PM's photo.
    expect(live).toHaveLength(1);
    expect(frozen.length).toBe(assignments.length - 1);
  });
});
