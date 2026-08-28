import { describe, it, expect } from "vitest";
import type { DropboxSync } from "@workspace/api-client-react";
import {
  deliveryIsStillComing,
  deliveryIsUnsettled,
} from "./dropbox-delivery-state";

/**
 * These two predicates replaced `===` chains that answered FALSE for any state
 * added later. The tests are driven from a compiler-forced key set for the
 * same reason the predicates use exhaustive switches: a list written by hand
 * is exactly what failed.
 */
const EVERY_STATE = {
  off: true,
  excluded: true,
  synced: true,
  pending: true,
  retrying: true,
  stuck: true,
  failing: true,
} satisfies Record<DropboxSync["state"], true>;

const ALL = Object.keys(EVERY_STATE) as Array<DropboxSync["state"]>;

describe("deliveryIsUnsettled", () => {
  it("covers every state the contract defines", () => {
    // Not a formality: the defect being fixed is a predicate that silently
    // stops covering the vocabulary. Asserting the partition is total is the
    // only assertion that would have caught it.
    expect(ALL.filter(deliveryIsUnsettled).sort()).toEqual([
      "failing",
      "pending",
      "retrying",
      "stuck",
    ]);
  });

  it("counts a report that has stopped recovering", () => {
    // The regression this file exists for. Renaming a jobsite while a delivery
    // is unsettled changes what the contractor eventually receives, and a
    // failing report is squarely in that case.
    expect(deliveryIsUnsettled("failing")).toBe(true);
  });

  it("counts a given-up report, because a later push still sends today's name", () => {
    expect(deliveryIsUnsettled("stuck")).toBe(true);
  });

  it("does not count a report the contractor already has", () => {
    expect(deliveryIsUnsettled("synced")).toBe(false);
  });
});

describe("deliveryIsStillComing", () => {
  it("covers every state the contract defines", () => {
    expect(ALL.filter(deliveryIsStillComing).sort()).toEqual([
      "failing",
      "pending",
      "retrying",
    ]);
  });

  it("counts a failing report, because the sweeper is still trying it", () => {
    // The distinction from `stuck`, and the reason there are two predicates
    // rather than one. A delete here really does cancel a delivery that was
    // going to arrive, so the confirmation has to say so.
    expect(deliveryIsStillComing("failing")).toBe(true);
  });

  it("does not count a given-up report, because nothing will move it", () => {
    expect(deliveryIsStillComing("stuck")).toBe(false);
  });
});

describe("a state this bundle has never heard of", () => {
  // The API deploys before the static site, so this is reached on a real
  // deploy rather than in theory. Both answers WARN, because the alternative
  // withholds a caveat before an irreversible delete.
  const future = "quarantined" as DropboxSync["state"];

  it("is treated as unsettled", () => {
    expect(deliveryIsUnsettled(future)).toBe(true);
  });

  it("is treated as still coming", () => {
    expect(deliveryIsStillComing(future)).toBe(true);
  });

  it("does not make every known state warn as a side effect", () => {
    // The control. Without it, both functions could `return true` outright and
    // the two assertions above would still pass.
    expect(deliveryIsUnsettled("synced")).toBe(false);
    expect(deliveryIsStillComing("stuck")).toBe(false);
  });
});

describe("the two predicates disagree on exactly one state", () => {
  it("and that state is stuck", () => {
    // Written as an assertion rather than a comment because collapsing these
    // into one helper is the obvious-looking simplification, and this is the
    // fact that makes it wrong.
    const disagree = ALL.filter(
      (s) => deliveryIsUnsettled(s) !== deliveryIsStillComing(s),
    );
    expect(disagree).toEqual(["stuck"]);
  });
});
