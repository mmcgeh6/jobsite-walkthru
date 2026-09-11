import { useSyncExternalStore } from "react";
import type { ReportJobStatus } from "@workspace/api-client-react";

/**
 * What a walkthrough upload is doing, for the parts of the app that outlive the
 * screen that started it.
 *
 * WHY THIS EXISTS AT ALL. `useWalkthroughUpload` has no unmount cleanup and its
 * React Query callbacks are hook-level, so an upload SURVIVES an in-app
 * navigation: the body finishes, the server queues the report, and the outcome
 * callbacks still run. What does not survive is everything those callbacks
 * paint, because `home.tsx` is gone and every `setState` lands on a dead
 * component. So the upload continues and the project manager is told nothing.
 *
 * THIS IS NOT A SECOND COPY OF THE STATE MACHINE, and the boundary is worth
 * stating because it is the thing that would rot. While `home.tsx` is mounted,
 * the hook's own `UploadState` is what paints; nothing here is read for that.
 * This store answers only what a freshly mounted component could not know: that
 * a walkthrough is still going out, and what happened to one whose screen was
 * not there to hear it.
 *
 * Shape copied from `hooks/use-toast.ts`: module state plus a listener array.
 * That store is why a success toast survives a route change, which is the same
 * problem, and it is already the pattern in this repo.
 *
 * EVERY RECORD CARRIES THE OWNER, captured when the upload starts and never
 * read live afterwards. `RequireAuth` has no identity boundary, so a session
 * that changes person re-renders the same mounted tree; `useDraftStash`
 * documents the same trap at length. A consumer that ignores records belonging
 * to somebody else cannot show one person's walkthrough to the next person
 * holding the phone.
 */

/** How an upload ended, in the terms a returning reader needs. */
export type SettledOutcome =
  /**
   * Accepted. `duplicate` means the server recognised a resend.
   *
   * IT CARRIES THE JOB, because "accepted" is not an outcome a returning reader
   * can be told about on its own. The 202 is answered the instant the body
   * lands, minutes before the analysis runs, so by the time somebody comes back
   * to the dashboard the report may be finished or failed, and a statement
   * built from this alone said "the report is building" about both.
   *
   * `status` is the server's own word in that 202, which is the last thing
   * anything authoritative said about this job. `jobId` is null for the 2xx
   * with an empty body, an existing and documented path that names no job.
   */
  | {
      kind: "accepted";
      duplicate: boolean;
      jobId: number | null;
      status: ReportJobStatus;
    }
  /**
   * It did not finish, and no bytes reached the server unanswered, so nothing
   * can have been queued. Safe to send again.
   *
   * The failure KIND below this distinction is deliberately not carried: the
   * live failure panel's controls all need the `File` a remount has lost, so a
   * returning reader gets a statement and one way forward, not that panel.
   */
  | { kind: "failed" }
  /**
   * THE BODY WAS FULLY SENT AND THE ANSWER WAS LOST, which is not the same as
   * failing and must never be told as one.
   *
   * A job may already exist. Collapsing this into `failed` was a real defect in
   * the first cut of this store: the returning statement said "your walkthrough
   * was not sent, choose the video again", which invites a second 300MB
   * transfer and a second report reaching the general contractor. That is the
   * exact outcome the idempotency key exists to prevent, undone by a sentence.
   */
  | { kind: "receipt-unknown" }
  /**
   * THE SERVER RECEIVED IT AND SAID NO, which is not "it was not sent" and must
   * never invite a resend.
   *
   * Covers a plain refusal and the 409 for a walkthrough already filed against
   * a different jobsite. `classify` separates those two for the live panel
   * because they need opposite controls, and this kind exists for the half of
   * that reasoning which still applies once the video is gone: repeating the
   * request earns the same answer, after another full transfer on a jobsite
   * link. `keySurvivesFailure` already spends the key on both, so a resend
   * mints a new one and can queue a genuine duplicate.
   */
  | { kind: "refused" }
  /** The person stopped it on purpose, or picked a different video. */
  | { kind: "stopped" };

type Started = {
  /**
   * An id from `nextUploadId()`, so a settle can only retire the attempt it
   * belongs to.
   *
   * `stop()` and `reset()` both bump the hook's own token and then abort, and
   * the abort's `onError` lands afterwards carrying the OLD one. Without a
   * fence, a stop during one upload could retire the record of the next.
   *
   * IT IS NOT THE HOOK'S ATTEMPT NUMBER, and that distinction is the whole
   * reason this is allocated here. The hook's counter is a ref initialised to
   * zero per instance, so a remount hands the new hook attempt 1 while an old
   * request is still on the wire owning attempt 1 as well. The old one settling
   * would then retire the LIVE record, releasing the unload guard and the wake
   * lock mid-transfer and telling the screen an upload finished that had not.
   */
  uploadId: number;
  ownerId: number;
  fileName: string;
  projectLabel: string;
  startedAt: number;
};

export type UploadActivity =
  | { status: "idle" }
  | (Started & { status: "uploading" })
  | (Started & { status: "settled"; outcome: SettledOutcome });

const listeners = new Set<() => void>();

/**
 * One frozen idle value, never a fresh object literal.
 *
 * The load-bearing half is `getUploadActivity`: `useSyncExternalStore` throws
 * "The result of getSnapshot should be cached" if the snapshot is a new
 * reference each call, so the idle paths must all publish this same object.
 *
 * The owner filter below returns it too, and that half is a smaller claim than
 * an earlier version of this comment made: a literal there is not a throw,
 * because it is built after the snapshot is read. It is only a new identity per
 * render, which matters to a consumer that puts the value in a dependency
 * array. Reusing the constant costs nothing and removes the question.
 */
const IDLE: UploadActivity = { status: "idle" };

let activity: UploadActivity = IDLE;

function notify(): void {
  listeners.forEach((listener) => listener());
}

function publish(next: UploadActivity): void {
  activity = next;
  notify();
}

/**
 * Who is owed an answer to "did a previous attempt reach the server", or null.
 *
 * SEPARATE FROM THE ACTIVITY ABOVE, and separate on purpose. The activity is a
 * one-shot statement: a screen shows it, acknowledges it, and it is gone. The
 * doubt is not one-shot, because a report may exist on the server for the rest
 * of the session, and it has to outlive both the acknowledgement AND the page
 * that made it. Holding it in a page's own state looks equivalent and is not:
 * this card's whole subject is a project manager leaving the dashboard, which
 * unmounts that state, so the doubt died on exactly the gesture it was written
 * to survive and the PM came back to a one-tap Generate with nothing on screen.
 *
 * Cleared only by an answer from the server. The held idempotency key fences an
 * IDENTICAL resend and nothing more, so a different jobsite or a re-encoded
 * file still queues a second report at the general contractor.
 *
 * A SET, NOT A SLOT, because a shared jobsite phone reaches two of these on an
 * ordinary afternoon: one walkthrough's answer is lost, the next person signs
 * in and theirs is lost too. Held in a single slot the second overwrites the
 * first, and the first person comes back to a one-tap Generate over a
 * walkthrough the server may already hold.
 *
 * REPLACED, NEVER MUTATED. `useSyncExternalStore` compares snapshots by
 * identity, so adding to the set in place is a change no subscriber can see.
 */
const NO_DOUBT: ReadonlySet<number> = new Set();
let receiptDoubtOwners: ReadonlySet<number> = NO_DOUBT;

export function subscribeToUploadActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUploadActivity(): UploadActivity {
  return activity;
}

/**
 * Monotonic for the life of the tab, and deliberately module scope.
 *
 * A per-hook counter cannot do this job: see `uploadId` above.
 */
let lastUploadId = 0;

export function nextUploadId(): number {
  lastUploadId += 1;
  return lastUploadId;
}

export function beginUpload(started: Started): void {
  publish({ ...started, status: "uploading" });
}

/**
 * NO PERCENTAGE LIVES HERE, and that is a measured decision rather than an
 * omission.
 *
 * A first cut published every progress sample into this store. The dashboard
 * subscribes to it, so each sample re-rendered a 1300 line component a second
 * time, on top of the re-render the hook's own state already causes. The upload
 * telemetry test caught it: a deterministic clock that reads 1000 per call went
 * from about fourteen reads across a whole upload to seven hundred and
 * thirty-one.
 *
 * Nothing needs the number. What a project manager coming back to the dashboard
 * has to know is that a walkthrough is still going out, not how far along it
 * is, and the screen they left is where the percentage lives. A live figure on
 * every screen is a real improvement and it is its own card.
 */

/**
 * Is anything still going out of this tab?
 *
 * THE ONE ANSWER, and the reason it is here rather than derived per caller.
 * The hook's `isBusy` is component state, so a remount hands the returning
 * screen a fresh `idle` while the previous attempt is still on the wire. A
 * guard armed on that is off in exactly the case it exists for: the project
 * manager comes back mid-upload, taps reload, and nothing asks.
 */
export function isUploadInFlight(): boolean {
  return activity.status === "uploading";
}

/**
 * PUBLISHED UNCONDITIONALLY, whether or not a screen was watching.
 *
 * An earlier design tried to publish only when nothing was observing the hook,
 * inferred from a ref set in an effect's cleanup. That proves the closure can
 * read the ref; it does not prove anything reached the screen, and this repo
 * already documents React 19 finishing a render and rejecting it before commit
 * when a `useSyncExternalStore` snapshot moves underneath (`auth.tsx`).
 * Publishing always and letting a COMMITTED effect acknowledge is the version
 * that cannot silently lose an outcome.
 */
export function settleUpload(uploadId: number, outcome: SettledOutcome): void {
  if (activity.status !== "uploading") return;
  if (activity.uploadId !== uploadId) return;
  const { ownerId, fileName, projectLabel, startedAt } = activity;
  // Recorded whether or not the screen that started it is still mounted: the
  // doubt belongs to the person, not to a render.
  if (outcome.kind === "receipt-unknown") {
    receiptDoubtOwners = new Set(receiptDoubtOwners).add(ownerId);
  }
  publish({
    status: "settled",
    uploadId,
    ownerId,
    fileName,
    projectLabel,
    startedAt,
    outcome,
  });
}

/**
 * A screen has shown this outcome, so nothing should show it again.
 *
 * Called from an effect, never during render, for the reason above: a render
 * that is thrown away before commit would otherwise consume an outcome the
 * project manager never saw.
 */
export function acknowledgeUploadOutcome(): void {
  if (activity.status !== "settled") return;
  publish(IDLE);
}

/**
 * Signing out drops it whatever state it is in.
 *
 * THE UPLOAD ITSELF IS NOT CANCELLED HERE, and the reason is not the one an
 * earlier version of this comment gave. It claimed the request would fail on
 * its own because its session cookie was gone; that is false. `requireAuth`
 * runs at header time, before multer consumes the body, so a request that was
 * already authorised finishes and queues its report whatever happens to the
 * session afterwards.
 *
 * It is left running deliberately: aborting a walkthrough somebody spent four
 * minutes sending, because they signed out on a shared phone, destroys their
 * work and books an interrupted body against a count that exists to decide
 * something else. What this function stops is the NEXT person being shown it.
 * See the memo for the open question of whether sign out should abort.
 */
export function clearUploadActivity(): void {
  // THE DOUBT IS NOT TOUCHED, and it was. A sign out is not an answer from the
  // server, and on a shared phone the person signing out is often not the one
  // owed an answer, so this cleared a warning that belonged to somebody who was
  // not even here. What made it look safe is that the doubt used to be a single
  // slot swept on every handover; now it is per owner and read through an owner
  // filter, so the next person is already told nothing.
  publish(IDLE);
}

/**
 * The server answered, so the question the doubt asks is settled.
 *
 * A refusal does NOT settle it: that is this attempt's answer, not the previous
 * attempt's, and the two are different questions.
 */
export function clearReceiptDoubt(ownerId: number): void {
  // Scoped, because a success can land after the tab changed hands: the answer
  // belongs to whoever was asking the question, and clearing on somebody else's
  // behalf hands the next person a one-tap resend.
  if (!receiptDoubtOwners.has(ownerId)) return;
  const next = new Set(receiptDoubtOwners);
  next.delete(ownerId);
  receiptDoubtOwners = next.size === 0 ? NO_DOUBT : next;
  notify();
}

/** Everyone owed that answer. Symmetric with `getUploadActivity`. */
export function getReceiptDoubtOwners(): ReadonlySet<number> {
  return receiptDoubtOwners;
}

/**
 * NOTHING SWEEPS THIS STORE ON A HANDOVER, and that is the decision rather
 * than an omission.
 *
 * A sweep lived here, dropping every record that did not belong to the person
 * a session probe had just confirmed. It ran from `noteSessionConfirmed`,
 * which is the single place a tab learns who it belongs to and therefore runs
 * on EVERY confirmation, the ordinary background focus probe included. So a
 * record was retired one probe after it settled, and the project manager who
 * sent the walkthrough came back to a screen with nothing on it: no outcome,
 * and no warning that a report might already exist.
 *
 * What protects the next person instead is the owner filter on the two hooks
 * below. A record belonging to somebody else reads as nothing at all, which is
 * the same guarantee without destroying the answer its owner is owed.
 *
 * ONE SLOT STILL, so an unread outcome survives the handover and no longer than
 * the next walkthrough sent from this tab, which replaces it. The doubt is the
 * half that had to outlive that, and it does: it is a set keyed by owner and
 * nothing but the server's own answer takes an entry out of it.
 * `UploadLifecycle` reads unfiltered on purpose: the unload prompt and the wake
 * lock follow the transfer, whoever it belongs to.
 */

/** The whole store, for a test that needs a clean slate. */
export function resetUploadActivityForTest(): void {
  activity = IDLE;
  lastUploadId = 0;
  receiptDoubtOwners = NO_DOUBT;
  // The VALUE only. Clearing the listener set would silently unsubscribe any
  // component that outlives the reset, which turns a real subscription bug into
  // a green test rather than a red one.
}

/**
 * The activity belonging to `ownerId`, or idle.
 *
 * The filter is here rather than at each call site so a consumer cannot forget
 * it: a record belonging to somebody else must read as nothing at all, not as
 * an upload this person can act on.
 */
export function useUploadActivity(ownerId: number | null): UploadActivity {
  const current = useSyncExternalStore(
    subscribeToUploadActivity,
    getUploadActivity,
    getUploadActivity,
  );
  if (current.status === "idle") return current;
  if (ownerId === null || current.ownerId !== ownerId) return IDLE;
  return current;
}

/**
 * Whether `ownerId` is owed an answer about a walkthrough that may already have
 * been received.
 *
 * A boolean rather than the id, so the snapshot is a primitive and
 * `useSyncExternalStore` has nothing to complain about.
 */
export function useReceiptDoubt(ownerId: number | null): boolean {
  const doubted = useSyncExternalStore(
    subscribeToUploadActivity,
    getReceiptDoubtOwners,
    getReceiptDoubtOwners,
  );
  return ownerId !== null && doubted.has(ownerId);
}

/**
 * Is a walkthrough going out of this tab for somebody who is not `viewerId`?
 *
 * A BOOLEAN RATHER THAN THE RECORD, so nothing downstream can paint the file
 * name or the jobsite it carries. The person holding the phone needs one fact,
 * that the tab is busy and closing it would lose somebody's work, and nothing
 * else about a walkthrough that is not theirs.
 *
 * It is answered from the STORE rather than from `useWalkthroughUpload`,
 * because the case that needs it survives a remount: the newcomer taps How To
 * and comes back, so the hook is fresh and idle while the body is still on the
 * wire.
 */
export function useForeignUploadInFlight(viewerId: number | null): boolean {
  const current = useSyncExternalStore(
    subscribeToUploadActivity,
    getUploadActivity,
    getUploadActivity,
  );
  return (
    current.status === "uploading" &&
    viewerId !== null &&
    current.ownerId !== viewerId
  );
}
