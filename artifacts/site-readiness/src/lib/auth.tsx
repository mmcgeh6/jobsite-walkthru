import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle } from "lucide-react";
import {
  useGetCurrentUser,
  useLogout,
  getGetCurrentUserQueryKey,
} from "@workspace/api-client-react";
import { Spinner } from "@/components/ui/spinner";
import { RetryButton } from "@/components/retry-button";
import {
  isRetryingAfterFailure,
  isSettledClientError,
  shouldRetryQuery,
} from "@/lib/query-retry";
import { clearAllDrafts, clearDraftsExcept } from "./draft-stash";
import { clearUploadActivity } from "./upload-activity";

/**
 * How long the session probe waits before giving up, and how long the whole
 * check can take.
 *
 * THESE NUMBERS ARE THE FEATURE, not tuning. The app default is three retries
 * with React Query's exponential backoff (1s, 2s, 4s), so inheriting it here
 * would make the worst case `4 x deadline + 7s`: on this 6 second deadline, a
 * 31 second full page spinner in place of a bug that at least failed fast. The
 * probe therefore carries its OWN budget.
 *
 * WORST CASE AS CONFIGURED IS 13 SECONDS, and an earlier version of this
 * comment said 7, which was wrong in the way comments are usually wrong: it
 * described the cases I had thought of. A deadline expiry is not retried at all
 * (`shouldRetryQuery` declines it), so a hang is 6 seconds, and a connection
 * that drops instantly and then hangs is about 7. But a failure can be BOTH
 * slow and not a deadline expiry, which is the case that was missed: a 5xx from
 * a service still starting up, a TCP reset mid flight, a CORS failure after a
 * slow preflight. That attempt can burn nearly the whole 6 seconds, get its one
 * retry after the flat second, and the retry can then hang for 6 more. So
 * `2 x PROBE_TIMEOUT_MS + PROBE_RETRY_DELAY_MS`. Found by the performance
 * specialist, which is also why the spinner escalates at 4 seconds rather than
 * staying silent for whichever of these it turns out to be.
 *
 * ONE CASE IS STILL UNBOUNDED and is stated rather than fixed: React Query's
 * `canContinue` requires `focusManager.isFocused()`, which `networkMode` does
 * not affect. A phone that locks during the retry delay pauses the retry until
 * it comes back. That is the platform behaving sensibly, and the person is not
 * looking at the screen while it happens.
 */
const PROBE_TIMEOUT_MS = 6_000;
const PROBE_RETRY_DELAY_MS = 1_000;
const MAX_PROBE_RETRIES = 1;

/**
 * Longer than the probe because a person is watching it and has just typed a
 * password. No retry: mutations do not retry by default, and a login is not
 * idempotent, so resending one is not a free action.
 */
export const LOGIN_TIMEOUT_MS = 12_000;

/** Signing out must not hang either. See `useLogoutAction`. */
const LOGOUT_TIMEOUT_MS = 8_000;

/** When the spinner stops being silent about how long it has been trying. */
const SPINNER_ESCALATES_AFTER_MS = 4_000;

function shouldRetryProbe(failureCount: number, error: unknown): boolean {
  return (
    failureCount < MAX_PROBE_RETRIES && shouldRetryQuery(failureCount, error)
  );
}

/**
 * Options every caller of the session probe shares.
 *
 * `networkMode: "always"` IS LOAD BEARING AND LOOKS LIKE A DETAIL. React Query's
 * default mode gates on `onlineManager.isOnline()`, and
 * `query-core/build/modern/retryer.js` shows what that means: `start()` calls
 * `pause().then(run)` rather than `run()`, so **the query function is never
 * invoked at all**. No request, no error, no deadline, because `customFetch`
 * was never reached. The query just sits at pending with `fetchStatus` paused,
 * which meant the old guard's `!data?.user` sent the PM to the sign in screen
 * instantly and every mechanism in this file would have been inert in exactly
 * the case the card was written about. Attempting the request and failing
 * honestly is strictly better than not attempting it.
 *
 * `retry` is deliberately NOT the app wide policy: see the budget above.
 *
 * NOTHING MAY EVER PUT A `signal` IN `request`. The generated query function
 * calls `getCurrentUser({ signal, ...requestOptions })`, spreading these
 * SECOND, so a signal here would silently replace React Query's own
 * cancellation signal. `auth.test.tsx` asserts the key is absent.
 */
export const AUTH_QUERY_OPTIONS = {
  query: {
    queryKey: getGetCurrentUserQueryKey(),
    retry: shouldRetryProbe,
    retryDelay: PROBE_RETRY_DELAY_MS,
    networkMode: "always",
    staleTime: 60 * 1000,
  },
  request: { timeoutMs: PROBE_TIMEOUT_MS },
} as const;

/**
 * The full page wait, which now says how it is going.
 *
 * IT ESCALATES RATHER THAN SITTING SILENT. Even bounded, this is the longest
 * thing between a project manager and their work, and a spinner
 * with no words is the purest form of the complaint in this card's title. The
 * text CHANGES rather than appearing, because a live region only announces on
 * change; a region mounted already populated is announced inconsistently, which
 * `error-panel.tsx` records with iOS VoiceOver as the known silent case. So the
 * first line is not guaranteed to be spoken and the escalation is.
 */
function FullPageSpinner() {
  const [takingLong, setTakingLong] = useState(false);

  useEffect(() => {
    const timer = setTimeout(
      () => setTakingLong(true),
      SPINNER_ESCALATES_AFTER_MS,
    );
    return () => clearTimeout(timer);
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      className="min-h-screen flex flex-col items-center justify-center gap-4 bg-background px-6 text-center"
    >
      <Spinner
        className="w-8 h-8 text-primary motion-reduce:animate-none"
        aria-hidden="true"
      />
      <p
        data-session-check="message"
        className="font-mono text-sm text-muted-foreground text-balance"
      >
        {takingLong
          ? "Still checking your session. Check your signal."
          : "Checking your session…"}
      </p>
    </div>
  );
}

/**
 * Shown when the session could not be CHECKED, which is not the same as being
 * signed out and must not look like it.
 *
 * NOT `ErrorPanel`, though it copies its decisions. That component hardcodes
 * "Return to Dashboard" as the way out, and the dashboard is precisely what
 * this gate is refusing to render, so the button would loop.
 *
 * IT OFFERS TWO WAYS OUT, not one. Retry is for the ordinary case, a signal
 * that will come back. The sign in link is for the case that is easy to forget:
 * this branch is also reached by somebody who is not signed in at all, whenever
 * the probe fails with anything other than a 401 (the API down, a 502 mid
 * deploy, a CORS failure). With only a Retry, that person is stuck behind a
 * check that will never pass and would have to edit the URL by hand.
 *
 * FOCUS MOVES TO THE HEADING ON MOUNT, the same mechanism and for the same
 * reason as `error-panel.tsx`: this box replaces the whole page, so a keyboard
 * or screen reader user otherwise has no idea it arrived, and moving focus is
 * deterministic where announcing a pre-populated region is not.
 *
 * THE WAY OUT IS NOT AN OUTLINE BUTTON. `error-panel.tsx` measured that pairing
 * on this exact tinted ground at 4.00:1 under a press, below the floor
 * `index.css` pins. The Retry is the filled variant, which carries its own
 * surface, and the secondary way out is a text link rather than a second
 * button, so nothing paints a transparent control on this background.
 */
function SessionUnavailable({
  onRetry,
  isRetrying,
}: {
  onRetry: () => void;
  isRetrying: boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4 py-10">
      <div
        data-session-panel="box"
        className="w-full max-w-sm bg-destructive/10 text-destructive border-2 border-destructive p-6 text-center"
      >
        <div className="flex justify-center mb-4">
          <AlertCircle className="h-8 w-8" aria-hidden="true" />
        </div>
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-xl font-bold uppercase tracking-wider text-balance break-words mb-2"
        >
          Could not check your sign in
        </h1>
        <p className="font-mono text-sm break-words">
          Check your signal. You have not been signed out, and nothing has been
          lost.
        </p>
        <RetryButton
          variant="default"
          isRetrying={isRetrying}
          label="Retry"
          onRetry={onRetry}
          data-session-panel="retry"
          className="mt-6 w-full min-h-11 min-w-11 rounded-none font-bold uppercase touch-manipulation"
        />
        <div className="mt-3">
          <Link
            href="/login"
            data-session-panel="signin"
            className="inline-flex items-center justify-center min-h-11 px-3 font-mono text-xs uppercase underline underline-offset-4 touch-manipulation"
          >
            Sign in instead
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * Did a session this tab was holding end without the person asking?
 *
 * FOUR THINGS ABOUT THIS ARE LOAD BEARING, and three of them are here because a
 * simpler version was written first and reviewed to pieces.
 *
 * 1. IT IS RECORDED IN AN EFFECT, NEVER DURING RENDER. The first version set a
 *    flag inside the redirect branch, on the argument that StrictMode is off so
 *    no render is ever discarded. That argument is false. This app mounts with
 *    concurrent `createRoot`, and React 19 can finish a render and then REJECT
 *    it before commit when a `useSyncExternalStore` snapshot changed underneath
 *    it, which is exactly how React Query subscribes. So a render could mark the
 *    session ended, be thrown away, and be replaced by a recovered signed in
 *    snapshot: the flag survives an event that never happened. Idempotence is no
 *    defence, because the condition need not recur. Effects run only on renders
 *    that committed.
 * 2. IT REQUIRES THIS TAB TO HAVE HELD A USER. A cold start looks identical to
 *    an expiry from the gate's point of view: both answer 401 at `/` and
 *    redirect. Bookmarks, the home screen icon, a shared link, a private tab and
 *    any visit after the 30 day session lifetime all land there. Without
 *    `tabUserId`, a first time user is told their session ended.
 * 3. IT IS ONE SHOT. `App.tsx` writes `{ user: null }` into the cache on an
 *    answered 4xx and that value PERSISTS, so anything derived from reading it
 *    fires again on every re-render. Browser Back would resurrect a message the
 *    person already moved past. Clearing `tabUserId` as it fires is what makes
 *    the event a transition rather than a property of the cache.
 * 4. ONLY A 401 IS A SESSION ENDING. `isSettledClientError` is deliberately
 *    wider than 401 where it guards the REDIRECT, because that guard must fail
 *    closed. Saying "your session ended" is a different decision: a 403 from a
 *    proxy or a future disabled account rule is not an expiry, and telling
 *    somebody their session ended when their account was disabled sends them
 *    round a loop. So the message narrows where the redirect cannot.
 */
let tabUserId: number | null = null;
/**
 * Bumped every time this tab's confirmed person actually CHANGES.
 *
 * A sign out in flight needs to know whether somebody else has been here since
 * it started, and `tabUserId` alone cannot answer that: a session lapsing sets
 * it back to null, so a later comparison cannot tell "nobody, still mine" from
 * "somebody else arrived and then their session lapsed too". The second one
 * must not be cleaned up after, because their stashed draft surviving an expiry
 * is the entire feature. A counter that only ever goes up answers both.
 */
let identityEpoch = 0;
let signOutRequestedFor: number | null = null;
let sessionEnded = false;
/**
 * Where to put a project manager back once they sign in again, and whose it is.
 *
 * ONLY A REPORT IS EVER A TARGET. A session ending on the dashboard would
 * record `/`, and navigating to `/` is byte for byte what this screen already
 * did, so recording it buys nothing and costs the guarantee that a held target
 * is always a report. The sign in screen's sentence depends on that.
 *
 * THE OWNER IS WHOEVER THIS TAB LAST CONFIRMED, which is not always whoever
 * navigated to the report. A second tab signing in as somebody else changes
 * this tab's person with no sign in and no sign out here, so a tab parked on a
 * report can end up owned by the newcomer before it lapses. That is a narrower
 * guarantee than "the person who opened it", and it is stated rather than
 * papered over; what it still buys is below.
 *
 * THE OWNER IS NOT OPTIONAL, and the case is ordinary rather than contrived.
 * `draft-stash.ts` and `noteSessionConfirmed` both spell out that a session
 * expiring followed by somebody ELSE signing in passes through no sign out and
 * no reload at all: on a shared jobsite phone the tab stays open all day. Sent
 * back without an owner check, the next person to sign in lands on the
 * previous person's report, with an editing surface on it. Every read is
 * authorised server side and no PM is scoped out of any report, so this is a
 * wrong-place landing rather than an exposure. It is still the axis
 * `draft-stash.ts` picked a side on: prefer losing something over putting it
 * in front of the wrong person.
 *
 * THE OWNER CANNOT COME FROM `confirmedTabUser()`, which is the trap. By the
 * time a redirect renders, `noteProbeAnswer` has already set `tabUserId` to
 * null, so the only place the lost person is still known is inside that
 * function. It is captured there.
 */
let returnTarget: { path: string; owner: number } | null = null;
/** Who the session that just ended belonged to. Set beside `sessionEnded`. */
let sessionEndedFor: number | null = null;

/**
 * The only paths this app will ever navigate to from a stored value.
 *
 * AN ALLOWLIST, NOT A SHAPE CHECK, and the difference is a live defect rather
 * than a preference. `wouter/src/paths.js` runs `decodeURI` on the pathname
 * before handing it to `useLocation`, so visiting `/%5Cevil.com` yields
 * `/\evil.com`. That starts with exactly one slash, so "no scheme, no
 * protocol-relative `//`" accepts it, and the URL parser then treats the
 * backslash as a slash and reads it as cross origin. `history.pushState`
 * refuses:
 *
 *     SecurityError: pushState() cannot update history to the URL https://evil.com/
 *
 * so it is not an open redirect. It is an uncaught exception thrown inside the
 * sign in success handler AFTER the session has been created: the person is
 * signed in, the screen does not move, and one crafted link handed to a signed
 * out project manager does it. Matching the routes this app actually has costs
 * the same line and cannot express any of that.
 */
const RETURN_TARGET = /^\/reports\/\d{1,10}$/;

/**
 * Remember where to come back to. Called only from `RedirectToLogin`.
 *
 * THE GATE IS IN HERE RATHER THAN AT THE CALL SITE so that a caller cannot
 * forget it. Recording only when a session ENDED is what keeps three separate
 * problems from existing: a cold start records nothing, so signing in from a
 * bookmark still lands on the dashboard the way the card asks; every stored
 * target therefore has a known owner, so no clock is needed, because a stale
 * target can only ever be spent by the person it belongs to; and a 403, which
 * `noteProbeAnswer` deliberately does not treat as an expiry, records nothing
 * rather than looping somebody through a report they cannot open.
 *
 * THE PATH MUST BE A RENDER-PHASE READING of `useLocation()`, and passing
 * `window.location.pathname` is the mistake this comment exists to stop. The
 * caller records BEFORE it navigates, so as written that read would still see
 * the right URL; what makes it a trap is that it stops being true the moment
 * anybody reorders those two statements or splits them into two effects, and
 * the failure is silent. The value would read back `/login`, the allowlist
 * would refuse it, and the feature would become a no-op that every direct-call
 * test still passes. `useLocation` is also base-relative in both directions,
 * so it survives a `BASE_PATH` that is not `/`, where
 * `window.location.pathname` would have the base applied twice and land on a
 * 404.
 *
 * THE TWO HALVES OF THE GATE ARE NOT THE SAME CHECK, and an earlier version of
 * this comment claimed they were, on the grounds that `noteProbeAnswer` is the
 * only writer of either. It is not: `clearSessionEnded` writes ONE of them, on
 * every submit of the sign in form, which leaves `sessionEndedFor` set for the
 * rest of the tab's life with `sessionEnded` false. `sessionEnded` is therefore
 * the live gate and the second half is a type narrowing. Both reviewers found
 * that sentence independently, and it was the dangerous kind of wrong: it
 * argued for deleting a line the code needs.
 *
 * IT CLEARS BEFORE IT TESTS, so an expiry always REPLACES rather than only
 * setting on a match. Without that, a refused path leaves an older target
 * armed: lapse on a report, come back to the dashboard by another route, lapse
 * again there, and the second expiry records nothing because `/` is not a
 * target, so signing in returns you to the report you left an hour ago instead
 * of the dashboard you were actually on.
 */
export function rememberReturnTarget(path: string): void {
  if (!sessionEnded || sessionEndedFor === null) return;
  clearReturnTarget();
  if (!RETURN_TARGET.test(path)) return;
  returnTarget = { path, owner: sessionEndedFor };
}

/**
 * Is there somewhere to go back to? Does NOT spend it.
 *
 * Separate from the consuming read because the sign in screen has to know
 * whether to say so before anybody has signed in, and a consuming read there
 * would leave the success handler with nothing and land the person on the
 * dashboard, with an end-to-end test still green if that test renders a tree
 * without the sentence in it.
 */
export function hasReturnTarget(): boolean {
  return returnTarget !== null;
}

/**
 * Spend the target, if it belongs to the person who just signed in.
 *
 * THE ID IS AN ARGUMENT rather than a call to `confirmedTabUser()`. The caller
 * has `signedIn.user.id` in hand, and reading the module value instead would
 * make this depend on `noteSessionConfirmed` having run first, inside a
 * handler that already documents three separate ordering constraints.
 *
 * A mismatch CLEARS rather than keeping: somebody else is signing in, so the
 * target is stale, and leaving it armed hands it to the next sign in.
 *
 * EVERY path that reaches a signed-in state has to call this, not just the sign
 * in form's success handler, and the one that is easy to miss is the sign in
 * screen's own already-authenticated branch. A sign in whose answer never
 * arrived can still have succeeded on the server, and the next probe then
 * confirms it: that person never passes through the success handler at all.
 * Leaving the target armed there is not merely a missed return, it is a stale
 * one, which their NEXT sign in would spend on a report they left long ago.
 */
export function takeReturnTarget(userId: number): string | null {
  const path = returnTarget?.owner === userId ? returnTarget.path : null;
  clearReturnTarget();
  return path;
}

/**
 * Forget it. A sign out that worked, and the tests.
 *
 * The path and its owner are ONE value so that this cannot half-happen. Held as
 * two variables, clearing only one is invisible to every possible test, because
 * a lone owner is unreachable and a lone path can never be taken.
 */
export function clearReturnTarget(): void {
  returnTarget = null;
}

/**
 * Record that this person asked to sign out, so the sign in screen stays quiet.
 *
 * THE AMBIGUITY THIS RESOLVES IS REAL AND HAS TWO OPPOSITE CORRECT ANSWERS. A
 * sign out that fails leaves two indistinguishable worlds: the server destroyed
 * the session anyway and the answer that never arrived was the only casualty, or
 * the session is still alive and will expire on its own an hour later. Both look
 * like "logout error, then eventually a 401". A sticky boolean gets one of them
 * wrong for ever.
 *
 * What separates them is the next probe that ANSWERS. If it comes back with a
 * user, the sign out did not take, the intent is stale, and a genuine expiry
 * later must still be explained: the effect clears this on any confirmed user.
 * If it comes back 401, the sign out did take, and this consumes itself so the
 * screen stays quiet exactly once.
 */
export function noteDeliberateSignOut(): void {
  signOutRequestedFor = tabUserId;
}

/**
 * The session probe answered with a user. Called from `App.tsx`.
 *
 * Also RESOLVES A SIGN OUT THAT FAILED. If somebody pressed Sign Out and the
 * request died, the session may or may not have been destroyed. A probe that
 * comes back with a user settles it: the sign out did not take, the intent is
 * stale, and a genuine expiry an hour later must still be explained.
 */
export function noteSessionConfirmed(userId: number): void {
  /**
   * THE SINGLE PLACE THIS TAB LEARNS WHO IT BELONGS TO, which is why the draft
   * sweep lives here rather than only at the sign in form.
   *
   * A sign in submitted on this tab is not the only way the person changes.
   * The cookie is shared between tabs and session storage is not, so somebody
   * signing in on tab 2 changes tab 1's person with no sign in and no sign out
   * on tab 1 at all. A sign in here that timed out and was then confirmed by a
   * re-probe takes the redirect path and never reaches the form's own success
   * handler either. Both were reachable and neither was swept, which is the
   * original bug with extra steps. Raised by three reviewers, independently.
   *
   * UNCONDITIONAL, and the guarded version was written first and was wrong.
   * Guarding on `tabUserId` having changed reasons about MODULE state, and
   * module state does not outlive a reload while session storage does: reload
   * the tab, sign in as somebody else, and the guard sees a cold start and
   * sweeps nothing while the previous person's drafts are still sitting there.
   * That is the original bug, reached by pressing refresh.
   *
   * Safe to run on every confirmation, including the ordinary background probe,
   * because the sweep KEEPS the confirmed person's own. That is also what makes
   * the case the stash exists for work: a session expiring and the same person
   * signing back in sweeps, and keeps their draft.
   */
  clearDraftsExcept(userId);
  // THE UPLOAD STORE IS NOT SWEPT HERE, and it was. The sweep dropped every
  // record not belonging to the confirmed person, which is right about who may
  // READ one and wrong about whether it should exist: this function runs on
  // every confirmation, the ordinary background probe included, so a record
  // was retired one probe after it settled and its owner came back to nothing.
  // `upload-activity.ts` carries the whole argument and the owner filter that
  // replaced it.
  if (tabUserId !== userId) identityEpoch += 1;
  tabUserId = userId;
  signOutRequestedFor = null;
  /**
   * A CONFIRMED SESSION SPENDS "a session ended", because reaching a signed-in
   * state IS acting on it.
   *
   * `clearSessionEnded` alone is not enough, and the gap needs nobody to do
   * anything unusual: the sign in screen's already-authenticated branch takes
   * somebody from that screen to a signed-in state with no submit at all, which
   * is what a second tab signing in does to the first. The latch then stayed
   * true for the rest of the tab's life, so a LATER redirect armed a target
   * owned by the session that ended an hour ago, and a 403 on a report would
   * return them to it after every sign in. That is the exact loop
   * `rememberReturnTarget`'s own docblock claims cannot happen. Found by the
   * review bot, after four other passes over this code.
   *
   * It does NOT clear the return target. The sign in handler calls this
   * immediately before spending it, so clearing it here would take the report
   * away one line before it is used.
   */
  sessionEnded = false;
  sessionEndedFor = null;
}

/**
 * How many times this tab has changed hands. Read by the sign out guard.
 *
 * Deliberately NOT bumped by a session lapsing: nobody new arrived, so anything
 * started under the person who is lapsing is still theirs to finish.
 */
export function currentIdentityEpoch(): number {
  return identityEpoch;
}

/** Who this tab last confirmed, or null. Read by the sign out guard. */
export function confirmedTabUser(): number | null {
  return tabUserId;
}

/**
 * The session probe answered with a failure. Called from `App.tsx`.
 *
 * THIS IS WHERE THE DECISION LIVES, rather than in the gate's render or in an
 * effect beside it, and both of those were tried first.
 *
 * Render was wrong because React 19 can finish a render and reject it before
 * commit when a `useSyncExternalStore` snapshot changed underneath, which is
 * how React Query subscribes: the flag would survive an event that never
 * happened. An effect was wrong for a quieter reason that only a test caught.
 * A probe confirming the SAME user changes nothing in a dependency array, and
 * when two probes land milliseconds apart React coalesces the renders, so the
 * confirming pass never flushes and a stale sign out intent swallows the next
 * real expiry. The cache handler sees every answer exactly once, in order.
 *
 * ONLY A 401 IS A SESSION ENDING. `isSettledClientError` is wider than 401
 * where it guards the REDIRECT, because that guard must fail closed. Saying
 * "your session ended" is a different decision: a 403 from a proxy or a
 * disabled account is not an expiry, and telling somebody it was sends them
 * round a loop retyping a password that was never the problem.
 */
export function noteProbeAnswer(status: number | undefined): void {
  if (status !== 401) return;

  const lost = tabUserId;
  // Never held a user in this tab, so nothing was lost. This is the cold start:
  // a bookmark, the home screen icon, a shared link, a private tab, or any
  // visit after the 30 day session lifetime. It is the case the first design of
  // this got wrong, and it would have told a brand new person their session
  // had ended on their first ever use.
  if (lost === null) return;

  // One shot. `App.tsx` keeps `{ user: null }` in the cache afterwards, so
  // anything derived from READING that would fire again on every later render
  // and resurrect a message the person already moved past.
  tabUserId = null;

  // `!== null` rather than `=== lost`, and the difference matters twice over.
  //
  // A mutation run proved the first: both values are null on a first visit, so
  // an identity comparison alone compares EQUAL there and this branch silently
  // covers for the cold start guard above. Deleting that guard left the suite
  // green. Two independent guarantees must not be able to stand in for each
  // other.
  //
  // The same run proved the second, in the other direction: comparing identity
  // here is UNREACHABLE as written. `noteSessionConfirmed` is the only writer
  // of `tabUserId` and it always clears this, so a non-null intent necessarily
  // belongs to the current user. Keeping `=== lost` would invite a future
  // reader to write a test for a case that cannot happen.
  if (signOutRequestedFor !== null) {
    signOutRequestedFor = null; // they asked for this; stay quiet, exactly once
    return;
  }
  sessionEnded = true;
  // The ONLY moment the lost person is still known. `tabUserId` was cleared
  // above, one shot, so `confirmedTabUser()` answers null from here onwards and
  // the return target would have nobody to belong to.
  sessionEndedFor = lost;
}

/** Did a session end on its own? Read by the sign in screen. */
export function sessionDidEnd(): boolean {
  return sessionEnded;
}

/** Spend the reason. Called once the person acts on it. */
export function clearSessionEnded(): void {
  sessionEnded = false;
}

/**
 * Reset every signal above. EXPORTED FOR TESTS, and they need it: module state
 * outlives a render and outlives a test. Without a `beforeEach` calling this,
 * an assertion that the sign in screen is quiet passes or fails on test
 * ORDERING, which goes red for whoever adds an unrelated test above it.
 */
export function resetSessionSignals(): void {
  tabUserId = null;
  identityEpoch = 0;
  signOutRequestedFor = null;
  sessionEnded = false;
  sessionEndedFor = null;
  clearReturnTarget();
}

/**
 * Leave for the sign in screen, remembering where we left from.
 *
 * NOT wouter's `<Redirect>`, and that is the whole reason this component
 * exists. `wouter/src/index.js` navigates inside `useIsomorphicLayoutEffect`,
 * which is `useLayoutEffect` in a browser, so wrapping it and recording in a
 * `useEffect` beside it puts the recording AFTER the URL has already moved.
 * Measured, in four tree shapes: the passive effect does still run, so nothing
 * is skipped, but `window.location.pathname` reads back `/login` by then.
 * Parent, child and sibling ordering are all irrelevant, because a layout
 * effect precedes every passive effect in a commit wherever it sits.
 *
 * One layout effect doing both, in order, removes the argument entirely. The
 * path comes from RENDER, which is the only phase in which it is still the
 * page the person was on.
 *
 * Note that the two statements' order is NOT observable and no test can pin
 * it: `navigate` schedules an update React will not flush in the middle of a
 * layout effect, so a statement after it still runs. The safety here is the
 * shape, not a test.
 *
 * `replace` rather than a push, at every one of this app's sign in detours.
 * History should record where somebody went, not where the app sent them. With
 * a push, Back from the report they were just returned to lands on the sign in
 * screen, which redirects to the dashboard, so Back becomes a loop between two
 * screens with no way past either. That was already half true before anything
 * returned them anywhere; making the landing feel like an ordinary navigation
 * is what makes a thumb reach for Back and find it broken.
 */
function RedirectToLogin() {
  const [from, navigate] = useLocation();
  useLayoutEffect(() => {
    rememberReturnTarget(from);
    navigate("/login", { replace: true });
    // Mount only. This tree is leaving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

/**
 * Gate for authenticated pages.
 *
 * THE ORDER OF THESE BRANCHES IS THE SECURITY PROPERTY, not a style choice.
 *
 * The old guard was `if (isError || !data?.user) redirect`, which read ANY
 * failure as "not signed in": one dropped packet on a jobsite threw a project
 * manager out of the report they were writing. The fix is to separate the
 * server ANSWERING "you are not signed in" from never having reached it.
 *
 * 1. AN ANSWERED 4xx IS CHECKED FIRST, BEFORE CACHED DATA, and that is the
 *    branch that must not move. It is `isSettledClientError` rather than a bare
 *    401 check so the gate FAILS CLOSED: the API only ever emits 401 for auth
 *    today, but a 403 from a proxy or a future disabled-account rule would
 *    otherwise match neither this branch nor the redirect below, fall through
 *    to the cached user, and render the whole app for a session the server has
 *    already rejected. 408 and 429 are deliberately excluded by that predicate,
 *    because "not now" is not an answer about the session. Raised by the
 *    security specialist. React Query keeps the previous `data` after a failed
 *    refetch, so putting the "we have a user" branch above this one would
 *    render the whole app for somebody the server has just told us is signed
 *    out. The old code could not have this bug, because it redirected on
 *    everything; the rewrite is where it becomes possible, which is why it is
 *    asserted in both directions.
 * 2. Pending with nothing in hand is the wait.
 * 3. A user in hand renders the app EVEN IF THE LAST PROBE FAILED. This is the
 *    case in the card's title: a background probe failing while somebody works
 *    must not interrupt them at all.
 * 4. A probe that was answered and carried no user is a real sign out.
 * 5. Anything else that failed, with no user ever loaded, is a check that could
 *    not be made. Say that, and offer both ways out.
 *
 * ON LEAVING CACHED DATA VISIBLE (branch 3). The session may in fact have
 * expired server side while the connection was down, so previously loaded
 * reports can stay on screen for a person the server would now reject. Allowed,
 * deliberately: the server authorises every read and every write independently,
 * so nothing new is exposed and no write can land; the cache holds only what
 * this same person already loaded; and interrupting a working PM is the exact
 * defect being fixed. It is also self correcting, because the moment the signal
 * returns the probe answers 401 and `App.tsx` writes the negative fact into the
 * cache. No banner is added here: a connection bad enough to fail this probe
 * fails the screen's own queries too, and each of those already says "Check
 * your signal" next to the thing that failed.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { data, error, errorUpdateCount, isPending, isFetching, refetch } =
    useGetCurrentUser(AUTH_QUERY_OPTIONS);

  if (isSettledClientError(error)) return <RedirectToLogin />;
  if (data?.user) return <>{children}</>;
  if (data) return <RedirectToLogin />;

  // Once this has failed the panel stays up while it retries, which needs more
  // than `error`: see `isRetryingAfterFailure`, which this diff hoisted for the
  // four other surfaces with the same problem. Writing the predicate inline
  // here instead would be the exact "fix one twin, leave the other" this
  // codebase keeps repeating. Raised by the maintainability specialist, about
  // this file.
  if (error || isRetryingAfterFailure({ isPending, errorUpdateCount })) {
    return (
      <SessionUnavailable
        onRetry={() => void refetch()}
        isRetrying={isFetching}
      />
    );
  }
  if (isPending) return <FullPageSpinner />;
  return <RedirectToLogin />;
}

/** The current user, or undefined when not loaded / not authenticated. */
export function useCurrentUser() {
  return useGetCurrentUser(AUTH_QUERY_OPTIONS).data?.user;
}

/**
 * Who this tab belongs to, for every question whose answer has to match the
 * request the server will see.
 *
 * FROM THE MODULE FIRST. `useCurrentUser` is a rendered value and React Query
 * updates its observer before it notifies React, so between a probe confirming
 * a new person and the re-render that reports them a screen reading the
 * rendered value alone would answer with the previous one. Asked in two places
 * with two different sources, that window let a block read as satisfied while
 * the request went out under somebody else.
 *
 * ONE DERIVATION FOR THE CACHED LIST, which is why the screens share a hook
 * rather than each deriving it. The uploads list is cached under this id, and
 * two readers deriving it differently would mean two cache entries for one list
 * and twice the poll rate against it. A tap-time read is a separate question
 * and is written out at the press, because a hook cannot be called there.
 */
export function useViewerId(): number | null {
  const currentUser = useCurrentUser();
  return confirmedTabUser() ?? currentUser?.id ?? null;
}

/**
 * What a sign out that could not reach the server says.
 *
 * Exported because `layout.tsx` renders it and a test asserts on it.
 */
export const LOGOUT_FAILED =
  "Could not sign you out. Check your signal and try again.";

/**
 * Logout action: clears the server session, wipes the client query cache (so no
 * previous user's reports linger), and returns to the login screen.
 *
 * IT CARRIES A DEADLINE FOR THE SAME REASON SIGN IN DOES. Without one the
 * button reads "Signing out" until the page is reloaded, the cache is never
 * cleared, and on a shared jobsite phone the previous person's reports stay on
 * screen.
 *
 * IT ONLY CLAIMS TO HAVE WORKED WHEN IT WORKED, and the first version of this
 * got that wrong in a way that was worse than the bug it fixed. It cleared the
 * cache and navigated to /login from `onSettled`, which runs on failure too. So
 * a sign out that timed out showed the sign in screen while the server session
 * row and the httpOnly cookie were both still alive. The next person to pick up
 * that phone would navigate to the dashboard, the probe would answer 200 with
 * the PREVIOUS user, and the gate would render the whole app as them. The
 * cookie is httpOnly, so once the request has failed there is nothing the
 * client can do about it: the only honest answer is to say so and stay put.
 *
 * Adding the deadline is what made this reachable. Before it, a sign out that
 * could not reach the server hung visibly for ever, which is bad but not a
 * false claim. Found by the security specialist.
 */
export function useLogoutAction() {
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  // How many times this tab had changed hands when the sign out started. See
  // the success handler.
  const startedAt = useRef(0);
  const mutation = useLogout({
    request: { timeoutMs: LOGOUT_TIMEOUT_MS },
    mutation: {
      networkMode: "always",
      /**
       * ON THE HOOK, NOT ON THE `mutate` CALL, and that is a fix rather than a
       * tidy-up. React Query drops per-call `mutate(_, {onSuccess})` callbacks
       * when the observer unmounts. This button lives in `Layout`, inside
       * `RequireAuth`, inside the page, so any other query answering 401 during
       * the sign out's own deadline unmounts it: the server destroyed the
       * session and nothing here ran. Callbacks in the hook's options run off
       * the mutation itself and survive that.
       */
      onSuccess: () => {
        /**
         * HAS THIS TAB CHANGED HANDS SINCE THE REQUEST WENT OUT. Surviving an
         * unmount is what this callback was moved here for, and it is the same
         * property that makes a late answer dangerous: if somebody else has
         * arrived meanwhile, clearing everything now destroys THEIR cache and
         * THEIR stashed draft on behalf of a session that is already gone.
         *
         * AN EPOCH, NOT A COMPARISON OF WHO IS HERE NOW, and both simpler
         * versions were written first and both were wrong. Comparing bare
         * inequality refused a legitimate sign out, because a probe answering
         * 401 mid flight sets the confirmed person to NOBODY and that read as
         * "the tab moved on": it left the person's own reports and drafts
         * behind, on the exact path this callback was moved onto the hook to
         * survive. Letting nobody-confirmed proceed fixed that and opened the
         * other end: somebody arrives, starts work, their session lapses too,
         * and the first person's late answer then deletes the newcomer's draft,
         * which is the one thing surviving an expiry is for. Only a value that
         * counts arrivals can tell those two apart. Found by cross-model
         * review, over three passes.
         */
        if (currentIdentityEpoch() !== startedAt.current) return;
        queryClient.clear();
        // `replace`, like every other route to this screen. A sign out is the
        // one case where going Back to the page behind it is guaranteed to be
        // wrong: that person can no longer see it, so the gate would bounce
        // them straight here again.
        navigate("/login", { replace: true });
        // LAST, deliberately. It cannot throw (every part of it is guarded),
        // but if it ever did, running it first would abort this handler and
        // report LOGOUT_FAILED with the previous person's reports still on
        // screen, for a session that really was destroyed. That false claim is
        // the failure this function's own comment above says was worse than the
        // bug it replaced.
        //
        // No argument: a sign out keeps nobody's draft. A sign out that FAILED
        // never reaches here, and that is correct, because the session may
        // still be alive and that person may still be the one holding the
        // phone.
        clearAllDrafts();
        // Beside the draft sweep and BELOW the epoch guard, for the same
        // reason: a tab that changed hands must not have the newcomer's target
        // destroyed by the previous person's late answer. Structurally this is
        // the second of two guarantees for the same property, because a
        // deliberate sign out never sets `sessionEnded` at all, so nothing was
        // recorded to clear. Both are pinned separately, since either one alone
        // keeps the suite green while the other is deleted.
        clearReturnTarget();
        // The module-level upload record, which neither `queryClient.clear()`
        // nor the sessionStorage sweep above can see. A walkthrough that
        // settles after a sign out still runs its hook-level callbacks, so
        // without this the previous person's outcome, and the jobsite it names,
        // is latched in front of whoever signs in next on a shared phone.
        clearUploadActivity();
      },
    },
  });

  const logout = () => {
    // BEFORE the request, not in a success handler. A sign out that times out
    // may still have destroyed the session, and that person must not then be
    // told their session ended on its own.
    noteDeliberateSignOut();
    startedAt.current = currentIdentityEpoch();
    mutation.mutate();
  };

  return {
    logout,
    isPending: mutation.isPending,
    failed: mutation.isError,
  };
}
