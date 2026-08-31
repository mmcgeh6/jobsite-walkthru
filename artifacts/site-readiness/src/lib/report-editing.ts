import type {
  Finding,
  FindingStatus,
  FindingUpdateInput,
  ProofreadEdit,
  Report,
  ReportUpdateInput,
} from "@workspace/api-client-react";

/**
 * The field limits from openapi.yaml, mirrored.
 *
 * They are duplicated rather than imported because the generated React client
 * carries them only as JSDoc, and the generated zod that does hold them at
 * runtime lives in @workspace/api-zod, which this package deliberately does not
 * depend on: it would pull a schema library into the browser bundle to read
 * five numbers.
 *
 * `report-editing.test.ts` reads openapi.yaml off disk and asserts these match,
 * so a limit changed in the spec fails a test here instead of shipping a form
 * that lets a PM type 6000 characters and then rejects the save with a generic
 * 400 they cannot act on.
 */
export const FIELD_LIMITS = {
  summary: 5000,
  title: 200,
  location: 200,
  description: 5000,
  trade: 100,
  // Same number as trade today, and listed separately anyway. Sharing the
  // constant would silently re-cap one field the day the spec moves the other.
  walkthroughDate: 100,
  actionItem: 1000,
} as const;

export const MAX_ACTION_ITEMS = 50;

/**
 * What a Save button should do right now.
 *
 * `blocked` carries the reason as text the UI shows next to the disabled
 * button. A disabled control with no stated reason is the most common way this
 * kind of form wastes someone's time: they retype the same thing twice trying
 * to work out what is wrong with it.
 */
export type SaveState<T> =
  | { kind: "ready"; patch: T }
  | { kind: "blocked"; reason: string };

const blocked = <T>(reason: string): SaveState<T> => ({
  kind: "blocked",
  reason,
});

/**
 * Empty text for a nullable column means "there is no value", not "the value is
 * the empty string". trade and walkthrough_date are both nullable, and storing
 * "" in either would render as a blank labelled row in the PDF rather than as
 * an absent one.
 */
function textOrNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Does this draft differ from what is stored, regardless of whether it could be
 * saved?
 *
 * Deliberately separate from the SaveState functions below. The unsaved-changes
 * guard and the discard confirmation were both keyed on `save.kind === "ready"`,
 * which is `blocked` whenever the draft is momentarily invalid: a PM who clears
 * a title to retype it, or is mid-rewrite with the summary empty, had no
 * protection at exactly the instant their work was most fragile. Found by the
 * frontend review.
 */
export function summaryIsDirty(report: Report, draft: string): boolean {
  return draft.trim() !== report.summary;
}

export function reportDetailsIsDirty(
  report: Report,
  draft: ReportDetailsDraft,
): boolean {
  return (
    draft.overallStatus !== report.overall_status ||
    textOrNull(draft.walkthroughDate) !== (report.walkthrough_date ?? null)
  );
}

export function actionItemsAreDirty(report: Report, draft: string[]): boolean {
  // Compared BEFORE dropping blanks, unlike actionItemsSaveState. A freshly
  // added empty row is not savable but it is unquestionably work in progress,
  // and losing it to a stray tap is the thing being guarded against.
  const stored = report.action_items_for_gc;
  return (
    draft.length !== stored.length ||
    draft.some((item, idx) => item.trim() !== stored[idx])
  );
}

export function findingIsDirty(finding: Finding, draft: FindingDraft): boolean {
  return (
    draft.title.trim() !== finding.title ||
    draft.location.trim() !== finding.location ||
    draft.description.trim() !== finding.description ||
    draft.status !== finding.status ||
    textOrNull(draft.trade) !== (finding.trade ?? null)
  );
}

/**
 * What an editor froze when it OPENED: what its section stored, and the
 * revision the whole report was on at that instant.
 *
 * **One value, because the two must never drift apart.** The key answers "did
 * their edit land in my section", the revision decides whether the server
 * refuses the write at all, and a verdict computed from one moment applied to a
 * token from another is not a guarantee, it is a coincidence. Producing them
 * separately is how the defect this type exists to fix arrived in the first
 * place: card 86bbfn52v froze the key and left the token live.
 *
 * **A struct rather than a bare `number` third parameter**, and that is the
 * whole type-safety argument. `summarySaveState(report, draft, report.revision)`
 * is what a call site writes when it is not thinking, it reinstates the exact
 * bug, and it would compile. It cannot compile against this.
 *
 * Only `useSectionBaseline` should build one. Nothing enforces that, so the
 * cost of hand-rolling one is that the pair stops being atomic.
 */
export interface OpenedAt {
  readonly key: string;
  readonly revision: number;
}

/**
 * The band of revisions the API will take, mirrored here because three separate
 * decisions depend on the SAME two numbers and drift between them is silent.
 *
 * `MIN_REVISION` is `expected_revision`'s `minimum` in openapi.yaml.
 * `MAX_REVISION` is the ceiling `isUsableRevision` enforces in the reports
 * route, which is a signed 32 bit integer because that is what the column is.
 *
 * A value outside this band is answered 400 as a malformed body and never
 * reaches the revision comparison, so it can never produce the 409 that the
 * conflict panel and its reload are built on. `UNKNOWN_ANCHOR` and
 * `draft-stash.ts`'s validator both live or die on that distinction, and
 * `draft-stash.test.ts` pins both numbers against their real sources rather
 * than against each other.
 */
export const MIN_REVISION = 1;
export const MAX_REVISION = 2147483647;

/**
 * The pair to freeze for a draft that was restored WITHOUT one.
 *
 * A draft survives the editor closing by going into session storage, and until
 * card 86bbfv5a8 only the words went in. Reopening therefore restored old text
 * and froze the CURRENT pair, which is the one combination this whole design
 * exists to prevent: the token is current, so the server has nothing to refuse,
 * and a colleague's edit to that section is overwritten with no conflict and no
 * notice. Stashes written by builds before that card still have no pair in them,
 * and a tab open across a deploy is exactly how one arrives.
 *
 * Both halves are chosen so they cannot be mistaken for a real anchor, in the
 * direction that costs a tap rather than somebody's work:
 *
 * - **The revision has to be REFUSED, which means it must first be ACCEPTED by
 *   the schema.** This is the whole subtlety, and the obvious value gets it
 *   backwards. `0` is unmistakably not a revision, and that is exactly why it
 *   does not work: `expected_revision` is `zod.number().min(1)` in the
 *   generated contract, so a 0 is rejected as a malformed BODY with a 400 and
 *   never reaches the revision comparison at all. A 400 renders the generic
 *   "that did not save" message, which carries no reload button, so every retry
 *   sends 0 again and the only exit is discarding the draft. That is the
 *   outcome this constant exists to avoid, reached by trying too hard to avoid
 *   it. Found by the cross-model review; the first version of this shipped 0
 *   and a test asserted the client SENT it, which was true and about the wrong
 *   thing.
 *
 *   So the value is `MAX_REVISION`, the LARGEST revision the API will take. Two
 *   properties, and both are needed. It is inside the accepted band, so it
 *   reaches the comparison and produces a 409. And it is the TOP of that band,
 *   so every revision a report can actually hold is strictly below it and none
 *   can collide.
 *
 *   The second property is the one that is easy to lose. Any value in the band
 *   is "not usually current", and a test that only asserts membership passes on
 *   `1` as happily as on the ceiling. `1` is the default for a report nobody
 *   has edited, so it would be ACCEPTED on exactly the newest reports and
 *   overwrite them blind. That was measured against the first version of this
 *   constant's test, which pinned the band and not the value.
 *
 *   **The one report this cannot protect, stated rather than hidden.** A report
 *   sitting at exactly `MAX_REVISION` collides with the sentinel. Reaching it
 *   takes two billion saves of one report, so it is not a case to design
 *   around, but the consequence is worth knowing because it is NOT the one the
 *   sentinel exists to prevent: the route increments in SQL as `revision + 1`,
 *   which overflows the `integer` column, so the write fails and the PM gets a
 *   500. Every save on such a report fails the same way, sentinel or not. The
 *   guarantee that matters here, that an unanchored draft is never silently
 *   ACCEPTED, still holds; what degrades is the quality of the refusal, on a
 *   report that can no longer be written at all. Raised by the cross-model
 *   review and traced rather than dismissed.
 *
 * - **`key: ""` can never equal a section key.** Every `*Key` function below
 *   returns `JSON.stringify(...)` of a defined value, and that is never the
 *   empty string. So a reload can tell this case apart from a real comparison,
 *   which is what `ReloadResult.anchorUnknown` reports, and the panel says what
 *   is true rather than naming a colleague nobody can identify.
 *
 * The two alternatives were both worse and are worth naming. Restoring blind is
 * what shipped, and it is the silent overwrite above. Refusing to restore at all
 * is safe but throws away the paragraph the stash exists to protect, at deploy
 * time, on a jobsite. This keeps the text and costs one reload.
 */
export const UNKNOWN_ANCHOR: OpenedAt = { key: "", revision: MAX_REVISION };

/**
 * The pair to freeze after a reload the PM asked for and saw the result of.
 *
 * Extracted here, rather than written inline where the reload resolves, for one
 * reason: in the component it could not be tested. Both halves have to move
 * together or the pair stops describing a single moment, and a version that
 * re-anchored the revision while leaving the key stale passed the entire suite.
 * That was measured, not guessed. Here both halves are one return value and one
 * assertion can pin them.
 *
 * Called ONLY for a reload the PM triggered. A background refetch must never
 * reach this: re-anchoring on one is the tap-time baseline the whole design
 * rejects, and it ends in a save the server accepts over somebody else's edit.
 */
export function reanchorTo(
  arrived: Report,
  sectionKey: (report: Report) => string,
): OpenedAt {
  return { key: sectionKey(arrived), revision: arrived.revision };
}

/**
 * One write this page made, announced to every editor open on the same report.
 *
 * `fromRevision` is the `expected_revision` the request CARRIED, not the
 * revision that came back. The two are the same number only when nothing else
 * landed, and telling them apart is the whole of `advanceOnOwnWrite` below.
 *
 * `updated` is null when the write answered 204: it committed, and the report
 * could not be read back.
 */
export interface OwnWriteEvent {
  readonly reportId: number;
  readonly fromRevision: number;
  readonly updated: Report | null;
}

/**
 * The editor being asked whether it may advance: which report it belongs to,
 * and how to read its own section out of a report.
 *
 * One object rather than two positional parameters, because the whole of guard
 * 1 is that THIS id and the EVENT's id are different values that must be
 * compared. Two bare numbers side by side invite exactly the call that erases
 * the comparison.
 */
export interface ListeningEditor {
  readonly reportId: number;
  readonly sectionKey: (report: Report) => string;
}

/**
 * Whether a frozen pair is the sentinel for a draft restored with no anchor.
 *
 * Beside the constant rather than spelled `pair.key === UNKNOWN_ANCHOR.key` at
 * each call site, because that spelling had already reached two places and the
 * definition of "is this the unknown anchor" belongs with the thing it defines.
 *
 * **It compares the KEY only, and that rests on a constraint worth stating
 * where a new key helper's author will read it: no `*Key` function may ever
 * return the empty string.** All four are `JSON.stringify` output today, which
 * is never `""`. A future helper returning a raw field would produce `""` for
 * an empty summary and silently turn both this check and the reload's
 * `anchorUnknown` into "always true" for that section.
 */
export function isUnknownAnchor(pair: OpenedAt): boolean {
  return pair.key === UNKNOWN_ANCHOR.key;
}

/**
 * Whether an open editor may move its frozen pair forward because THIS PAGE
 * just wrote, and to what. `null` means leave the pair alone.
 *
 * The rule in one sentence: advance only when the difference between what this
 * editor froze and what the server just returned is EXACTLY ONE write, and that
 * write is one this page made.
 *
 * ## Why this is about revisions and not about section keys
 *
 * The first version of this compared section keys alone: advance when the
 * report moved and this editor's section reads the same. That is unsafe, and
 * the reason is worth keeping because it is not the obvious direction. An
 * INCOMPLETE key is one that stays UNCHANGED when the section actually moved,
 * and unchanged is exactly the condition that fires the advance. So:
 *
 *   1. A finding editor opens at revision 4.
 *   2. A colleague edits a field the key omits. Revision 5, key unchanged.
 *   3. This page writes anything else. Revision 6.
 *   4. Key still compares equal, so the editor advances to 6.
 *   5. `findingSaveState` builds its patch by diffing the draft against the
 *      LIVE finding, so the PM's stale value for that field goes in.
 *   6. `expected_revision: 6` is current, the server ACCEPTS, and the
 *      colleague's edit is gone with no 409 and no notice.
 *
 * Without the advance, step 6 is a 409 and the work survives. The four
 * `*Key`/`*SaveState` pairs are complete today and a test pins each one, but
 * `86bbfn52v` shipped one that was not, so a mechanism whose SAFETY rests on
 * them is resting on the wrong thing.
 *
 * Guards 4 and 5 are what carry the safety instead. Together they say the only
 * difference between the frozen report and the arriving one is a single write
 * whose whole body is in hand, so a colleague's edit cannot hide inside the gap
 * whatever the keys do or do not cover. Guard 6 then handles the one remaining
 * case, which is this page's own write landing in this editor's own section.
 *
 * They also make two separate guards unnecessary, which is worth saying so that
 * neither gets added back as an apparent omission. The pair can never move
 * BACKWARDS, because a stale or out-of-order response fails guard 4. And no
 * `generation` check belongs here: an editor closed and reopened between the
 * tap and the response holds a fresh revision, which fails guard 4 as well.
 *
 * **The invariant every future call site has to preserve:** the pair only ever
 * advances to a revision whose full report body was inspected. The server stays
 * the sole authority on what is accepted; this only stops asking it a question
 * whose answer is already known.
 */
export function advanceOnOwnWrite(
  current: OpenedAt,
  event: OwnWriteEvent,
  listener: ListeningEditor,
): OpenedAt | null {
  // 1. A write to a DIFFERENT report. The page is reused across report ids
  //    without remounting, so a save on report 4 can resolve after the PM has
  //    opened report 9. Two reports collide on a section key trivially:
  //    `actionItemsKey` is "[]" for both when neither has action items.
  //
  //    The two ids come from different places on purpose, and an earlier
  //    signature made that easy to lose: with `reportId` as a bare positional
  //    parameter beside an `event` that already carries one, a call site could
  //    pass `event.reportId` as an apparent simplification, compile cleanly,
  //    and make this guard vacuously true. `ListeningEditor` cannot be filled
  //    from the event by accident.
  if (event.reportId !== listener.reportId) return null;

  // 2. A draft restored from session storage with no pair recorded. Nothing
  //    knows what those words were written against, so advancing them is the
  //    silent overwrite UNKNOWN_ANCHOR exists to prevent.
  if (isUnknownAnchor(current)) return null;

  // 3. A 204: the write committed and the report could not be read back. With
  //    no body guard 6 cannot be evaluated at all, and this rule is only sound
  //    while BOTH conditions hold. Advancing on a proof of one is the half
  //    guarantee the design exists to avoid. The cost is that a write which
  //    answers 204 still leaves a needless refusal, which is a tap.
  //
  //    It is also what makes guards 5 and 6 safe to write as plain member
  //    reads. Measured by mutation: deleting this line does not produce a wrong
  //    ADVANCE, it produces a TypeError one line down. Spelled null-safely
  //    instead, this guard would be fully subsumed by guard 5 and could be
  //    deleted with nothing noticing, so read it as the null check it is rather
  //    than as an independent rule.
  if (event.updated === null) return null;

  // 3b. The body belongs to a DIFFERENT report than the label says.
  //
  //     Identity is taken from the payload rather than only from the event's
  //     own `reportId`, which is a label the publisher supplies. The publisher
  //     nulls a mismatched body today, so the label cannot lie; but this
  //     function is exported, unit-tested on its own, and documented as the
  //     safety boundary, so a second publisher or a refactor that moves that
  //     check would otherwise produce an event passing all six guards while
  //     carrying another report's body. That is exactly the collision guard 1
  //     exists to stop, arriving past it. Raised by the security review.
  if (event.updated.id !== listener.reportId) return null;

  // 4. Something landed between this editor opening and this write, so the
  //    report coming back may carry a change this editor has never seen.
  if (current.revision !== event.fromRevision) return null;

  // 5. The response carries MORE than this write. The route performs the
  //    guarded write and then separately builds the response body, so another
  //    write can land in between and the body can be more than one revision
  //    ahead of what was sent. Every write increments by `revision + 1` in SQL,
  //    so `+ 1` is the exact test rather than a tolerance.
  if (event.updated.revision !== event.fromRevision + 1) return null;

  // 6. This page's own write changed THIS editor's section.
  if (listener.sectionKey(event.updated) !== current.key) return null;

  return reanchorTo(event.updated, listener.sectionKey);
}

/**
 * A section's STORED values, as one string, so a reload can tell whether the
 * other person's edit landed in this section or somewhere else in the report.
 *
 * The conflict token is the report's revision and every editor on the page
 * shares it, so the likely conflict is not "we both edited the summary", it is
 * "they edited a different section". Without these, the panel offering to show
 * the other person's version opens over text that did not change and presents
 * the PM's own words as somebody else's.
 *
 * They live here rather than in the component for two reasons. They are
 * testable without React, and the field list each one must cover is the field
 * list of the `*SaveState` function directly below it. **A key must cover every
 * field its editor's PATCH can write**, which is NOT the same as what its panel
 * displays: the finding panel showed three fields while `findingSaveState`
 * patches five, so a key copied from the panel would report "unchanged" when
 * the other person edited a location, and the PM would then save a sparse patch
 * that silently overwrote it on the strength of a reassuring message. Change a
 * `*SaveState` field list and change the key beside it.
 *
 * Spelling rules, each of which has a wrong answer behind it:
 *
 * - **`JSON.stringify` of an explicit tuple, never a delimiter join.**
 *   `["a|b"]` and `["a","b"]` join to the same string, so a PM merging two
 *   action items into one line would read as unchanged.
 * - **Never bare interpolation.** `walkthrough_date` is optional AND nullable,
 *   and a template renders those as the distinct strings "undefined" and
 *   "null", so an absent key and an explicit null would read as a change.
 *   The `?? null` spellings below say that out loud and match
 *   `reportDetailsSaveState`, but be clear about what is actually holding the
 *   guarantee: inside an ARRAY, `JSON.stringify` already writes `undefined` as
 *   `null`, so removing them changes nothing today and no test can catch it.
 *   They become load-bearing the moment a key is spelled as an object, where
 *   `JSON.stringify` DROPS an undefined value instead. Keep them; do not read
 *   them as tested.
 * - **A string, never an array or object.** Comparing those with `!==` gives
 *   the right answer today only because React Query's `replaceEqualDeep`
 *   preserves the identity of untouched subtrees. It becomes "always changed",
 *   silently, the day anyone sets `structuralSharing: false`.
 * - **A subject that is gone must not compare equal to one that is present.**
 *   `find(...)?.title ?? ""` collides with a finding whose title is empty;
 *   stringifying `?? null` cannot. The comparison fails toward "changed".
 */
export function summaryKey(report: Report): string {
  return JSON.stringify(report.summary);
}

export function actionItemsKey(report: Report): string {
  return JSON.stringify(report.action_items_for_gc);
}

export function reportDetailsKey(report: Report): string {
  return JSON.stringify([
    report.overall_status,
    report.walkthrough_date ?? null,
  ]);
}

/**
 * Curried on the finding id, because the reload hands back the whole report and
 * the finding has to be found in it again.
 *
 * `display_order` is deliberately absent. Since card 86bb8wwwz a status edit on
 * any OTHER finding renumbers this one, so including it would open the panel
 * over identical text on the single most common edit in the product, which is
 * precisely the defect these keys exist to prevent.
 */
export function findingKey(findingId: number): (report: Report) => string {
  return (report) => {
    const finding = report.findings.find((f) => f.id === findingId);
    return JSON.stringify(
      finding
        ? [
            finding.title,
            finding.location,
            finding.description,
            finding.status,
            finding.trade ?? null,
          ]
        : null,
    );
  };
}

export function summarySaveState(
  report: Report,
  draft: string,
  openedAt: OpenedAt,
): SaveState<ReportUpdateInput> {
  const summary = draft.trim();
  if (summary === "") return blocked("The summary cannot be empty.");
  if (summary.length > FIELD_LIMITS.summary) {
    return blocked(
      `The summary is ${summary.length} characters; the limit is ${FIELD_LIMITS.summary}.`,
    );
  }
  // Compared against the trimmed draft, so adding a trailing space and saving
  // is correctly reported as no change. Sending it anyway would bump the
  // revision and mark every stored PDF stale for an edit nobody made.
  if (summary === report.summary) return blocked("No changes to save.");
  // The token is the one frozen when this editor OPENED, never `report.revision`.
  //
  // This comment used to make exactly that claim beside a patch that read the
  // live value, which is how the bug survived review: the sentence describing
  // the guarantee and the line breaking it were adjacent. The report underneath
  // an open editor moves on its own (a focus refetch, a reconnect refetch, a
  // finding delete, any other section saving, a remount), and a save carrying
  // the moved-on token is one the server has no way to refuse. It accepts, and
  // the other person's edit is gone with no conflict and no notice.
  return {
    kind: "ready",
    patch: { expected_revision: openedAt.revision, summary },
  };
}

export interface ReportDetailsDraft {
  overallStatus: FindingStatus;
  walkthroughDate: string;
}

export function reportDetailsSaveState(
  report: Report,
  draft: ReportDetailsDraft,
  openedAt: OpenedAt,
): SaveState<ReportUpdateInput> {
  const walkthroughDate = textOrNull(draft.walkthroughDate);
  if (
    walkthroughDate !== null &&
    walkthroughDate.length > FIELD_LIMITS.walkthroughDate
  ) {
    return blocked(
      `The walkthrough date is ${walkthroughDate.length} characters; the limit is ${FIELD_LIMITS.walkthroughDate}.`,
    );
  }

  const patch: Omit<ReportUpdateInput, "expected_revision"> = {};
  if (draft.overallStatus !== report.overall_status) {
    patch.overall_status = draft.overallStatus;
  }
  // `?? null` on the report side because the field is optional in the response
  // as well as nullable, so an absent key and an explicit null are the same
  // state and must compare equal. Without it, opening and saving this form
  // without touching anything would send walkthrough_date: null as a "change".
  if (walkthroughDate !== (report.walkthrough_date ?? null)) {
    patch.walkthrough_date = walkthroughDate;
  }

  if (Object.keys(patch).length === 0) return blocked("No changes to save.");
  return {
    kind: "ready",
    patch: { expected_revision: openedAt.revision, ...patch },
  };
}

export function actionItemsSaveState(
  report: Report,
  draft: string[],
  openedAt: OpenedAt,
): SaveState<ReportUpdateInput> {
  const items = draft.map((item) => item.trim()).filter((item) => item !== "");

  if (items.length > MAX_ACTION_ITEMS) {
    return blocked(
      `${items.length} action items; the limit is ${MAX_ACTION_ITEMS}.`,
    );
  }
  const overlong = items.find((item) => item.length > FIELD_LIMITS.actionItem);
  if (overlong !== undefined) {
    return blocked(
      `One action item is ${overlong.length} characters; the limit is ${FIELD_LIMITS.actionItem}.`,
    );
  }

  // Blank rows are dropped rather than rejected: an empty row is what an
  // unfinished "Add item" looks like, and refusing to save because of one would
  // make the button dead with no obvious cause.
  const unchanged =
    items.length === report.action_items_for_gc.length &&
    items.every((item, idx) => item === report.action_items_for_gc[idx]);
  if (unchanged) return blocked("No changes to save.");

  return {
    kind: "ready",
    patch: { expected_revision: openedAt.revision, action_items_for_gc: items },
  };
}

/**
 * The largest photo the server will accept, in bytes.
 *
 * Mirrors MAX_PHOTO_BYTES in artifacts/api-server/src/lib/photo-normalizer.ts,
 * and report-editing.test.ts reads that file off disk and asserts the two agree,
 * the same way it already does for FIELD_LIMITS against openapi.yaml. Without
 * that check the form would happily accept a photo the server then refuses,
 * after the PM has waited for the whole upload on jobsite cellular.
 *
 * It is not in openapi.yaml because a multipart size limit is enforced by the
 * upload middleware rather than by the schema, so there is nothing in the
 * contract for the generated client to carry.
 */
export const MAX_PHOTO_BYTES = 25 * 1024 * 1024;

export interface FindingDraft {
  title: string;
  location: string;
  description: string;
  status: FindingStatus;
  trade: string;
}

/** A finding being written from scratch, plus the photo picked for it. */
export interface NewFindingDraft extends FindingDraft {
  /** Null until the PM picks one. A finding with no photo is allowed. */
  photo: File | null;
}

export function emptyNewFindingDraft(): NewFindingDraft {
  return {
    title: "",
    location: "",
    description: "",
    // Defaulted to the most serious status rather than to COMPLETE. A PM
    // adding a finding by hand is recording a problem; defaulting to "this is
    // fine" is the value most likely to be left unchanged by accident, and the
    // one whose being wrong misleads a general contractor rather than merely
    // annoying them.
    status: "NOT READY",
    trade: "",
    photo: null,
  };
}

export function newFindingIsDirty(draft: NewFindingDraft): boolean {
  return (
    draft.title.trim() !== "" ||
    draft.location.trim() !== "" ||
    draft.description.trim() !== "" ||
    draft.trade.trim() !== "" ||
    draft.photo !== null
  );
}

/**
 * What the "Add finding" Save button should do right now.
 *
 * Unlike findingSaveState this is a CREATE, so every content field is required
 * rather than optional: there is no stored row to fall back on, and a finding
 * with no location or no description is not something a general contractor can
 * act on.
 *
 * The photo is checked for size here so the refusal arrives before the upload
 * rather than after it. On jobsite cellular the difference is a message now
 * versus a message in ninety seconds.
 */
export function newFindingSaveState(
  report: Report,
  draft: NewFindingDraft,
): SaveState<{
  title: string;
  location: string;
  description: string;
  status: FindingStatus;
  trade: string | null;
  expected_revision: number;
  photo: File | undefined;
}> {
  const title = draft.title.trim();
  const location = draft.location.trim();
  const description = draft.description.trim();
  const trade = textOrNull(draft.trade);

  const required: Array<[string, string, number]> = [
    ["title", title, FIELD_LIMITS.title],
    ["location", location, FIELD_LIMITS.location],
    ["description", description, FIELD_LIMITS.description],
  ];
  for (const [name, value, limit] of required) {
    if (value === "") return blocked(`The ${name} cannot be empty.`);
    if (value.length > limit) {
      return blocked(
        `The ${name} is ${value.length} characters; the limit is ${limit}.`,
      );
    }
  }
  if (trade !== null && trade.length > FIELD_LIMITS.trade) {
    return blocked(
      `The trade is ${trade.length} characters; the limit is ${FIELD_LIMITS.trade}.`,
    );
  }
  if (draft.photo !== null && draft.photo.size > MAX_PHOTO_BYTES) {
    const mb = (draft.photo.size / (1024 * 1024)).toFixed(1);
    const limit = Math.round(MAX_PHOTO_BYTES / (1024 * 1024));
    // Non-breaking spaces before the unit. On a 390px screen this sentence
    // wraps, and "26.0" ending a line with "MB" starting the next is the one
    // place a reader has to stop and reassemble the number.
    return blocked(`That photo is ${mb} MB; the limit is ${limit} MB.`);
  }

  return {
    kind: "ready",
    patch: {
      title,
      location,
      description,
      status: draft.status,
      trade,
      // The LIVE revision, deliberately, and this is the one place in this file
      // that is not a bug. Every editor above freezes its token at open so a
      // save cannot silently overwrite somebody else's edit. Adding a finding
      // cannot overwrite anything: it is additive, so there is no edit for it
      // to destroy and the token buys no safety here.
      //
      // Freezing it would cost something real rather than nothing. It would
      // manufacture refusals for nothing: a create is ADDITIVE, so there is no
      // section it could overwrite and no edit of anybody's it could destroy.
      // Freezing it would only produce refusals with no work behind them, on
      // the one form where a refusal used to cost the PM the photo they had
      // just taken on a jobsite.
      //
      // LIVE IS THE CALLER'S JOB, and it really is live now. The add form used
      // to re-run this after its spelling check from a `report` closed over at
      // the tap, so the revision could be as stale as that check is long, which
      // is eight seconds. Card 86bbfru0b fixed that: the handler reads
      // `newFindingSaveState(reportRef.current, draftRef.current)`. Deleting
      // that ref reads as a simplification and is a regression, so it is named
      // here rather than left as a local detail.
      expected_revision: report.revision,
      // undefined rather than null: the generated client checks
      // `!== undefined` before appending it to the FormData, so null would be
      // appended as the string "null" and reach the server as a file field
      // carrying four characters.
      photo: draft.photo ?? undefined,
    },
  };
}

/**
 * Text the proofread check can look at. A subset of the draft: `status` is a
 * dropdown and `photo` is a file, so neither is text to correct.
 */
export function proofreadableText(draft: NewFindingDraft): {
  title?: string;
  location?: string;
  description?: string;
  trade?: string;
} {
  // The UNTRIMMED values, and that is load bearing rather than lazy.
  // newFindingSaveState trims, and it is the trimmed value that saves, so
  // sending the trimmed text is the obvious wrong choice: every offset the
  // server computes would then be measured from a string the client no longer
  // holds, a single leading newline would shift all of them, and applyEdits
  // would silently drop the lot at its re-verify. Trimming happens after the
  // edits are applied, never before the check.
  const fields = {
    title: draft.title,
    location: draft.location,
    description: draft.description,
    trade: draft.trade,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== ""),
  );
}

export interface ApplyEditsResult {
  draft: NewFindingDraft;
  /**
   * Edits the PM accepted that could NOT be applied, because the text they
   * point at is no longer there.
   *
   * Returned rather than swallowed. On a card whose whole premise is the PM
   * confirming every change, quietly not making a confirmed change is worse
   * than the typo it was fixing, so the caller has to be able to say so.
   */
  dropped: ProofreadEdit[];
}

/**
 * Apply the edits a PM accepted, and report any that no longer fit.
 *
 * Two properties matter and both are easy to get wrong:
 *
 * **Grouped by field.** "Apply from the highest offset down" is only correct
 * WITHIN one string. A single descending sort across edits belonging to four
 * different fields interleaves them, and the splices land at positions computed
 * against a different string.
 *
 * **Re-verified at the point of splicing.** The offsets were computed by the
 * server against a snapshot of what the PM had typed. They may have kept
 * typing. Descending order means everything before the current offset is still
 * untouched, so comparing the span in place is a real check rather than a
 * formality.
 */
export function applyEdits(
  draft: NewFindingDraft,
  edits: readonly ProofreadEdit[],
): ApplyEditsResult {
  const next: NewFindingDraft = { ...draft };
  const dropped: ProofreadEdit[] = [];

  const fields = ["title", "location", "description", "trade"] as const;

  // An edit naming a field this bundle does not know is DROPPED, loudly.
  //
  // The day openapi.yaml gains a fifth value for hand-added action items,
  // every already-deployed bundle meets edits it cannot place. Iterating only
  // the known fields would match none of them, splice nothing, and never
  // report it, which is exactly the silent no-op this function exists to
  // prevent: a PM confirms a change and it quietly does not happen. Reporting
  // it means the flow shows its "no longer matched your text" message instead,
  // which is honest about the outcome even though it names the wrong cause.
  const known = new Set<string>(fields);
  for (const edit of edits) {
    if (!known.has(edit.field)) dropped.push(edit);
  }

  for (const field of fields) {
    const forField = edits
      .filter((e) => e.field === field)
      .slice()
      .sort((a, b) => b.offset - a.offset);
    if (forField.length === 0) continue;

    let text = next[field];
    for (const edit of forField) {
      if (
        text.slice(edit.offset, edit.offset + edit.before.length) !==
        edit.before
      ) {
        dropped.push(edit);
        continue;
      }
      text =
        text.slice(0, edit.offset) +
        edit.after +
        text.slice(edit.offset + edit.before.length);
    }
    next[field] = text;
  }

  return { draft: next, dropped };
}

export function findingDraftFrom(finding: Finding): FindingDraft {
  return {
    title: finding.title,
    location: finding.location,
    description: finding.description,
    status: finding.status,
    trade: finding.trade ?? "",
  };
}

export function findingSaveState(
  finding: Finding,
  draft: FindingDraft,
  // A finding has no revision of its own. The edit is guarded against the
  // REPORT moving, because that is what a rebuilt PDF is rendered from.
  //
  // The `report` parameter that used to sit first is GONE rather than left
  // unused. Every other thing this function reads comes from `finding`, so once
  // the token moved into `openedAt` the report was dead weight, and a dead
  // `report` in scope beside a line that wants a revision is an invitation to
  // write `report.revision` again.
  //
  // This is NOT the general defence, and reading it as one would be a mistake.
  // The other three save states legitimately need `report` for their own
  // "did anything change" comparison, so `expected_revision: report.revision`
  // still compiles in three of the four places and would put the defect
  // straight back. What covers all four is the source scan in
  // `report-editing.test.ts`, not this parameter list.
  openedAt: OpenedAt,
): SaveState<FindingUpdateInput> {
  const title = draft.title.trim();
  const location = draft.location.trim();
  const description = draft.description.trim();
  const trade = textOrNull(draft.trade);

  const required: Array<[string, string, number]> = [
    ["title", title, FIELD_LIMITS.title],
    ["location", location, FIELD_LIMITS.location],
    ["description", description, FIELD_LIMITS.description],
  ];
  for (const [name, value, limit] of required) {
    if (value === "") return blocked(`The ${name} cannot be empty.`);
    if (value.length > limit) {
      return blocked(
        `The ${name} is ${value.length} characters; the limit is ${limit}.`,
      );
    }
  }
  if (trade !== null && trade.length > FIELD_LIMITS.trade) {
    return blocked(
      `The trade is ${trade.length} characters; the limit is ${FIELD_LIMITS.trade}.`,
    );
  }

  // Only the fields that actually changed. Sending the whole draft would work,
  // but every save would then rewrite five columns and, more to the point, a
  // save with nothing changed would still bump the revision and mark the PDF
  // stale.
  const patch: Omit<FindingUpdateInput, "expected_revision"> = {};
  if (title !== finding.title) patch.title = title;
  if (location !== finding.location) patch.location = location;
  if (description !== finding.description) patch.description = description;
  if (draft.status !== finding.status) patch.status = draft.status;
  if (trade !== (finding.trade ?? null)) patch.trade = trade;

  if (Object.keys(patch).length === 0) return blocked("No changes to save.");
  return {
    kind: "ready",
    patch: { expected_revision: openedAt.revision, ...patch },
  };
}
