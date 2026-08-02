import type {
  Finding,
  FindingStatus,
  FindingUpdateInput,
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

export function summarySaveState(
  report: Report,
  draft: string,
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
  // Every patch carries the revision the draft was opened against, so the
  // server can refuse a write that would silently overwrite somebody else's.
  return {
    kind: "ready",
    patch: { expected_revision: report.revision, summary },
  };
}

export interface ReportDetailsDraft {
  overallStatus: FindingStatus;
  walkthroughDate: string;
}

export function reportDetailsSaveState(
  report: Report,
  draft: ReportDetailsDraft,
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
    patch: { expected_revision: report.revision, ...patch },
  };
}

export function actionItemsSaveState(
  report: Report,
  draft: string[],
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
    patch: { expected_revision: report.revision, action_items_for_gc: items },
  };
}

export interface FindingDraft {
  title: string;
  location: string;
  description: string;
  status: FindingStatus;
  trade: string;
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
  // The parent, for its revision: a finding has no revision of its own, and the
  // edit is guarded against the REPORT moving, because that is what a rebuilt
  // PDF is rendered from.
  report: Report,
  finding: Finding,
  draft: FindingDraft,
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
    patch: { expected_revision: report.revision, ...patch },
  };
}
