import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Report } from "@workspace/api-client-react";
import {
  draftKey,
  readStash,
  writeAnchor,
  writeDraft,
  clearDraft,
  hasDraft,
  clearDraftsExcept,
  clearAllDrafts,
} from "./draft-stash";
import {
  MAX_REVISION,
  MIN_REVISION,
  UNKNOWN_ANCHOR,
  summaryKey,
  actionItemsKey,
  reportDetailsKey,
  findingKey,
  type OpenedAt,
} from "./report-editing";

// This module had no test file until card 86bbfv5a8, which is most of why the
// bug it fixes survived: the stash stored a PM's words and nothing about what
// they were written against, and the only thing that could have noticed was a
// test of the record's shape.

beforeEach(() => {
  sessionStorage.clear();
});

const OWNER = 3;
const KEY = draftKey(OWNER, 5, "summary");
const ANCHOR: OpenedAt = { key: '"Slab is cured."', revision: 7 };

describe("a stash carries the words AND what they were typed against", () => {
  it("round trips both halves", () => {
    writeDraft(KEY, JSON.stringify("My text"));
    writeAnchor(KEY, ANCHOR);
    expect(readStash<string>(KEY)).toEqual({
      draft: "My text",
      openedAt: ANCHOR,
    });
  });

  it("keeps the DRAFT key in the shape older builds read", () => {
    // The property that makes a rollback survivable, and the reason the anchor
    // is a second key rather than a wrapper. The build before this card reads
    // this key with `JSON.parse(raw) as T` and uses the result AS the draft. If
    // this ever holds `{draft, openedAt}` again, that build puts an object into
    // a textarea and calls .trim() on it during render, which throws and takes
    // the report page down with no error boundary. sessionStorage survives a
    // refresh, so the white screen sticks until the tab is closed.
    writeDraft(KEY, JSON.stringify("My text"));
    writeAnchor(KEY, ANCHOR);
    const raw = sessionStorage.getItem(KEY);
    expect(raw).toBe(JSON.stringify("My text"));
    // Spelled as the old reader spells it, so this fails the day the shape moves.
    expect(JSON.parse(raw!) as unknown).toBe("My text");
  });

  it("clears the anchor with the draft", () => {
    // An anchor left behind is adopted by the NEXT draft for this section,
    // which is a pair from a different edit entirely: old text, newer anchor,
    // which is the exact combination the card removed.
    writeDraft(KEY, JSON.stringify("My text"));
    writeAnchor(KEY, ANCHOR);
    clearDraft(KEY);
    writeDraft(KEY, JSON.stringify("Different text"));
    expect(readStash<string>(KEY)).toEqual({
      draft: "Different text",
      openedAt: UNKNOWN_ANCHOR,
    });
  });

  it("is null when nothing is waiting", () => {
    expect(readStash<string>(KEY)).toBeNull();
    expect(hasDraft(KEY)).toBe(false);
  });

  it("is null once cleared", () => {
    writeDraft(KEY, JSON.stringify("x"));
    writeAnchor(KEY, ANCHOR);
    clearDraft(KEY);
    expect(readStash<string>(KEY)).toBeNull();
  });

  it("survives a value that is not JSON at all", () => {
    // sessionStorage is shared with anything else on the origin and a half
    // written record is a real outcome of a tab being killed mid-write. A
    // report page that white-screens because a draft could not be parsed is a
    // far worse bug than the one this module exists to fix.
    sessionStorage.setItem(KEY, "{not json");
    expect(readStash<string>(KEY)).toBeNull();
  });
});

describe("a stash with no anchor keeps the words and says the anchor is unknown", () => {
  // The migration case, and the reason it is not simply discarded: the words
  // are what the module exists to protect, and throwing them away at deploy
  // time is the failure it was built to prevent.

  it("reads a bare draft written by an older build", () => {
    // Exactly what shipped before 86bbfv5a8: JSON.stringify(draft), no wrapper.
    sessionStorage.setItem(KEY, JSON.stringify("Words from the old build"));
    expect(readStash<string>(KEY)).toEqual({
      draft: "Words from the old build",
      openedAt: UNKNOWN_ANCHOR,
    });
  });

  it("reads a bare ARRAY draft, which is a different shape entirely", () => {
    // The action items editor stashes a string[]. An object check that only
    // asked "is this an object" would treat this as a wrapper and hand back an
    // undefined draft.
    sessionStorage.setItem(KEY, JSON.stringify(["one", "two"]));
    expect(readStash<string[]>(KEY)).toEqual({
      draft: ["one", "two"],
      openedAt: UNKNOWN_ANCHOR,
    });
  });

  it.each([
    ["null", null],
    ["a bare string", "nonsense"],
    ["a revision that is a string", { key: "k", revision: "7" }],
    ["a revision that is missing", { key: "k" }],
    ["a key that is missing", { revision: 7 }],
    // The empty key is the spelling RESERVED for "no anchor", so a stored
    // record carrying one is not usable however plausible its revision looks.
    // Trusting it is the dangerous direction: the server compares only the
    // revision, so this would be ACCEPTED and overwrite the section blind.
    [
      "an empty key with an otherwise plausible revision",
      { key: "", revision: 7 },
    ],
    // Below the schema floor and above the route's 32 bit ceiling. Both reach a
    // 400, which renders the generic failure with no reload button, so a draft
    // anchored to either would be stuck rather than refused.
    ["a revision below the floor", { key: "k", revision: MIN_REVISION - 1 }],
    ["a revision past the ceiling", { key: "k", revision: MAX_REVISION + 1 }],
    ["a revision that is not whole", { key: "k", revision: 3.5 }],
  ])("refuses to trust %s", (_label, stored) => {
    // A HALF written pair is the dangerous shape, which is why every member is
    // checked rather than the presence of the object. A record whose revision
    // came back as a string would sail through a truthiness check and become an
    // `expected_revision` the server cannot refuse or cannot understand.
    writeDraft(KEY, JSON.stringify("x"));
    sessionStorage.setItem(`${KEY}:anchor`, JSON.stringify(stored));
    expect(readStash<string>(KEY)?.openedAt).toEqual(UNKNOWN_ANCHOR);
    // And the words survive every one of them. Discarding the draft is the
    // other way to be safe and it throws away what the module exists to keep.
    expect(readStash<string>(KEY)?.draft).toBe("x");
  });

  it("keeps the words when the ANCHOR is the thing that will not parse", () => {
    // The asymmetry the red team and codex both found. One try around both
    // reads meant a garbled anchor threw and the fallback discarded the DRAFT
    // too: the editor then opened on the stored text as if nothing were
    // waiting, and the paragraph was gone with no badge and no notice. A bad
    // anchor must cost the anchor, never the words.
    writeDraft(KEY, JSON.stringify("Two minutes of typing on a jobsite."));
    sessionStorage.setItem(`${KEY}:anchor`, "{not json");
    expect(readStash<string>(KEY)).toEqual({
      draft: "Two minutes of typing on a jobsite.",
      openedAt: UNKNOWN_ANCHOR,
    });
  });

  it("reports whether the draft actually landed", () => {
    // The caller has to know. Swallowing a quota failure is what let the two
    // keys diverge in the direction that costs somebody their work: the draft
    // is what grows, so it is what fails, and writing the anchor anyway pairs
    // the last draft that fit with an anchor from now.
    expect(writeDraft(KEY, JSON.stringify("fits"))).toBe(true);

    // Spied on the PROTOTYPE. jsdom's Storage methods live there, so assigning
    // to the instance silently does nothing and the test would pass against a
    // writeDraft that never reports a failure at all.
    const spy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("quota", "QuotaExceededError");
      });
    try {
      expect(writeDraft(KEY, JSON.stringify("does not fit"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("drops the anchor first, so a partial clear cannot orphan it", () => {
    // An orphaned anchor is adopted by the NEXT draft for this section: old
    // words, newer token, which is the pair the whole card removes. Ordering
    // makes a partial failure leave the safe shape instead.
    writeDraft(KEY, JSON.stringify("x"));
    writeAnchor(KEY, ANCHOR);
    const calls: string[] = [];
    const real = Storage.prototype.removeItem;
    const spy = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(function (this: Storage, k: string) {
        calls.push(k);
        // Fail on the DRAFT, which is the second call if the order is right.
        if (k === KEY) throw new DOMException("nope", "SecurityError");
        real.call(this, k);
      });
    try {
      clearDraft(KEY);
    } finally {
      spy.mockRestore();
    }
    expect(calls[0]).toBe(`${KEY}:anchor`);
    // The draft survived the failure, but its anchor did not, so the next read
    // is the safe shape rather than a mismatched pair.
    expect(readStash<string>(KEY)?.openedAt).toEqual(UNKNOWN_ANCHOR);
  });

  it("still hands back a draft whose anchor key is simply absent", () => {
    // A draft from before this card, and what a rollback leaves behind.
    writeDraft(KEY, JSON.stringify("Keep me"));
    expect(readStash<string>(KEY)).toEqual({
      draft: "Keep me",
      openedAt: UNKNOWN_ANCHOR,
    });
  });
});

describe("UNKNOWN_ANCHOR cannot be mistaken for a real one", () => {
  // Both halves of this are load-bearing and neither is obvious from reading
  // the constant, so both are pinned against the real functions rather than
  // asserted as facts about numbers and strings.

  const report: Report = {
    id: 5,
    project_id: 4,
    project_name: "Perry's - Cypress Wood",
    walkthrough_date: null,
    summary: "",
    overall_status: "PARTIALLY READY",
    findings: [],
    action_items_for_gc: [],
    created_at: "2026-01-01T00:00:00.000Z",
    pdf_url: "/api/reports/5/pdf",
    created_by: 3,
    created_by_name: "Garrett Harman",
    revision: 1,
    updated_at: "2026-02-01T00:00:00.000Z",
    updated_by: null,
    updated_by_name: null,
    abandoned_copies: [],
  };

  it("its key is one no section can produce, even when every field is empty", () => {
    // The emptiest report reachable, because an empty summary is the obvious
    // candidate for colliding with an empty-string key. It does not, because
    // every key is JSON.stringify of a defined value and that is never "".
    // If a key were ever spelled as a bare interpolation this assertion is
    // what fails, and the panel would otherwise report "unchanged" for a
    // section nobody could anchor.
    const keys = [
      summaryKey(report),
      actionItemsKey(report),
      reportDetailsKey(report),
      findingKey(1)(report),
    ];
    for (const key of keys) {
      expect(key).not.toBe(UNKNOWN_ANCHOR.key);
      expect(key.length).toBeGreaterThan(0);
    }
    // The scan is not vacuous: these really are four distinct section keys.
    expect(new Set(keys).size).toBeGreaterThan(1);
  });

  it("its revision is the CEILING, so no live report can ever hold it", () => {
    // Two properties, and the first version of this test pinned only one.
    //
    // (a) Inside the band the API accepts, so the write reaches the revision
    //     comparison and comes back 409. A body the schema throws out is a 400,
    //     which renders the generic failure with no reload button, and the
    //     restored draft is then unsaveable for ever. `0` is the value that
    //     fails this way and it is what shipped first.
    //
    // (b) At the TOP of that band, so every revision a report can actually hold
    //     is strictly below it. Membership alone is not enough and this is the
    //     half that was missing: `1` is inside the band, and `1` is the DEFAULT
    //     for a report nobody has edited, so a sentinel of 1 would be ACCEPTED
    //     on exactly the newest reports and overwrite them blind. Measured: the
    //     earlier assertion passed on 1.
    //
    // Both bounds are read from their real sources rather than from each other,
    // so this goes red if either moves.
    const here = dirname(fileURLToPath(import.meta.url));
    const spec = readFileSync(
      join(here, "../../../../lib/api-spec/openapi.yaml"),
      "utf8",
    );
    const minimums = [
      ...spec.matchAll(
        /expected_revision:\s*\n\s*type: integer\s*\n\s*minimum:\s*(\d+)/g,
      ),
    ].map((m) => Number(m[1]));
    // The scan found the field at all. A regex that matches nothing would make
    // every assertion below vacuously true.
    expect(minimums.length).toBeGreaterThan(0);
    for (const minimum of minimums) {
      expect(MIN_REVISION).toBe(minimum);
    }

    // The ceiling, read out of the route that enforces it.
    const routes = readFileSync(
      join(here, "../../../api-server/src/routes/reports.ts"),
      "utf8",
    );
    const guard = routes.slice(routes.indexOf("function isUsableRevision"));
    const ceiling = Number(/value <= (\d+)/.exec(guard)?.[1]);
    expect(Number.isFinite(ceiling)).toBe(true);
    expect(MAX_REVISION).toBe(ceiling);

    // (a) inside the band, and (b) at the top of it.
    expect(UNKNOWN_ANCHOR.revision).toBeGreaterThanOrEqual(MIN_REVISION);
    expect(UNKNOWN_ANCHOR.revision).toBe(MAX_REVISION);
    expect(Number.isInteger(UNKNOWN_ANCHOR.revision)).toBe(true);

    // The two values that would break it, named rather than implied: 0 is
    // outside the band, and 1 is inside it but is what a fresh report holds.
    expect(0).toBeLessThan(MIN_REVISION);
    expect(UNKNOWN_ANCHOR.revision).not.toBe(1);
  });
});

describe("a key names WHO the draft belongs to", () => {
  // The exact string, because nothing else can fail when the owner segment is
  // dropped. Every other test here builds its key through draftKey, so a
  // version that ignored userId entirely would pass all of them.
  it("renders the owner, the report and the section", () => {
    expect(draftKey(3, 5, "summary")).toBe("tme.report-draft:u3:5:summary");
  });

  it("keeps two people's drafts on the same section apart", () => {
    expect(draftKey(3, 5, "summary")).not.toBe(draftKey(4, 5, "summary"));
  });

  // Ids are serial today and 0 never appears, and that is exactly the
  // circumstance under which a falsy-id bug ships and waits. This app has
  // already paid for one falsy sentinel.
  it("gives owner 0 a real key, not a falsy one", () => {
    expect(draftKey(0, 5, "summary")).toBe("tme.report-draft:u0:5:summary");
    writeDraft(draftKey(0, 5, "summary"), JSON.stringify("Zero's words"));
    expect(hasDraft(draftKey(0, 5, "summary"))).toBe(true);
  });
});

describe("the sweep", () => {
  const MINE = draftKey(OWNER, 5, "summary");
  const ALSO_MINE = draftKey(OWNER, 9, "action-items");
  const THEIRS = draftKey(OWNER + 1, 5, "summary");
  const ALSO_THEIRS = draftKey(OWNER + 2, 7, "finding-4");
  // What a build before owners existed wrote. Nothing records who typed it, so
  // it can never be adopted and always goes.
  const LEGACY = "tme.report-draft:5:summary";
  // Nothing writes this today. It exists in these tests so that a sweep
  // matching the prefix WITHOUT its separator is a failure rather than a
  // decision nobody made.
  const NEIGHBOUR = "tme.report-draft-settings";

  const seedEverything = () => {
    writeDraft(MINE, JSON.stringify("Mine"));
    writeAnchor(MINE, ANCHOR);
    writeDraft(ALSO_MINE, JSON.stringify(["Mine too"]));
    writeAnchor(ALSO_MINE, ANCHOR);
    writeDraft(THEIRS, JSON.stringify("Theirs"));
    writeAnchor(THEIRS, ANCHOR);
    writeDraft(ALSO_THEIRS, JSON.stringify("Theirs too"));
    writeAnchor(ALSO_THEIRS, ANCHOR);
    sessionStorage.setItem(LEGACY, JSON.stringify("From before owners"));
    sessionStorage.setItem(NEIGHBOUR, "not a draft");
  };

  it("keeps the named person's drafts and takes everybody else's", () => {
    seedEverything();
    clearDraftsExcept(OWNER);
    expect(hasDraft(MINE)).toBe(true);
    expect(hasDraft(ALSO_MINE)).toBe(true);
    expect(hasDraft(THEIRS)).toBe(false);
    expect(hasDraft(ALSO_THEIRS)).toBe(false);
    expect(hasDraft(LEGACY)).toBe(false);
  });

  // Their words are gone but the record of what those words were typed against
  // would still be sitting there. Asserted through readStash rather than
  // hasDraft, because hasDraft only ever looks at the draft key.
  it("takes their anchors with their drafts", () => {
    seedEverything();
    clearDraftsExcept(OWNER);
    expect(sessionStorage.getItem(`${THEIRS}:anchor`)).toBeNull();
    expect(readStash<string>(MINE)?.openedAt).toEqual(ANCHOR);
  });

  // The one assertion that cannot be satisfied by a sweep which skips anchor
  // keys, and the one that catches a sweep that removes inside its own index
  // walk. Four drafts plus four anchors plus a legacy key is nine of ours.
  it("leaves nothing of ours behind when it is told to keep nobody", () => {
    seedEverything();
    clearAllDrafts();
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem(NEIGHBOUR)).toBe("not a draft");
  });

  // Same prefix, no separator. A sweep written with a bare startsWith on the
  // prefix passes every other test in this block and eats this.
  it("does not touch a key that merely starts the same way", () => {
    seedEverything();
    clearDraftsExcept(OWNER);
    expect(sessionStorage.getItem(NEIGHBOUR)).toBe("not a draft");
  });

  // The sweep has its OWN falsy-id hazard, separate from draftKey's. A version
  // written as `userId ? keep : null` passes every test above, because none of
  // them sweeps FOR owner 0, and it would then take that person's own drafts
  // while claiming to protect them.
  it("keeps owner 0's drafts when sweeping for owner 0", () => {
    const zeros = draftKey(0, 5, "summary");
    writeDraft(zeros, JSON.stringify("Zero's words"));
    writeAnchor(zeros, ANCHOR);
    writeDraft(THEIRS, JSON.stringify("Theirs"));
    clearDraftsExcept(0);
    expect(hasDraft(zeros)).toBe(true);
    expect(readStash<string>(zeros)?.openedAt).toEqual(ANCHOR);
    expect(hasDraft(THEIRS)).toBe(false);
  });

  it("is a no-op on an empty tab", () => {
    expect(() => clearDraftsExcept(OWNER)).not.toThrow();
    expect(sessionStorage.length).toBe(0);
  });

  // This runs on the sign out path. A throw there would abort the handler that
  // clears the cache and navigates, leaving somebody looking at the previous
  // person's reports for a session that really was destroyed.
  it("survives a session storage that throws while being READ", () => {
    seedEverything();
    const key = vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    try {
      expect(() => clearAllDrafts()).not.toThrow();
    } finally {
      key.mockRestore();
    }
  });

  it("survives a length that throws", () => {
    seedEverything();
    const length = vi
      .spyOn(Storage.prototype, "length", "get")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });
    try {
      expect(() => clearAllDrafts()).not.toThrow();
    } finally {
      length.mockRestore();
    }
  });

  // Each removal is guarded on its own, so one key that cannot go does not keep
  // the rest. Wrapping the whole loop once would leave everything after the
  // first failure in place.
  it("removes the rest when one key refuses to go", () => {
    seedEverything();
    const real = Storage.prototype.removeItem;
    const removeItem = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(function (this: Storage, name: string) {
        if (name === THEIRS) throw new Error("SecurityError");
        real.call(this, name);
      });
    try {
      clearDraftsExcept(OWNER);
    } finally {
      removeItem.mockRestore();
    }
    // The one that refused is still there, which is what proves the mock took
    // effect. Without it this passes equally against a removal that happened
    // anyway, and then it is not testing the per-key guard at all.
    expect(hasDraft(THEIRS)).toBe(true);
    expect(hasDraft(ALSO_THEIRS)).toBe(false);
    expect(hasDraft(LEGACY)).toBe(false);
    expect(hasDraft(MINE)).toBe(true);
  });
});
