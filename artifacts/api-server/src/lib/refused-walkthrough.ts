/**
 * What the PM is told when the analysis provider refused the file itself.
 *
 * A SECOND SENTENCE rather than a reason appended to the first, because the
 * two describe different situations and the recovery differs. The generic
 * one, `GENERIC_FAILURE` in `job-runner.ts`, is right for a fault nobody has
 * named, where sending the same walkthrough
 * again is a reasonable thing to try. This one is right where the provider has
 * already looked at those exact bytes and said no, and where the recording
 * itself is what has to change.
 *
 * IT CARRIES NOTHING FROM THE PROVIDER, under the same rule as `GENERIC_FAILURE`. The
 * provider's own words are attacker-influenced text in a field the PM reads,
 * and they are already in the server log where an operator can find them. What
 * survives the crossing is the fact, not the quote.
 *
 * IT PRESCRIBES, WHERE `GENERIC_FAILURE` MUST NOT, and the difference is whether the
 * instruction can go stale. The generic sentence says nothing about what to do
 * because the recovery depends on whether the walkthrough is still stored,
 * which changes after this row is written. Here it cannot change: the provider
 * has already read these exact bytes and refused them, deterministically, so
 * sending the same file again is the one thing that is certain not to work
 * however long the row sits there. Without this half the PM is left with a
 * Retry control beside a sentence that does not say the recording is what has
 * to change.
 */
export const REFUSED_WALKTHROUGH =
  "This walkthrough could not be read as a video, so no report was built. " +
  "Upload a new recording.";

/**
 * Every sentence this product has ever stored for a refusal. APPEND ONLY.
 *
 * The refusal is derived from the stored sentence rather than from a column,
 * so editing `REFUSED_WALKTHROUGH` without adding its previous wording here
 * makes every row written before the edit unrecognisable, and each of those
 * rows goes back to offering a Retry that cannot succeed. There is no age
 * bound to lean on: `GET /api/jobs/:id` has no age filter, and the retention
 * sweep evicts by byte budget rather than by age, so a refused row can outlive
 * any window. Removing a member is the one edit this list must never take.
 *
 * THE COST OF A FALSE POSITIVE HERE IS STILL A DELETED WALKTHROUGH, not only a
 * suppressed control. Retention holds a refusal for a week rather than
 * unlinking it in the drain step that classifies it, so the deletion is
 * deferred rather than avoided, and a refusal the hold's byte budget cannot fit
 * is unlinked on that same pass. A sentence added here that a non-refusal could
 * also carry deletes footage a project manager could still have retried.
 */
export const REFUSAL_MESSAGES: readonly string[] = Object.freeze([
  REFUSED_WALKTHROUGH,
]);

/**
 * Did the runner store this sentence for a refused walkthrough?
 *
 * Exact equality against a member, never a prefix or a substring: the stored
 * error is a whole sentence the runner wrote, and a looser match would let a
 * future message that merely starts the same way inherit an answer that
 * suppresses the retry control.
 */
export function isRefusedWalkthroughMessage(
  stored: string | null | undefined,
): boolean {
  return stored != null && REFUSAL_MESSAGES.includes(stored);
}
