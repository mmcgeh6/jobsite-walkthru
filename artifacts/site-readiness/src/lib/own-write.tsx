import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getGetReportQueryKey, type Report } from "@workspace/api-client-react";
import type { OwnWriteEvent } from "./report-editing";

/**
 * "This page just wrote the report", announced to every editor open on it.
 *
 * ## Why this exists
 *
 * All four editors on a report share ONE revision and each freezes it when it
 * opens, so anything that bumps the revision while an editor sits open makes
 * that editor's next save refuse. Including things the project manager did
 * themselves on the same page: saving another section, adding a finding,
 * deleting one, choosing an alternate frame, turning a screenshot the right way
 * up, putting the original picture back.
 *
 * The ordinary shape is one editor open while the PM works somewhere else on
 * the page: open the summary, scroll down, fix a finding or straighten its
 * picture, come back and tap Save. Refused, for a change they just made.
 *
 * **The three picture controls are NOT the "inside the editor" case, and an
 * earlier version of this comment said they were.** `FindingEditor` renders
 * its children only in the `!editing` branch, so a finding's own picture
 * controls are unmounted while that finding's editor is open, and
 * `report-detail.tsx` says out loud that they were put on the read-only card
 * for exactly this reason. What they refused was every OTHER editor on the
 * page, plus the narrower case of a picture write still in flight when the PM
 * taps Edit on that same card.
 *
 * An editor cannot tell those apart on its own, because the cache looks
 * identical whether a save landed or a background refetch delivered somebody
 * else's edit. Only the code that made the write knows it made it. That is the
 * whole reason for a broadcast rather than an effect watching the report.
 *
 * ## Why a context rather than a module-level bus
 *
 * Module state outlives a test FILE in vitest, which this package has already
 * been bitten by, and a bus would make "a background refetch must never advance
 * anything" impossible to prove in isolation.
 *
 * ## Why not the query cache's own `manual` flag
 *
 * `@tanstack/query-core` marks a `setQueryData` write as `manual` on the cache
 * event, and the field does exist in the installed 5.100.9, so "this page wrote
 * it" could be read off the cache with no provider and no threading.
 *
 * **The decisive reason it does not work is not the flag, it is what a cache
 * event carries.** A cache subscriber is handed the report that ARRIVED and
 * nothing else. It cannot know `fromRevision`, the `expected_revision` the
 * REQUEST sent, so the strongest rule it could implement is
 * `updated.revision === current.revision + 1`. That is weaker than guards 4 and
 * 5 together, and weaker in the direction that costs somebody their work: it
 * advances on `current = 4, fromRevision = 2, updated = 5`, which is a write
 * that skipped over a revision this editor never saw, and which guard 5
 * refuses. Do not revisit this on the strength of the flag alone.
 *
 * The flag is a second, smaller objection: it is an optional field on a
 * semi-internal action type, so a minor bump could drop it and turn this into
 * a no-op, or worse into an advance on every refetch. Making that safe would
 * need a behavioural pin plus an exact-version assertion, the way
 * `@google/genai` is pinned in the API package.
 */

type Listener = (event: OwnWriteEvent) => void;

interface Broadcast {
  subscribe: (listener: Listener) => () => void;
  publish: (event: OwnWriteEvent) => void;
}

const OwnWriteContext = createContext<Broadcast | null>(null);

/**
 * Wrap everything on the report page that can write the report, and everything
 * that holds a frozen revision. In practice that is the whole page body.
 *
 * NOT keyed by report id, deliberately. The page is reused across report ids
 * without remounting, so a late response from the previous report would reach
 * this provider either way; the defence is that every event carries its
 * `reportId` and `advanceOnOwnWrite` refuses one that is not the listener's
 * own. Keying the provider as well would hide that guard rather than help it,
 * and the guard is the half that has a test.
 */
export function OwnWriteProvider({ children }: { children: ReactNode }) {
  const listeners = useRef<Set<Listener>>(new Set());
  const value = useMemo<Broadcast>(
    () => ({
      subscribe: (listener) => {
        listeners.current.add(listener);
        return () => {
          listeners.current.delete(listener);
        };
      },
      // Over a COPY, and the reason is narrower than it looks. A Set iterator
      // handles DELETION of the entry it is on, so removing a listener mid
      // announcement does not skip the next one; an earlier comment here
      // claimed it did, and a test written against that claim proved nothing.
      // Measured: dropping the copy left the whole suite green.
      //
      // What the copy actually fixes is the other direction. A listener ADDED
      // while an announcement is in flight is visited by a live iterator, and
      // that listener belongs to an editor which opened after this write and
      // has already frozen a pair that accounts for it. Hearing it is a stale
      // event delivered to a fresh baseline. The copy makes the audience of one
      // announcement exactly the audience at the moment it started.
      publish: (event) => {
        for (const listener of [...listeners.current]) listener(event);
      },
    }),
    [],
  );
  return (
    <OwnWriteContext.Provider value={value}>
      {children}
    </OwnWriteContext.Provider>
  );
}

/**
 * THROWS without a provider, and that is the point.
 *
 * A tree that forgot the provider would otherwise reinstate the defect this
 * module exists to fix, silently, past a clean typecheck and a green suite:
 * every listener would simply never hear anything and every editor would keep
 * refusing its own PM. The loud version costs one wrapper in a test harness.
 *
 * For the same reason the provider belongs in each test file's OWN harness and
 * never in the shared `src/test/utils.tsx` render helpers. Putting it there
 * would make a tree that forgot it pass every component test, which is exactly
 * what this throw is for. That file already carries the same warning about the
 * draft stash, written after two files were found exercising all four editors
 * with the stash inert.
 */
function useBroadcast(): Broadcast {
  const broadcast = useContext(OwnWriteContext);
  if (broadcast === null) {
    throw new Error(
      "useOwnWriteListener and useCommitOwnWrite need an OwnWriteProvider above them",
    );
  }
  return broadcast;
}

/**
 * Hear every write this page makes, while `enabled`.
 *
 * `enabled` is how an editor subscribes only while it is OPEN. A closed
 * editor's frozen pair is its first render's, which is a value nothing should
 * be comparing against, and a report with eleven findings would otherwise run
 * eleven key computations per write, each a linear scan plus a stringify of a
 * field capped at 5000 characters, on the phones this product runs on. The cost
 * is one missed advance if a write lands between the tap that opens an editor
 * and the effect that subscribes, which is a tap.
 *
 * The listener is held in a ref rather than in the dependency array. It is a
 * fresh closure every render and this page re-renders on every background
 * refetch, so a dependency on it would unsubscribe and resubscribe constantly.
 */
export function useOwnWriteListener(listener: Listener, enabled: boolean) {
  const broadcast = useBroadcast();
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => {
    if (!enabled) return;
    return broadcast.subscribe((event) => latest.current(event));
  }, [broadcast, enabled]);
}

/**
 * The response body, or null when the write answered 204.
 *
 * 204 means the write COMMITTED and the report could not be read back, so there
 * is nothing to seed and nothing to compare a section against. The generated
 * success type is `Report | void` for exactly that reason.
 *
 * The shape check rather than a bare truthiness test: some call sites already
 * spelled it this way and one spelled it `if (updated)`. One spelling, here,
 * so the branch cannot drift between them.
 */
export function bodyOrNull(updated: Report | void): Report | null {
  return updated && typeof updated === "object" && "revision" in updated
    ? updated
    : null;
}

/**
 * The only way to write the report detail cache. Six call sites use it, which
 * is every mutation on this page that moves the report's revision.
 *
 * The source rule beside it enforces the SEEDING half: nothing else may call
 * `setQueryData` on the detail key. A mutation that bumped the revision and
 * merely invalidated would be invisible to that scan, so it is worth knowing
 * that none is left. `RestoreOriginalFrame` was the last one and was converted
 * after the design review pointed out that two of the three picture controls
 * announcing and one not is worse for a PM than none of them announcing.
 *
 * Three things happen in a fixed order, and the order is the design:
 *
 * 1. **Cancel older detail fetches.** A GET that READ the report before this
 *    write committed is free to land afterwards and put the cache back a
 *    revision. `rotate-screenshot.tsx` already did this and its comment names
 *    the consequence: "the PM's next edit is refused for a revision they never
 *    saw move", which is this module's own defect arriving through a stale
 *    read. A paused fetch is parked rather than dropped, so this covers the
 *    offline case too.
 *
 * 2. **Publish, BEFORE seeding.** This removes an ordering question rather than
 *    arguing about it. Each editor computes its save object during render from
 *    the frozen pair, and the click handler sends the object from the last
 *    committed render, so a publish landing after the render that `setQueryData`
 *    triggers would be invisible until the render after that. Publishing first
 *    means every listener has moved its ref before any cache observer can be
 *    notified.
 *
 * 3. **Seed, or invalidate when there is no body.** Seeding rather than
 *    invalidating because the response IS the new report, and waiting for a
 *    second GET on a jobsite connection leaves the PM looking at the old value
 *    with no confirmation.
 *
 * What it deliberately does NOT do is invalidate the report list and the stats
 * header, or remove the frame strip. Those are per-call-site concerns and most
 * of the sites do not want them; folding them in here would add two refetches
 * to every finding save on a metered connection, which is a behaviour change
 * wearing a refactor's clothes. No count here: the population is pinned in
 * `own-write-sites`, and a second copy of a number is how the two disagree.
 *
 * ## `reportId` is an ARGUMENT, not something this hook closes over
 *
 * It looks like it belongs on the hook, and that spelling is unsafe. React
 * Query hands a resolving mutation the options from the LATEST render, so a
 * write still in flight for report A resolves into a callback bound to whatever
 * report the page is showing now. This page is reused across report ids without
 * remounting, so "now" can be report B.
 *
 * With the id closed over, A's response would be published as a B event and
 * seeded under B's cache key. The event would then pass every guard in
 * `advanceOnOwnWrite`, because it would be correctly labelled B and B's editors
 * would have no way to know otherwise: two reports collide on a section key
 * trivially, `actionItemsKey` being "[]" for both when neither has action
 * items. A B editor could then save against A's revision and the server would
 * accept it, which is the one outcome this whole design exists to make
 * impossible.
 *
 * So the id comes from the mutation's own `variables` at every call site, which
 * is the request's id and cannot drift. Raised by the cross-model review.
 */
export function useCommitOwnWrite() {
  const broadcast = useBroadcast();
  const queryClient = useQueryClient();
  return useCallback(
    async (reportId: number, fromRevision: number, updated: Report | null) => {
      // A body belonging to a different report is not a body. Nothing should be
      // able to produce one now that the id comes from `variables`, which is
      // exactly why it is worth refusing rather than trusting: seeding it would
      // put another report under this key, and the cheap safe answer is the
      // no-body branch, which refetches and advances nobody.
      const body = updated && updated.id === reportId ? updated : null;
      const queryKey = getGetReportQueryKey(reportId);
      await queryClient.cancelQueries({ queryKey });
      broadcast.publish({ reportId, fromRevision, updated: body });
      if (body) {
        queryClient.setQueryData(queryKey, body);
      } else {
        queryClient.invalidateQueries({ queryKey });
      }
    },
    [broadcast, queryClient],
  );
}
