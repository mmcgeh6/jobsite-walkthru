import { ReactNode, useEffect, useRef, useState } from "react";
import { Link, Redirect, useLocation } from "wouter";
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

  if (isSettledClientError(error)) return <Redirect to="/login" />;
  if (data?.user) return <>{children}</>;
  if (data) return <Redirect to="/login" />;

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
  return <Redirect to="/login" />;
}

/** The current user, or undefined when not loaded / not authenticated. */
export function useCurrentUser() {
  return useGetCurrentUser(AUTH_QUERY_OPTIONS).data?.user;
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
  const mutation = useLogout({
    request: { timeoutMs: LOGOUT_TIMEOUT_MS },
    mutation: { networkMode: "always" },
  });

  const logout = () =>
    mutation.mutate(undefined, {
      onSuccess: () => {
        queryClient.clear();
        navigate("/login");
      },
    });

  return {
    logout,
    isPending: mutation.isPending,
    failed: mutation.isError,
  };
}
