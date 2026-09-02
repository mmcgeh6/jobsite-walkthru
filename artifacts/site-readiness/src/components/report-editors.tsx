import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import {
  usePatchReport,
  usePatchFinding,
  useDeleteFinding,
  useCreateFinding,
  proofreadText,
  getGetReportQueryKey,
  getListReportsQueryKey,
  getGetReportStatsQueryKey,
  type Finding,
  type FindingStatus,
  type FindingUpdateInput,
  type ProofreadEdit,
  type Report,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Loader2,
  Pencil,
  Plus,
  Trash2,
  Image as ImageIcon,
} from "lucide-react";
import {
  actionItemsAreDirty,
  actionItemsKey,
  actionItemsSaveState,
  FIELD_LIMITS,
  findingIsDirty,
  findingKey,
  reportDetailsKey,
  summaryKey,
  reportDetailsIsDirty,
  summaryIsDirty,
  findingDraftFrom,
  findingSaveState,
  reportDetailsSaveState,
  summarySaveState,
  emptyNewFindingDraft,
  newFindingIsDirty,
  newFindingSaveState,
  applyEdits,
  proofreadableText,
  reanchorTo,
  advanceOnOwnWrite,
  UNKNOWN_ANCHOR,
  type FindingDraft,
  type NewFindingDraft,
  type OpenedAt,
  type ReportDetailsDraft,
  type SaveState,
} from "@/lib/report-editing";
import {
  bodyOrNull,
  useCommitOwnWrite,
  useOwnWriteListener,
} from "@/lib/own-write";
import { confirmedTabUser, useCurrentUser } from "@/lib/auth";
import {
  clearDraft,
  draftKey,
  hasDraft,
  readStash,
  writeAnchor,
  writeDraft,
  type StashedDraft,
} from "@/lib/draft-stash";
import { isConflict, isNotFound } from "@/lib/api-errors";
import { cn } from "@/lib/utils";

// The edit surface for a report, one section at a time.
//
// Deliberately NOT a single "edit mode" over the whole page with one Save. Each
// section here maps to exactly one PATCH, so a save is atomic and carries its
// own loading, error and success state. A page-wide Save would fan out to one
// report call plus one call per changed finding, and there is no honest way to
// report "three of those five landed" in a single button.
//
// It is also the shape the next card needs: an "Add finding" control belongs
// beside the findings heading, not inside a global form.

const STATUS_OPTIONS: FindingStatus[] = [
  "NOT READY",
  "PARTIALLY READY",
  "COMPLETE",
];

/**
 * Move focus with the section as it flips between reading and editing.
 *
 * Without this the click that opens an editor destroys the button it was made
 * on, and focus falls back to <body>. A keyboard or screen reader user is then
 * dropped at the top of the document and has to tab all the way back to the
 * form they just opened; closing it strands them again. Nothing about that is
 * visible while clicking with a mouse, which is why it survives review.
 */
function useSectionFocus(editing: boolean) {
  const firstFieldRef = useRef<HTMLElement | null>(null);
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasEditing = useRef(editing);
  /**
   * Where an OPEN should send focus instead of the first field, for one open.
   *
   * Set by the caller inside the handler that opens the form, and consumed by
   * the effect below, which then clears it. A parameter rather than a second
   * effect racing this one: the transition fires unconditionally
   * (`editing !== wasEditing.current`), so focusing something else afterwards
   * does not undo the first field having been focused. On a phone that is not
   * cosmetic, because focusing a text input opens the software keyboard and
   * halves the viewport.
   *
   * A GETTER, not the element, and that is the whole subtlety. The caller runs
   * inside the click that opens the form, when the form is still collapsed and
   * the element it wants to focus has not been rendered yet: storing
   * `headingRef.current` there stores null, the effect falls back to the first
   * field, and the redirect silently does nothing. Measured exactly that way.
   * The getter is evaluated in the effect, after the commit that created it.
   *
   * One open only. A form opened normally after a redirected one must go back
   * to its first field, or the redirect quietly becomes the new default.
   */
  const focusInsteadRef = useRef<(() => HTMLElement | null) | null>(null);

  useEffect(() => {
    if (editing !== wasEditing.current) {
      // Only on the transition. Focusing on every render would steal the caret
      // back to the first field on every keystroke in any other one.
      const redirect = focusInsteadRef.current;
      focusInsteadRef.current = null;
      const target = editing
        ? (redirect?.() ?? firstFieldRef.current)
        : editButtonRef.current;
      target?.focus();
      wasEditing.current = editing;
    }
  }, [editing]);

  return { firstFieldRef, editButtonRef, focusInsteadRef };
}

/**
 * Ask the browser to confirm before discarding an editor with real changes in
 * it.
 *
 * This is a phone tool used outdoors: an accidental pull-to-refresh or a
 * swipe-closed tab is a normal way to lose a paragraph that took two minutes to
 * type on a jobsite. It cannot catch in-app navigation, because wouter routes
 * without a page unload; that gap is recorded on the card rather than papered
 * over here.
 */
function useUnsavedChangesWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Assigning returnValue is what still triggers the prompt in Safari,
      // which is most of the fleet here. preventDefault alone is enough in
      // Chrome and Firefox.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}

/**
 * Keep an in-progress draft somewhere that survives the component unmounting.
 *
 * The beforeunload guard above only fires on a real page unload. It cannot see
 * "Back to Dashboard" (wouter routes in-process) or the session expiring (the
 * auth redirect unmounts this page), and those are the two ways a PM's typing
 * actually disappears. Recorded on the card as a gap; this closes it.
 *
 * Persisted only while the editor is OPEN and the draft is DIRTY, and cleared
 * the moment it stops being either, so a stale stash cannot outlive the edit and
 * resurrect old text weeks later.
 */
function useDraftStash(
  reportId: number,
  section: string,
  editing: boolean,
  dirty: boolean,
  draft: unknown,
  /**
   * What the words are being typed against, stored beside them.
   *
   * Absent for the ADD form alone, and that is a real difference rather than an
   * omission: a new finding is additive, `newFindingSaveState` deliberately
   * carries the LIVE revision, and there is no section it could overwrite. Every
   * editor that PATCHES an existing field passes one, because without it a
   * restored draft gets paired with the current revision and the server has
   * nothing left to refuse. That was card 86bbfv5a8.
   *
   * Read from the baseline ref during render on purpose. It puts the anchor into
   * `serialized`, so the re-anchor a reload performs rewrites the stash on the
   * next render instead of leaving the old pair behind it.
   */
  openedAt?: OpenedAt,
) {
  /**
   * WHO the draft belongs to.
   *
   * `RequireAuth` has no identity boundary: `auth.tsx` renders its children the
   * moment the probe answers with any user, so a session that changes from one
   * person to another answers the next probe and renders THIS SAME MOUNTED
   * TREE. That is reachable with no sign out on this tab at all, because the
   * cookie is shared between tabs and session storage is not. Read live while
   * an editor is open, the effect below would then write the first person's
   * in-memory draft under the second one's key: worse than the bug this exists
   * to fix, because it moves the words rather than merely exposing them.
   *
   * SO THE OWNER IS FROZEN, AND THE FREEZE IS ATOMIC WITH THE OPEN. `restore()`
   * captures it, which is the call every editor makes inside the click handler
   * that opens it, so the captured owner and `editing` become true in the same
   * event and the same commit.
   *
   * THE OBVIOUS VERSION OF THIS IS RACY AND WAS WRITTEN FIRST. Holding the
   * owner in state and syncing it in an effect (`if (!editing && owner !==
   * live) setOwner(live)`) commits the new identity while the state still holds
   * the old one, and the effect that reconciles them closes over the `editing`
   * of the render that scheduled it. A tap that lands before that effect flushes
   * opens on the old owner's key and then the effect, still believing the editor
   * is closed, re-keys it to the new owner: the draft is moved after all. Found
   * by cross-model review, which also pointed out that the test for it wrapped
   * the identity change in `act` and so flushed the race away.
   *
   * Followed live while CLOSED, so the unsaved-work badge describes whoever is
   * actually signed in.
   *
   * `typeof id === "number"`, never a truthiness test. Id `0` is falsy and this
   * app has already paid for one falsy sentinel.
   *
   * FREEZING ALSO CLOSES A SECOND BUG, AND NOTHING TESTS THAT ONE, because
   * freezing makes it unreachable. `writtenAnchor` below is compared by value
   * and not by key: if the key could change while an editor was open, it would
   * still hold the previous owner's anchor string, the comparison would find it
   * unchanged, and the anchor would never be written under the new key. A
   * restored draft would then resolve to UNKNOWN_ANCHOR and the PM would get the
   * unattributed conflict path on a draft that had a perfectly good pair. A
   * guard for it was written, measured as dead across the whole suite, and
   * deleted. Reading the owner live again reintroduces both.
   *
   * WHAT NONE OF THIS FIXES, and it is the bigger half: the words already on
   * screen. An identity change under an open editor leaves the first person's
   * paragraph rendered in the second person's viewport, where they can read it
   * and save it with their own session. That is mounted React state rather than
   * storage, so it is out of this module's reach entirely. Closing it needs an
   * identity boundary above this tree, which `RequireAuth` does not have.
   */
  const user = useCurrentUser();
  const liveOwner = typeof user?.id === "number" ? user.id : null;
  const frozenOwner = useRef<number | null>(null);
  // Read during render, written only from `restore()`, which runs inside an
  // event handler. Reading a ref while rendering is fine; the value only ever
  // changes in the same event that also flips `editing`, so the render that
  // needs the new value is already being scheduled by that event.
  const owner = editing ? frozenOwner.current : liveOwner;

  const key = owner === null ? null : draftKey(owner, reportId, section);

  /**
   * Whether this editor's words are still THIS person's to keep.
   *
   * Freezing the owner stops the first person's draft from being MOVED to the
   * second. On its own it does not stop the second person's typing being ADDED
   * to the first person's stash, which is the same leak pointing the other way:
   * whatever they type lands under an owner who can restore it later, anchored
   * to a revision they never saw, and save it under their own name.
   *
   * So a divergence stops the writing rather than redirecting it. NOT a clear:
   * the key holds the first person's genuine draft and they are entitled to it.
   * Nothing moves, nothing is deleted, and nothing new is filed under somebody
   * else. Raised independently by two reviewers, from opposite directions.
   */
  const ownerStillHere = owner !== null && owner === liveOwner;
  const [stashed, setStashed] = useState(() => key !== null && hasDraft(key));
  // Serialised once, and used as the effect's dependency. Depending on the
  // draft object itself would re-run this on every render, because it gets a
  // new identity each time.
  const serialized = JSON.stringify(draft);
  // The anchor rides in the dependency list as well as into storage, so a
  // re-anchor performed by a reload rewrites the stash on the next render
  // instead of leaving the pre-reload pair behind it.
  const serializedAnchor = JSON.stringify(openedAt ?? null);
  // What was last actually written, so an unchanged anchor is not re-stored on
  // every keystroke. Reset whenever the stash is dropped, so the next edit of
  // this section writes its anchor rather than assuming the old one is still
  // there.
  const writtenAnchor = useRef<string | null>(null);

  useEffect(() => {
    // No owner: read nothing and write nothing. The session expiring reaches
    // this branch, which is the one path this module exists for, so it must not
    // fall through to the clear below.
    //
    // Worth knowing before anybody "hardens" this: what stops a delete here is
    // the TYPE, not the position of the return. `key` is null and every function
    // in draft-stash takes a string, so no mutation of this branch can remove
    // anything without failing typecheck. The BEHAVIOUR is covered, by "with
    // nobody signed in, writes nothing and DELETES nothing"; what cannot be
    // covered is the ordering, because there is no reachable mutation of it.
    if (key === null) return;
    // Not editing is the REMOUNT guard, not an unmount one: unmount does not run
    // this body at all. On a fresh mount `dirty` is false, so falling through
    // would clear a stored draft on the first commit. What it must still do is
    // resync the badge, because the state initialiser above ran once and a key
    // that arrived later would otherwise never be reflected.
    if (!editing) {
      setStashed(hasDraft(key));
      return;
    }
    // The session changed hands under an open editor. Stop writing; do not
    // clear. See `ownerStillHere`.
    if (!ownerStillHere) return;
    if (dirty) {
      // The draft goes in BARE, in the shape every previous build wrote and
      // reads. The anchor is a separate key, so a rollback reads a draft it
      // understands rather than an object it will call .trim() on. See
      // draft-stash.ts.
      //
      // ORDER AND OUTCOME BOTH MATTER. The draft is written first and the
      // anchor only if it landed, because the draft grows with every keystroke
      // while the anchor does not: quota is crossed by the draft, and writing
      // the anchor anyway would pair the LAST draft that fit with an anchor
      // from now. After a reload has re-anchored, that is the pre-reload text
      // under a post-reload token, which the server accepts over an edit the
      // PM never saw. If the draft did not land, the stash is cleared so it
      // reads as absent rather than as present-and-stale, and the badge does
      // not promise work that is not there.
      const landed = writeDraft(key, serialized);
      if (!landed) {
        clearDraft(key);
        setStashed(false);
        return;
      }
      // Only when it actually moved. It changes at open and at a re-anchor,
      // never per keystroke, so rewriting it on every character is a synchronous
      // main-thread write per character on a low-end phone, and a second chance
      // to hit the quota that produces the divergence above.
      if (writtenAnchor.current !== serializedAnchor) {
        const anchor = JSON.parse(serializedAnchor) as OpenedAt | null;
        if (anchor) writeAnchor(key, anchor);
        writtenAnchor.current = serializedAnchor;
      }
      setStashed(true);
    } else {
      clearDraft(key);
      writtenAnchor.current = null;
      setStashed(false);
    }
  }, [key, editing, ownerStillHere, dirty, serialized, serializedAnchor]);

  return {
    /** True when this section has work waiting that was never saved. */
    stashed,
    /**
     * What to open the editor with: the stashed draft and the pair it was typed
     * against, or the stored value anchored to right now.
     *
     * The anchor comes back with the words rather than being recomputed by the
     * caller, because recomputing it is the bug: the caller only has the CURRENT
     * report, and pairing old text with it is what let a restored draft
     * overwrite somebody else's edit in silence. A stash with no pair in it
     * resolves to `UNKNOWN_ANCHOR` inside `readStash`, never to now.
     */
    /**
     * What to open the editor with, AND the moment the owner is frozen.
     *
     * Both halves come out of one call so restored text can never be paired
     * with the current revision, and so the owner cannot change between opening
     * and the first write. Every editor calls this in the handler that opens it.
     */
    restore<T>(
      fallback: T,
      live: OpenedAt,
    ): StashedDraft<T> & { owned: boolean } {
      /**
       * FROM THE MODULE, NOT FROM THE RENDER, and that is what makes the freeze
       * actually atomic rather than merely earlier.
       *
       * `useCurrentUser()` is a rendered value, and React Query updates its
       * observer before it notifies React. So between a probe confirming a new
       * person and the re-render that reports them, this handler closes over the
       * PREVIOUS one: a tap in that window froze the wrong owner, failed to
       * restore the arriving person's own draft, and then stopped stashing
       * because the frozen owner no longer matched. `noteSessionConfirmed`
       * writes the module value synchronously from the query cache's own success
       * handler, ahead of any render, so reading it here is reading the session
       * as it is at the moment of the tap. Found by cross-model review, which
       * also noted that the tests for this flush inside `act` before clicking
       * and so cannot see the window at all.
       */
      const openingOwner = confirmedTabUser() ?? liveOwner;
      frozenOwner.current = openingOwner;
      const openingKey =
        openingOwner === null
          ? null
          : draftKey(openingOwner, reportId, section);
      // `owned` says whether anything opened here can be PERSISTED at all.
      // With nobody signed in there is no key, so the effect below writes
      // nothing, and a caller that reports success on that path is promising
      // durability it did not get. Only the rescue reads it; every other
      // caller opens regardless, which is the behaviour that has always been
      // right for an editor the person is already looking at.
      if (openingKey === null)
        return { draft: fallback, openedAt: live, owned: false };
      return {
        ...(readStash<T>(openingKey) ?? { draft: fallback, openedAt: live }),
        owned: true,
      };
    },
    /**
     * Called on a successful save and on an explicit discard.
     *
     * The FIVE SAVE-PATH call sites are all hook-level mutation handlers, and
     * that matters: React Query drops per-call `mutate(_, {onSuccess})`
     * callbacks when the observing component unmounts, and a save that landed
     * must not leave the stash holding what the server now has. The other five
     * are cancel and discard clicks, where droppability means nothing because
     * the click IS the component. `mutation-callback-survival.test.tsx` pins the
     * library behaviour.
     */
    forget() {
      if (key !== null) clearDraft(key);
      writtenAnchor.current = null;
      // Releasing the freeze here changes nothing today and no test can fail on
      // it: `restore()` rewrites this on every open, and the source rule in
      // report-editors.test.ts requires one `restore()` per `useDraftStash`, so
      // the ref is never read before it is written. It is the direction a future
      // mistake falls in. An editor that ever set `editing` WITHOUT calling
      // restore would, with this line, hold no owner and quietly keep no draft;
      // without it, it would hold the PREVIOUS edit's owner and write somebody
      // else's key. Protocol rather than an exercised precedent, the same way
      // the touch-target opt-out in components/ui is.
      frozenOwner.current = null;
      setStashed(false);
    },
  };
}

/**
 * The button row every editor ends with, plus the two things that are easy to
 * leave out and expensive to leave out.
 *
 * One: a disabled Save always states WHY it is disabled, in text, next to it.
 * Two: the error from a failed save is shown inline and the draft is kept, so a
 * PM who loses connectivity on a jobsite does not also lose the paragraph they
 * just typed.
 */
/**
 * The one rejection this API gives a machine-readable name, because it is the
 * one a client has to react to differently (`ErrorResponse.code` in
 * openapi.yaml). Everything else answers with prose meant for a person.
 */
const PHOTO_NOT_READABLE = "photo_not_readable";

/**
 * The server's own wording for a rejection the PM can do something about, or
 * null when there is none.
 *
 * CLOSED BY DEFAULT, and the gate is the server's `code`, not the wording and
 * not anything this form infers.
 *
 * Two weaker versions were written first and both are worth naming, because
 * each looks sufficient. Gating on "the text is not `Invalid request body`" is
 * a denylist of one: every other 400 on this route would have rendered verbatim
 * to the PM, and none of them is for a PM to read (`Invalid report ID` is a bug
 * in this client, and multer failures reach `res.json({ error: err.message })`
 * as raw library prose like "Unexpected field"). Gating on "the request carried
 * a photo" is better but still wrong: it proves the request HAD a photo, not
 * that the photo caused the rejection, so an `Invalid report ID` on a request
 * with a photo attached would have told the PM to go and replace that photo.
 *
 * `code` settles it, and it is why the field exists. See ErrorResponse in
 * openapi.yaml.
 *
 * The photo is the one thing a PM attaches that this client cannot check
 * itself: no browser decodes HEIC, and an iPhone shoots HEIC by default, so the
 * only place that knows whether a file is really a readable image is
 * photo-normalizer.ts on the server. It already answers with a sentence written
 * for a PM. That sentence was being thrown away and replaced with "you can try
 * again", advice that cannot work, since retrying sends the same unreadable
 * bytes.
 *
 * The status check stays even though only one rejection carries this code: a
 * 500 on this API is deliberately opaque, and nothing should be one server-side
 * mistake away from putting an exception in front of a PM.
 *
 * Truncated because part of the photo message is the client-supplied MIME type.
 * React escapes it, so this is a length guard and not an injection one.
 */
function actionableRejection(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const { status, data } = error as { status?: unknown; data?: unknown };
  if (status !== 400) return null;
  if (typeof data !== "object" || data === null) return null;
  if ((data as { code?: unknown }).code !== PHOTO_NOT_READABLE) return null;
  const message = (data as { error?: unknown }).error;
  if (typeof message !== "string") return null;
  const trimmed = message.trim();
  if (trimmed === "") return null;
  return trimmed.length > 300 ? `${trimmed.slice(0, 299)}…` : trimmed;
}

function EditorActions({
  save,
  isPending,
  isError,
  error,
  isDirty,
  onSave,
  onCancel,
  onReload,
  currentKey,
  theirVersion,
  label,
  missing = false,
}: {
  save: SaveState<unknown>;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  /** Whether the draft differs from what is stored, valid or not. */
  isDirty: boolean;
  onSave: () => void;
  onCancel: () => void;
  /**
   * Fetch the report again and say whether the other person's edit landed in
   * THIS section.
   *
   * Typed to `ReloadResult` rather than left as `unknown`: a loose return type
   * lets a call site forget to pass its key, which yields undefined, which is
   * falsy, which reads as "this section did not change" and hides the panel for
   * a section that DID change. That is the direction that costs somebody their
   * work, and it would reach production past a green typecheck.
   */
  onReload: () => Promise<ReloadResult>;
  /**
   * This section's stored values RIGHT NOW, as the same string the reload
   * compares. Watched so a verdict cannot outlive the report it was computed
   * from: after "this section did not change", another background refetch can
   * bring an edit that lands here after all, and the message would go on
   * asserting the opposite while the PM decides what to do about it.
   */
  currentKey: string;
  /**
   * The stored value as it is RIGHT NOW, rendered by the editor that owns it.
   * Shown inside the conflict banner once the PM asks for it. Read from the
   * live report, so it is the other person's text by the time it appears.
   */
  theirVersion: ReactNode;
  label: string;
  /**
   * The row this editor writes is no longer in the report.
   *
   * Everything about this state is subtraction, and each subtraction is a
   * separate hazard this file has already paid for once:
   *
   * The reload is removed, because there is nothing left for it to find out.
   * Left in, it resolves with `findingKey` returning the string "null", which
   * is not equal to the frozen key, so the verdict comes back `theirs` and the
   * panel renders the PM's own stale values under a heading reading "Their
   * version" beside a sentence telling them to save again. Three lies in one
   * panel, and every one of them the comparison exists to prevent.
   *
   * Save is switched off but NOT removed, and that is the whole reason this is
   * a flag rather than a branch that renders a different row. At 390px the
   * control row is a column with Save above Cancel, so taking Save away moves
   * Cancel up into the coordinates Save just left, under a thumb already
   * travelling toward it, and Cancel is the control that discards. That is the
   * defect the release before this one fixed on the Dropbox panel.
   *
   * The two-tap discard is kept, and softening it here would be backwards.
   * Everywhere else it guards text the server also holds. Here the server holds
   * nothing, the stash is per-tab, and no editor for this row will ever mount
   * again, so this draft is the only copy in existence.
   */
  missing?: boolean;
}) {
  const reasonId = useId();
  const blocked = save.kind === "blocked";
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [loadingTheirs, setLoadingTheirs] = useState(false);
  /**
   * Everything the reload can leave behind, as ONE value.
   *
   * It was a boolean pair for the failure alone and the comment then said why
   * that was already the wrong shape: "did it fail" and "was it offline" cannot
   * disagree if there is only one of them. Adding a third and a fourth outcome
   * makes the point louder rather than weaker, so they all live here. A panel
   * showing the other version WHILE a failure line says the reload did not land
   * is now unrepresentable rather than merely untested.
   */
  const [outcome, setOutcome] = useState<
    null | "theirs" | "unchanged" | "unknown" | "offline" | "server"
  >(null);
  // `missing` suppresses every outcome rather than clearing the state, and the
  // difference matters on the way back out. A row cannot un-delete, so there is
  // no back out today, but clearing would also throw away a verdict computed
  // before the delete landed and leave a later render unable to explain itself.
  // Suppressing keeps the union honest: the panels and the notice are mutually
  // exclusive by construction, not by every branch remembering to check.
  const panelOpen =
    !missing &&
    (outcome === "theirs" || outcome === "unchanged" || outcome === "unknown");
  const failed = !missing && (outcome === "offline" || outcome === "server");
  /**
   * Save is off while a reload is in flight, and it is not tidiness.
   *
   * Nothing else stops a PM tapping Save during the seconds the reload takes.
   * If that save also conflicts, `isError` never goes false, so the reset
   * effect never fires, and the reload's verdict lands on screen describing the
   * PREVIOUS conflict: "this section did not change" asserted about a save it
   * was not computed from.
   *
   * Off with a stated reason rather than silently, because a dead control with
   * no explanation is what this file spent a card removing.
   */
  const saveUnavailable = blocked || loadingTheirs || missing;
  const theirVersionId = useId();
  const savedVersionId = useId();
  const unchangedId = useId();
  const reloadFailedId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  /**
   * The double-tap guard, as a ref rather than the state below it.
   *
   * `loadingTheirs` is read from the closure of the render that made the
   * handler, so two taps landing in one tick both see `false` and both start a
   * refetch. `pointer-events-none` hides that from a finger but not from a
   * keyboard, which is the same reason the state check exists at all.
   */
  const reloading = useRef(false);

  const reloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasPanelOpen = useRef(false);

  // Catch focus where the button used to be. Both panels replace it, so both
  // strand focus on <body> without this.
  //
  // And catch it on the way BACK. The verdict watcher below can close a panel
  // with no action from the PM at all, on a background refetch, which destroys
  // the focused element and drops a keyboard or screen reader user at the top
  // of the document mid-read with nothing to explain it. That is the same
  // failure the panels themselves were given a focus target for, arriving
  // unprompted, which makes it worse rather than milder.
  useEffect(() => {
    if (panelOpen) {
      panelRef.current?.focus();
    } else if (wasPanelOpen.current && !missing) {
      reloadButtonRef.current?.focus();
    }
    wasPanelOpen.current = panelOpen;
  }, [panelOpen, missing]);

  /*
   * THE MISSING NOTICE IS NOT RENDERED HERE ANY MORE, and `missing` is now
   * purely a suppression flag: Save off, the reload gone, the outline variant,
   * the dimming, and the reason line beside the button.
   *
   * It moved to `FindingEditor`, above the first field, and the reason is
   * PLACEMENT rather than ownership. This component renders after Title,
   * Location, Trade, the Status select and a five-row Textarea, which the page
   * measures as roughly a screen and a half down on a 390px phone. The notice
   * now carries a control that hands the PM's text to the add-finding form,
   * and that form is ABOVE the card, off screen upward. A control that far
   * from its own effect is the shape this file has already paid for twice.
   *
   * Its focus catch moved WITH it, all three members. Moving the markup alone
   * would leave a keyboard or screen reader user on <body> when the reload
   * button is removed from under them, which is the one thing that effect
   * exists to prevent.
   */

  /**
   * Throw the verdict away when the section moves under it.
   *
   * `sectionChanged` describes the report the reload brought back, and nothing
   * freezes the world afterwards. A focus or reconnect refetch seconds later
   * can land an edit that DOES touch this section, and the panel would keep
   * saying it did not, which is the same false reassurance this card exists to
   * remove, just arriving by a different route.
   *
   * The key is compared rather than the report, so an unrelated section moving
   * leaves the verdict standing: that is still true, and dropping the message
   * on every background refetch would make it flicker away while the PM reads
   * it.
   */
  const verdictKey = useRef<string | null>(null);
  useEffect(() => {
    if (verdictKey.current !== null && currentKey !== verdictKey.current) {
      verdictKey.current = null;
      setOutcome(null);
    }
  }, [currentKey]);

  // A clean draft has nothing to confirm, and a draft that stops being dirty
  // (the PM undid their own change) should not leave a primed Discard behind.
  useEffect(() => {
    if (!isDirty) setConfirmingDiscard(false);
  }, [isDirty]);

  // The reset that used to live here, watching `isError` fall, is gone rather
  // than misplaced. It could not do the job on its own: a save that resolves
  // quickly has its pending and error states committed together, so `isError`
  // never renders false and the effect never runs. Everything it was meant to
  // catch is caught where the save STARTS, which is a moment that always
  // happens, and that one has tests. Two writers of the same state, one of them
  // untested, is how the halves of a fix end up masking each other.

  const cancel = () => {
    // Two taps to throw away typed text, and only when there is text to throw
    // away. On a 390px screen Save and Cancel are stacked 8px apart and every
    // other mechanism in this file exists to protect that draft (the draft
    // survives a failed save, and beforeunload guards a pull-to-refresh); one
    // mistap on the adjacent button used to discard it silently.
    //
    // A two-step button rather than window.confirm: a native dialog on a phone
    // is heavier, easier to dismiss by reflex, and untestable in jsdom.
    if (isDirty && !confirmingDiscard) {
      setConfirmingDiscard(true);
      return;
    }
    onCancel();
  };

  return (
    <div className="mt-4 space-y-2">
      {/* `!missing` for the same reason its three siblings carry it. The normal
          path into the missing state is a 409 followed by the reload, so both
          alerts would otherwise stack: two role="alert" boxes, same geometry,
          same weight, both opening with a sentence about the changes still
          being here, differing only in hue. What survives here under `missing`
          is worse than redundant, it is false by implication: "nothing was
          saved" invites a retry the row can never accept. The notice above says
          the only true thing left. */}
      {isError && isConflict(error) && !missing && (
        <div
          role="alert"
          className="text-sm font-medium border-2 border-amber-600 bg-amber-50 dark:bg-amber-950/40 p-3 space-y-2"
        >
          {/* "This report changed", not "somebody else edited it", and the
              precision is the point rather than pedantry.

              Since the token froze at open, this banner also appears when the
              PM moved the report THEMSELVES: saving another section, adding a
              finding or deleting one all bump the one revision the four editors
              share, and any editor still open is then refused. Telling somebody
              a colleague edited their report when they did it themselves is a
              lie the product has no way to walk back, and this file has already
              paid once for a message that asserted more than it knew.

              The line stays useful in both cases because what the PM has to do
              is identical: nothing was saved, the text is safe, look at what
              changed. Whose change it was gets answered by the panel below,
              which shows the text rather than guessing at authorship. */}
          <p>
            This report changed while you had this open, so nothing was saved.
            Your changes are still here.
          </p>
          {/* Before this showed their text, the button refetched the report and
              the only thing that visibly changed was the revision line at the
              top of the page. With the editor open on a 390px screen that line
              is off-screen, so the PM tapped "Load their version" and saw
              nothing happen at all. Found by driving the real app in a real
              browser: the jsdom test asserted the refetch was requested, which
              was true and beside the point. */}
          {outcome === "unknown" ? (
            // The restored draft nothing anchored. Same shape as the panel
            // below, deliberately different words: it shows what is STORED and
            // says nobody knows what the draft was written against, because
            // that is all the code can establish. Heading it "Their version"
            // and offering to "take theirs" would name a colleague on the
            // strength of a missing record, and the plausible next move is to
            // cancel and throw away the paragraph the stash exists to protect.
            <div
              ref={panelRef}
              tabIndex={-1}
              role="group"
              aria-labelledby={savedVersionId}
              className="space-y-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <p
                id={savedVersionId}
                className="font-mono text-xs uppercase tracking-wider"
              >
                The saved version
              </p>
              <div className="border-2 border-amber-600/40 bg-background p-2">
                {theirVersion}
              </div>
              <p className="text-xs">
                Your text was kept from an earlier session, so we cannot tell
                whether this changed since you wrote it. Yours is still in the
                field above. Compare them, then save again to keep yours, or
                cancel to take the saved one.
              </p>
            </div>
          ) : outcome === "theirs" ? (
            // tabIndex/-1 plus the focus call below: revealing this panel
            // destroys the button the tap landed on, and focus would otherwise
            // fall back to <body> and strand a keyboard or screen reader user
            // at the top of the document. Same failure useSectionFocus exists
            // to prevent when an editor opens.
            <div
              ref={panelRef}
              tabIndex={-1}
              role="group"
              aria-labelledby={theirVersionId}
              className="space-y-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <p
                id={theirVersionId}
                className="font-mono text-xs uppercase tracking-wider"
              >
                Their version
              </p>
              <div className="border-2 border-amber-600/40 bg-background p-2">
                {theirVersion}
              </div>
              {/* "above", not "below". Every editor renders its fields BEFORE
                  this component, so the original sentence pointed a PM on a
                  390px screen the wrong way down a page whose whole subject is
                  not losing their text. Pre-existing, and in the blast radius
                  of the sentence beside it. */}
              <p className="text-xs">
                Yours is still in the field above. Keep it and save again, or
                cancel to take theirs.
              </p>
            </div>
          ) : outcome === "unchanged" ? (
            // A SEPARATE branch rather than the same markup with the heading
            // swapped, and that is load-bearing twice over.
            //
            // The group above is named "Their version" through
            // aria-labelledby. Swapping only the body would announce a group
            // still NAMED for the other person's version whose content says
            // there is no other version of this section.
            //
            // And it renders none of the stored value: no theirVersion, no
            // bordered box, no heading with the word "version" in it. Keeping
            // the box "because the sentence explains it" is the original defect
            // with a caption, and it would satisfy an acceptance criterion
            // phrased as "does not present it as the other person's version"
            // while a PM still reads their own words in a bordered panel.
            <div
              ref={panelRef}
              tabIndex={-1}
              role="group"
              aria-labelledby={unchangedId}
              className="space-y-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <p
                id={unchangedId}
                className="font-mono text-xs uppercase tracking-wider"
              >
                This section did not change
              </p>
              {/* No size class, so it reads at the banner's own weight rather
                  than the 12px of the line under "Their version". That line
                  explains a result; this line IS the result, read on a phone in
                  daylight.

                  "did not touch it" is what the comparison proves. "their edit
                  was somewhere else in the report" is not always true, because
                  a save that changes nothing still moves the revision, and an
                  unprovable clause is not worth the sentence.

                  It names the next action, which the other branch deliberately
                  does not: there, keeping or discarding is a real decision. Here
                  there is nothing to decide, the retry cannot conflict on the
                  same edit, and offering Cancel as an equal option would be a
                  quieter version of the defect this whole card is about. */}
              {/* "That change", not "their edit", for the same reason the
                  banner above stopped naming a person: the change may well have
                  been the PM's own save of a different section. */}
              <p>
                That change did not touch it. Tap Save again and your changes
                will go in.
              </p>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              ref={reloadButtonRef}
              // aria-disabled, NOT disabled, and the same reasoning
              // retry-button.tsx sets out at length: a disabled element cannot
              // hold focus, so switching this off with the tap that pressed it
              // hands focus back to <body>. On a jobsite connection this reload
              // takes seconds, and for all of them the PM is at the top of the
              // document rather than on the control they just used.
              //
              // A FAILED reload does not strand focus, and the reason is worth
              // keeping: this button is still rendered afterwards, because the
              // panel it would be replaced by is exactly what a failed reload
              // must not open. aria-disabled rather than disabled is what lets
              // it hold focus across the attempt.
              aria-disabled={loadingTheirs}
              aria-busy={loadingTheirs}
              aria-describedby={failed ? reloadFailedId : undefined}
              onClick={async () => {
                // The guard that replaces `disabled`. pointer-events-none stops
                // a second tap, but a keyboard Enter reaches this handler
                // regardless, so the check has to be here as well.
                //
                // A ref, not the state: state is read from the closure of the
                // render that built this handler, so two taps inside one tick
                // both see `false` and both start a refetch.
                if (reloading.current) return;
                reloading.current = true;
                setLoadingTheirs(true);
                // Cleared before the attempt, not after it: a stale verdict
                // sitting beside the result of a later run leaves the PM unable
                // to tell which one it belongs to.
                verdictKey.current = null;
                setOutcome(null);
                try {
                  const { sectionChanged, anchorUnknown, arrivedKey } =
                    await onReload();
                  // Recorded WITH the verdict, from the value the reload
                  // actually judged, so the watcher above has something exact
                  // to compare against rather than a prop from an earlier
                  // render.
                  verdictKey.current = arrivedKey;
                  // Three outcomes, not two. "unknown" is the restored draft
                  // nothing anchored: the comparison could not run, so calling
                  // the stored text theirs would assert authorship no one can
                  // establish. Checked FIRST, because anchorUnknown also forces
                  // sectionChanged true and the two-way version would silently
                  // read as "theirs".
                  setOutcome(
                    anchorUnknown
                      ? "unknown"
                      : sectionChanged
                        ? "theirs"
                        : "unchanged",
                  );
                } catch (err) {
                  // Reachable, and the case the whole branch exists for.
                  // Showing the panel here would present the PM's own
                  // unchanged text as somebody else's, and the plausible next
                  // move is to cancel and throw away their own edit.
                  setOutcome(
                    err instanceof ReloadFailure && err.offline
                      ? "offline"
                      : "server",
                  );
                } finally {
                  reloading.current = false;
                  setLoadingTheirs(false);
                }
              }}
              className={cn(
                "rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation",
                loadingTheirs && "pointer-events-none",
              )}
            >
              {loadingTheirs && (
                <Loader2
                  className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {/* "the latest version", not "their version". The button used to
                  promise an outcome it cannot always deliver, and the PM has
                  already tapped it by the time we can tell them the other
                  person's edit was somewhere else. This label is honest under
                  both outcomes, and the panel that follows still says which one
                  happened. */}
              {loadingTheirs ? "Loading…" : "Load the latest version"}
            </Button>
          )}
          {/* Inside the conflict banner, which carries role="alert". That role
              is implicitly atomic, so adding this re-announces the WHOLE banner
              assertively rather than just the new line. Accepted rather than
              overlooked: the PM just pressed a button and a save is at stake,
              so an interruption is the right register, and a separate polite
              region risks the answer to their own tap being missed.

              No size class, so it inherits the banner's 14px medium weight and
              reads as the same kind of thing as the conflict itself. The 12px
              of the supporting line under "Their version" suits a line that
              explains a result; this one IS the result, on a phone in daylight.

              Tied to the button with aria-describedby as well. That adds
              nothing at the moment of failure, because focus is already on the
              button and no assistive technology re-reads a description for an
              element it is already on. It is for the PM who tabs away and back,
              who would otherwise get "Load the latest version, button" with no
              trace of what just happened. */}
          {failed && (
            <p id={reloadFailedId}>
              {/* "the latest version", matching the button that was tapped.
                  This said "the other version" while the button said "the
                  latest version", which is the same over-promise that label was
                  changed to avoid: it tells a PM the reload was about somebody
                  else's edit before anything has established there was one. */}
              Could not load the latest version. Nothing was changed here.{" "}
              {/* The cause is named because the fix differs. This file already
                  paid for the other version of this: a 404 fell through to
                  "check your connection", which tells a PM on a perfectly good
                  connection to go and fix their signal. Only the offline case
                  is about signal; a server that answered badly is about
                  waiting. */}
              {outcome === "offline"
                ? "Check your signal and try again."
                : "Try again in a moment."}
            </p>
          )}
        </div>
      )}
      {/* Suppressed by `missing`, because "you can try again" is advice that
          cannot work on a row that is gone, however many times it is taken. The
          notice at the top of this component says the true thing instead.
          Deliberately NOT a 404 branch of its own here: this component is
          shared with the three section editors, whose endpoint answers 404 when
          the REPORT is unavailable, and telling somebody their summary is no
          longer in the report would be a new false claim in place of a vague
          one. Whether a 404 means "this row is gone" is knowledge only the
          caller has, so the caller folds it into `missing`. */}
      {isError && !isConflict(error) && !missing && (
        <p
          role="alert"
          className="text-sm font-medium text-destructive border-2 border-destructive bg-destructive/10 p-3"
        >
          That did not save. Your changes are still here, so you can try again.
        </p>
      )}
      {/* Rendered whenever Save is unavailable, and tied to the button with
          aria-describedby so a screen reader gets the reason too rather than
          just "button, dimmed". */}
      {saveUnavailable && !isPending && (
        <p id={reasonId} className="text-xs text-muted-foreground font-mono">
          {/* `missing` first, and the order is not arbitrary. A draft on a
              vanished row is very often `blocked` as well, and "Title is
              required" is a true sentence that describes the wrong problem: it
              invites the PM to fix a field, which changes nothing here. */}
          {/* Deliberately NOT the notice's sentence again. This is the string
              `aria-describedby` reads out when focus lands on Save, so it has
              to stand on its own ("Save finding, button, No longer in the
              report") without repeating a paragraph the reader has already
              heard from the alert above. */}
          {missing
            ? "No longer in the report."
            : blocked
              ? save.reason
              : "Loading the latest version."}
        </p>
      )}
      {confirmingDiscard && (
        <p role="alert" className="text-xs font-mono text-destructive">
          Tap Discard again to throw away your changes.
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-2">
        <Button
          type="button"
          // Stops wearing the primary shape once it can never work again. Dimming
          // alone is recorded in this repo as invisible on a sunlit jobsite
          // phone, so the shape carries it and the alpha reinforces it. Cancel
          // is then the only solid control, which is the truth of this state.
          variant={missing ? "outline" : "default"}
          onClick={() => {
            // The guard that replaces `disabled`. Each caller's onSave already
            // refuses a draft that is not ready, but none of them knows about a
            // request already in flight, so that half has to live here.
            if (saveUnavailable || isPending) return;
            // A new save invalidates whatever the last one's reload concluded,
            // and this is the only place that reliably observes one starting.
            //
            // The effect below watches `isError` going false, which SOUNDS
            // equivalent and is not: when a save resolves quickly, React
            // commits the pending state and the error state together, so
            // `isError` never renders as false and the effect never runs. A
            // second conflict then opens still asserting "this section did not
            // change", about a save that verdict was never computed from.
            //
            // Measured: with only the effect, the second refusal kept the
            // previous verdict on screen in all four editors. The shipped
            // failure message had the same hole and its test passed only
            // because that test holds the retry request open, which renders
            // the pending state on its own.
            verdictKey.current = null;
            setOutcome(null);
            onSave();
          }}
          // THE SAVE BUTTON OF ALL FOUR EDITORS, so this one line is the whole
          // defect for most of the screen. `disabled` cannot hold focus, and
          // this is the control the PM is standing on at the exact moment it
          // switches off, so the press that starts a save used to drop them at
          // the top of the document until it finished. Every text box and
          // dropdown around it switches off too, and those keep `disabled`
          // deliberately: nobody is touching them, and a locked form should
          // leave the tab order.
          aria-disabled={saveUnavailable || isPending}
          // Only the in-flight half is "busy". A Save that is switched off
          // because the draft is not valid is not working on anything, and
          // saying it is would be a lie to a screen reader.
          aria-busy={isPending}
          aria-describedby={
            saveUnavailable && !isPending ? reasonId : undefined
          }
          // opacity-50 restores what `disabled:opacity-50` on the base button
          // used to paint, but ONLY for the blocked case. The busy case
          // deliberately keeps full contrast, for the reason the finding delete
          // records: dimming is invisible on a sunlit jobsite phone and it dims
          // the one state whose whole job is to explain why the control stopped
          // responding. The spinner and the word "Saving" carry that instead.
          className={cn(
            "rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation",
            // loadingTheirs included, or the Save button stays full-contrast
            // and clickable-looking while it is switched off in the
            // accessibility tree. On a sunlit 390px screen with a jobsite
            // connection holding the reload open for seconds, that is a live
            // button being pressed repeatedly with nothing happening.
            (saveUnavailable || isPending) && "pointer-events-none",
            // `missing` as well as `blocked`, because the argument the comment
            // above makes about `loadingTheirs` inverts here. That state lasts
            // seconds and keeps full contrast so the spinner can explain it.
            // This one never clears, and a full-contrast primary button that
            // swallows every tap for ever is the exact defect this file spent a
            // card removing.
            (blocked || missing) && !isPending && "opacity-50",
          )}
        >
          {isPending && (
            <Loader2
              className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          )}
          {isPending ? "Saving…" : `Save ${label}`}
        </Button>
        <Button
          type="button"
          variant={confirmingDiscard ? "destructive" : "outline"}
          onClick={cancel}
          disabled={isPending}
          className="rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation"
        >
          {confirmingDiscard ? "Discard changes" : "Cancel"}
        </Button>
      </div>
    </div>
  );
}

/** The pencil affordance that turns a read-only section into a form. */
function EditButton({
  onClick,
  label,
  buttonRef,
  saved,
  savedLabel,
  stashed,
}: {
  onClick: () => void;
  label: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
  /** True from a successful save until this editor is opened again. */
  saved?: boolean;
  /**
   * What the confirmation says, when "Saved" is not enough.
   *
   * Only the finding editor passes it, and only when the save MOVED the
   * finding. Everything else keeps the one-word default.
   */
  savedLabel?: string;
  /** True when a draft from an earlier visit is waiting to be reopened. */
  stashed?: boolean;
}) {
  return (
    // flex-wrap and min-w-0 on the message, not decoration. This row held the
    // single word "Saved" until the move announcement arrived, and the longest
    // it can now be is "SAVED. MOVED TO PARTIALLY READY, NOW #12", 40
    // characters of font-mono text-xs sharing a row with the Edit button.
    //
    // Estimated at roughly 290px from character metrics, against the ~350px a
    // 390px phone leaves after the card's px-5, so it is close enough to the
    // limit to matter and NOT measured in a real browser: jsdom implements no
    // layout, so the vitest suite cannot prove this either way. The wrap is
    // therefore the cheap defensive answer rather than a fix for a demonstrated
    // overflow. scripts/mobile-gate.mjs is where a real measurement would go.
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        ref={buttonRef}
        variant="ghost"
        size="sm"
        onClick={onClick}
        // The visible word is "Edit"; the accessible name says what. Half a dozen
        // identical "Edit" buttons on one page are useless in a screen reader's
        // element list.
        //
        // aria-label rather than a visible word plus an sr-only span. That
        // composition looked right and produced "Editthe executive summary": the
        // accessible name is built by concatenating text nodes, and the space
        // between them did not survive. It still satisfies WCAG's label-in-name
        // rule, because the name starts with the visible "Edit".
        //
        // THE WAITING DRAFT IS IN THE NAME, NOT ONLY IN THE BADGE, and that is
        // the difference between a fact somebody can reach and one they have to
        // be lucky enough to hear. The badge beside this button is a live region
        // that is inserted ALREADY POPULATED, and usually present at this
        // section's first paint, which is the shape `error-panel.tsx` records as
        // announced inconsistently and commonly not at all on iOS VoiceOver.
        // Without this, the one control a screen reader user actually lands on
        // is named identically whether or not tapping it is about to replace
        // what is on screen with text from an earlier visit.
        //
        // Appended, so the name still STARTS with the visible "Edit".
        aria-label={`Edit ${label}${stashed && !saved ? ", unsaved changes waiting" : ""}`}
        // min-h-11/min-w-11: 44px, the smallest reliable touch target. This is a
        // field tool used one-handed on a phone, and jsdom cannot check it, so
        // scripts/mobile-gate.mjs measures it in a real browser.
        //
        // touch-manipulation drops the ~300ms double-tap-to-zoom wait that mobile
        // Safari otherwise puts in front of every tap.
        className="rounded-none font-mono text-xs uppercase min-h-11 min-w-11 touch-manipulation"
      >
        <Pencil className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
        Edit
      </Button>
      {/* The success half of the loading/error/success trio this file's header
          claims to cover, and which it did not: an editor simply closed, so a
          screen reader user got no confirmation at all and a sighted one got a
          silent text swap. role="status" announces it politely without stealing
          the focus that just returned to the Edit button.

          No timer: it clears when the editor is opened again (open() calls
          reset()). A disappearing confirmation is worse than a persistent one
          and makes the tests time-dependent for nothing. */}
      {saved && (
        <span
          role="status"
          className="min-w-0 break-words font-mono text-xs uppercase text-muted-foreground"
        >
          {savedLabel ?? "Saved"}
        </span>
      )}
      {/* Otherwise a restored draft is a surprise: the PM returns to a page that
          looks unchanged, opens the editor and finds different text. This says
          the work is still there before they open anything. */}
      {stashed && !saved && (
        <span
          role="status"
          className="font-mono text-xs uppercase text-amber-700 dark:text-amber-500"
        >
          Unsaved changes
        </span>
      )}
    </span>
  );
}

/**
 * Announce this page's write, then mark everything it also changed.
 *
 * The announcement comes first and is the reason this exists in its current
 * shape: without it an editor the PM left open elsewhere refuses their next
 * save. Whether the detail query is seeded or refetched is no longer decided
 * here; `useCommitOwnWrite` owns that branch and documents it.
 *
 * **The two invalidations below are deliberately NOT awaited.** Anything
 * awaited inside a mutation's `onSuccess` is paid for in the Save button's
 * pending state, because query-core dispatches success only after the callback
 * resolves. The cache seed belongs behind the await, since the PM must not see
 * the page without it. A refetch of two queries that are not even on this
 * screen does not, and awaiting them would hold "Saving…" through a GET for
 * work that is already finished.
 *
 * The list and the stats header are a different matter. Editing overall_status
 * changes a row on the dashboard and one of the counters at the top of every
 * page, and neither is in this response, so both have to be refetched. It looks
 * self-healing today only because nothing sets a staleTime, so they refetch on
 * their next mount; the header counters sit on this very page and stayed wrong
 * for the whole visit. The generate path already invalidates these two
 * (job-status-panel.tsx) and the edit path was quietly diverging from it. Found
 * by the frontend review.
 */
function useApplyReportUpdate() {
  const queryClient = useQueryClient();
  const commit = useCommitOwnWrite();
  return useCallback(
    async (reportId: number, fromRevision: number, updated: Report) => {
      await commit(reportId, fromRevision, updated);
      queryClient.invalidateQueries({ queryKey: getListReportsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetReportStatsQueryKey() });
    },
    [commit, queryClient],
  );
}

function useReportEdit(reportId: number, onSaved: () => void) {
  const queryClient = useQueryClient();
  const applyUpdate = useApplyReportUpdate();
  const mutation = usePatchReport({
    mutation: {
      // `variables`, not `report.revision`. The token that matters is the one
      // this request CARRIED: reading a live value at success time would read
      // whatever the cache holds by then, which is the tap-time baseline this
      // whole file rejects, arriving through the one door that looks like
      // bookkeeping.
      // AWAITED, so the cache is seeded before the editor collapses. Firing it
      // and calling `onSaved` immediately would close the panel over the report
      // as it was before the save, for however long the cancel takes to settle,
      // and the PM would watch their own edit appear to vanish and come back.
      onSuccess: async (updated: Report, variables) => {
        await applyUpdate(
          variables.reportId,
          variables.data.expected_revision,
          updated,
        );
        onSaved();
      },
    },
  });
  return {
    ...mutation,
    // Both arguments required, and the result named rather than `unknown`. A
    // loose return type means a call site that forgets one yields undefined,
    // which is falsy, which reads as "this section did not change" and
    // suppresses the panel for a section that DID: failure by omission, in the
    // direction that costs somebody their work, past a clean typecheck.
    //
    // The first argument is the frozen pair itself, not a copy of its key. It
    // has to be, because the reload READS it to compare and WRITES it back to
    // re-anchor, and a value passed by copy could only do the first.
    reload: (
      baseline: SectionBaseline,
      sectionKey: (report: Report) => string,
    ) => reloadReport(queryClient, reportId, baseline, sectionKey),
  };
}

/**
 * Why a reload brought nothing back, carried to the caller so the message can
 * name a cause. Only the offline case is about signal; everything else is a
 * server that answered badly, and telling a PM on full bars to check their
 * signal is a defect this file has already paid for once.
 */
class ReloadFailure extends Error {
  constructor(readonly offline: boolean) {
    super("the reload brought nothing back");
    this.name = "ReloadFailure";
  }
}

/**
 * How long a reload waits for the write that cancelled it, before calling the
 * failure real.
 *
 * IT BOUNDS A HANDOFF, NOT A NETWORK CALL, which is what makes a number this
 * small honest. `useCommitOwnWrite` cancels this key first and seeds it last,
 * with a broadcast in between, so by the time a cancelled reload notices, the
 * write is already resolved. What the wait then depends on is the cache
 * notification, and that is a `setTimeout`-zero macrotask through
 * `notifyManager`, not a microtask: a timer due at zero always fires before one
 * due at a hundred, however long the main thread was blocked, which is what
 * makes this immune to a loaded machine rather than merely likely to work.
 *
 * NEITHER DIRECTION IS CHEAP, and an earlier version of this paragraph claimed
 * that being too short was, on the grounds that the page would correct itself.
 * It does not. `setOutcome` is cleared only by the next save and by the
 * success-path effect, so a failure reported here sits on screen beside the
 * report that then arrived, which is the trap this file names elsewhere: the PM
 * reads "could not load" next to text that did load and cannot tell which run
 * it belongs to. Too long holds the spinner over a real failure. The number is
 * chosen for what it bounds, and the request case is not bounded by it at all.
 *
 * Exported so a test asserts the literal. Reading it through the constant
 * proves nothing about its value, which is the defect this repository has
 * already found twice.
 */
export const SEED_GRACE_MS = 100;

/**
 * What a reload that LANDED found. A named type rather than a bare boolean so
 * the meaning survives the four call sites, and so a third outcome can be added
 * without changing a signature in four places.
 */
interface ReloadResult {
  /**
   * Whether the other person's edit touched THIS section, as opposed to
   * somewhere else in the report they both share a revision with.
   */
  sectionChanged: boolean;
  /**
   * Whether there was an anchor to compare against AT ALL.
   *
   * A restored draft with no stored pair is anchored to UNKNOWN_ANCHOR, whose
   * key is the empty string. No section key can equal that, so `sectionChanged`
   * comes back true unconditionally and the panel would head the stored text
   * "Their version" and offer to take theirs. That is a message asserting
   * authorship the code cannot establish: nothing recorded what these words
   * were written against, so nobody knows whether anybody else touched the
   * section. This file has already paid once for a banner that named a
   * colleague for the PM's own action. Raised by the security specialist.
   */
  anchorUnknown: boolean;
  /**
   * The section key this verdict was computed against.
   *
   * Returned rather than re-derived by the caller, because the caller cannot
   * derive it correctly: its props belong to the render that built the handler,
   * and comparing a live value against them races the commit that delivers the
   * new report. Carrying it out of the function makes the verdict and the value
   * it describes one thing.
   */
  arrivedKey: string;
}

/**
 * Pull the current report down, leaving whatever is on screen alone.
 *
 * Offered after a 409, on BOTH write paths: the editors, which then compare
 * sections and re-anchor, and the add-finding form, which only needs the page's
 * copy of the report to catch up. It deliberately does NOT touch any draft:
 * replacing a PM's text with somebody else's is the outcome the conflict check
 * exists to prevent, and doing it automatically would just move the loss one
 * step later.
 *
 * **Shared rather than reimplemented for the second caller, deliberately.** The
 * four ways a refetch resolves without fetching are the whole substance of this
 * function, every one of them cost a bug to find, and a second hand-rolled
 * refresh on the add path would have started out missing all four. Card
 * 86bbfru0b is where the add path got this; before it, that path did not
 * refresh at all and told the PM to reload the page instead, which discards the
 * photo they had just taken.
 *
 * refetch rather than invalidate, and the promise is returned, because the
 * caller has to know when the new value has actually arrived before it can show
 * it. invalidate resolves before the request does, so rendering off the back of
 * it displays the value the PM already had for one frame.
 *
 * DOES NOT RESOLVE MERELY BECAUSE `refetchQueries` DID, because a resolved
 * promise does not mean data arrived. It resolves when the cache holds a newer
 * report, WHOEVER fetched it, and rejects when it does not; the waiting branch
 * below is why "whoever" is in that sentence. `refetchQueries` resolves without
 * fetching anything in FIVE separate cases, and every one of them used to open
 * the panel over unchanged cached data, showing the PM their own text under
 * "Their version":
 *
 *   the refetch errored     the likely one, since the save that produced the
 *                           conflict just failed over the same connection.
 *   the browser is offline  React Query PAUSES rather than fetches, so the
 *                           query function is never called and nothing errors.
 *   the query is disabled   `refetchQueries` filters those out before starting.
 *   there is no such query  nothing matches the key, so there is nothing to do.
 *   somebody cancelled it   the case this list was missing, and the one the
 *                           waiting branch below exists for. A cancelled
 *                           refetch RESOLVES rather than rejects.
 *
 * So WHETHER anything arrived is answered by the ARRIVAL and never by the ways
 * it can fail to happen. `dataUpdateCount` moves on every successful fetch,
 * including one returning a byte-identical payload, and stays put for all four
 * cases above. Deciding arrival by enumerating failure states is what the first
 * version did, and it caught two of the four while reading as though it caught
 * everything.
 *
 * WHY nothing arrived is a second question, asked only after the first answers
 * no, and it does enumerate. That is not a return to the mistake above: those
 * four cases do not deserve the same answer, and treating them as one is what
 * made a reload report a failure that belonged to another form. The branches
 * below say which is which and what each one costs.
 *
 * Deliberately NOT `throwOnError`. It would make the first case reject, which
 * the count already covers, and it costs something real: query-core skips its
 * own no-op catch under that option and DISCARDS the promise of a paused
 * refetch, so the parked request later rejects into nothing and Sentry files an
 * unhandled crash for a failure this component caught and explained.
 *
 * `cancelQueries` is the other half, and it runs on the OFFLINE path only. A
 * paused fetch is parked, not dropped, and would otherwise resume when signal
 * returns and write the other person's report into the cache minutes later,
 * underneath a message still saying the reload did not land. On every other
 * path there is nothing of this call's own left parked, so a cancel there could
 * only reach somebody else's request, which is the defect the offline guard
 * exists to stop.
 */
function refetchReport(
  queryClient: ReturnType<typeof useQueryClient>,
  reportId: number,
): Promise<Report | undefined> {
  const queryKey = getGetReportQueryKey(reportId);

  /**
   * THE CANCEL IS ONLY FOR A PARKED REQUEST, and that narrowing is the fix
   * rather than a tidy-up.
   *
   * It used to run on every give-up. `cancelQueries` is not scoped to the
   * request this call started: it cancels whatever is in flight for the key,
   * which the four editors and the add-finding form all share. On the error
   * path there is nothing parked to cancel, so the only thing it could reach
   * was somebody else's live fetch, and a cancelled refetch RESOLVES rather
   * than rejects, so that somebody then reported a failure they did not have.
   *
   * Offline is the case that needs it and the only one: React Query parks a
   * paused fetch rather than dropping it, and it would otherwise resume when
   * signal returns and write the other person's report into the cache minutes
   * later, underneath a message still saying the reload did not land.
   *
   * `offline` is read where the decision is made, not where it is rendered. By
   * the time the caller's catch runs the phone may already be back on signal,
   * and a message that names the wrong cause is the defect this branch exists
   * to avoid one level down.
   */
  const abandon = async (offline: boolean): Promise<never> => {
    if (offline) await queryClient.cancelQueries({ queryKey });
    throw new ReloadFailure(offline);
  };
  // NO TEST KILLS THE `offline` GUARD, and "does not" is the honest wording
  // rather than "cannot". Recorded here rather than left for somebody to
  // rediscover as a coverage win, because removing it restores the
  // unconditional cancel this function was changed to stop.
  //
  // Two mutation batteries left it green. What makes it hard to reach is that
  // `cancelRefetch: false` makes a second caller JOIN the one request on this
  // key rather than start another, so on the error path the cancel has nothing
  // of anybody else's left to reach. What it CAN still reach is a fetch begun
  // by the commit helper's no-body branch, which invalidates rather than seeds
  // and so starts a request nobody joined; cancelling that one resolves it
  // without advancing the cache, and the PM keeps a stale revision with
  // nothing reported. Staging it needs a two-path interleaving and the branch
  // that produces it is a 204 read-back failure, so the practical risk is
  // small and the guard is one word. Same standing as the cancel's own
  // justification in `report-editors.test.tsx`: kept for a stated reason, not
  // credited to a test.

  /**
   * NOTHING ARRIVED IS NOT ONE OUTCOME, and treating it as one is what made a
   * reload report a failure that belonged to another form.
   *
   * `dataUpdateCount` says whether a fetch landed. It cannot say why one did
   * not, and the four ways it can fail to happen do not deserve the same
   * answer:
   *
   *   the fetch errored      this reload's own failure. Say so.
   *   the browser is offline this reload's own failure, and the parked request
   *                          has to go with it.
   *   somebody cancelled it  NOT this reload's failure. `useCommitOwnWrite`
   *                          cancels this key before it seeds, so any save
   *                          elsewhere on the page kills a reload in flight,
   *                          and the report the reload wanted is arriving by
   *                          that route instead.
   *   there was no query     unreachable from an open editor, which renders
   *                          only when the query exists. It falls into the wait
   *                          with the cancellation case and reports a failure at
   *                          the deadline, which is the safe answer for a state
   *                          the product does not produce. Said exactly rather
   *                          than as "nothing to report", which this line used
   *                          to claim and the code does not do.
   *
   * `errorUpdateCount` is what tells the first apart from the last two, and
   * `onlineManager` tells the second from them. What is left, online with no
   * new error, is a cancellation or a query that never ran.
   *
   * THE ANSWER TO THAT IS TO WAIT FOR THE WRITE, NOT TO ASK AGAIN, and asking
   * again was tried first. A second `refetchQueries` never reads the cache: it
   * always fetches an active query. And the cancelled refetch's continuation
   * runs BEFORE the continuation after `useCommitOwnWrite`'s own
   * `await cancelQueries`, measured against query-core 5.100.9, so the second
   * request goes out ahead of the seed it was meant to pick up. That spends a
   * second GET on a metered jobsite connection to fetch what was already
   * arriving, which is the exact cost `cancelRefetch: false` exists to avoid,
   * coming back in through another door. The version is named because
   * continuation ordering inside `Query.fetch` is not a public contract and the
   * catalog range is a caret: that ordering justifies the REJECTED alternative,
   * so a bump invalidates the recorded reason rather than the shipped
   * behaviour, which is why it is a named version rather than a pinned one.
   *
   * WHY NOT THE OWN-WRITE BROADCAST, which is the in-repo signal for "this page
   * just wrote the report" and is already imported into this file. Three
   * reasons, and the third is decisive. The cache diff catches ANY advance,
   * including a plain `cancelQueries` from something that is not the commit
   * helper and the query-never-ran case; the broadcast would catch own-writes
   * only. `refetchReport` is deliberately a plain function shared with the
   * add-finding path, and the broadcast is context-bound. And the commit helper
   * PUBLISHES BEFORE IT SEEDS, so a broadcast-based wait would resolve while
   * `getQueryData` still returned the pre-write report: it would need a
   * microtask hop and a fresh correctness argument to be no better than this.
   *
   * So this waits for the cache to advance instead, on a deadline, and sends
   * nothing.
   *
   * THE DEADLINE IS NOT THE END OF THE WAIT WHEN A FETCH IS STILL RUNNING, and
   * that exception is the whole difference between this and a version that
   * reports a false failure of its own. The commit helper has two branches: it
   * SEEDS when the server sent a body, and it INVALIDATES when the server
   * answered 204, which the contract documents for straightening a photo and
   * for choosing a different frame. An invalidation is not a cache write, it is
   * a fresh GET, so `dataUpdateCount` moves only when that request lands, and a
   * report over jobsite LTE does not land in a tenth of a second. Waiting a
   * fixed deadline and then giving up would put "Could not load the latest
   * version" on screen and then quietly replace the report underneath it, which
   * is the defect this function exists to remove, arriving through a second
   * door. So the deadline asks whether anything is still in flight before it
   * calls the failure real, and waits again if so.
   *
   * ONE re-arm, and the bound is what makes it safe: a fetch is either running
   * or it is not, and a second deadline is not a better guess than the first:
   * "a report over LTE does not land in a tenth of a second" is equally true of
   * two tenths, so a fixed number of deadlines is the same false failure with a
   * longer fuse. A REQUEST IN FLIGHT IS WAITED OUT, however long it takes, and
   * the request's own settling decides. That is not a new unbounded state: the
   * reload's FIRST request is already awaited with no timeout of its own, so a
   * hung connection can already hold this control, and the PM sees the same
   * "Loading…" either way.
   *
   * A DEADLINE rather than a retry count, and that shape earns its place: a
   * count is a number a mutation can raise without any assertion noticing,
   * which a battery proved by raising it.
   */
  const waitForTheWrite = (dataBefore: number): Promise<Report | undefined> => {
    const data = () => queryClient.getQueryData<Report>(queryKey);
    // BOTH HALVES, and the data half is not defensive. A query dropped from the
    // cache reports no state at all, so the count reads 0 and any non-zero
    // `dataBefore` compares unequal: an eviction would otherwise look exactly
    // like an arrival and resolve with nothing, which the caller reads as the
    // other person's version of an empty section.
    const arrived = (): boolean =>
      (queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0) !==
        dataBefore && data() !== undefined;
    // Hoisted above the promise so the already-arrived case creates no timer
    // and no subscription at all, rather than making both and tearing them
    // down on the next line.
    if (arrived()) return Promise.resolve(data());

    return new Promise<Report | undefined>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      let deadlinePassed = false;
      const stop = () => {
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe?.();
      };
      /**
       * Every wake-up, from the deadline and from the cache alike.
       *
       * `unsubscribe` is read here and assigned below, and what makes that safe
       * is a LIBRARY guarantee rather than the ordering: query-core's
       * `Subscribable.subscribe` adds the listener and returns, never calling
       * it, verified in the installed 5.100.9. If that ever changed, this would
       * run with `unsubscribe` unset, the optional call would silently do
       * nothing, and the listener would leak for the life of the page behind an
       * already-settled promise. A leak, not a crash, and therefore invisible,
       * which is why the guarantee is written down.
       */
      const decide = () => {
        if (arrived()) {
          stop();
          resolve(data());
          return;
        }
        if (!deadlinePassed) return;
        // ASKED, NOT ASSUMED, and only "fetching" buys more time. A live
        // request's answer is what decides, so waiting for it is not a guess.
        // "paused" is NOT waited out: a parked fetch means the phone has no
        // signal, and that is a failure to report now rather than one to sit
        // on, with the cancel that stops it resuming later and writing the
        // other person's report under the message.
        if (queryClient.getQueryState(queryKey)?.fetchStatus === "fetching") {
          return;
        }
        stop();
        // READ HERE, not at the top of the reload. Up to a deadline has passed
        // since the outer check, and the whole point of naming the cause is
        // that it is true when the PM reads it. This is also what restores the
        // cancel on the parked path: the guard on it is not decoration once
        // this function can give up on a fetch it did not start.
        //
        // Rejects through `abandon` so the caller's catch sees the same
        // ReloadFailure it sees on every other give-up, rather than a second
        // shape to handle. `abandon` returns `Promise<never>`, which is what
        // guarantees this settles the outer promise at all: widen that return
        // type and add an early return, and this waits for ever.
        abandon(!onlineManager.isOnline()).catch(reject);
      };
      timer = setTimeout(() => {
        deadlinePassed = true;
        decide();
      }, SEED_GRACE_MS);
      unsubscribe = queryClient.getQueryCache().subscribe(decide);
      // KEPT AS INSURANCE, not because the race is live. There is no await
      // between the count read that sent us here and the subscribe above, so
      // the cache cannot advance in that window today and this line cannot
      // fire. It is one call, and it is what an `await` added anywhere on that
      // path would need.
      if (arrived()) decide();
    });
  };

  const state = queryClient.getQueryState(queryKey);
  const dataBefore = state?.dataUpdateCount ?? 0;
  const errorsBefore = state?.errorUpdateCount ?? 0;

  // cancelRefetch: false, because all four editors share one revision, so a
  // single foreign edit refuses every open editor's save at once and a PM can
  // reasonably tap reload on two of them.
  //
  // Measured rather than reasoned about, and the measurement matters because
  // the reasoning was worse than the truth. A review argued the default would
  // make both editors report a failure: the second tap cancels the first
  // fetch, a cancelled refetch RESOLVES rather than rejects, so the first
  // caller sees its update count unmoved and calls abandon(), which cancels
  // the second fetch on the way out. Driven with a held-open GET, that does
  // NOT happen: the second tap JOINS the first fetch rather than starting one,
  // so there is only ever one request for two taps and both panels get the
  // same answer. What actually differs is the request count, two against one,
  // on a metered jobsite connection that has just failed a save. That is the
  // whole reason this flag is here, and it is worth one line.
  return queryClient
    .refetchQueries({ queryKey }, { cancelRefetch: false })
    .then(() => {
      const after = queryClient.getQueryState(queryKey);
      const report = queryClient.getQueryData<Report>(queryKey);
      // THE DATA HALF BELONGS HERE TOO, and this one is not new caution: it is
      // a hole this check has had since it was written, and the comment below
      // saying no report behind a moved count "is not a state this can reach"
      // was wrong. Deleting a report calls `removeQueries` on this key, from
      // this page, on purpose. A removed query reports no state at all, so the
      // count reads 0, any non-zero baseline compares unequal, and the count
      // alone calls that an arrival and hands back nothing; the caller then has
      // no section key to compare, takes "changed" as the safe direction, and
      // shows the project manager their own text under somebody else's name
      // over an empty section.
      if (
        (after?.dataUpdateCount ?? 0) !== dataBefore &&
        report !== undefined
      ) {
        return report;
      }
      if (!onlineManager.isOnline()) return abandon(true);
      if ((after?.errorUpdateCount ?? 0) !== errorsBefore) {
        return abandon(false);
      }
      return waitForTheWrite(dataBefore);
    });
}

/**
 * A refetch plus the verdict only an EDITOR needs: did the other person's change
 * land in this section, and re-anchor the frozen pair now that the PM has seen
 * the answer.
 *
 * Separate from `refetchReport` because the add-finding form needs the fetch and
 * none of this: a finding that does not exist yet has no section to compare and
 * no token to re-anchor.
 */
function reloadReport(
  queryClient: ReturnType<typeof useQueryClient>,
  reportId: number,
  baseline: SectionBaseline,
  sectionKey: (report: Report) => string,
): Promise<ReloadResult> {
  const baselineKey = baseline.ref.current.key;
  // Which editing session asked for this. Read BEFORE the request starts, and
  // compared at the end: see `SectionBaseline.generation` for the sequence that
  // makes it necessary.
  const askedIn = baseline.generation.current;

  return refetchReport(queryClient, reportId).then((arrived) => {
    // "changed" is the direction to be wrong in: it opens the panel over the
    // stored value, which is what happened before this comparison existed.
    //
    // This used to say a resolved reload with no report "is not a state this
    // can reach", and that was wrong, which is worth keeping because the wrong
    // version read exactly as reassuring as the right one. Removing the query
    // reaches it: deleting a report calls `removeQueries` on this key from this
    // page, the count then compares unequal against nothing, and the fallback
    // below turned that into somebody else's version of an empty section.
    // `refetchReport` refuses it now, in both of its arrival checks, so this
    // fallback is unreachable rather than merely unlikely; it is kept because
    // the type still admits it and "changed" is still the safe direction.
    const arrivedKey = arrived ? sectionKey(arrived) : "";
    // RE-ANCHOR, and this is what keeps the panel's promise true rather than
    // merely reassuring.
    //
    // Once the token is frozen at open, a reload that is not followed by a
    // re-anchor leaves the PM in a loop with no exit: "Tap Save again and
    // your changes will go in" is followed by another refusal on the same
    // stale token, for ever. The sentence is already shipped, so it has to be
    // made true here rather than softened there.
    //
    // BOTH branches re-anchor, including the one where their edit DID land in
    // this section. That is not a concession, it is the point: the PM has now
    // SEEN the other version, so their next save is an informed overwrite,
    // which is exactly the choice the panel exists to offer. Leaving the
    // token stale there would show them the choice and then refuse to honour
    // it.
    //
    // Both halves are written from the SAME arrived report. Writing one
    // without the other is how the pair drifts, which is the defect one level
    // up: a verdict computed at one moment applied to a token from another.
    //
    // The pair is built by `reanchorTo` rather than spelled out here, and
    // that is not tidiness. Written inline, the KEY half was unfalsifiable:
    // a version that moved the revision and left the key stale passed the
    // whole suite, measured by mutation. As a pure function beside the
    // section keys it is one return value that one assertion can pin.
    //
    // Only on an explicit reload the PM asked for and saw the result of.
    // Never on a background refetch: that would be the tap-time baseline this
    // whole design rejects, arriving through a side door.
    if (arrived && baseline.generation.current === askedIn) {
      baseline.ref.current = reanchorTo(arrived, sectionKey);
    }
    return {
      sectionChanged: !arrived || baselineKey !== arrivedKey,
      anchorUnknown: baselineKey === UNKNOWN_ANCHOR.key,
      arrivedKey,
    };
  });
}

/**
 * Freeze what this section stored AND what revision the report was on, at the
 * moment its editor OPENS.
 *
 * Both halves, as one value. The key decides whether the conflict panel opens;
 * the revision decides whether the server refuses the write at all, and it is
 * the half this pair exists for. An earlier version froze only the key and left
 * the revision live, so a save could be ACCEPTED while carrying somebody else's
 * revision, and their edit died with no refusal and no notice.
 *
 * This is the whole correctness of the comparison, and reading it from the
 * cache at the moment of the tap instead is wrong in a way that costs somebody
 * their work. The cache moves between the refused save and the tap for at least
 * five ordinary reasons, none of them exotic: no `staleTime` and no
 * `refetchOnWindowFocus: false` are configured, so a PM who takes a photo or
 * answers a call gets a focus refetch; `refetchOnReconnect` does the same when
 * signal comes back, which is the jobsite case; deleting a finding invalidates
 * the report; every successful save writes the whole server report into the
 * cache; and a remount refetches.
 *
 * When any of those lands first, a tap-time baseline equals what the reload
 * brings back, the panel says this section did not change, and the PM saves
 * again. The revision has moved too, so the retry carries the NEW
 * `expected_revision`, the server accepts it, and the other person's edit to
 * THIS section is destroyed with no conflict and no notice. That is worse than
 * the bug this file is fixing: without the comparison the PM at least sees
 * their colleague's text and chooses.
 *
 * Captured SYNCHRONOUSLY by each editor's open handler rather than in an effect
 * watching `editing`. An effect runs after the commit, so a query update that
 * lands in that gap becomes the baseline instead of the value the PM is looking
 * at, which is a smaller version of the same defect. Capturing at the click is
 * also the only spelling that cannot be "simplified" into re-anchoring off a
 * dependency array.
 *
 * The pair IS re-anchored, on exactly one path: `reloadReport` rewrites it when
 * the PM taps reload and is shown what came back. That is a decision the PM
 * made and saw the result of, which is what separates it from a background
 * refetch. Nothing else may write it. `generation` below is what stops a reload
 * the PM abandoned from landing on a later editing session.
 */
/**
 * @param key       what this section stores RIGHT NOW, already computed. Every
 *                  call site memoises it because it is read twice per render.
 * @param revision  the report's revision right now.
 * @param reportId  which report this editor belongs to. Compared against the
 *                  id on an announced write, so it must be the EDITOR's, never
 *                  the event's.
 * @param sectionKey how to read this section out of a report. The FUNCTION as
 *                  well as the string above, because a write is judged against
 *                  the report the server just returned, which this render has
 *                  never seen.
 * @param editing   whether this editor is OPEN. See `useOwnWriteListener`.
 *
 * ONE OBJECT rather than five positional parameters. `revision` and `reportId`
 * are adjacent bare numbers, and transposing them compiles clean and produces
 * an editor that silently never advances or advances against the wrong report.
 */
function useSectionBaseline({
  key,
  revision,
  reportId,
  sectionKey,
  editing,
}: {
  key: string;
  revision: number;
  reportId: number;
  sectionKey: (report: Report) => string;
  editing: boolean;
}): SectionBaseline {
  const baseline = useRef<OpenedAt>({ key, revision });
  const generation = useRef(0);
  /**
   * WHICH REPORT the frozen pair above belongs to, frozen with it.
   *
   * Not `reportId` from the current render, and the difference is the whole
   * point. Everything an editor holds across a report change survives it:
   * `baseline` is a ref, `editing` and `draft` are state, and this page renders
   * `/reports/:id` through ONE route instance, so moving between two reports
   * that are both cached re-renders rather than remounts. An editor left open
   * would then judge the new report's writes against the old report's frozen
   * key and revision, and section keys collide across reports trivially: two
   * reports with no action items both key as "[]". Once the old frozen revision
   * matched the new report's live one, the pair would advance and track the new
   * report forward, and the next save would write the old report's draft into
   * it with a revision the server accepts.
   *
   * Not reachable from today's screens, which route every report-to-report move
   * through the dashboard and so do unmount. Pinned anyway, because the same
   * page already carries its report id alongside its pinned-finding state for
   * this exact reason. Raised by the security review.
   */
  const frozenReportId = useRef(reportId);

  // THE PAGE'S OWN WRITES, and nothing else.
  //
  // This is the one path other than an explicit reload that may move the frozen
  // pair, and the rule it applies is deliberately not "the report moved". A
  // background refetch never reaches here, because nothing but `commitOwnWrite`
  // publishes. The population that calls it is pinned in `own-write-sites`,
  // which is where a count can be kept honest; repeating one here is how the
  // two disagree. What DOES reach here is still refused unless
  // `advanceOnOwnWrite` can prove the gap between the frozen report and the
  // arriving one is exactly this one write; see the guards on that function for
  // why each refusal exists.
  useOwnWriteListener((event) => {
    const advanced = advanceOnOwnWrite(baseline.current, event, {
      reportId: frozenReportId.current,
      sectionKey,
    });
    if (advanced) baseline.current = advanced;
  }, editing);

  return {
    /** What this section stored, and the report's revision, at editor open. */
    ref: baseline,
    generation,
    /** This section and this report AS THEY ARE NOW. */
    live: { key, revision },
    /**
     * Call from the open handler, before the editor renders.
     *
     * Takes the pair rather than reading `live` itself, and that is the change
     * card 86bbfv5a8 made. Reading it here was correct only while every editor
     * opened on stored text; a draft restored from session storage was typed
     * against an OLDER report, and freezing now against then is precisely the
     * combination the server cannot refuse. The open handler is the only place
     * that knows which of the two it has, so it is the only place that can say.
     */
    capture: (openedAt: OpenedAt) => {
      generation.current += 1;
      baseline.current = openedAt;
      // Both halves of "what this editor froze" move together, for the same
      // reason the key and the revision do.
      frozenReportId.current = reportId;
    },
  };
}

/**
 * A frozen `OpenedAt` plus the operations allowed on it.
 *
 * Named rather than inlined because `reloadReport` now WRITES through it, so
 * the mutable ref crosses a module boundary and a structural type at the call
 * site would let a caller hand over a ref holding something else.
 */
interface SectionBaseline {
  ref: React.RefObject<OpenedAt>;
  /**
   * Which editing session the frozen pair belongs to, bumped by `capture()`.
   *
   * This exists because the re-anchor outlives the panel that asked for it.
   * Cancel is live during a reload (it is switched off only while a SAVE is in
   * flight), the ref lives on the editor rather than on the actions row that
   * unmounts, and the refetch promise holds this object. So: tap reload on a
   * jobsite connection, discard, reopen, and the earlier request lands and
   * overwrites the pair the reopen had just frozen. Whatever the cache holds by
   * then becomes the baseline for a session that never saw it, which is a
   * background re-anchor reached through a side door, and it puts back exactly
   * the silent overwrite this card removed. Found by the cross-model review.
   */
  generation: React.RefObject<number>;
  /** This section and this report as they are now, for an editor opening clean. */
  live: OpenedAt;
  capture: (openedAt: OpenedAt) => void;
}

export function SummaryEditor({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(report.summary);
  const fieldId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);
  const { mutate, isPending, isError, isSuccess, error, reset, reload } =
    useReportEdit(report.id, () => {
      // A save that LANDED means the stash is holding text the server now has.
      // Left behind it shows an unsaved-work badge for the life of the tab and
      // reopening restores the pre-save draft over the stored value. Not in the
      // effect's clear: this must not fire when the save FAILED, which is the
      // whole reason the stash exists.
      stash.forget();
      setEditing(false);
    });

  const open = () => {
    // Both halves come out of the same call, so restored text can never be
    // paired with the current revision. See useDraftStash.restore.
    const restored = stash.restore(report.summary, baseline.live);
    setDraft(restored.draft);
    baseline.capture(restored.openedAt);
    reset();
    setEditing(true);
  };

  // Memoised, and read twice per render: once by the baseline hook, which keeps
  // it in a ref, and once as `currentKey` on the actions row. `FindingEditor`
  // already did this and its comment carries the measurement; the three section
  // editors were left out of that fix, so a full-length summary was stringified
  // twice on every render of a page that re-renders on every background
  // refetch. Found by the performance review.
  const currentKey = useMemo(() => summaryKey(report), [report]);
  const baseline = useSectionBaseline({
    key: currentKey,
    revision: report.revision,
    reportId: report.id,
    sectionKey: summaryKey,
    editing,
  });
  const save = summarySaveState(report, draft, baseline.ref.current);
  const dirty = summaryIsDirty(report, draft);
  const stash = useDraftStash(
    report.id,
    "summary",
    editing,
    dirty,
    draft,
    baseline.ref.current,
  );
  useUnsavedChangesWarning(editing && dirty);

  if (!editing) {
    return (
      <div className="space-y-3">
        {/* break-words as well as pre-wrap: the text is model-generated from a
            spoken walkthrough and can contain a long unbroken token (a part
            number, a URL) that pre-wrap alone will push past a 390px screen. */}
        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
          {report.summary}
        </p>
        <EditButton
          onClick={open}
          label="the executive summary"
          buttonRef={editButtonRef}
          saved={isSuccess}
          stashed={stash.stashed}
        />
      </div>
    );
  }

  return (
    <div>
      <Label htmlFor={fieldId} className="sr-only">
        Executive summary
      </Label>
      <Textarea
        id={fieldId}
        ref={firstFieldRef as React.Ref<HTMLTextAreaElement>}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={8}
        disabled={isPending}
        className="rounded-none text-base"
      />
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        isDirty={dirty}
        onCancel={() => {
          stash.forget();
          setEditing(false);
        }}
        onReload={() => reload(baseline, summaryKey)}
        currentKey={currentKey}
        theirVersion={
          <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
            {report.summary}
          </p>
        }
        error={error}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({ reportId: report.id, data: save.patch });
        }}
        label="summary"
      />
    </div>
  );
}

export function ActionItemsEditor({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>(report.action_items_for_gc);
  // Hand-built global ids ("action-item-0") were correct only while exactly one
  // of these is on the page; a second instance would break every label
  // association. Every other editor here already derives from useId.
  const itemsId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);
  const { mutate, isPending, isError, isSuccess, error, reset, reload } =
    useReportEdit(report.id, () => {
      // A save that LANDED means the stash is holding text the server now has.
      // Left behind it shows an unsaved-work badge for the life of the tab and
      // reopening restores the pre-save draft over the stored value. Not in the
      // effect's clear: this must not fire when the save FAILED, which is the
      // whole reason the stash exists.
      stash.forget();
      setEditing(false);
    });

  const open = () => {
    // A report the model gave no action items opened an editor with no fields
    // at all: nothing to type in until the PM found "Add action item", and
    // firstFieldRef attached to nothing so focus fell to <body> — the exact
    // failure useSectionFocus exists to prevent, on precisely the report that
    // most needs items added. Seed one blank row instead. It is dropped on save
    // if left empty, and an all-blank draft is not dirty, so this costs nothing
    // when the PM changes their mind. Found by the frontend review.
    const restored = stash.restore(
      report.action_items_for_gc.length > 0 ? report.action_items_for_gc : [""],
      baseline.live,
    );
    setDraft(restored.draft);
    baseline.capture(restored.openedAt);
    reset();
    setEditing(true);
  };

  // Memoised, and read twice per render: once by the baseline hook, which keeps
  // it in a ref, and once as `currentKey` on the actions row. `FindingEditor`
  // already did this and its comment carries the measurement; the three section
  // editors were left out of that fix, so a full-length summary was stringified
  // twice on every render of a page that re-renders on every background
  // refetch. Found by the performance review.
  const currentKey = useMemo(() => actionItemsKey(report), [report]);
  const baseline = useSectionBaseline({
    key: currentKey,
    revision: report.revision,
    reportId: report.id,
    sectionKey: actionItemsKey,
    editing,
  });
  const save = actionItemsSaveState(report, draft, baseline.ref.current);
  const dirty = actionItemsAreDirty(report, draft);
  const stash = useDraftStash(
    report.id,
    "action-items",
    editing,
    dirty,
    draft,
    baseline.ref.current,
  );
  useUnsavedChangesWarning(editing && dirty);

  if (!editing) {
    return (
      <div className="space-y-4">
        {report.action_items_for_gc.length === 0 ? (
          <p className="text-sm text-muted-foreground font-mono uppercase">
            No action items recorded.
          </p>
        ) : (
          <ul className="space-y-3">
            {report.action_items_for_gc.map((item, idx) => (
              <li key={idx} className="flex gap-3 text-sm">
                <div
                  className="mt-0.5 w-4 h-4 border-2 border-primary flex-shrink-0"
                  aria-hidden="true"
                />
                <span className="font-medium min-w-0 break-words">{item}</span>
              </li>
            ))}
          </ul>
        )}
        <EditButton
          onClick={open}
          label="the action items"
          buttonRef={editButtonRef}
          saved={isSuccess}
          stashed={stash.stashed}
        />
      </div>
    );
  }

  const listId = itemsId;
  const updateAt = (idx: number, value: string) =>
    setDraft((items) => items.map((item, i) => (i === idx ? value : item)));

  return (
    <div>
      <ul className="space-y-2">
        {draft.map((item, idx) => (
          // Index as key, and it is correct here rather than lazy: these are
          // bare strings with no identity of their own, and the list is
          // reordered only by removal, which React reconciles fine because the
          // inputs below are controlled by the same state.
          <li key={idx} className="flex items-start gap-2">
            <Label htmlFor={`${listId}-item-${idx}`} className="sr-only">
              Action item {idx + 1}
            </Label>
            <Input
              id={`${listId}-item-${idx}`}
              ref={
                idx === 0
                  ? (firstFieldRef as React.Ref<HTMLInputElement>)
                  : undefined
              }
              value={item}
              onChange={(e) => updateAt(idx, e.target.value)}
              disabled={isPending}
              // Jobsite prose, not a form field a browser has ever seen before.
              // Without this, Chrome offers the PM their own postal address.
              autoComplete="off"
              className="rounded-none text-base min-h-11"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isPending}
              onClick={() =>
                setDraft((items) => items.filter((_, i) => i !== idx))
              }
              // aria-label rather than an sr-only child, for the same reason
              // EditButton uses one: the name is built by concatenation and the
              // spacing between nodes is not something to rely on.
              aria-label={`Remove action item ${idx + 1}`}
              className="rounded-none min-h-11 min-w-11 shrink-0 touch-manipulation"
            >
              {/* No size here. The `icon` button scales its own glyph to 20px
                  and wins on specificity, so a `w-4 h-4` written at the call
                  site paints at 20 while the source claims 16. */}
              <Trash2 aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
      <Button
        type="button"
        variant="outline"
        disabled={isPending}
        onClick={() => setDraft((items) => [...items, ""])}
        className="mt-3 rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation"
      >
        <Plus className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
        Add action item
      </Button>
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        isDirty={dirty}
        onCancel={() => {
          stash.forget();
          setEditing(false);
        }}
        onReload={() => reload(baseline, actionItemsKey)}
        currentKey={currentKey}
        theirVersion={
          report.action_items_for_gc.length === 0 ? (
            <p className="text-sm italic">No action items.</p>
          ) : (
            <ul className="text-sm list-disc pl-5 space-y-1">
              {report.action_items_for_gc.map((item, idx) => (
                <li key={idx} className="break-words">
                  {item}
                </li>
              ))}
            </ul>
          )
        }
        error={error}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({ reportId: report.id, data: save.patch });
        }}
        label="action items"
      />
    </div>
  );
}

export function ReportDetailsEditor({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ReportDetailsDraft>({
    overallStatus: report.overall_status,
    walkthroughDate: report.walkthrough_date ?? "",
  });
  const dateId = useId();
  const statusId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);
  const { mutate, isPending, isError, isSuccess, error, reset, reload } =
    useReportEdit(report.id, () => {
      // A save that LANDED means the stash is holding text the server now has.
      // Left behind it shows an unsaved-work badge for the life of the tab and
      // reopening restores the pre-save draft over the stored value. Not in the
      // effect's clear: this must not fire when the save FAILED, which is the
      // whole reason the stash exists.
      stash.forget();
      setEditing(false);
    });

  const open = () => {
    const restored = stash.restore(
      {
        overallStatus: report.overall_status,
        walkthroughDate: report.walkthrough_date ?? "",
      },
      baseline.live,
    );
    setDraft(restored.draft);
    baseline.capture(restored.openedAt);
    reset();
    setEditing(true);
  };

  // Memoised, and read twice per render: once by the baseline hook, which keeps
  // it in a ref, and once as `currentKey` on the actions row. `FindingEditor`
  // already did this and its comment carries the measurement; the three section
  // editors were left out of that fix, so a full-length summary was stringified
  // twice on every render of a page that re-renders on every background
  // refetch. Found by the performance review.
  const currentKey = useMemo(() => reportDetailsKey(report), [report]);
  const baseline = useSectionBaseline({
    key: currentKey,
    revision: report.revision,
    reportId: report.id,
    sectionKey: reportDetailsKey,
    editing,
  });
  const save = reportDetailsSaveState(report, draft, baseline.ref.current);
  const dirty = reportDetailsIsDirty(report, draft);
  const stash = useDraftStash(
    report.id,
    "details",
    editing,
    dirty,
    draft,
    baseline.ref.current,
  );
  useUnsavedChangesWarning(editing && dirty);

  if (!editing) {
    return (
      <EditButton
        onClick={open}
        label="the overall status and date"
        buttonRef={editButtonRef}
        saved={isSuccess}
        stashed={stash.stashed}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={statusId} className="text-xs uppercase">
          Overall status
        </Label>
        <Select
          value={draft.overallStatus}
          disabled={isPending}
          onValueChange={(value) =>
            setDraft((d) => ({ ...d, overallStatus: value as FindingStatus }))
          }
        >
          <SelectTrigger
            id={statusId}
            ref={firstFieldRef as React.Ref<HTMLButtonElement>}
            className="rounded-none min-h-11 touch-manipulation"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((status) => (
              <SelectItem key={status} value={status}>
                {status}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={dateId} className="text-xs uppercase">
          Walkthrough date
        </Label>
        <Input
          id={dateId}
          value={draft.walkthroughDate}
          onChange={(e) =>
            setDraft((d) => ({ ...d, walkthroughDate: e.target.value }))
          }
          disabled={isPending}
          autoComplete="off"
          // Shows the shape rather than restating the empty state. "Not
          // recorded" told the PM what they could already see.
          placeholder="e.g. January 15, 2026"
          className="rounded-none text-base min-h-11"
        />
        {/* Free text, not a date picker, and that is on purpose: the model
            transcribes whatever the PM said out loud, which is not always a
            date a picker can express. */}
        <p className="text-xs text-muted-foreground">
          As spoken in the walkthrough. Leave empty if none was given.
        </p>
      </div>
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        isDirty={dirty}
        onCancel={() => {
          stash.forget();
          setEditing(false);
        }}
        onReload={() => reload(baseline, reportDetailsKey)}
        currentKey={currentKey}
        theirVersion={
          <dl className="text-sm space-y-1">
            <div>
              <dt className="inline font-mono text-xs uppercase">Status: </dt>
              <dd className="inline">{report.overall_status}</dd>
            </div>
            <div>
              <dt className="inline font-mono text-xs uppercase">Date: </dt>
              <dd className="inline">
                {report.walkthrough_date ?? "not recorded"}
              </dd>
            </div>
          </dl>
        }
        error={error}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({ reportId: report.id, data: save.patch });
        }}
        label="details"
      />
    </div>
  );
}

/**
 * Remove one finding, in two taps. Card 86bb8wx7f.
 *
 * A two-step button rather than a modal, following the precedent `cancel()` set
 * further up this file for discarding a dirty draft: a dialog on a phone is
 * heavier, easier to dismiss by reflex, and untestable in jsdom. `alert-dialog`
 * is vendored in this repo and has no call sites, and introducing one here
 * would leave two confirmation patterns for a PM to learn.
 *
 * The primed state clears BEFORE the mutation, never in onSuccess. That
 * ordering is the whole point: a delete that fails must fall back to needing
 * two taps again, because a primed button surviving a failure turns the retry
 * tap into a delete the PM never confirmed. Measured on card 86bb0vkb3, where
 * confirmation state left standing through a failed write compounded on retry.
 *
 * It also clears whenever the finding object is replaced, which is every
 * successful save of any other section on the page. A confirmation reading
 * "Delete FOOTING REBAR?" about a title somebody has since corrected is asking
 * the PM to confirm something that is no longer on screen.
 */
function DeleteFindingButton({
  report,
  finding,
  onDeleted,
}: {
  report: Report;
  finding: Finding;
  onDeleted?: (finding: Finding) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const commitOwnWrite = useCommitOwnWrite();
  const messageId = useId();

  const { mutate, isPending, isError, error, reset } = useDeleteFinding({
    mutation: {
      // `Report | void`, not `Report`, and the type comes straight from the
      // contract: deleteFinding declares a 204 for the case where the delete
      // committed but the report could not be read back, so orval widens the
      // success type. The compiler now forces the branch below to exist.
      onSuccess: async (updated: Report | void, variables) => {
        // Announce through the parent, not from here: this component is about
        // to unmount with the card it lives in, so anything it rendered as
        // feedback would disappear in the same commit. A sighted PM sees the
        // card go; without this a screen reader user gets nothing at all.
        onDeleted?.(finding);
        // The success can arrive with no body: the server commits the delete
        // before it reads the report back, so a read that fails afterwards
        // answers 204 rather than lying about a destructive write, and there is
        // nothing to put in the cache. `commitOwnWrite` refetches in that case
        // instead of writing null, which would blank the page, and publishes an
        // event whose body is null, which no editor will advance on because the
        // section cannot be checked without one.
        await commitOwnWrite(
          variables.reportId,
          variables.data.expected_revision,
          bodyOrNull(updated),
        );
        // The report now has one finding fewer, so the counts on the list and
        // the dashboard are stale. Neither is on screen, which is exactly why
        // this is easy to forget.
        queryClient.invalidateQueries({ queryKey: getListReportsQueryKey() });
        queryClient.invalidateQueries({
          queryKey: getGetReportStatsQueryKey(),
        });
      },
    },
  });

  // Drop a primed confirmation when THIS finding changes underneath it.
  //
  // The dependency is the finding OBJECT, and React Query's structural sharing
  // is what makes that the right signal rather than a blunt one. Every save on
  // this page replaces the whole report in the cache, but structural sharing
  // deep-compares the new data and reuses the old object for any row that did
  // not change. So editing a different finding's description leaves this one
  // identical and this effect correctly does nothing, while a save that moves
  // this finding to another readiness group, or renumbers it, produces a new
  // object and clears the confirmation.
  //
  // That distinction is the whole point. The confirmation names the finding by
  // position and title ("Delete finding #2, Trim part-fitted?"), and since card
  // 86bb8wwwz the most ordinary edit there is, marking something Complete,
  // reorders the report and renumbers most of it. A confirmation left standing
  // through that would name a number now pointing at a different finding.
  //
  // Verified by instrumenting the effect rather than by reading the docs: a
  // title edit on a neighbour fired it for that neighbour alone.
  useEffect(() => {
    setConfirming(false);
    reset();
  }, [finding, reset]);

  // Catch focus on the confirm button. Priming replaces the button that was
  // tapped, and without this focus falls back to <body> and strands a keyboard
  // or screen reader user at the top of the document. Same failure
  // useSectionFocus exists to prevent when an editor opens.
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  // Catch focus AGAIN when the request starts, and this one is easy to miss.
  //
  // Confirming is cleared before the write, so the confirm button that the tap
  // landed on unmounts in the same commit that starts the request. Focus would
  // otherwise fall to <body> exactly as it would on priming, and the fix has to
  // be here rather than in the effect above because `confirming` is already
  // false by then. Raised by cross-model review, which also pointed out the
  // consequence that made it visible: an earlier version rendered its pending
  // state inside the confirming branch, where it could never be reached.
  useEffect(() => {
    if (isPending) deleteRef.current?.focus();
  }, [isPending]);

  // And a THIRD catch, for the way back. Cancel, and the effect above that
  // clears a primed confirmation when the finding is renumbered, both take
  // `confirming` from true to false without a request starting. React swaps the
  // confirming branch for the unprimed one, the focused Cancel button is
  // destroyed, and neither of the two effects above fires: one is gated on
  // `confirming` being true, the other on `isPending`. Focus lands on <body>.
  //
  // Tracked through a ref rather than by watching `confirming` alone, because
  // the effect has to tell "went from primed back to unprimed" apart from the
  // first render, where confirming is also false and focus belongs wherever the
  // PM left it. Found by the design specialist; the same pattern already exists
  // in this file for showTheirs.
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming && !isPending) {
      deleteRef.current?.focus();
    }
    wasConfirming.current = confirming;
  }, [confirming, isPending]);

  // The failure notice belongs to the ACTION, not to the confirmation step, so
  // it is rendered outside the branch below. Putting it inside the confirming
  // branch is the obvious shape and it is wrong: `confirming` is cleared before
  // the request goes out, so by the time a failure arrives that branch is gone
  // and the PM is told nothing at all. Caught by the test that asserts a failed
  // delete costs two taps again, which is the same test that proves the
  // clear-before-write ordering.
  const failure = isError ? (
    <p role="alert" className="text-sm font-medium text-destructive">
      {isConflict(error)
        ? "Somebody else edited this report while you had it open, so nothing was deleted. Reload the report and try again."
        : isNotFound(error)
          ? // 404 has two real causes and one sentence covers both honestly:
            // the finding is already gone (a second tap, or somebody else
            // removed it), or this bundle is newer than the API it is talking
            // to and the route does not exist there yet. In both cases the
            // report on screen is not what the server has. Without this branch
            // a 404 fell through to "check your connection", which tells a PM
            // on a perfectly good connection to go and fix their signal.
            "That finding is already gone. Reload the report to see the current version."
          : "That did not save. Nothing was deleted. Check your connection and try again."}
    </p>
  ) : null;

  if (!confirming) {
    // This branch renders during the request too, not only before it, because
    // the primed state is cleared before the write. So the in-flight state
    // lives HERE. It has to say what it is doing: the repo rule is that a
    // disabled control always states why it is disabled, and a Delete that
    // greys out with no explanation reads as broken on a jobsite connection.
    return (
      <div className="space-y-2">
        {failure}
        <Button
          type="button"
          ref={deleteRef}
          variant="ghost"
          onClick={() => {
            // The guard, because this button is aria-disabled rather than
            // disabled and therefore still clickable. Without it a second tap
            // during the request would re-prime a confirmation for a finding
            // that is already being removed.
            if (isPending) return;
            reset();
            setConfirming(true);
          }}
          // aria-disabled, NOT disabled, and this is the load-bearing part of
          // the fix rather than a stylistic preference. A `disabled` button
          // cannot take focus at all, so the effect above would call focus() on
          // it and silently do nothing, leaving focus on <body>: the exact bug
          // the effect exists to prevent, reintroduced by the attribute meant
          // to express "busy". aria-disabled keeps it focusable and still
          // announces the state.
          aria-disabled={isPending}
          // No opacity on the busy state, deliberately. `opacity-50` on this
          // red measured about 1.98:1 against the card, which is invisible on a
          // sunlit jobsite phone, and it dims the one state whose entire job is
          // to explain why the control stopped responding. The spinner and the
          // word carry the signal instead; the background tint carries the dim.
          //
          // The shared token, not a one-off red. An earlier version of this
          // control hard-coded red-700 because `--destructive` was 3.79:1
          // against the card and failed AA; the token itself has since been
          // darkened for the light theme, so the reason to diverge is gone and
          // two ways to say "destructive" in one file is drift. The gate
          // measures the ratio in a real browser rather than trusting either.
          className={`rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation text-destructive hover:text-destructive hover:bg-destructive/10 ${
            isPending ? "bg-destructive/10 pointer-events-none" : ""
          }`}
          // The finding is named here and not only in the confirmation, because
          // this is the label a screen reader reads when tabbing the list.
          // "Delete" eleven times over says nothing about which one is going.
          aria-label={
            isPending
              ? `Deleting finding ${finding.display_order}, ${finding.title}`
              : `Delete finding ${finding.display_order}, ${finding.title}`
          }
        >
          {isPending ? (
            <Loader2
              className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <Trash2 className="w-4 h-4 mr-2" />
          )}
          {isPending ? "Deleting" : "Delete"}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {/* role=alert, not a passive region. A destructive confirmation appearing
        is the one thing on this card worth interrupting for, and the tap that
        produced it moved focus in here. */}
      {/* No role="alert" here, and that is a correction rather than an
        omission. Focus is moved into the confirm button in the same commit,
        and that button's aria-describedby already points at this paragraph, so
        an assertive region would either speak the sentence twice or be
        cancelled by the focus move. aria-describedby is the channel that
        actually fires. role="alert" stays on the failure notice above, where
        nothing takes focus. */}
      <p
        id={messageId}
        className="text-sm font-medium border-2 border-destructive bg-destructive/10 p-3"
      >
        Delete finding #{finding.display_order}, {finding.title}? This cannot be
        undone.
      </p>
      {failure}
      {/* flex-wrap, matching the pattern EditorActions already uses further up
        this file. At 390px the card leaves roughly 314px of content box, Edit
        takes about 82px of it, and CANCEL plus DELETE FINDING at text-xs bold
        uppercase measure close enough to the remainder that a clip is real
        rather than theoretical. The Card is overflow-hidden, so a clip would
        be silent. Measured properly by the mobile gate, not by jsdom. */}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setConfirming(false);
            reset();
          }}
          // No `disabled={isPending}` here, and its removal is a deletion of
          // dead code rather than a behaviour change. This branch only renders
          // while `confirming` is true, and the confirm button clears
          // `confirming` BEFORE it calls mutate, so the whole step unmounts in
          // the same commit the request starts in. `isPending` is therefore
          // never true while this button is on screen. The button beside it
          // already says exactly this and carries no such line; this one was
          // the odd one out.
          className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
        >
          Cancel
        </Button>
        <Button
          type="button"
          ref={confirmRef}
          variant="destructive"
          aria-describedby={messageId}
          onClick={() => {
            // Cleared BEFORE the write, never in onSuccess. A failure has to
            // cost two taps again: a primed button that survives a failure
            // turns the retry tap into a delete nobody confirmed.
            setConfirming(false);
            mutate({
              reportId: report.id,
              findingId: finding.id,
              data: { expected_revision: report.revision },
            });
          }}
          className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
        >
          {/* No pending state on this button, deliberately, and no `disabled`
            either. Both would be dead code: the click clears `confirming`
            before it calls mutate, so this whole branch unmounts in the same
            commit the request starts in and `isPending` is never true while it
            is on screen. The in-flight state lives in the unprimed branch
            above, which is what is actually rendered during the write. An
            earlier version had the spinner here and it could not be reached;
            cross-model review found it. */}
          Delete finding
        </Button>
      </div>
    </div>
  );
}

export function FindingEditor({
  report,
  finding,
  children,
  onDeleted,
  onEditingChange,
  missingFromReport = false,
  onRequestHandover,
  handoverResult,
}: {
  report: Report;
  finding: Finding;
  /** The read-only rendering, shown whenever this finding is not being edited. */
  children: ReactNode;
  /**
   * Called after this finding is removed, so the page can announce it. This
   * component unmounts with the card, so it cannot announce for itself.
   */
  onDeleted?: (finding: Finding) => void;
  /**
   * Told whenever this editor opens or closes, so the page can keep the card on
   * screen for as long as somebody is typing in it.
   *
   * The page owns the list and the filter; this component owns `editing` and
   * the draft. Neither can see the other's half, and the bug this closes is
   * precisely that: a reload that moved this finding out of the active filter,
   * or removed it, unmounted the card and took the conflict banner and the
   * PM's paragraph with it.
   *
   * Called from the three handlers that set `editing`, AND from an unmount
   * cleanup. The cleanup is not belt and braces: the page's own error branch
   * replaces the entire findings list while the page stays mounted, and a
   * registration that outlives its editor renders a card with no editor in it
   * for a finding the filter excludes.
   */
  onEditingChange?: (open: boolean) => void;
  /**
   * This finding is no longer in the report, and `finding` is the last copy
   * anybody has of it.
   *
   * Derived by the PAGE, which is the only place that can see the report and
   * the pinned set together, and passed down rather than recomputed here. Two
   * derivations of one fact drift, and this one decides whether Save is allowed
   * to fire.
   */
  missingFromReport?: boolean;
  /**
   * Ask the page to hand this draft to the add-finding form.
   *
   * The page owns the channel because the two components are siblings and the
   * destination is rendered EARLIER in the tree. Passing the draft rather than
   * a reference: it is a plain object of five strings, and handing over a live
   * setter would give the destination a second writer of this editor's state.
   */
  onRequestHandover?: (findingId: number, draft: FindingDraft) => void;
  /**
   * What came back, for THIS finding only.
   *
   * `accepted` closes the editor. A refusal string renders in place of the
   * control. Null means nothing is outstanding. The page keys this by finding
   * id rather than broadcasting, because two findings can be orphaned at once
   * and a refusal published to the page would otherwise appear on both cards.
   */
  handoverResult?:
    | { seq: number; accepted: true }
    | { seq: number; accepted: false; reason: string }
    | null;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<FindingDraft>(() =>
    findingDraftFrom(finding),
  );
  const titleId = useId();
  const locationId = useId();
  const tradeId = useId();
  const descriptionId = useId();
  const statusId = useId();
  const refusalId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);

  const queryClient = useQueryClient();
  const commitOwnWrite = useCommitOwnWrite();
  const sectionKey = useMemo(() => findingKey(finding.id), [finding.id]);
  // Memoized because it is read twice per render (once by the baseline hook,
  // whose ref throws the value away after the first, and once as currentKey),
  // and each read is a linear scan of report.findings plus a stringify of five
  // fields, one capped at 5000 characters. The parent re-renders on every
  // background refetch and every save of any other section, on the low-end
  // phones this product runs on.
  const currentKey = useMemo(() => sectionKey(report), [sectionKey, report]);
  const baseline = useSectionBaseline({
    key: currentKey,
    revision: report.revision,
    reportId: report.id,
    sectionKey,
    editing,
  });
  const reload = () =>
    reloadReport(queryClient, report.id, baseline, sectionKey);
  /**
   * Set when a save MOVED this finding, so the confirmation can say so.
   *
   * Since card 86bb8wwwz a status edit reorders the report under the PM: the
   * card leaves its group, takes a new number, and the focus returning to the
   * Edit button scrolls a 390px screen to wherever it landed. Announcing only
   * "Saved" left both a screen reader user and a sighted one to work out what
   * had happened to the thing they were just looking at, and the Edit button's
   * own accessible name changes under the focus that just arrived on it.
   * Raised by the review red team.
   */
  const [moveNote, setMoveNote] = useState<string | null>(null);
  const { mutate, isPending, isError, isSuccess, error, reset } =
    usePatchFinding({
      mutation: {
        onSuccess: async (updated: Report, variables) => {
          // Read the move BEFORE writing the cache. `finding` is still the
          // pre-save prop here; after the seed re-renders the parent it is
          // the new one, and the comparison would always find them equal.
          const moved = updated.findings.find((f) => f.id === finding.id);
          setMoveNote(
            moved && moved.status !== finding.status
              ? `Saved. Moved to ${moved.status}, now #${moved.display_order}`
              : null,
          );
          await commitOwnWrite(
            variables.reportId,
            variables.data.expected_revision,
            updated,
          );
          // Same rule as the three section editors: a save that landed clears
          // the stash, a save that failed keeps it. This editor saves through a
          // different hook, which is why the call is here rather than shared.
          stash.forget();
          setEditing(false);
          onEditingChange?.(false);
        },
      },
    });

  /**
   * Register open, and deregister on the way out however that happens.
   *
   * The empty dependency list is deliberate and the ref beside it is why. A
   * cleanup that re-runs whenever the callback identity changes would
   * deregister and re-register on every parent render, and this parent
   * re-renders on every background refetch, which is the exact traffic this
   * feature has to survive.
   *
   * Written from an effect rather than during render. React can start a render
   * and throw it away, and a ref mutated in that discarded render keeps the
   * value it wrote, which this repository has already recorded once as a defect
   * class rather than a theory.
   */
  const editingChangeRef = useRef(onEditingChange);
  useEffect(() => {
    editingChangeRef.current = onEditingChange;
  });
  useEffect(() => () => editingChangeRef.current?.(false), []);

  // Keeps the draft honest when the finding changes underneath a closed
  // editor, which happens on every successful save of any other section: the
  // whole report is replaced in the cache, so this component gets a new
  // `finding` object. Without this, opening the editor afterwards would show
  // the values from whenever this component first mounted.
  useEffect(() => {
    if (!editing) setDraft(findingDraftFrom(finding));
  }, [finding, editing]);

  const save = findingSaveState(finding, draft, baseline.ref.current);
  const dirty = findingIsDirty(finding, draft);
  const stash = useDraftStash(
    report.id,
    `finding-${finding.id}`,
    editing,
    dirty,
    draft,
    baseline.ref.current,
  );
  useUnsavedChangesWarning(editing && dirty);

  /**
   * The row is gone, as ONE value, computed here and passed to both readers.
   *
   * `EditorActions` needs it as a suppression flag and the notice above the
   * first field needs it as a render condition, and deriving it twice is how
   * the two drift. The 404 half is load-bearing and easy to drop: the route
   * that is demonstrably reachable is `missingFromReport`, but the PATCH's own
   * 404 is defence in depth against a version skew between this bundle and the
   * API, and it has a test.
   */
  const missing = missingFromReport || isNotFound(error);
  const missingNoticeRef = useRef<HTMLDivElement | null>(null);
  const wasMissing = useRef(false);
  /**
   * Catch focus when the row disappears out from under it.
   *
   * MOVED HERE WITH THE NOTICE, from `EditorActions`, unchanged. Two
   * independent ways this state strands a keyboard or screen reader user, and
   * neither is hypothetical. The reload button is removed, and it is the
   * control the PM most likely just used, since this state normally arrives
   * from the reload they asked for. And the verdict watcher closes any open
   * panel the instant `currentKey` changes, which a delete does, so the panel
   * destroys its own focused element and hands focus to a reload button that
   * is no longer rendered.
   *
   * Moved ONLY when focus was actually lost, which is what keeps it from
   * yanking the caret out of a sentence the PM is still typing. Save and every
   * field are still mounted in this state, and Save is `aria-disabled` rather
   * than `disabled` precisely so it keeps focus, so an empty `activeElement`
   * here means the element that had it is one this state removed.
   *
   * The notice keeps its alert role AND takes focus, which does announce it
   * twice on the stranded path. Accepted, and the alternative was weighed:
   * dropping the role whenever focus is about to move gives a live region
   * whose role appears and disappears between renders, which assistive
   * technology treats inconsistently. Announcing twice is a small cost paid
   * only where the alternative is landing the reader on the document body.
   */
  useEffect(() => {
    if (missing && !wasMissing.current) {
      const stranded =
        !document.activeElement || document.activeElement === document.body;
      if (stranded) missingNoticeRef.current?.focus();
    }
    wasMissing.current = missing;
  }, [missing]);

  /**
   * An ACCEPTED handover closes this editor, and closing is ALL it does.
   *
   * The stash is deliberately NOT cleared. Acceptance can only ever mean "the
   * destination scheduled its state update", never "the destination's write
   * landed": `writeDraft` reports a quota or private-mode failure and the hook
   * then clears its own key, so a source that gave up its copy on the earlier
   * signal could leave ZERO durable copies. On a card about not losing a
   * dictated paragraph, that is the defect wearing the fix's clothes.
   *
   * BE HONEST ABOUT WHAT THE RETAINED ENTRY BUYS. Closing also un-pins the
   * finding, and a deleted row renders only while it is pinned, so the card
   * goes and no screen reads that key again. The retention is therefore a
   * promise not to DESTROY the words, not a route back to them: if the
   * destination write fails, what the PM still has is the draft on screen in
   * the form they can submit, and the entry behind it is unreachable. Raised
   * by the red team, which is right that an earlier version of this comment
   * implied more. Making it reachable would need the durable acknowledgement
   * this design removed on purpose; refusing when nothing can be persisted at
   * all, which `open` now does, closes the one case that was reporting
   * success over nothing.
   */
  /**
   * ONCE PER OUTCOME, by sequence, never once per truthy value.
   *
   * The accepted result is not cleared when this editor closes, and on the
   * PATCH-404 route the finding is still in the cached report, so its card
   * survives and can be reopened. Watching a boolean, that reopen re-runs this
   * body with the same standing acceptance and shuts the editor again the
   * instant it opens: a card that cannot be reopened, and a retained stash the
   * PM can no longer reach by hand if the destination write failed. Found by
   * the cross-model review of this diff.
   */
  const actedOnSeq = useRef<number | null>(null);
  useEffect(() => {
    if (!handoverResult || handoverResult.seq === actedOnSeq.current) return;
    actedOnSeq.current = handoverResult.seq;
    if (!handoverResult.accepted) return;
    setEditing(false);
    onEditingChange?.(false);
  }, [handoverResult, onEditingChange]);
  const handoverRefusal =
    handoverResult && !handoverResult.accepted ? handoverResult.reason : null;

  if (!editing) {
    return (
      <>
        {children}
        {/* Delete sits at the far end of the row from Edit, not beside it. On a
          390px screen these are the only two controls on the card and a
          destructive one adjacent to the one a PM taps constantly is the mis-tap
          this card's acceptance criteria rule out. justify-between puts the
          width of the card between them. */}
        <div className="px-5 md:px-6 pb-5 flex items-start justify-between gap-4">
          <EditButton
            buttonRef={editButtonRef}
            saved={isSuccess}
            savedLabel={moveNote ?? undefined}
            stashed={stash.stashed}
            onClick={() => {
              const restored = stash.restore(
                findingDraftFrom(finding),
                baseline.live,
              );
              setDraft(restored.draft);
              baseline.capture(restored.openedAt);
              reset();
              // Clears with the same click that clears `saved`, so reopening
              // never shows a note about a move that happened two saves ago.
              setMoveNote(null);
              setEditing(true);
              onEditingChange?.(true);
            }}
            label={`finding ${finding.display_order}, ${finding.title}`}
          />
          <DeleteFindingButton
            report={report}
            finding={finding}
            onDeleted={onDeleted}
          />
        </div>
      </>
    );
  }

  const set = (patch: Partial<FindingDraft>) =>
    setDraft((d) => ({ ...d, ...patch }));

  return (
    <div className="p-5 md:p-6 space-y-4">
      {missing && (
        <div
          ref={missingNoticeRef}
          tabIndex={-1}
          role="alert"
          /* `focus:` rather than `focus-visible:`, and a 2px ring with an
             offset. This element is focused by CODE, on a path whose last input
             was a touch, so `:focus-visible` does not match and a
             focus-visible-only indicator paints nothing at all. The offset
             keeps it off the 2px border it sits inside. */
          className="text-sm font-medium border-2 border-destructive bg-destructive/10 p-3 space-y-2 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
        >
          {/* "is no longer in the report", not "was deleted by somebody else".
              The client cannot establish who did it and is never told: this
              PM's own second tab reaches this state, and the banner below
              already refuses to name a person for exactly that reason. A
              product that tells somebody a colleague deleted their work when
              they did it themselves has no way to walk that back. */}
          <p>
            This finding is no longer in the report. Your changes are still
            here, but there is nothing left to save them to.
          </p>
          {/* THE CONTROL IS GATED ON `dirty`, and that gate is the whole
              difference between a rescue and a resurrection.

              `missing` says nothing about whether the PM typed. An editor
              opens seeded from the row's own stored text, so on a clean draft
              this offer would read "start a new finding with this text" over
              words the PM never wrote, and two taps would re-create a row
              somebody else deliberately deleted, minus its screenshot. Nothing
              to rescue means nothing to offer, and the sentence below is then
              the honest end of the state. Found by the engineering review. */}
          {dirty ? (
            <>
              <p className="text-xs">
                Your text can go into a new finding. The screenshot does not
                come with it.
              </p>
              {/* BESIDE the control, not in place of it, and the first
                  version had that backwards. Replacing the button with the
                  reason reads like the dead-control shape this file spent a
                  card removing, but it is not one: every refusal here clears
                  on its own (the create finishes, the check finishes, the PM
                  saves or discards the draft in the way), and after that the
                  rescue works. A control that WILL work again must stay
                  reachable, or the PM clears the blockage and finds no way
                  back. Tied with `aria-describedby`, the same pairing Save
                  uses for its own reason line. */}
              {handoverRefusal && (
                <p
                  id={refusalId}
                  role="status"
                  className="text-xs font-mono text-destructive"
                >
                  {handoverRefusal}
                </p>
              )}
              {(
                <Button
                  aria-describedby={handoverRefusal ? refusalId : undefined}
                  type="button"
                  variant="outline"
                  onClick={() => onRequestHandover?.(finding.id, draft)}
                  /* No `focus:` treatment copied from the notice around it.
                     That element is focused by code after a touch; a button is
                     reached by tap or by Tab, so the base `focus-visible` ring
                     is the correct one. The 44px floor comes free from
                     `Button` itself; `w-full` is what makes the target span
                     the column at 390px, matching Add finding.

                     `whitespace-normal` OVERRIDES the Button base, and it is
                     load-bearing rather than defensive. This is the longest
                     label in the file: 34 characters, and the uppercase and
                     tracking this file puts on every button widen it to about
                     347px, against roughly 326px of usable width inside a card
                     and this notice on a 390px screen. Left nowrap it spills
                     out of its own box. The label is not the thing to shorten,
                     because "Recover" and "Restore" do not say what comes out
                     and "Add" and "Save" promise an outcome this tap does not
                     deliver: it fills a form the PM still has to submit.
                     `min-h-11` is a floor rather than a height, so two lines
                     grow the control instead of clipping it. */
                  className="rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation w-full sm:w-auto whitespace-normal"
                >
                  Start a new finding with this text
                </Button>
              )}
            </>
          ) : (
            <p className="text-xs">
              Nothing here was changed, so there is nothing to keep.
            </p>
          )}
        </div>
      )}
      {/* The " at <time>" clause is dropped whole when there is no timestamp,
        which is the case for a finding a PM added by hand. Interpolating null
        into the middle of a sentence leaves "Editing finding #3 at " with the
        preposition dangling: React renders the null as nothing, TypeScript is
        satisfied, and the only symptom is a sentence that stops mid-thought. */}
      <p className="font-mono text-xs uppercase text-muted-foreground">
        Editing finding #{finding.display_order}
        {finding.timestamp ? ` at ${finding.timestamp}` : ""}
      </p>
      <div className="space-y-1.5">
        <Label htmlFor={titleId} className="text-xs uppercase">
          Title
        </Label>
        <Input
          id={titleId}
          ref={firstFieldRef as React.Ref<HTMLInputElement>}
          value={draft.title}
          onChange={(e) => set({ title: e.target.value })}
          disabled={isPending}
          autoComplete="off"
          className="rounded-none text-base min-h-11"
        />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor={locationId} className="text-xs uppercase">
            Location
          </Label>
          <Input
            id={locationId}
            value={draft.location}
            onChange={(e) => set({ location: e.target.value })}
            disabled={isPending}
            autoComplete="off"
            className="rounded-none text-base min-h-11"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={tradeId} className="text-xs uppercase">
            Trade
          </Label>
          <Input
            id={tradeId}
            value={draft.trade}
            onChange={(e) => set({ trade: e.target.value })}
            disabled={isPending}
            autoComplete="off"
            placeholder="e.g. Concrete"
            className="rounded-none text-base min-h-11"
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={statusId} className="text-xs uppercase">
          Status
        </Label>
        <Select
          value={draft.status}
          disabled={isPending}
          onValueChange={(value) => set({ status: value as FindingStatus })}
        >
          <SelectTrigger
            id={statusId}
            className="rounded-none min-h-11 touch-manipulation"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((status) => (
              <SelectItem key={status} value={status}>
                {status}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={descriptionId} className="text-xs uppercase">
          Deficiency
        </Label>
        <Textarea
          id={descriptionId}
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          rows={5}
          disabled={isPending}
          className="rounded-none text-base"
        />
      </div>
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        isDirty={dirty}
        onCancel={() => {
          stash.forget();
          setEditing(false);
          onEditingChange?.(false);
        }}
        onReload={reload}
        /**
         * The 404 counts as gone, and folding it in HERE rather than inside
         * EditorActions is the whole point. The value is now hoisted to the top
         * of this component, because the notice above the first field reads it
         * too and two derivations of one fact drift.
         *
         * `missingFromReport` is the route that is demonstrably reachable: the
         * report this client holds no longer contains the row.
         *
         * `isNotFound` is defence in depth, and the honest note is that the
         * current server makes it hard to reach on purpose. Every delete bumps
         * the report revision and the PATCH checks the revision BEFORE the row,
         * so a client that has not seen the delete carries a stale revision and
         * is refused with a conflict, not a 404. A 404 needs the revision to
         * match while the row is gone, which today means a version skew between
         * this bundle and the API rather than a race. It is kept because the
         * cost is one call and the failure it prevents is a permanent loop.
         *
         * Without this the message changed and the control did not: Save stayed
         * live, and every further tap sent another PATCH that could never
         * succeed. Only a FINDING editor may draw this conclusion. The three
         * section editors share EditorActions and their endpoint's 404 means
         * the whole report is unavailable, which is a different sentence.
         */
        missing={missing}
        currentKey={currentKey}
        /* All FIVE fields this editor can write, not the three it used to
           show. The omission mattered on its own (a PM comparing versions
           could not see that the other person had moved the location) and it
           matters more now: the key that decides whether this panel opens must
           cover every field the PATCH can write, and the obvious place to copy
           that field list from is this markup. Copying the old three would
           have reported "unchanged" when the other person edited a location,
           and the message would then have invited the PM to save a sparse
           patch straight over it. Keep this list and findingKey in step. */
        theirVersion={
          <dl className="text-sm space-y-1">
            <div>
              <dt className="inline font-mono text-xs uppercase">Title: </dt>
              <dd className="inline break-words">{finding.title}</dd>
            </div>
            <div>
              <dt className="inline font-mono text-xs uppercase">Location: </dt>
              <dd className="inline break-words">{finding.location}</dd>
            </div>
            <div>
              <dt className="inline font-mono text-xs uppercase">Status: </dt>
              <dd className="inline">{finding.status}</dd>
            </div>
            <div>
              <dt className="inline font-mono text-xs uppercase">Trade: </dt>
              <dd className="inline break-words">
                {finding.trade ?? "not recorded"}
              </dd>
            </div>
            <div>
              <dt className="inline font-mono text-xs uppercase">
                Deficiency:{" "}
              </dt>
              <dd className="inline break-words">{finding.description}</dd>
            </div>
          </dl>
        }
        error={error}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({
            reportId: report.id,
            findingId: finding.id,
            data: save.patch as FindingUpdateInput,
          });
        }}
        label="finding"
      />
    </div>
  );
}

/**
 * Add a finding by hand, with an optional photo.
 *
 * A PM photographs things on a jobsite that they never narrate, and until this
 * existed there was no way to get them into the report at all.
 *
 * Sited beside the findings heading rather than at the end of the list, and
 * built as its own section rather than as a mode on FindingEditor, because a
 * create is not an edit: every field is required, there is no stored value to
 * fall back on, and a 409 here means something quite different. On the edit
 * path a conflict can offer "their version" of the row being changed; there is
 * no their-version of a row that does not exist yet, so the conflict copy tells
 * the PM to reload and try again and the draft is kept either way.
 */
/**
 * How long the browser waits for the check before saving the text as typed.
 *
 * Ten seconds against the server's seven, not eight. The two budgets do not
 * measure the same thing: the server's starts after the report lookup and
 * covers only the Gemini call, while this one starts at the tap and covers TLS,
 * the uplink, the database read, the guard, serialisation and the downlink. At
 * roughly 1 Mbps down and 200ms of round trip, which is an ordinary jobsite
 * connection, that is about a second of network on its own. With only a second
 * of slack, every check that actually used the server's full budget would be
 * aborted here and reported to the PM as "the check did not run", when the
 * server had in fact checked their text.
 */
export const PROOFREAD_CLIENT_TIMEOUT_MS = 10_000;

type ProofreadPhase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "reviewing"; edits: ProofreadEdit[]; truncated: boolean }
  /**
   * A change the PM confirmed no longer matched their text, because they
   * carried on typing. Its own state rather than a silent drop: on a card whose
   * premise is the PM confirming every change, quietly not making a confirmed
   * change is worse than the typo it was fixing.
   */
  | { kind: "stale"; count: number }
  /** The check could not run. The finding saves as typed and the PM is told. */
  | { kind: "unavailable" };

/**
 * The spelling check around the Add finding form. Card 86bb0vkb3.
 *
 * This owns the CHECK and nothing else. The draft stays in the component, which
 * is a boundary rather than a preference: useDraftStash takes the draft by value
 * on every render and serialises it, so moving it in here would mean handing
 * `setDraft` back out, which is not encapsulation, it is a function with the
 * same dependencies and a longer name.
 */
function useProofreadFlow(reportId: number) {
  const [phase, setPhase] = useState<ProofreadPhase>({ kind: "idle" });
  const [accepted, setAccepted] = useState<ReadonlySet<number>>(new Set());
  const abort = useRef<AbortController | null>(null);

  const reset = () => {
    abort.current?.abort();
    abort.current = null;
    setPhase({ kind: "idle" });
    setAccepted(new Set());
  };

  useEffect(() => () => abort.current?.abort(), []);

  /**
   * Returns true when the caller should go straight to saving: either there was
   * nothing to suggest, or the check could not run. Both mean "save the text as
   * typed", and collapsing them here keeps the decision out of the click
   * handler, which already has enough to do.
   */
  const run = async (
    draft: NewFindingDraft,
    latest: () => NewFindingDraft,
  ): Promise<boolean> => {
    const controller = new AbortController();
    abort.current = controller;
    // The signal is created HERE, not in a hook's options object. The generated
    // hooks take `request` at construction time and evaluate it during render,
    // so an AbortSignal.timeout() written there starts counting from a render
    // rather than from this tap, and a PM who spent thirty seconds typing would
    // get an instantly aborted check every time.
    const timeout = setTimeout(
      () => controller.abort(),
      PROOFREAD_CLIENT_TIMEOUT_MS,
    );
    const sent = proofreadableText(draft);
    setPhase({ kind: "checking" });
    try {
      const result = await proofreadText(reportId, sent, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return false;
      // The PM can keep typing while this is in flight, deliberately, so the
      // text may have moved underneath the answer. Offsets computed against the
      // old string are meaningless against the new one, and showing suggestions
      // to text somebody has already rewritten is worse than showing none.
      // applyEdits would re-verify and drop them, but silently, one tap later.
      if (
        JSON.stringify(proofreadableText(latest())) !== JSON.stringify(sent)
      ) {
        setPhase({ kind: "idle" });
        return true;
      }
      if (result.edits.length === 0) {
        setPhase({ kind: "idle" });
        return true;
      }
      setPhase({
        kind: "reviewing",
        edits: result.edits,
        truncated: result.truncated,
      });
      setAccepted(new Set());
      return false;
    } catch {
      // Every failure is the same failure from here: the finding still saves.
      // A spellchecker never stops a PM recording what they saw on a site.
      if (controller.signal.aborted && abort.current !== controller) {
        return false;
      }
      setPhase({ kind: "unavailable" });
      return true;
    } finally {
      clearTimeout(timeout);
    }
  };

  const toggle = (index: number) =>
    setAccepted((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  return { phase, accepted, run, reset, toggle, setPhase } as const;
}

/**
 * One suggestion, shown as what the PM wrote and what it would become.
 *
 * `context_before` and `context_after` come from the server already split
 * around the span, so nothing here slices text. That matters for more than
 * tidiness: slicing at a fixed distance can cut an emoji in half, and a PM
 * dictating on a phone produces those.
 */
function ProofreadSuggestion({
  edit,
  checked,
  disabledReason,
  onToggle,
}: {
  edit: ProofreadEdit;
  checked: boolean;
  disabledReason: string | null;
  onToggle: () => void;
}) {
  const reasonId = useId();
  return (
    <li className="border-2 border-border p-3 space-y-2">
      <p className="font-mono text-[11px] uppercase text-muted-foreground">
        {edit.field}
        {edit.reason ? ` · ${edit.reason}` : ""}
      </p>
      {/* del/ins rather than styled spans, and the sr-only words rather than
        nothing. Strikethrough and bold carry the whole before/after meaning
        visually, so a screen reader otherwise reads "outlet outlets" with
        nothing saying which one is the change or which direction it goes. The
        one control a PM uses to approve words going to a customer should not be
        the one they cannot hear. */}
      <p className="text-sm break-words">
        <span className="text-muted-foreground">{edit.context_before}</span>
        <span className="sr-only">Replace </span>
        <del>{edit.before}</del> <span className="sr-only">with </span>
        <ins className="font-bold no-underline">{edit.after}</ins>
        <span className="text-muted-foreground">{edit.context_after}</span>
      </p>
      <Button
        type="button"
        variant={checked ? "default" : "outline"}
        onClick={onToggle}
        disabled={disabledReason !== null}
        aria-pressed={checked}
        aria-describedby={disabledReason ? reasonId : undefined}
        className="rounded-none min-h-11 touch-manipulation w-full sm:w-auto text-xs uppercase tracking-wider"
      >
        {checked ? "Using the change" : "Use this change"}
      </Button>
      {disabledReason && (
        <p id={reasonId} className="text-xs text-muted-foreground">
          {disabledReason}
        </p>
      )}
    </li>
  );
}

export function AddFindingSection({
  report,
  rescue,
  onRescueAccepted,
  onRescueRefused,
}: {
  report: Report;
  /**
   * A draft rescued from a finding that no longer exists, waiting to be taken.
   *
   * `seq` is the identity, not the finding id: a second request for the same
   * finding after a refusal has to be distinguishable from a re-fire of the
   * first, and only a monotonic value does that.
   */
  rescue?: { seq: number; findingId: number; draft: FindingDraft } | null;
  onRescueAccepted?: (findingId: number) => void;
  onRescueRefused?: (findingId: number, reason: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<NewFindingDraft>(emptyNewFindingDraft);
  const queryClient = useQueryClient();
  const titleId = useId();
  const locationId = useId();
  const descriptionId = useId();
  const tradeId = useId();
  const statusId = useId();
  const photoId = useId();
  const photoLabelId = useId();
  const sectionLabelId = useId();
  const reasonId = useId();
  const proofreadLabelId = useId();
  const refreshReasonId = useId();
  const problemId = useId();
  const proofreadHeadingRef = useRef<HTMLHeadingElement | null>(null);
  /**
   * The section heading, as a focus TARGET for an arriving rescue.
   *
   * tabIndex -1 for the same reason the findings heading carries it: reachable
   * by code, never a stop on the way through the page.
   */
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  /**
   * This form is holding text rescued from a deleted finding.
   *
   * Drives a STANDING notice rather than a one-time warning. The warning
   * before the tap says the screenshot will not travel; this says it still has
   * not, at the moment the PM is deciding about the photo control, which is
   * the next decision they make and several fields below where they read the
   * warning.
   */
  const [rescued, setRescued] = useState(false);
  /**
   * The primed Discard, mirroring `EditorActions`, reset the same way.
   *
   * The reset is not tidiness: a draft that stops being dirty (the PM undid
   * their own change, or a create landed) must not leave a primed Discard
   * behind for the next session to fire on one tap.
   */
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const photoControlRef = useRef<HTMLButtonElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  /**
   * Set when the PM removes a photo the server had just refused.
   *
   * The remove button UNMOUNTS as it is pressed: clearing the photo swaps the
   * whole group back to a file input. So the control holding focus disappears
   * and focus falls to <body>, dropping a keyboard or screen reader user at the
   * top of the document at the exact moment they followed the instruction they
   * were given. A ref rather than state because nothing renders from it; it
   * only tells the effect below that this particular unmount was the remedy
   * rather than any other re-render.
   */
  const returnFocusToPhotoInput = useRef(false);
  const staleNoticeRef = useRef<HTMLDivElement | null>(null);
  const { firstFieldRef, editButtonRef, focusInsteadRef } =
    useSectionFocus(editing);

  const dirty = newFindingIsDirty(draft);
  // Same reset as every other editor's, and the reason is the same: a clean
  // draft has nothing to confirm, so a primed Discard left standing would fire
  // on the next single tap.
  useEffect(() => {
    if (!dirty) setConfirmingDiscard(false);
  }, [dirty]);
  // Stashed like every other editor, but WITHOUT the photo: a File cannot be
  // serialised into sessionStorage, and a stash that silently dropped it would
  // restore a draft the PM believes still has their picture attached.
  // photoStashWarning below is what makes that honest rather than silent.
  const stash = useDraftStash(report.id, "new-finding", editing, dirty, {
    ...draft,
    photo: null,
  });
  useUnsavedChangesWarning(editing && dirty);

  const proof = useProofreadFlow(report.id);
  // The draft as of the latest render, readable from inside a promise callback
  // that was created several renders ago. The check is asynchronous and the
  // form stays editable while it runs, so every decision taken after it
  // resolves has to read this rather than the captured `draft`.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /**
   * The report as of the latest render, for the same reason as `draftRef` and
   * on the same promise callback.
   *
   * The draft was already re-read there and the report was not, so the create
   * carried whatever revision was current when the button was TAPPED, while the
   * spelling check ran on an eight second deadline. Somebody else saving during
   * those seconds made the token stale and the server refused a finding that
   * cannot overwrite anything, which is the refusal card 86bbfru0b is about.
   * Found by the cross-model review of 86bbfrttr.
   */
  const reportRef = useRef(report);
  reportRef.current = report;

  /**
   * The in-place refresh offered when a create is refused, as ONE value.
   *
   * Four outcomes rather than a pair of booleans, for the reason the editor's
   * own conflict state records: "is it loading" and "did it fail" cannot
   * disagree if there is only one of them, and a panel saying the page is up to
   * date WHILE a line says the refresh did not land is then unrepresentable
   * rather than merely untested.
   */
  const [refreshed, setRefreshed] = useState<
    null | "loading" | "done" | "offline" | "server"
  >(null);
  const refreshing = refreshed === "loading";
  /**
   * The double-tap guard, as a ref rather than the state above it.
   *
   * `refreshed` is read from the closure of the render that made the handler, so
   * two taps landing in one tick both see null and both start a refetch.
   * `pointer-events-none` hides that from a finger but not from a keyboard.
   * Same reasoning as the editor's `reloading` ref.
   */
  const refreshInFlight = useRef(false);
  const refreshedNoticeRef = useRef<HTMLParagraphElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);
  /**
   * Which form session a refresh belongs to, bumped when the form opens.
   *
   * The same shape as `SectionBaseline.generation`, and here for the same
   * reason: the refetch promise outlives the panel that asked for it. Cancel
   * stays live during a refresh, so a PM can tap refresh on a jobsite
   * connection, cancel, reopen, and have the earlier request land into a
   * session that never asked for it. Without this it writes "this page is up to
   * date now" over a fresh form, and leaves `refreshInFlight` stuck true so the
   * new session's button looks enabled and silently does nothing. Raised by the
   * cross-model review, which found the same defect class this file fixed a
   * card ago.
   */
  const formGeneration = useRef(0);

  const refresh = () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    const askedIn = formGeneration.current;
    setRefreshed("loading");
    const settle = (next: "done" | "offline" | "server") => {
      if (formGeneration.current !== askedIn) return;
      refreshInFlight.current = false;
      // Focus moves ONLY when the control it replaces still owned focus. The
      // fields stay editable during the refresh on purpose, so a PM who went
      // back to the description while it ran would otherwise have their caret
      // yanked away mid-sentence, which is the failure this file spends most of
      // its focus handling avoiding.
      //
      // Read at SETTLE, not at the tap, and getting that backwards makes the
      // guard a no-op: at the tap the button is what was just pressed, so it
      // always holds focus and the condition is always true. What matters is
      // whether it STILL holds focus at the moment it is replaced, which is the
      // only moment a focus move can take something away from anybody. Mutation
      // testing is what caught the first version, because forcing this to true
      // changed nothing.
      //
      // Recorded here and acted on in the effect below, because the notice does
      // not exist until React commits the render this setState causes. A
      // microtask queued beside the setState runs before that commit and finds
      // nothing to focus.
      focusNoticeOnDone.current =
        document.activeElement === refreshButtonRef.current;
      setRefreshed(next);
    };
    refetchReport(queryClient, report.id)
      .then(() => settle("done"))
      .catch((cause: unknown) =>
        settle(
          cause instanceof ReloadFailure && cause.offline
            ? "offline"
            : "server",
        ),
      );
  };

  const focusNoticeOnDone = useRef(false);
  useEffect(() => {
    if (refreshed === "done" && focusNoticeOnDone.current) {
      refreshedNoticeRef.current?.focus();
    }
    focusNoticeOnDone.current = false;
  }, [refreshed]);

  const applyUpdate = useApplyReportUpdate();
  const { mutate, isPending, isError, error, reset } = useCreateFinding({
    mutation: {
      onSuccess: async (updated: Report, variables) => {
        await applyUpdate(
          variables.reportId,
          variables.data.expected_revision,
          updated,
        );
        stash.forget();
        setDraft(emptyNewFindingDraft());
        setRescued(false);
        // Deliberately NOT proof.reset(). The form collapses on success, and
        // the "check did not run" notice has to outlive it: a PM who saved on
        // the fail-open path would otherwise be told nothing at all, because
        // the only thing that said so was inside the form that just closed.
        // Opening the form again clears it.
        setEditing(false);
      },
    },
  });

  const save = newFindingSaveState(report, draft);
  const checking = proof.phase.kind === "checking";

  /**
   * Opening the form, in ONE place, for both the normal open and a rescue.
   *
   * Shared rather than duplicated for two reasons that point the same way. The
   * source rule in report-editors.test.tsx counts the literal `stash.restore(`
   * sites so a new stash surface cannot arrive unnoticed, and a second literal
   * here would trip it: sharing keeps the count describing reality instead of
   * bumping a number nobody re-reads. And every member below has already been
   * the subject of its own defect (the generation, the in-flight guard, the
   * frozen owner), so a second opener would be a second place to forget one.
   *
   * `seed` null is the ordinary open. A seed is a draft rescued from a finding
   * that no longer exists, and it REPLACES the restored text while KEEPING
   * whatever photo this form already holds: the rescued finding's screenshot
   * is what cannot travel, not a picture the PM attached here themselves.
   *
   * `stash.restore()` is called on BOTH paths and its result is discarded on
   * the seeded one. That is not waste. It is the only writer of the frozen
   * owner, and the stash effect writes nothing while that is null, so a seeded
   * open that skipped it would leave the rescued text in React memory alone,
   * which is a weaker place than the one it came from.
   *
   * Every state change is in this ONE body on purpose. The stash effect clears
   * its key whenever the form is open and clean, so an acceptance that set
   * `editing` in one commit and the draft in the next would run a commit with
   * an open empty form and actively delete the destination key.
   */
  const open = (seed: FindingDraft | null): string | null => {
    /**
     * THE RESTORE COMES FIRST, and the refusal is decided from what it
     * actually returned rather than from `stash.stashed`.
     *
     * Those two disagree in a window that matters. `stashed` is a rendered
     * value describing the owner as of the last commit, while `restore()`
     * reads the confirmed session from the module, synchronously, at the
     * moment of the tap. A session that changes in another tab can therefore
     * pass a stale "no draft waiting" check and then restore the ARRIVING
     * person's draft, which a seed would overwrite: their work discarded and
     * the previous person's finding text written under their key. That is the
     * same window `useDraftStash` froze the owner for, arriving by a different
     * door. Found by the cross-model review.
     *
     * Nothing has been mutated at this point except the frozen owner, which
     * `restore()` sets and which is only read while `editing`, so returning
     * here leaves the form exactly as it was.
     */
    const opened = stash.restore(emptyNewFindingDraft(), UNKNOWN_ANCHOR);
    const restored = opened.draft;
    if (seed !== null && newFindingIsDirty({ ...restored, photo: null })) {
      return "The New finding form has a saved draft waiting. Open it and finish or discard it first.";
    }
    /**
     * NOBODY SIGNED IN IS A REFUSAL, not an acceptance with nothing behind it.
     *
     * With no owner there is no stash key, so the effect writes nothing, and
     * the source would be told the handover landed while the only copy of the
     * words is React state on a page that is one commit from redirecting to
     * the sign in screen. Refusing keeps the source card, its editor and its
     * own stash exactly where they are, which is the state this whole design
     * exists to preserve. Found by the red team.
     */
    if (seed !== null && !opened.owned) {
      return "You are signed out, so this cannot be saved yet. Sign in again and try.";
    }
    reset();
    proof.reset();
    /**
     * A PRIMED DISCARD NEVER SURVIVES INTO A NEW DRAFT. This one line is the
     * difference between two taps and one.
     *
     * The seed is written with a bare `setDraft`, so it does not go through
     * the edit path that clears the latch, and the `!dirty` reset needs a
     * TRANSITION that never happens when the form was already dirty. A photo
     * alone makes it dirty. So: attach a photo, tap Cancel once to prime,
     * change your mind, then rescue a paragraph into this form, and the first
     * control under it already reads "Discard changes". One tap destroys the
     * text this whole card exists to save, with the source card already gone.
     * Found by the red team.
     */
    setConfirmingDiscard(false);
    // A NEW form session. The generation bump is what stops a refresh the PM
    // abandoned from landing here, and clearing the in-flight guard is the
    // other half: that guard is only released by a settle belonging to the
    // same session, so without this a discarded refresh would leave the new
    // session's button enabled and inert.
    formGeneration.current += 1;
    refreshInFlight.current = false;
    setRefreshed(null);
    // Restores everything except the photo, which sessionStorage cannot hold.
    // See the stash comment above. UNKNOWN_ANCHOR rather than a live pair, and
    // it is discarded either way: this form has no frozen token to restore,
    // because a create is additive and carries the CURRENT revision on
    // purpose. See newFindingSaveState.
    setDraft((existing) =>
      seed === null
        ? { ...restored, photo: null }
        : { ...seed, photo: existing.photo },
    );
    if (seed !== null) {
      // The HEADING, never the first field. Focusing a text input opens the
      // software keyboard on a phone and halves the viewport, on a form whose
      // fields are already filled and whose only remaining decision is the
      // photo control, which the keyboard would push off screen.
      //
      // Deferred, because the heading does not exist yet when the form is
      // COLLAPSED: this runs before the commit that mounts it.
      //
      // An ALREADY-OPEN form is the other half, and it fails in two directions
      // at once. `setEditing(true)` on an open form is not a transition, so
      // `useSectionFocus` never runs, so focus never arrives AND the armed
      // getter is never consumed: it survives to redirect the next ORDINARY
      // open, sending a PM who tapped Add finding to a heading instead of the
      // field they are about to type in. The form being open and empty is an
      // accepted rescue, not a rare one. Found by the review bot.
      if (editing) headingRef.current?.focus();
      else focusInsteadRef.current = () => headingRef.current;
    }
    setEditing(true);
    return null;
  };

  /**
   * Why a rescue cannot be accepted right now, or null.
   *
   * ONE SENTENCE PER REASON, and that is a testability requirement rather than
   * copy-writing. Two of these states imply a dirty draft (nothing can be
   * saving, and no suggestions can be on screen, over empty fields), so a
   * single shared refusal string would let the whole predicate collapse to
   * `dirty` with every refusal test still green. Distinct sentences are what
   * make each fixture prove its own branch.
   */
  const refuseRescue = (): string | null => {
    if (isPending)
      return "The New finding form is saving. Try again when it finishes.";
    if (proof.phase.kind === "checking" || proof.phase.kind === "reviewing")
      return "The New finding form is still checking its spelling. Try again in a moment.";
    // A photo on its own does NOT refuse. `newFindingIsDirty` counts one, but
    // the seed carries no photo and the open above keeps whatever is attached,
    // so there is no conflict to refuse over.
    if (editing && newFindingIsDirty({ ...draft, photo: null }))
      return "The New finding form already has unsaved text in it. Finish or discard it first.";
    // A waiting stash is NOT judged here. `stash.stashed` is a rendered value
    // and the draft it describes is read live inside `open`, so the only
    // honest place to refuse over it is there, from what the read returned.
    return null;
  };

  /**
   * Consume a rescue request exactly once, by sequence number.
   *
   * A boolean cannot do this across a state round trip: a second request for
   * the same finding after a refusal is indistinguishable from a re-fire of
   * the first. The sequence is compared rather than the object because the
   * page re-renders on every cache advance, and `report` is replaced on every
   * background refetch, every other section's save and every own-write commit.
   */
  const servedSeq = useRef<number | null>(null);
  useEffect(() => {
    if (!rescue || rescue.seq === servedSeq.current) return;
    servedSeq.current = rescue.seq;
    const reason = refuseRescue();
    if (reason !== null) {
      onRescueRefused?.(rescue.findingId, reason);
      return;
    }
    const lateReason = open(rescue.draft);
    if (lateReason !== null) {
      onRescueRefused?.(rescue.findingId, lateReason);
      return;
    }
    setRescued(true);
    onRescueAccepted?.(rescue.findingId);
    // `open` and the two callbacks are recreated every render, so they are
    // deliberately NOT dependencies: including them would re-run this body on
    // every cache advance and reseed over whatever the PM has typed since.
    // The sequence guard above is what makes one run per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rescue]);

  // Move focus to the panel when it appears. It is inserted between the form
  // and the buttons, so without this a PM on a screen reader taps Add finding,
  // hears nothing new, taps it again and saves without ever meeting the
  // suggestions the tap existed to produce.
  const reviewing = proof.phase.kind === "reviewing";
  useEffect(() => {
    if (reviewing) proofreadHeadingRef.current?.focus();
  }, [reviewing]);

  /**
   * The server's photo rejection, or null. Card 86bb9ap6n.
   *
   * Read once, here, because three separate things now depend on it: what the
   * box says, how it is coloured, and whether focus moves. Computing it three
   * times is how two of them end up disagreeing.
   */
  const photoRejected =
    isError && !isConflict(error) ? actionableRejection(error) : null;

  /**
   * SEND THE PM BACK TO THE CONTROL THAT FIXES IT.
   *
   * The rejection renders below all six fields and the photo control is the
   * first one, so on a 390px phone the remedy is a screen away from the reason
   * with nothing connecting them. This app has already shipped that exact
   * shape once: a button whose only visible effect was scrolled off screen.
   *
   * Focus rather than scrollIntoView, because focus does both jobs: it brings
   * the control into view AND tells a screen reader user where they now are.
   * It is also why the box carries no `role="alert"` in this case; see there.
   */
  useEffect(() => {
    if (photoRejected) photoControlRef.current?.focus();
  }, [photoRejected]);

  /**
   * Catch the focus the remove button drops when it unmounts itself.
   *
   * Keyed on `draft.photo` so it runs in the commit that swapped the group back
   * to a file input, by which point the input is mounted and its ref is set.
   * The file input is the right destination rather than the heading: it is the
   * control that does the next thing the PM was told to do, and focusing a file
   * input does not open a picker, so nothing is forced on them.
   */
  useEffect(() => {
    if (draft.photo === null && returnFocusToPhotoInput.current) {
      returnFocusToPhotoInput.current = false;
      photoInputRef.current?.focus();
    }
  }, [draft.photo]);

  // Same reasoning for the stale notice. It appears in response to a tap that
  // did NOT save, so a PM who cannot see it is left believing their finding
  // went in. role="status" announces it, but focus is what puts them at the
  // thing they now have to act on.
  const stale = proof.phase.kind === "stale";
  useEffect(() => {
    if (stale) staleNoticeRef.current?.focus();
  }, [stale]);

  /** The edits the PM has switched on, optionally plus one being considered. */
  const acceptedEdits = (extra?: number): ProofreadEdit[] =>
    proof.phase.kind === "reviewing"
      ? proof.phase.edits.filter((_, i) => proof.accepted.has(i) || i === extra)
      : [];

  /**
   * Why this suggestion cannot be switched on, or null.
   *
   * The cumulative length rule lives here rather than on the server, and it has
   * to: five accepted edits adding four characters each to a 4990 character
   * description each pass a per-edit check and together produce 5010. Checking
   * the APPLIED result on every toggle is the only way the refusal names the
   * acceptance that caused it, which is what every other disabled control in
   * this file already does.
   */
  const suggestionBlockedReason = (index: number): string | null => {
    if (proof.accepted.has(index)) return null;
    const candidate = applyEdits(draft, acceptedEdits(index)).draft;
    const state = newFindingSaveState(report, candidate);
    return state.kind === "blocked" ? state.reason : null;
  };

  /**
   * The second tap: apply what the PM accepted, then save THAT.
   *
   * The obvious version is wrong in a way no test that stubs fetch and asserts
   * a 201 would catch. `save` is computed at render time from the pre-apply
   * draft and setDraft is asynchronous, so `setDraft(applied)` followed by
   * `mutate(save.patch)` posts the text the PM just corrected. The patch has to
   * be recomputed from the applied draft, here, before the call.
   */
  const applyAndSave = () => {
    if (proof.phase.kind !== "reviewing") return;
    const { draft: applied, dropped } = applyEdits(draft, acceptedEdits());
    setDraft(applied);
    if (dropped.length > 0) {
      proof.setPhase({ kind: "stale", count: dropped.length });
      return;
    }
    const next = newFindingSaveState(report, applied);
    if (next.kind !== "ready") return;
    // Leave the reviewing phase BEFORE the write, not in onSuccess after it.
    //
    // The accepted edits have just been folded into the draft, so keeping them
    // addressable is what makes applying them a second time possible. If the
    // create then fails, the panel is still up, and the PM follows this form's
    // own "you can try again" advice: the retry re-runs applyEdits over
    // already-corrected text. For any correction whose replacement starts with
    // what it replaced, which is every plural and suffix fix (outlet to
    // outlets, wal to wall), the re-verify passes a SECOND time and the finding
    // saves doubly corrected: "Three outletss missing here." That is text the
    // PM never typed and never confirmed, which is the one thing this whole
    // card exists to prevent. For other corrections the same tap instead
    // reports "no longer matched your text", which is false, and saves nothing
    // at all, so the retry is a dead tap.
    proof.setPhase({ kind: "idle" });
    mutate({ reportId: report.id, data: next.patch });
  };
  const set = (patch: Partial<NewFindingDraft>) => {
    // Editing anything throws the suggestions away. They point at offsets in
    // the text as it was when the check ran, and a panel showing changes to
    // text the PM has since rewritten is worse than no panel. applyEdits
    // re-verifies as well, but that is the backstop; this is the honest half,
    // because it is the one the PM can see.
    if (proof.phase.kind !== "idle" && proof.phase.kind !== "checking") {
      proof.reset();
    }
    // CHANGING THE PHOTO CLEARS THE PHOTO REJECTION, because the rejection was
    // about the photo that is no longer attached. Without this, following the
    // instruction the box itself gives (remove it, attach another) left the box
    // on screen still saying to remove a photo, in the destructive palette, a
    // hard stop standing over a state the PM had already fixed. The submit
    // button's aria-describedby went on pointing at that stale text too, and
    // the box carries no role="alert" on this branch, so nothing announced that
    // anything had changed. Raised by the design specialist.
    //
    // Scoped to `photo` rather than firing on every keystroke: this editor's
    // OTHER failures are retryable and their message ("you can try again")
    // stays true while the PM edits the text, so clearing on any change would
    // take away a notice that is still accurate. `reset` is stable, so calling
    // it here does not disturb the mutation when there is nothing to clear.
    if ("photo" in patch && photoRejected) {
      reset();
      // Only when the photo is going AWAY. Picking a different one through the
      // file input leaves focus on that input already.
      if (!patch.photo) returnFocusToPhotoInput.current = true;
    }
    // A primed Discard does not survive the PM carrying on working. The
    // `!dirty` reset below cannot see that: after Cancel is tapped once to
    // abort a spelling check, more typing leaves the draft dirty throughout,
    // so the latch stays armed and the next tap throws everything away with no
    // fresh confirmation. Cleared on every edit instead.
    setConfirmingDiscard(false);
    setDraft((d) => ({ ...d, ...patch }));
  };

  if (!editing) {
    return (
      <div className="mb-6">
        <Button
          ref={editButtonRef}
          type="button"
          variant="outline"
          onClick={() => open(null)}
          // The waiting draft is in the name here for the same reason it is on
          // every section's Edit button: the notice below is announced on
          // insertion, which is the case that commonly does not announce at
          // all, and this is the control somebody actually lands on. Appended,
          // so the name still starts with the visible words.
          aria-label={
            stash.stashed ? "Add finding, unsaved finding waiting" : undefined
          }
          className="rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation w-full sm:w-auto"
        >
          <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
          Add finding
        </Button>
        {/* ONE TREATMENT FOR ONE FACT. This said the same thing as every
            section's badge and said it in a plain paragraph, so a PM learned
            one visual language for "your work is still here" and then met a
            different one further down the same page, and a screen reader was
            told by one and not the other. Same live region, same colour. */}
        {stash.stashed && (
          <p
            role="status"
            className="mt-2 text-xs font-mono uppercase text-amber-700"
          >
            You have an unsaved finding here.
          </p>
        )}
        {proof.phase.kind === "unavailable" && (
          <div
            role="status"
            className="mt-2 border-2 border-border p-3 text-sm"
          >
            <p>
              The spelling check did not run, so your finding was saved exactly
              as you typed it.
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    // A labelled section rather than a bare div: this form appears above the
    // findings list, so a screen reader moving by landmark or heading would
    // otherwise meet six unexplained inputs sitting between the "Inspection Log
    // & Findings" heading and the findings themselves.
    <section
      aria-labelledby={sectionLabelId}
      className="mb-6 border-2 border-primary p-5 md:p-6 space-y-4"
    >
      <h3
        id={sectionLabelId}
        ref={headingRef}
        tabIndex={-1}
        className="font-mono text-xs uppercase text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        New finding
      </h3>
      {/* STANDING, not a one-off. The warning on the orphaned card is read
        before the tap; this is on screen while the PM decides about the photo
        control, which is the next thing they do and which is what the missing
        screenshot is actually about. role="status" rather than "alert":
        nothing here is wrong, and it is inserted with focus arriving on the
        heading directly above it, so it is read either way. */}
      {rescued && (
        <p role="status" className="text-sm border-2 border-border p-3">
          This text came from a finding that is no longer in the report. Its
          screenshot did not come with it.
        </p>
      )}

      <div className="space-y-1.5">
        {/* Two different labelling mechanisms, because the control changes.
          With no photo picked there is a real file input to point htmlFor at.
          Once one IS picked that input unmounts, and a <label htmlFor> aimed at
          an element that no longer exists is an orphan: the group of controls
          that replaced it has no accessible name at all. */}
        {draft.photo ? (
          <div
            role="group"
            aria-labelledby={photoLabelId}
            className="flex items-center gap-3 border-2 border-border p-2"
          >
            <span id={photoLabelId} className="sr-only">
              Photo (optional)
            </span>
            {/* Rendered from the File itself, so the PM sees the picture they
              picked rather than a filename. The object URL is revoked when
              PhotoPreview unmounts: it pins the whole file in memory until
              released, and these are multi-megabyte photos. */}
            <PhotoPreview file={draft.photo} />
            <div className="min-w-0 flex-1">
              <p className="text-sm break-words">{draft.photo.name}</p>
              <p className="text-xs font-mono text-muted-foreground">
                {/* Non-breaking space: "2.0 MB" must never wrap onto two lines
                  in a 390px-wide column. */}
                {(draft.photo.size / (1024 * 1024)).toFixed(1)}
                {" "}MB
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              ref={photoControlRef}
              onClick={() => set({ photo: null })}
              disabled={isPending}
              className="rounded-none min-h-11 min-w-11 touch-manipulation"
              aria-label={`Remove photo ${draft.photo.name}`}
              // Only while a photo rejection is on screen. Pointing at a box
              // that is not rendered would leave a dangling reference, which
              // some screen readers read as an empty description and others
              // skip, and neither is what a PM needs from this button normally.
              aria-describedby={photoRejected ? problemId : undefined}
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
            </Button>
          </div>
        ) : (
          <>
            <Label htmlFor={photoId} className="text-xs uppercase">
              Photo (optional)
            </Label>
            <Input
              id={photoId}
              ref={photoInputRef}
              type="file"
              // Not "image/jpeg,image/png": iOS reports a camera-roll pick as
              // application/octet-stream often enough that a narrow accept list
              // hides real photos from the picker on the exact device this
              // product is built for. The server identifies the file by its
              // bytes, so a wrong guess here costs nothing.
              accept="image/*"
              onChange={(e) => set({ photo: e.target.files?.[0] ?? null })}
              disabled={isPending}
              className="rounded-none text-base min-h-11 file:mr-3 file:border-0 file:bg-transparent file:font-mono file:text-xs file:uppercase"
            />
          </>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={titleId} className="text-xs uppercase">
          Title
        </Label>
        <Input
          id={titleId}
          ref={firstFieldRef as React.Ref<HTMLInputElement>}
          value={draft.title}
          onChange={(e) => set({ title: e.target.value })}
          disabled={isPending}
          autoComplete="off"
          maxLength={FIELD_LIMITS.title}
          className="rounded-none text-base min-h-11"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={locationId} className="text-xs uppercase">
          Location
        </Label>
        <Input
          id={locationId}
          value={draft.location}
          onChange={(e) => set({ location: e.target.value })}
          disabled={isPending}
          autoComplete="off"
          maxLength={FIELD_LIMITS.location}
          className="rounded-none text-base min-h-11"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={statusId} className="text-xs uppercase">
          Status
        </Label>
        <Select
          value={draft.status}
          onValueChange={(value) => set({ status: value as FindingStatus })}
          disabled={isPending}
        >
          <SelectTrigger id={statusId} className="rounded-none min-h-11">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={tradeId} className="text-xs uppercase">
          Trade (optional)
        </Label>
        <Input
          id={tradeId}
          value={draft.trade}
          onChange={(e) => set({ trade: e.target.value })}
          disabled={isPending}
          autoComplete="off"
          maxLength={FIELD_LIMITS.trade}
          className="rounded-none text-base min-h-11"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={descriptionId} className="text-xs uppercase">
          Deficiency
        </Label>
        <Textarea
          id={descriptionId}
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          rows={5}
          disabled={isPending}
          className="rounded-none text-base"
        />
      </div>

      <div className="mt-4 space-y-2">
        {isError && (
          <div
            id={problemId}
            // NO role="alert" when the photo was rejected, because focus moves
            // into the photo control in the same commit and that control's
            // aria-describedby points here. An assertive region on top of a
            // focus move either speaks twice or is cut off by it. Exactly the
            // correction already made on the report delete and the finding
            // delete; this is the third instance of the same pattern.
            //
            // Every OTHER failure in this box leaves focus where it is, so the
            // live region is the only thing that speaks and it stays.
            role={photoRejected ? undefined : "alert"}
            // A handle for scripts/mobile-gate.mjs, which measures this box's
            // contrast in a real browser. Only present on the rejection branch,
            // so the gate cannot accidentally measure the amber conflict box
            // and report a pass for a palette it never looked at. Not a
            // Tailwind class, so nothing here reaches the stylesheet.
            data-refused-photo-message={photoRejected ? "" : undefined}
            className={`text-sm font-medium border-2 p-3 break-words ${
              // Amber where the PM can carry on and put it right, the
              // destructive palette where they must change something first.
              // A refused photo cannot be retried as it is: pressing Add
              // finding again sends the same bytes and gets the same answer,
              // which is the definition of a stop rather than a caution.
              // NO `text-destructive` on the destructive tint, and the honest
              // reason is margin rather than rescue. Both numbers are measured
              // by scripts/mobile-gate.mjs against painted pixels: red
              // foreground on this 10% red ground is 4.927, ordinary foreground
              // is 14.351, floor 4.5.
              //
              // So the red-on-red version PASSES, by 0.4 on 14px text meant to
              // be read one-handed on a sunlit jobsite. It is not kept because
              // a floor is a floor and that one is a rounding error away from
              // it, and because the two delete confirmations already use the
              // ordinary foreground, so this is the treatment the product
              // already has rather than a new one.
              //
              // TWO EARLIER VERSIONS OF THIS COMMENT QUOTED 3.238 AND CALLED IT
              // A FAILURE. That number came from the gate's computed-style
              // reader, which treats a semi-transparent background as opaque
              // and measured against a colour nowhere on the screen. The same
              // reader is why error-panel.tsx looked like an unfixed twin and
              // is not one: measured properly it is 13.887.
              photoRejected
                ? "border-destructive bg-destructive/10"
                : "border-amber-600 bg-amber-50 dark:bg-amber-950/40"
            }`}
          >
            {isConflict(error) ? (
              // Still no "their version" panel, and that half of the original
              // reasoning was right: this finding does not exist yet, so there
              // is nothing of theirs to compare it against.
              //
              // What was wrong was the remedy. "Reload the page" discards the
              // photo, which is the one thing on this form that lives only in
              // memory: a File cannot go into sessionStorage, so the words come
              // back and the picture does not. On a screen whose entire purpose
              // is getting a photographed defect into a report, told to a PM
              // standing in front of that defect, it was the worst available
              // advice. All this refusal needs is the page's copy of the report
              // to catch up, which is what the edit path's own button does
              // without discarding anything. Card 86bbfru0b.
              <div className="space-y-2">
                {/* De-personalised for the same reason as the edit path: since
                    the token froze at open, the PM's OWN save of another
                    section bumps the shared revision and lands here, and
                    naming a colleague for the PM's own action is a lie the
                    product cannot walk back. */}
                <p>
                  This report changed while you were writing, so nothing was
                  saved. Your finding is still here, photo included.
                </p>
                {refreshed === "done" ? (
                  // tabIndex/-1 plus the focus effect: this replaces the button
                  // the tap landed on, so focus would otherwise fall to <body>
                  // and strand a keyboard or screen reader user at the top of
                  // the document, mid-form. The same failure useSectionFocus
                  // and the conflict panel above both exist to prevent.
                  <p
                    ref={refreshedNoticeRef}
                    tabIndex={-1}
                    className="text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    This page is up to date now. Tap Add finding to save yours.
                  </p>
                ) : (
                  <>
                    {refreshed === "offline" || refreshed === "server" ? (
                      <p className="text-sm">
                        Could not load the latest version. Nothing was changed
                        here.{" "}
                        {refreshed === "offline"
                          ? "You appear to be offline."
                          : "Try again in a moment."}
                      </p>
                    ) : null}
                    <Button
                      ref={refreshButtonRef}
                      type="button"
                      variant="outline"
                      // The ref inside `refresh` is what actually makes this
                      // safe: it is set synchronously, so it also covers two
                      // taps landing in one tick, which this closure's stale
                      // `refreshing` cannot see. This check is here so the
                      // refusal is VISIBLE at the button, which is what
                      // in-flight-focus.test.tsx scans for: aria-disabled stops
                      // nothing on its own, and a button carrying it with no
                      // refusal in its own block is switched off in name only.
                      // Defence in depth, not a division of labour; the earlier
                      // comment claimed the latter and was wrong.
                      onClick={() => {
                        if (refreshing) return;
                        refresh();
                      }}
                      aria-disabled={refreshing}
                      aria-busy={refreshing}
                      className={cn(
                        "rounded-none min-h-11 touch-manipulation w-full sm:w-auto text-xs uppercase tracking-wider",
                        refreshing && "pointer-events-none",
                      )}
                    >
                      {refreshing ? "Loading…" : "Load the latest version"}
                    </Button>
                    {refreshing && (
                      // Switching Add finding off without saying why is the
                      // defect this file spent a whole card removing, and the
                      // spinner alone does not say it: this form already spins
                      // that button for the spelling check and for the create,
                      // so three different waits would look identical. Visible
                      // text rather than an sr-only string, because a sighted
                      // PM watching a dimmed button needs it just as much.
                      <p id={refreshReasonId} className="text-xs">
                        Add finding is off until the latest version lands.
                      </p>
                    )}
                  </>
                )}
              </div>
            ) : (
              (() => {
                // The server's wording first, when it flags the rejection as
                // one the PM can act on. This is the only editor on the page
                // that takes a file, so it is the only one that can fail for a
                // reason the PM can fix but this client cannot name.
                //
                // Reads the hoisted `photoRejected` rather than calling
                // actionableRejection a second time. The hoisted value's own
                // docstring claims it is read once precisely so the wording,
                // the colour and the focus move cannot disagree, and a second
                // call here made that claim false the day it was written.
                const rejected = photoRejected;
                if (!rejected) {
                  return (
                    <p>
                      That did not save. Your finding is still here, so you can
                      try again.
                    </p>
                  );
                }
                return (
                  <>
                    <p>{rejected}</p>
                    {/*
                      The server says what is wrong; only this component knows
                      what to DO about it, because once a photo is attached the
                      file input is unmounted and replaced by a preview with a
                      remove button. "Try again" was called out as advice that
                      cannot work, and a diagnosis with no next step is the
                      milder version of the same thing.
                    */}
                    {/* No direction word. The photo control is the FIRST
                        field and this box renders after all six, so "below"
                        pointed the PM the wrong way, and it also contradicted
                        the focus move, which sends them upward. Directional
                        copy in a form that reflows is wrong on some viewport
                        anyway; focus is what locates the control now. */}
                    <p className="mt-2">
                      Remove the photo and attach a different one, or add the
                      finding without a photo.
                    </p>
                  </>
                );
              })()
            )}
          </div>
        )}
        {proof.phase.kind === "reviewing" && (
          <section
            aria-labelledby={proofreadLabelId}
            className="border-2 border-border p-3 space-y-3"
          >
            <h4
              id={proofreadLabelId}
              ref={proofreadHeadingRef}
              tabIndex={-1}
              className="font-mono text-xs uppercase text-muted-foreground"
            >
              Suggested corrections
            </h4>
            <p className="text-xs text-muted-foreground">
              Nothing is changed unless you say so. Add finding saves what you
              chose.
            </p>
            <ul className="space-y-2">
              {proof.phase.edits.map((edit, index) => (
                <ProofreadSuggestion
                  key={`${edit.field}-${edit.offset}-${edit.after}`}
                  edit={edit}
                  checked={proof.accepted.has(index)}
                  disabledReason={suggestionBlockedReason(index)}
                  onToggle={() => proof.toggle(index)}
                />
              ))}
            </ul>
            {proof.phase.truncated && (
              <p className="text-xs text-muted-foreground">
                There were more than we can show at once. Change any field and
                press Add finding to check the rest.
              </p>
            )}
          </section>
        )}
        {proof.phase.kind === "stale" && (
          <div
            role="status"
            ref={staleNoticeRef}
            tabIndex={-1}
            className="border-2 border-border p-3 text-sm"
          >
            <p>
              {proof.phase.count === 1
                ? "One change you chose no longer matched your text, so it was not made."
                : `${proof.phase.count} changes you chose no longer matched your text, so they were not made.`}{" "}
              Everything else was applied. Press Add finding to check again.
            </p>
          </div>
        )}
        {proof.phase.kind === "unavailable" && (
          <div role="status" className="border-2 border-border p-3 text-sm">
            <p>
              The spelling check did not run, so your finding was saved exactly
              as you typed it.
            </p>
          </div>
        )}
        <div className="flex flex-col sm:flex-row gap-2">
          <Button
            type="button"
            onClick={() => {
              if (save.kind !== "ready" || isPending || checking || refreshing)
                return;
              // Cleared where the action STARTS, not on isError falling. A save
              // that succeeds unmounts this form and a save that fails never
              // lets isError go false, so an effect watching it would render
              // the stale notice in exactly the case it is wrong: a second
              // refusal still showing "this page is up to date now".
              setRefreshed(null);
              if (proof.phase.kind === "reviewing") {
                applyAndSave();
                return;
              }
              // Nothing to suggest, or the check could not run. Both mean save
              // the text as typed, which is why run() collapses them.
              void proof
                .run(draft, () => draftRef.current)
                .then((saveNow) => {
                  if (!saveNow) return;
                  // BOTH recomputed from the current render, never from the
                  // `save` closed over at the tap.
                  //
                  // The draft, because the fields stay editable during the check
                  // on purpose, so a PM who keeps typing while it runs would
                  // otherwise have their new text silently replaced by what they
                  // had a few seconds earlier. Found by codex.
                  //
                  // The report, because its revision is what the server checks,
                  // and the check's own deadline is eight seconds. Reading it at
                  // the tap made the create refusable for a conflict that had
                  // not happened yet when the PM pressed the button, on a form
                  // whose refusal used to cost them their photo.
                  const now = newFindingSaveState(
                    reportRef.current,
                    draftRef.current,
                  );
                  if (now.kind !== "ready") return;
                  mutate({ reportId: report.id, data: now.patch });
                });
            }}
            // THE LONGEST ONE IN THE PRODUCT, and therefore the worst. This
            // button is switched off for the whole spelling check as well as
            // the create, and the check has an eight second deadline. With
            // `disabled` the tap that starts it drops focus to <body> and a PM
            // holding a phone one-handed in a warehouse loses their place for
            // all of it. The guard at the top of onClick above already refuses
            // a second press, so the attribute was never what protected this.
            // `refreshing` belongs in all three, and its absence was a race
            // rather than an oversight. The refresh exists BECAUSE the revision
            // on screen is stale, so a tap landing while it is in flight sends
            // the stale one again and is refused a second time. Worse, if a
            // background refetch had already supplied the current revision the
            // create SUCCEEDS and the older GET then writes the pre-create
            // report over the cache, hiding the new finding and inviting a
            // duplicate. The edit path switches Save off during its own reload
            // for the same reason. Raised by the cross-model review.
            aria-disabled={
              save.kind !== "ready" || isPending || checking || refreshing
            }
            aria-busy={isPending || checking || refreshing}
            className={cn(
              "rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation",
              (save.kind !== "ready" || isPending || checking || refreshing) &&
                "pointer-events-none",
              save.kind !== "ready" && !isPending && !checking && "opacity-50",
            )}
            // Two things can describe this button and only one is ever true at
            // a time: the save is blocked BEFORE a request goes out, and the
            // photo was refused AFTER one came back. Joining both ids would be
            // wrong rather than merely redundant, since `blocked` means the
            // button is disabled and there is no rejection to explain.
            //
            // The rejection half exists because the box announces itself once,
            // when it mounts. A PM on a screen reader who tabs away and back
            // then hears "Add finding, button" with nothing about why the last
            // attempt failed.
            // Three things can describe this button and only one is ever true
            // at a time: the save is blocked BEFORE a request goes out, a
            // refresh is holding it off, and the photo was refused AFTER a
            // request came back. Joining the ids would be wrong rather than
            // merely redundant, since each states a different next action.
            aria-describedby={
              save.kind === "blocked"
                ? reasonId
                : refreshing
                  ? refreshReasonId
                  : photoRejected
                    ? problemId
                    : undefined
            }
          >
            {(isPending || checking || refreshing) && (
              <Loader2
                className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            )}
            {/* The label does NOT change while suggestions are showing. The
              second tap does the same thing the first one promised, and
              renaming it to something like "Save with changes" would suggest a
              different action and make "keep what I typed" look like a
              different button somewhere else. */}
            {checking ? "Checking…" : isPending ? "Adding…" : "Add finding"}
          </Button>
          <Button
            type="button"
            variant={confirmingDiscard ? "destructive" : "outline"}
            onClick={() => {
              // ABORTING THE CHECK STAYS ON THE FIRST TAP, and that is the
              // half of the old behaviour it would have been easy to lose.
              // Cancel is live during the check on purpose: disabling it for
              // up to eight seconds would leave a PM who changed their mind
              // unable to back out of a form they are standing in a warehouse
              // holding. Under two taps, the first one still stops the check.
              proof.reset();
              // Two taps to throw away typed text, the same protocol every
              // other editor on this page has had since a mistap on the
              // adjacent button discarded a draft silently. This form was the
              // only one without it, and it is now also where text rescued
              // from a deleted finding lands, so a one-tap discard here would
              // destroy the last copy of a paragraph somebody dictated on a
              // jobsite. Nothing about that is specific to the rescue, which
              // is why the guard is not conditional on it: a PM's own typed
              // text was always worth the same protection.
              if (dirty && !confirmingDiscard) {
                setConfirmingDiscard(true);
                return;
              }
              stash.forget();
              setDraft(emptyNewFindingDraft());
              setRescued(false);
              setEditing(false);
            }}
            disabled={isPending}
            className="rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation"
          >
            {confirmingDiscard ? "Discard changes" : "Cancel"}
          </Button>
        </div>
        {/* The same announcement `EditorActions` makes, because the label and
          the colour changing are both invisible to a screen reader: without
          this the control silently becomes destructive and the next press
          throws the draft away with nothing having been said. */}
        {confirmingDiscard && (
          <p role="alert" className="text-xs font-mono text-destructive">
            Tap Discard again to throw away your changes.
          </p>
        )}
        {/* A disabled Save always states why, in text, next to it. Without this
          a PM retypes the same field twice trying to work out what is wrong. */}
        {save.kind === "blocked" && !isPending && (
          <p id={reasonId} className="text-xs text-muted-foreground">
            {save.reason}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * A thumbnail of the picked file, with its object URL released on unmount.
 *
 * Its own component so the URL's lifetime is tied to the preview being on
 * screen. createObjectURL pins the entire file in memory until revoke is
 * called, and these are photos straight off a phone camera.
 */
function PhotoPreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  const [undecodable, setUndecodable] = useState(false);

  useEffect(() => {
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    setUndecodable(false);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  if (!url) return null;

  // The browser could not decode the file, which for this product means one
  // specific thing: an iPhone HEIC opened anywhere other than Safari. Chrome
  // and Firefox have no HEIC decoder, so <img> yields a blank 64x64 box.
  //
  // Found by live QA, not by any test: naturalWidth is 0 for a HEIC and 300 for
  // a JPEG, in real Chromium, with everything else identical. Every unit test
  // passed either way, because jsdom decodes nothing and the component's code
  // path is the same.
  //
  // A blank box is the wrong message. The upload will succeed, the server
  // converts the file, and the photo appears in the report and in the PDF. What
  // the PM must not conclude, standing on a jobsite, is that their photo is
  // broken and they should go back and take it again.
  if (undecodable) {
    return (
      <div
        className="w-16 h-16 flex-shrink-0 border border-border bg-secondary flex items-center justify-center"
        title="This browser cannot preview this format. The photo itself is fine."
      >
        <ImageIcon
          className="w-5 h-5 text-muted-foreground"
          aria-hidden="true"
        />
      </div>
    );
  }

  return (
    <img
      src={url}
      // Empty alt, deliberately: the filename is already rendered as text
      // beside this, so describing the image here would make a screen reader
      // announce the same thing twice. The picture is decoration for someone
      // who cannot see it.
      alt=""
      // Explicit dimensions as well as the classes. The classes size it once
      // CSS has applied; the attributes reserve the box before the image
      // decodes, which on a phone decoding a 12MP photo is long enough for the
      // filename beside it to jump.
      width={64}
      height={64}
      // Both handlers, because a format the browser cannot decode does not
      // reliably reach onError: Chromium reports a HEIC as complete with
      // naturalWidth 0 rather than as a load failure.
      onError={() => setUndecodable(true)}
      onLoad={(e) => {
        if (e.currentTarget.naturalWidth === 0) setUndecodable(true);
      }}
      className="w-16 h-16 object-cover border border-border flex-shrink-0"
    />
  );
}
