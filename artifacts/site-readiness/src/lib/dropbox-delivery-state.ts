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
 * The `never` assignment in each default arm is the fix. Add a state to
 * `openapi.yaml` and this file stops compiling until somebody decides which
 * side of each question it falls on, which is the only place that decision can
 * be made correctly.
 *
 * TWO PREDICATES RATHER THAN ONE, and they disagree about exactly one state.
 * Collapsing them would be the tidier-looking mistake: `stuck` is unsettled
 * (its content is not what the client holds) but is NOT coming (nothing will
 * move it without a push), and the two callers need opposite answers for it.
 */

/**
 * Is what the client holds different from what this report now says?
 *
 * Used where a change would alter what eventually goes out, so `stuck` counts:
 * it is not moving today, but a push later delivers whatever the report says
 * by then, including a rename made now.
 */
export function deliveryIsUnsettled(state: State): boolean {
  switch (state) {
    case "pending":
    case "retrying":
    case "failing":
    case "stuck":
      return true;
    case "off":
    case "excluded":
    case "synced":
      return false;
    default: {
      // A newer server than this bundle. Answering FALSE is the safe direction
      // for both callers: it withholds a caveat rather than inventing one
      // about a state this build cannot describe.
      const unreachable: never = state;
      return Boolean(unreachable) && false;
    }
  }
}

/**
 * Is a delivery going to arrive on its own, with nobody doing anything?
 *
 * `failing` is TRUE here, and it is the whole reason this function exists. The
 * sweeper still lists, claims and tries a failing report on its own timer; what
 * changed is only that calling it a wait stopped being honest. Treating it like
 * `stuck` would mean a delete silently cancelling a delivery that really was
 * coming, which is the case the delete confirmation exists to name.
 */
export function deliveryIsStillComing(state: State): boolean {
  switch (state) {
    case "pending":
    case "retrying":
    case "failing":
      return true;
    case "off":
    case "excluded":
    case "synced":
    case "stuck":
      return false;
    default: {
      const unreachable: never = state;
      return Boolean(unreachable) && false;
    }
  }
}
