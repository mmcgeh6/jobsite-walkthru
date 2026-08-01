import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { Finding, Report } from "@workspace/api-client-react";
import {
  actionItemsSaveState,
  FIELD_LIMITS,
  findingDraftFrom,
  findingSaveState,
  MAX_ACTION_ITEMS,
  reportDetailsSaveState,
  summarySaveState,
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
};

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
    const state = summarySaveState(report, "  The slab is cured now.  ");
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
    expect(summarySaveState(report, report.summary).kind).toBe("blocked");
  });

  it("blocks a summary that differs only by surrounding whitespace", () => {
    // The value would be identical once the server trims nothing and stores it,
    // so this save would bump the revision and mark every PDF of this report
    // stale for an edit that changed no words.
    expect(summarySaveState(report, `  ${report.summary}  `).kind).toBe(
      "blocked",
    );
  });

  it("blocks an empty summary and says so", () => {
    const state = summarySaveState(report, "   ");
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
    expect(reportDetailsSaveState(report, draft).kind).toBe("blocked");
  });

  it("sends only the status when only the status changed", () => {
    const state = reportDetailsSaveState(report, {
      ...draft,
      overallStatus: "COMPLETE",
    });
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, overall_status: "COMPLETE" },
    });
  });

  it("sends an explicit null to clear the walkthrough date", () => {
    const state = reportDetailsSaveState(report, {
      ...draft,
      walkthroughDate: "   ",
    });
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
      reportDetailsSaveState(dateless, {
        overallStatus: dateless.overall_status,
        walkthroughDate: "",
      }).kind,
    ).toBe("blocked");
  });
});

describe("actionItemsSaveState", () => {
  it("blocks an unchanged list", () => {
    expect(
      actionItemsSaveState(report, [...report.action_items_for_gc]).kind,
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
    const state = actionItemsSaveState(report, [
      ...report.action_items_for_gc,
      "   ",
      "Re-stake the north line",
    ]);
    expect(state).toEqual({
      kind: "ready",
      patch: {
        expected_revision: 2,
        expected_revision: 2,
        action_items_for_gc: [
          ...report.action_items_for_gc,
          "Re-stake the north line",
        ],
      },
    });
  });

  it("blocks a list whose only change is a blank row, and says it is unchanged", () => {
    const state = actionItemsSaveState(report, [
      ...report.action_items_for_gc,
      "   ",
    ]);
    expect(state.kind).toBe("blocked");
    // The REASON matters: "no changes" is right, "an item is empty" would mean
    // the blank was rejected rather than dropped.
    expect(state.kind === "blocked" && state.reason).toMatch(/no changes/i);
  });

  it("trims what it does send", () => {
    const state = actionItemsSaveState(report, [
      "  Cure the slab  ",
      "Clear the east approach",
      "  Re-stake the north line  ",
    ]);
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
    const state = actionItemsSaveState(report, []);
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, action_items_for_gc: [] },
    });
  });

  it("blocks a list longer than the spec allows", () => {
    const state = actionItemsSaveState(
      report,
      Array.from({ length: MAX_ACTION_ITEMS + 1 }, (_, i) => `item ${i}`),
    );
    expect(state.kind).toBe("blocked");
    expect(state.kind === "blocked" && state.reason).toContain(
      String(MAX_ACTION_ITEMS),
    );
  });

  it("blocks a single item past the per-item limit", () => {
    const state = actionItemsSaveState(report, [
      "x".repeat(FIELD_LIMITS.actionItem + 1),
    ]);
    expect(state.kind).toBe("blocked");
  });

  it("notices a reorder, which a length check alone would not", () => {
    const state = actionItemsSaveState(
      report,
      [...report.action_items_for_gc].reverse(),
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
    expect(findingSaveState(report, finding, draft).kind).toBe("blocked");
  });

  it("sends ONLY the changed field", () => {
    const state = findingSaveState(report, finding, {
      ...draft,
      status: "COMPLETE",
    });
    // The whole point. Sending all five would rewrite four columns that did not
    // change, and would make a "save" with nothing edited still bump the
    // revision and mark the PDF stale.
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, status: "COMPLETE" },
    });
  });

  it("clears the trade with an explicit null", () => {
    const state = findingSaveState(report, finding, { ...draft, trade: "  " });
    expect(state).toEqual({
      kind: "ready",
      patch: { expected_revision: 2, trade: null },
    });
  });

  it("does not resend an already-absent trade", () => {
    const untraded: Finding = { ...finding, trade: null };
    expect(
      findingSaveState(report, untraded, { ...findingDraftFrom(untraded) })
        .kind,
    ).toBe("blocked");
  });

  it.each(["title", "location", "description"] as const)(
    "blocks an empty %s and names it",
    (field) => {
      const state = findingSaveState(report, finding, {
        ...draft,
        [field]: "  ",
      });
      expect(state.kind).toBe("blocked");
      expect(state.kind === "blocked" && state.reason).toContain(field);
    },
  );

  it("blocks a title past the limit", () => {
    const state = findingSaveState(report, finding, {
      ...draft,
      title: "x".repeat(FIELD_LIMITS.title + 1),
    });
    expect(state.kind).toBe("blocked");
  });

  it("sends several fields when several changed", () => {
    const state = findingSaveState(report, finding, {
      ...draft,
      title: "  Slab edge undercut at grid C4  ",
      status: "PARTIALLY READY",
    });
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
