import { describe, expect, it } from "vitest";
import {
  REFUSAL_MESSAGES,
  REFUSED_WALKTHROUGH,
  isRefusedWalkthroughMessage,
} from "./refused-walkthrough";

/**
 * Every sentence this product has ever stored for a refusal, AS A LITERAL.
 *
 * Never read from the module. A test that derives the history from the current
 * constant moves with the edit it exists to catch: rewording
 * `REFUSED_WALKTHROUGH` would rewrite the list, the derived expectation and the
 * assertion together, and stay green while every row already written under the
 * old wording went back to offering a Retry that cannot succeed.
 *
 * So a wording change goes red here, and the way to make it green again is to
 * append the previous sentence to `REFUSAL_MESSAGES`. Add a line here at the
 * same time; never edit or delete one.
 */
const EVER_STORED: readonly string[] = [
  "This walkthrough could not be read as a video, so no report was built. " +
    "Upload a new recording.",
];

describe("isRefusedWalkthroughMessage", () => {
  const cases: Array<[string, string | null | undefined, boolean]> = [
    ["the sentence the runner writes today", REFUSED_WALKTHROUGH, true],
    [
      "a PREFIX of it",
      "This walkthrough could not be read as a video, so no report was built.",
      false,
    ],
    ["it with something appended", `${REFUSED_WALKTHROUGH} Try again.`, false],
    [
      "the generic failure sentence",
      "Something went wrong while building this report from your walkthrough.",
      false,
    ],
    ["null", null, false],
    ["undefined", undefined, false],
    ["the empty string", "", false],
  ];

  for (const [name, stored, expected] of cases) {
    it(`answers ${expected} for ${name}`, () => {
      expect(isRefusedWalkthroughMessage(stored)).toBe(expected);
    });
  }

  // The append-only invariant, and the only assertion here that a reworded
  // sentence cannot satisfy by moving with it. Removing a member breaks it too,
  // at any list size, which counting members does not.
  it.each(EVER_STORED)(
    "still recognises a sentence already stored: %s",
    (stored) => {
      expect(
        isRefusedWalkthroughMessage(stored),
        "a job row holding this sentence would go back to offering a Retry that cannot succeed",
      ).toBe(true);
    },
  );
});

describe("REFUSAL_MESSAGES", () => {
  it("is frozen and contains the current sentence", () => {
    expect(Object.isFrozen(REFUSAL_MESSAGES)).toBe(true);
    expect(REFUSAL_MESSAGES).toContain(REFUSED_WALKTHROUGH);
  });

  it("carries at least one member per sentence ever stored", () => {
    expect(REFUSAL_MESSAGES.length).toBeGreaterThanOrEqual(EVER_STORED.length);
  });

  // What makes the field's name true, and what makes the panel's suppression of
  // its own recovery line safe: every sentence in here already prescribes one.
  it("has every member prescribe a new recording", () => {
    for (const message of REFUSAL_MESSAGES) {
      expect(message).toMatch(/upload a new recording/i);
    }
  });
});
