import type { DropboxSync } from "@workspace/api-client-react";

type State = DropboxSync["state"];

/**
 * The two questions other screens ask about a report's delivery.
 *
 * THEY LIVE HERE BECAUSE THE COMPILER COULD NOT SEE THEM WHERE THEY WERE. Both
 * were written inline as `state === "pending" || state === "retrying" || ...`
 * chains, in `rename-project.tsx` and `delete-report.tsx`. A chain like that
 * accepts a new state silently: adding `failing` to the contract left both
 * answering FALSE for it, so a rename lost its delivery caveat and a delete
 * stopped warning that it cancels one, with nothing red anywhere. The panel's
 * own two tables are `Record<State, ...>` and were forced to grow; these were
 * the same decision written in a form that forces nothing.
 *
 * So they are tables too, which is this file's whole idea. `satisfies
 * Record<State, boolean>` makes a missing key and an unknown key both compile
 * errors, so adding a state to `openapi.yaml` stops this file building until
 * somebody decides which side of each question it falls on. Written as
 * switches first; tables are shorter, match the panel, and put the one
 * disagreement below where a reader can see it rather than diff it.
 *
 * TWO TABLES RATHER THAN ONE, and they differ in exactly one row. Collapsing
 * them would be the tidier-looking mistake: `stuck` is unsettled (what the
 * client holds is not what the report says) but is NOT coming (nothing moves
 * it without a push), and the two callers need opposite answers for it.
 */

/**
 * Is what the client holds different from what this report now says?
 *
 * Used where a change would alter what eventually goes out, so `stuck` counts:
 * it is not moving today, but a push later delivers whatever the report says
 * by then, including a rename made now.
 */
const IS_UNSETTLED = {
  pending: true,
  retrying: true,
  failing: true,
  stuck: true,
  off: false,
  excluded: false,
  synced: false,
} satisfies Record<State, boolean>;

/**
 * Is a delivery going to arrive on its own, with nobody doing anything?
 *
 * `failing` is TRUE here, and it is the whole reason this file exists. The
 * sweeper still lists, claims and tries a failing report on its own timer;
 * what changed is only that calling it a wait stopped being honest. Treating
 * it like `stuck` would mean a delete silently cancelling a delivery that
 * really was coming, which is the case the delete confirmation exists to name.
 */
const IS_STILL_COMING = {
  pending: true,
  retrying: true,
  failing: true,
  stuck: false,
  off: false,
  excluded: false,
  synced: false,
} satisfies Record<State, boolean>;

/**
 * TRUE for a state this bundle has never heard of, and the direction is a
 * decision rather than a fallback.
 *
 * The contract says to expect one: the API deploys before the static site, so
 * every state added after this build ships arrives here first. `false` is the
 * tempting answer and it is wrong, because it withholds the caveat, which is
 * the exact regression this file was created to fix, and withholds it before
 * an IRREVERSIBLE delete. The costs are not symmetric: a caveat shown for a
 * delivery that was not coming is a sentence a PM reads and ignores, while
 * silence is a delivery cancelled without warning.
 *
 * The `??` is NOT redundant even though the lookup is typed as `boolean`. The
 * type describes what this build knows; the value arrives over the wire from a
 * server that may know more. Deleting it is a silent behaviour change, not a
 * simplification.
 */
function classify(table: Record<State, boolean>, state: State): boolean {
  return table[state] ?? true;
}

export function deliveryIsUnsettled(state: State): boolean {
  return classify(IS_UNSETTLED, state);
}

export function deliveryIsStillComing(state: State): boolean {
  return classify(IS_STILL_COMING, state);
}
