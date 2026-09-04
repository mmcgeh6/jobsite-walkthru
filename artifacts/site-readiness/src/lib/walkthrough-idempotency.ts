/**
 * Deciding when two Generate presses are the SAME submission.
 *
 * The server refuses to queue a second report for a key it has already
 * accepted. That guarantee is only worth what this file is worth: the key has
 * to stay the same across a resend, and it has to change the moment the project
 * manager means something different.
 *
 * A PURE MODULE, and the mint is a parameter. Both are for testing rather than
 * taste: branching inlined into a component cannot be driven directly, this
 * repository has already had a `Math.round` survive a mutation run for exactly
 * that reason, and `crypto.randomUUID` is not something to depend on being
 * present in jsdom.
 */

import { ownerPrefix } from "./draft-stash";

export type SubmissionProject =
  | { kind: "existing"; id: number }
  | { kind: "new"; name: string };

export type SubmissionInput = {
  /**
   * Deliberately NOT the `File` object. Picking the same video again yields a
   * NEW `File`, so object identity would mint a new key on the ordinary Remove
   * File and re-pick recovery, which is precisely the path the fence is for.
   * The two readings are indistinguishable in a test that builds one `File` and
   * reuses it, and opposite on a phone.
   */
  file: { name: string; size: number; lastModified: number };
  project: SubmissionProject;
};

export type MintedKey = { signature: string; key: string };

/**
 * THE PROJECT IS ENCODED THE WAY THE SERVER STORES IT, by id for an existing
 * jobsite and by the raw trimmed name for a new one, and it deliberately does
 * NOT go through `normaliseProjectName`.
 *
 * Two reviewers reached opposite conclusions about this and both were right
 * about what they saw. Reusing that helper avoids a second hand-rolled naming
 * rule, which is real. But it is the wrong rule here, twice over. It is
 * deliberately WIDER than equality, folding case, curly apostrophes and runs of
 * whitespace, because its job is marking two rows a human cannot tell apart,
 * and this product explicitly allows two distinct jobsites to share a name. So
 * it would give two legitimately different new jobsites one key. And the route
 * compares with a plain `.trim()`, so a replay differing only in apostrophe
 * form would keep its key while naming a different stored string, and the
 * server would answer 409 on an ordinary path.
 *
 * Encoding what the server stores means the two cannot disagree, and no second
 * naming rule is written. The cost is that retyping a new jobsite's name with
 * different capitalisation mints a new key. That is the safe direction: a
 * slightly narrower fence beats a refusal a project manager cannot act on.
 *
 * `JSON.stringify` of a tuple rather than joined strings, because a file name
 * can contain any delimiter that would otherwise be picked.
 */
export function submissionSignature(input: SubmissionInput): string {
  return JSON.stringify([
    input.file.name,
    input.file.size,
    input.file.lastModified,
    input.project.kind,
    // TRIMMED, because the route stores `newProjectName.trim()`. Without this
    // the two disagree in the one direction that costs a report: a resend whose
    // typed name differs only by a trailing space builds a different signature,
    // mints a different key, and queues a SECOND job against the very same
    // stored jobsite. The whole rule of this module is to encode what the
    // server stores, and this was the one place it did not.
    input.project.kind === "existing"
      ? input.project.id
      : input.project.name.trim(),
  ]);
}

/**
 * The key for this submission: the one already held when nothing has changed,
 * a fresh one when something has.
 */
export function keyForSubmission(
  held: MintedKey | null,
  signature: string,
  mint: () => string,
): MintedKey {
  if (held && held.signature === signature) return held;
  return { signature, key: mint() };
}

/**
 * A KEY IS HELD ONLY WHILE THE OUTCOME IS UNKNOWN. This decides when to let go.
 *
 * That single sentence is the whole lifecycle, and it replaced a submission
 * counter that tried to say the same thing in a way that was wrong at both
 * ends. The counter retired a key when a job was queued and kept it on a
 * replay, which meant a project manager who genuinely filmed the same jobsite
 * twice could never send the second walkthrough from that tab: same file
 * metadata, same jobsite, same key, and the server kept answering with the
 * first job. It also never retired the key after a 409, so the "Choose Video
 * Again" recovery re-sent the same conflicting key and earned the same 409.
 *
 * The key exists to answer one question: did the server receive the previous
 * attempt? Once the server has ANSWERED, in any way at all, that question has
 * an answer and the key has done its job. Only a transport failure leaves it
 * open, and that is exactly the case the fence is for.
 */
export function keySurvivesFailure(kind: string): boolean {
  // The server ANSWERED in each of these, so the question is settled and the
  // key is spent. `jobsite-conflict` matters most: its recovery is choosing the
  // video again, and holding the key through that would re-send the same
  // conflicting key and earn the same 409, after another full upload.
  const answered = ["refused", "jobsite-conflict", "unauthorized"];
  return !answered.includes(kind);
}

/**
 * THE HELD KEY OUTLIVES THE PAGE, and it has to.
 *
 * The failure this whole card fences is a phone that lost signal, locked, or
 * backgrounded Safari mid-transfer. That is also precisely when the browser
 * discards the tab. A key living only in component state is therefore forgotten
 * in the highest-probability variant of the exact scenario it exists for: the
 * project manager reopens the page, picks the same video, and the server sees
 * an unrelated submission and queues the duplicate.
 *
 * sessionStorage rather than localStorage, matching `draft-stash.ts`: this is
 * per-tab and should die with the tab, and a key surviving on a shared phone
 * into somebody else's session would be worse than losing it.
 *
 * IN THE DRAFT STASH'S OWN NAMESPACE, deliberately, rather than a private
 * prefix beside it. This is per-person session data on a phone that gets handed
 * around, which is exactly the problem that module's sweep already solves: it
 * drops everyone else's entries when a session is confirmed and all of them on
 * sign out. A separate prefix would have been invisible to that sweep, so one
 * project manager's key would sit in the tab through the next person's session,
 * and the second sweep it would have needed would have had to rediscover all
 * five of the load-bearing properties documented over there.
 *
 * Every access is wrapped, for the reason `draft-stash.ts` states at length:
 * sessionStorage THROWS rather than returning null in Safari private mode and
 * wherever site data is blocked, and this is a phone product.
 */
const stashKey = (userId: number) =>
  `${ownerPrefix(userId)}walkthrough-idempotency`;

function safely<T>(work: () => T, fallback: T): T {
  try {
    return work();
  } catch {
    return fallback;
  }
}

export function readHeldKey(userId: number): MintedKey | null {
  return safely(() => {
    const raw = window.sessionStorage.getItem(stashKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MintedKey>;
    // Validated rather than cast. A malformed entry, from an older shape or a
    // hand-edited store, would otherwise become a `key: undefined` on the wire
    // and 400 every upload with nothing explaining why.
    return typeof parsed?.signature === "string" &&
      typeof parsed?.key === "string"
      ? { signature: parsed.signature, key: parsed.key }
      : null;
  }, null);
}

export function writeHeldKey(userId: number, held: MintedKey): void {
  safely(
    () => window.sessionStorage.setItem(stashKey(userId), JSON.stringify(held)),
    undefined,
  );
}

export function clearHeldKey(userId: number): void {
  safely(() => window.sessionStorage.removeItem(stashKey(userId)), undefined);
}

/**
 * Spend the held key only if it is still the one this attempt sent.
 *
 * COMPARE AND CLEAR, NEVER CLEAR BLIND, because the spend now happens in the
 * upload hook's callbacks and those outlive the attempt that registered them.
 * Two ways a blind clear takes the wrong key. A superseded attempt settles
 * after the person picked a different video, and clears the key the new attempt
 * is relying on. And a 401 co-occurs with the tab changing hands, so the id
 * captured at the start could be used to delete the key of whoever is holding
 * the phone now, removing their duplicate fence rather than the old one.
 *
 * `userId` is the owner captured when the upload STARTED, never read live.
 */
export function clearHeldKeyIfMatches(userId: number, key: string): void {
  const held = readHeldKey(userId);
  if (!held || held.key !== key) return;
  clearHeldKey(userId);
}

/** `crypto.randomUUID` where it exists, and a bounded fallback where it does not. */
export function mintKey(): string {
  const cryptoRef = globalThis.crypto;
  if (cryptoRef && typeof cryptoRef.randomUUID === "function") {
    return cryptoRef.randomUUID();
  }
  // Only the character class the contract accepts. Reached in test
  // environments and in a browser served over plain http, where `crypto` is
  // unavailable rather than partially present.
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}
