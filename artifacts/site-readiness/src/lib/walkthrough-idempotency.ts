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
  /** See `bumpEpoch`. */
  epoch: number;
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
    input.project.kind === "existing" ? input.project.id : input.project.name,
    input.epoch,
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
 * A KEY IS SPENT WHEN THE SERVER QUEUES SOMETHING FOR IT, and this is what
 * spends it.
 *
 * Without it the fence swallows a real second walkthrough. A successful upload
 * clears the form, so a project manager who films one site, sends it, then
 * picks the SAME file again for the SAME jobsite rebuilds an identical
 * signature, sends the same key, and the server answers with the first job.
 * No second report is created and nothing says so, which is the silent discard
 * this card exists to prevent, arriving through the front door.
 *
 * ONLY ON A FRESH JOB, never on a replay. Bumping on a replay would retire the
 * key the moment it did its job, so the next press would queue the duplicate it
 * had just prevented. Not bumping leaves that signature answered by the same
 * existing job for as long as the tab lives, which is correct rather than
 * stuck: the screen tells the truth about that job, including that it has
 * already finished.
 */
export function bumpEpoch(epoch: number, duplicate: boolean): number {
  return duplicate ? epoch : epoch + 1;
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
