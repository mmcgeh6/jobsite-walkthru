/**
 * Somewhere for a half-finished edit to survive leaving the page.
 *
 * The beforeunload guard already covers closing the tab and pull-to-refresh. It
 * cannot cover the two ways a draft actually disappears in this app, because
 * neither is a page unload:
 *
 *  - Tapping "Back to Dashboard". wouter routes in-process and exposes no
 *    navigation block hook, so the component simply unmounts with the draft in
 *    its useState.
 *  - The session expiring. App.tsx invalidates /auth/me on a mutation error and
 *    lib/auth.tsx then redirects to /login, unmounting the page underneath an
 *    open editor. That path made the error copy ("Your changes are still here")
 *    a lie on the one occasion the text really was destroyed.
 *
 * sessionStorage rather than localStorage: this is per-tab and dies with the
 * tab. That is a smaller guarantee than this header used to claim, and the
 * difference cost somebody's words being restored under another person's name.
 *
 * SIGNING OUT DOES NOT CLOSE THE TAB. It clears the query cache and routes to
 * the sign in screen inside the same page, and the session expiring does the
 * same thing, which is the exact case this module was built for. So on a phone
 * two project managers share, the tab outlives the session and per-tab storage
 * protects nothing on its own.
 *
 * What actually holds it is two things, both of which have to stay:
 *
 *  - The key carries the signed-in person (`draftKey`), so nothing STORED by
 *    one person is read back under another's session. `useDraftStash` freezes
 *    that owner at the moment an editor opens and stops writing if the session
 *    changes hands while it is open, because a session can change from one
 *    person to another without this tree ever unmounting: read live it would
 *    move the first person's words under the second one's key, and frozen
 *    without the stop it would file the second person's typing under the first.
 *    None of that reaches what is already on SCREEN, which is React state and
 *    needs an identity boundary above the page.
 *  - The tab is swept whenever the person in it changes. `clearDraftsExcept`
 *    keeps the arriving person's own, at a sign in and at a probe that comes
 *    back with somebody new; `clearAllDrafts` keeps nobody, at a sign out that
 *    succeeded. The arriving-person sweeps are the load-bearing ones: a session
 *    expiring followed by somebody else signing in passes through no sign out
 *    at all, and a second tab can change this tab's person with no sign in
 *    here either.
 *
 * Jobsite text is client content, so the failure direction to prefer is losing a
 * draft rather than showing it to the wrong person.
 */

import {
  MAX_REVISION,
  MIN_REVISION,
  UNKNOWN_ANCHOR,
  type OpenedAt,
} from "./report-editing";

const PREFIX = "tme.report-draft";

/** Everything this module owns shares this, separator included. */
const OWNED_PREFIX = `${PREFIX}:`;

/**
 * Everything ONE PERSON owns, separator included.
 *
 * THE OWNER SEGMENT HAS TO COME FIRST, and that is not a style choice.
 * EXPORTED so the walkthrough idempotency key can live in this namespace too.
 * That key is per-person session data on a phone that gets handed around, which
 * is the same problem the sweep below already solves, and reusing the namespace
 * means it inherits every one of the five load-bearing properties documented
 * there rather than getting a second sweep that has to rediscover them.
 *
 * `clearDraftsExcept` decides what to keep by matching this as a PREFIX, so an
 * owner moved anywhere else stops matching and the sweep deletes the signed-in
 * person's own drafts at their next sign in. An earlier version of this comment
 * said the position carried no meaning and that no test could fail on it. Both
 * halves were wrong: nine tests fail, and the sentence invited exactly the edit
 * that turns a sweep into a delete.
 *
 * One function rather than the format written twice, for the same reason. The
 * key and the sweep drifting apart is not an inert bug: it loses work.
 */
export function ownerPrefix(userId: number): string {
  return `${OWNED_PREFIX}u${userId}:`;
}

/**
 * Where one section's draft lives. Unique per person, report and section.
 *
 * The owner segment is what stops a shared phone handing one person's words to
 * the next. The exact rendered string is pinned by a test, so dropping the
 * segment cannot pass as a refactor.
 *
 * A key written before the owner existed has no owner and is unreadable now,
 * deliberately. Adopting it would mean handing a draft to whoever opened the
 * report first, since nothing recorded who typed it. The sweeps collect those.
 */
export function draftKey(
  userId: number,
  reportId: number,
  section: string,
): string {
  return `${ownerPrefix(userId)}${reportId}:${section}`;
}

/**
 * Remove every stashed draft in this tab. Nobody is spared.
 *
 * A separate function from `clearDraftsExcept` rather than that one's optional
 * argument, because an optional argument makes "delete everything" the meaning
 * of a FORGOTTEN one. A refactor that loses the id from a keeping call site
 * would wipe the signed-in person's own work and typecheck cleanly. Destroying
 * everything has to be typed out.
 */
export function clearAllDrafts(): void {
  sweep(null);
}

/**
 * Remove every stashed draft in this tab except the given person's.
 *
 * Called wherever this tab's confirmed person changes: a sign in submitted
 * here, and the session probe answering with somebody new. A sign out that
 * SUCCEEDED uses `clearAllDrafts` instead. A sign out that FAILED sweeps
 * nothing, because the session may still be alive and that person may still be
 * the one holding the phone.
 */
export function clearDraftsExcept(userId: number): void {
  sweep(ownerPrefix(userId));
}

/**
 * FIVE THINGS HERE ARE LOAD-BEARING.
 *
 * The match includes the SEPARATOR. Without it this would also take a key like
 * `tme.report-draft-settings`, which nothing writes today and which is exactly
 * how a sweep grows teeth nobody asked for.
 *
 * Keys are COLLECTED BEFORE ANY ARE REMOVED. Removing inside a walk over
 * `sessionStorage.key(i)` shifts the indices under the walk and silently skips
 * every other match. A test with one key cannot see that.
 *
 * The ENUMERATION is wrapped, not just the writes. `length` and `key()` throw in
 * the same environments `setItem` does, and this runs on the sign out path,
 * where a throw would leave somebody looking at the previous person's reports
 * while their session was genuinely destroyed.
 *
 * Every removal is wrapped SEPARATELY, so one key that cannot be removed does
 * not keep the rest.
 *
 * Anchors come with the drafts, because `anchorKey` is the draft key plus a
 * suffix and therefore matches the same prefix. A sweep that left anchors behind
 * would leave the record of what somebody else's words were typed against.
 */
function sweep(keep: string | null): void {
  const doomed = safely<string[]>(() => {
    const found: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key === null || !key.startsWith(OWNED_PREFIX)) continue;
      if (keep !== null && key.startsWith(keep)) continue;
      found.push(key);
    }
    return found;
  }, []);
  for (const key of doomed) {
    safely(() => window.sessionStorage.removeItem(key), undefined);
  }
}

/**
 * Every call is wrapped, and that is not defensive padding.
 *
 * sessionStorage throws for real reasons a phone hits: Safari in private mode
 * historically threw on every write, and a full quota throws QuotaExceededError.
 * A report page that white-screens because a draft could not be cached would be
 * a far worse bug than the one this module exists to fix.
 */
function safely<T>(work: () => T, fallback: T): T {
  try {
    return work();
  } catch {
    return fallback;
  }
}

/**
 * A stashed draft and the report state it was typed against.
 *
 * The anchor is what card 86bbfv5a8 added and it is the whole point of the
 * record. Text alone is not restorable safely: reopening would pair old words
 * with the CURRENT revision, the server would have nothing to refuse, and a
 * colleague's edit to that section would go under it silently.
 */
export interface StashedDraft<T> {
  draft: T;
  openedAt: OpenedAt;
}

/**
 * Where a section's ANCHOR lives, beside its draft rather than inside it.
 *
 * **Two keys, not one record, and that is a deploy decision rather than a
 * stylistic one.** Wrapping the draft in `{draft, openedAt}` was the first
 * version and it is not backward compatible: the build before this card reads
 * its key with `JSON.parse(raw) as T` and hands the whole wrapper back AS the
 * draft. Every editor then calls `.trim()` or `.map()` on an object during
 * render and throws.
 *
 * That throw is CAUGHT now, by the app error boundary above the routes, so it
 * paints the recovery screen instead of a blank page. What has not changed is
 * the part that makes this shape worth avoiding: sessionStorage survives a
 * refresh, so reloading walks straight back into the same throw, and the fault
 * sticks until the tab is closed. That is exactly the advice the recovery
 * screen gives once retrying has failed, and this is the case it was written
 * for.
 *
 * That is not hypothetical. Render has a rollback button, this app is deployed
 * by merging to main, and a rollback after this ships is exactly the sequence.
 * With the anchor under its own key an old build never sees it, reads the draft
 * it expects, and degrades to the behaviour it already had. Raised by the
 * security specialist as a data-shape hazard; the fix is to stop changing the
 * shape.
 */
function anchorKey(key: string): string {
  return `${key}:anchor`;
}

/**
 * Read a stash, or null when there is nothing waiting.
 *
 * **A draft with no usable anchor still comes back**, paired with
 * `UNKNOWN_ANCHOR`. Three things reach that: a draft written before this card
 * existed, a draft whose anchor key was evicted or corrupted, and a rollback.
 * All three mean the same thing, which is that the words are here and nothing
 * says what they were written against, and `UNKNOWN_ANCHOR` says exactly that
 * to the rest of the app.
 *
 * The normalisation lives HERE rather than in the editors for the usual reason:
 * four call sites would each decide what a missing anchor means, and it only
 * takes one of them deciding "current" to put the silent overwrite back.
 */
export function readStash<T>(key: string): StashedDraft<T> | null {
  const draft = safely<{ value: T } | null>(() => {
    const raw = window.sessionStorage.getItem(key);
    return raw === null ? null : { value: JSON.parse(raw) as T };
  }, null);
  if (draft === null) return null;
  // TWO guards, not one, and the split is the whole point of this function.
  //
  // With a single try around both reads, an anchor that will not parse throws
  // and the fallback discards the DRAFT as well: the editor then opens on the
  // stored text as if nothing were waiting, and the paragraph this module
  // exists to protect is gone with no badge and no notice. That is a worse
  // outcome than the one the anchor was added to prevent, reached through the
  // key that was added to prevent it. Found by the red team and by codex
  // independently, which is the agreement worth acting on.
  return { draft: draft.value, openedAt: readAnchor(key) };
}

function readAnchor(key: string): OpenedAt {
  return safely<OpenedAt>(() => {
    const raw = window.sessionStorage.getItem(anchorKey(key));
    if (raw === null) return UNKNOWN_ANCHOR;
    const parsed: unknown = JSON.parse(raw);
    return isAnchor(parsed) ? parsed : UNKNOWN_ANCHOR;
  }, UNKNOWN_ANCHOR);
}

/**
 * Whether a stored value is a usable anchor.
 *
 * Every member is checked rather than the presence of the object, because a
 * half-written pair is the dangerous shape: a record whose `revision` came back
 * as a string or undefined would sail through a truthiness check and end up as
 * an `expected_revision` the server cannot refuse OR cannot understand. There is
 * no ambient validation on the way out of session storage, so this is the only
 * place that can care.
 */
function isAnchor(value: unknown): value is OpenedAt {
  if (typeof value !== "object" || value === null) return false;
  const { key, revision } = value as { key: unknown; revision: unknown };
  if (typeof key !== "string" || typeof revision !== "number") return false;
  // An EMPTY key is the spelling reserved for "no anchor", so a stored record
  // carrying one is not a usable anchor however plausible its revision looks.
  // Trusting it is the dangerous direction: the server compares only the
  // revision, so a record with an empty key and a currently live revision would
  // be ACCEPTED and overwrite the section blind, which is the whole defect.
  // Raised by the cross-model review.
  if (key === "") return false;
  // Inside the band the API accepts, read from the same constants the sentinel
  // is built from. Outside it the route answers 400, which renders the generic
  // failure with no reload button, so the restored draft would be STUCK rather
  // than refused. See UNKNOWN_ANCHOR.
  return (
    Number.isInteger(revision) &&
    revision >= MIN_REVISION &&
    revision <= MAX_REVISION
  );
}

/** Store the pair this section's draft was typed against. */
export function writeAnchor(key: string, openedAt: OpenedAt): void {
  safely(
    () =>
      window.sessionStorage.setItem(anchorKey(key), JSON.stringify(openedAt)),
    undefined,
  );
}

/**
 * Takes the ALREADY serialised record, rather than serialising here.
 *
 * The caller has to serialise anyway to use the result as an effect dependency:
 * a draft object gets a new identity on every render, so depending on the value
 * itself would write to storage on every keystroke of every other field too.
 */
export function writeDraft(key: string, serialized: string): boolean {
  // Reports whether the value LANDED, and the caller is required to care.
  //
  // Swallowing a quota failure here is what let the two keys diverge in the one
  // direction that costs somebody their work: the draft grows with every
  // keystroke and the anchor does not, so quota is crossed by the draft write
  // first while the smaller anchor write still succeeds. After a reload has
  // re-anchored, that pairs the PRE-reload text with the POST-reload revision,
  // which is a token the server accepts over an edit the PM never saw. Found by
  // the red team and by codex independently.
  return safely(() => {
    window.sessionStorage.setItem(key, serialized);
    return true;
  }, false);
}

export function clearDraft(key: string): void {
  // The ANCHOR first, and each in its own guard. Sharing one try means a throw
  // on the first removal skips the second, and the anchor is the dangerous half
  // to leave behind: it is adopted by the NEXT draft for this section, which is
  // a pair from a different edit entirely, old words with a newer token.
  // Removing it first makes a partial failure leave a draft with no anchor,
  // which readStash already degrades to UNKNOWN_ANCHOR: the safe direction.
  safely(() => window.sessionStorage.removeItem(anchorKey(key)), undefined);
  safely(() => window.sessionStorage.removeItem(key), undefined);
}

/** Whether a section has work waiting, without deserialising it. */
export function hasDraft(key: string): boolean {
  return safely(() => window.sessionStorage.getItem(key) !== null, false);
}
