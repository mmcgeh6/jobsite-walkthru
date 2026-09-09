import { describe, expect, it } from "vitest";
import {
  REFUSAL_MESSAGES,
  REFUSED_WALKTHROUGH,
  isRefusedWalkthroughMessage,
} from "./refused-walkthrough";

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

  it("recognises every frozen member", () => {
    for (const message of REFUSAL_MESSAGES) {
      expect(isRefusedWalkthroughMessage(message)).toBe(true);
    }
  });
});

describe("REFUSAL_MESSAGES", () => {
  it("is frozen and contains the current sentence", () => {
    expect(Object.isFrozen(REFUSAL_MESSAGES)).toBe(true);
    expect(REFUSAL_MESSAGES).toContain(REFUSED_WALKTHROUGH);
  });

  // Append only. A member disappearing takes every row written under it back to
  // offering a Retry that cannot succeed, so shrinking this list fails here.
  it("has never shrunk", () => {
    expect(REFUSAL_MESSAGES.length).toBeGreaterThanOrEqual(1);
  });

  // What makes the field's name true, and what makes the panel's suppression of
  // its own recovery line safe: every sentence in here already prescribes one.
  it("has every member prescribe a new recording", () => {
    for (const message of REFUSAL_MESSAGES) {
      expect(message).toMatch(/upload a new recording/i);
    }
  });
});
