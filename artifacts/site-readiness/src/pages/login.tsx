import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, AlertTriangle, LogIn } from "lucide-react";
import { BrandPlate } from "@/components/brand-mark";
import {
  useLogin,
  useGetCurrentUser,
  getGetCurrentUserQueryKey,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AUTH_QUERY_OPTIONS,
  LOGIN_TIMEOUT_MS,
  clearSessionEnded,
  hasReturnTarget,
  noteSessionConfirmed,
  sessionDidEnd,
  takeReturnTarget,
} from "@/lib/auth";
import {
  isServerError,
  isTransportFailure,
  isUnauthorized,
} from "@/lib/api-errors";

/**
 * What went wrong, and how loudly to say it.
 *
 * "signal" is something to carry on through and put right, "answer" is a stop.
 * `report-detail.tsx` set that rule for this product and it decides the colour
 * here: rendering a wrong password and a dead connection in the same red box
 * with the same triangle means that at arm's length, in direct sun, two
 * failures needing opposite actions (retype it, or walk twenty feet) look
 * identical.
 */
type SignInProblem = { text: string; tone: "signal" | "answer" };

/**
 * A connection failure names the TASK, not the infrastructure.
 *
 * Every one of the seven existing failure sentences in this app names the thing
 * that failed: "Could not load projects", "Could not refresh this report",
 * "Could not rename this project". "Could not reach the server" would break that
 * in the one place it matters most, and on a sign in screen it reads as "the
 * tool is down", which invites waiting when the right action is to move.
 */
const SIGNAL_PROBLEM =
  "Could not sign you in. Check your signal and try again.";

/**
 * Said only after the SECOND consecutive connection failure, and it exists
 * because of a trap in the API rather than for reassurance. `routes/auth.ts`
 * throttles at ten failures per fifteen minutes per email, and records a
 * failure for an attempt that reached it even if the answer never came back.
 * Somebody with a bad signal AND a typo would otherwise be told "check your
 * signal" until they are locked out for a quarter of an hour with no idea why.
 */
const MAYBE_THE_PASSWORD =
  " If this keeps happening, the password may be wrong too.";

/**
 * A 5xx gets OUR words, where a 4xx gets the server's.
 *
 * Checked rather than assumed: the login route answers 401 with "Invalid email
 * or password", 429 with "Too many login attempts. Try again in a few minutes."
 * and 400 with "Email and password are required". All three are specific and
 * act on able, so overriding them would throw information away. The 500 answers
 * "Login failed", which is exactly as useless as the generic sentence this
 * screen is losing.
 */
const SERVER_PROBLEM =
  "Could not sign you in. The server had a problem. Try again in a moment.";

/**
 * Options for the sign in mutation, exported so a test can read them.
 *
 * `networkMode: "always"` is the load bearing one and no component test can
 * observe it: jsdom reports `navigator.onLine` as true for ever, so the paused
 * path is unreachable from the suite. Without it React Query PAUSES the
 * mutation while the browser reports itself offline, the request is never sent,
 * so no deadline can expire and no error can arrive, and the button reads
 * "Signing in" until the page is reloaded. Same reasoning, and the same
 * measurement, as the note on `AUTH_QUERY_OPTIONS` in `lib/auth.tsx`.
 */
export const LOGIN_MUTATION_OPTIONS = {
  request: { timeoutMs: LOGIN_TIMEOUT_MS },
  mutation: { networkMode: "always" },
} as const;

/**
 * Already signed in, so leave, and spend the return target on the way out.
 *
 * REACHED WITHOUT THE SUCCESS HANDLER EVER RUNNING, which is the whole reason
 * it consumes. A sign in whose answer never arrived can still have succeeded on
 * the server, and the session probe refetches on window focus and on reconnect,
 * so the next answer confirms a user and this branch fires. That person passed
 * through no `onSuccess` at all. Sending them to the dashboard and leaving the
 * target armed is worse than a missed return: it is a STALE one, which their
 * next sign in would spend on a report they left an hour ago. Found by cross
 * model review, after an earlier pass judged this branch harmless.
 *
 * In an effect rather than during render, for the reason this file and
 * `lib/auth.tsx` both give at length: React can finish a render and reject it
 * before commit when a `useSyncExternalStore` snapshot moved underneath, which
 * is how React Query subscribes. Spending the target in render would spend it
 * on a render that never happened.
 */
function LeaveTheSignInScreen({ userId }: { userId: number }) {
  const [, navigate] = useLocation();
  useLayoutEffect(() => {
    navigate(takeReturnTarget(userId) ?? "/", { replace: true });
    // Mount only. This screen is leaving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

export function Login() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<{ email?: string; password?: string }>(
    {},
  );
  const [problem, setProblem] = useState<SignInProblem | null>(null);
  /**
   * Counts announcements, not failures. A live region only speaks when its
   * contents CHANGE, so a second identical failure would be silence without
   * something in the region that differs. Rendered for screen readers only.
   */
  const [problemCount, setProblemCount] = useState(0);
  const consecutiveSignalFailures = useRef(0);
  /** What was actually sent, so a stale answer about it can be recognised. */
  const submitted = useRef({ email: "", password: "" });

  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const problemId = useId();
  const reasonId = useId();

  /**
   * Why this screen appeared, when it appeared because a session ended.
   *
   * READ ONCE INTO STATE, and the state is what makes it work rather than
   * defensive decoration: the module flag has no subscription, so clearing it
   * on submit would not repaint on its own. Held here, the clear is a real
   * state change.
   *
   * EVERY HOOK IN THIS COMPONENT HAS TO SIT ABOVE THE REDIRECT BELOW. Putting
   * either of these next to the markup that uses them lands them after an early
   * return and breaks the rules of hooks on the already-signed-in path.
   */
  const [showReason, setShowReason] = useState(sessionDidEnd);
  /**
   * Whether that sentence gets its second clause.
   *
   * READ AT MOUNT AND NOT CONSUMED. `takeReturnTarget` spends the target, so
   * reading it here would leave the success handler below with nothing and
   * land the person on the dashboard: the exact bug, with the sentence
   * promising otherwise on the way in.
   *
   * State rather than a live call for the same reason as `showReason`: the
   * module value has no subscription, and both are spent together on the first
   * submit. THEIR LIFETIMES DIFFER AFTER THAT, deliberately. `sessionEnded` is
   * cleared on submit; the target survives until the sign in SUCCEEDS, because
   * a failed attempt has not taken anybody anywhere yet. Nothing may gate the
   * target's consumption on `sessionDidEnd()`.
   */
  const [showReturn, setShowReturn] = useState(hasReturnTarget);

  /**
   * ON THE HOOK, NOT ON THE `mutate()` CALL, and this side is the one that
   * mattered. React Query drops per-call `mutate(_, {onSuccess})` callbacks when
   * the observing component unmounts, and THIS component unmounts itself: the
   * guard below returns a redirect the moment the session probe answers with a
   * user, and that probe refetches on window focus (unlocking the phone while
   * typing a password), on reconnect, and from the transport-failure branch
   * here. Landing in that window took the whole handler with it, so the sweep
   * never ran, the session was never recorded, and the tab went on rendering as
   * the PREVIOUS person for the probe's 60 second staleTime: long enough for
   * them to open an editor and restore somebody else's words. That is the bug
   * this card exists to close, reintroduced by the callback form.
   *
   * `onError` deliberately stays on the call. Everything it does paints THIS
   * form, so if the form is gone there is nothing for it to say.
   *
   * `mutation-callback-survival.test.tsx` pins the library behaviour both
   * callback forms depend on.
   */
  const login = useLogin({
    ...LOGIN_MUTATION_OPTIONS,
    mutation: {
      ...LOGIN_MUTATION_OPTIONS.mutation,
      onSuccess: (signedIn) => {
        consecutiveSignalFailures.current = 0;
        // THE RESPONSE ALREADY CARRIES THE USER, so there is nothing to go and
        // ask. The previous version awaited an `invalidateQueries` on the
        // session probe before navigating, and React Query does not clear
        // `isPending` until the promise returned from `onSuccess` settles. So
        // after a sign in that had ALREADY SUCCEEDED, the button sat on
        // "Signing in…" for however long the probe took, which since this
        // branch gave the probe a 6 second deadline and a retry is up to 13
        // seconds of nothing happening. Found by the review bot.
        //
        // Dropping the await without this write is the trap: navigating with
        // `{ user: null }` still in the cache makes the gate bounce straight
        // back to /login, and the login screen bounces back again when the
        // refetch lands. Writing the answer we were already given avoids the
        // wait AND the round trip.
        queryClient.setQueryData(getGetCurrentUserQueryKey(), signedIn);
        // RECORD THE USER HERE TOO, and this line is not belt and braces.
        // `setQueryData` writes straight to the cache and does NOT fire
        // `queryCache.onSuccess`, which is the only other place that records
        // one. Without this, signing in leaves the tab looking like it never
        // held a user for the whole 60 second `staleTime`, so a session revoked
        // inside that window is read as a cold start and the PM gets no
        // explanation: exactly the defect that feature exists to remove. It
        // also clears any stale sign out intent, which is the other half. Found
        // independently by three reviewers.
        //
        // It is ALSO what sweeps the previous person's drafts now, so this call
        // is load-bearing twice over. See `noteSessionConfirmed`.
        noteSessionConfirmed(signedIn.user.id);
        // The report they were on, if this is the person who was taken off
        // it. `takeReturnTarget` refuses and clears for anybody else, which is
        // the shared-phone case: PM A's session lapses, PM B picks the handset
        // up and signs in, and B gets the dashboard rather than A's jobsite.
        //
        // `replace`, like every other sign in detour here: the sign in screen
        // should not be a place Back can land.
        navigate(takeReturnTarget(signedIn.user.id) ?? "/", { replace: true });
      },
    },
  });

  // Focus the HEADING, not the sentence. Both other full page messages in this
  // app focus their `h1`, and a screen reader announces what it lands on: focus
  // the paragraph and the person hears the reason but never hears which screen
  // they are on. The heading carries `aria-describedby`, so they get "Sign In"
  // and then the reason, in that order.
  //
  // Only when there IS a reason. A cold start must not start with focus parked
  // on the heading announcing nothing.
  //
  // No `aria-live` on the reason: this screen already owns a live region that
  // counts sign in attempts, and a second one collides with it. A live region
  // that is already populated when it mounts also announces inconsistently,
  // which is why every other panel here moves focus instead.
  useEffect(() => {
    if (showReason) headingRef.current?.focus();
  }, [showReason]);

  // Already authenticated (e.g. navigated to /login by hand): go straight home.
  // Shares AUTH_QUERY_OPTIONS with the guard so retry/staleTime stay in sync.
  const { data: me } = useGetCurrentUser(AUTH_QUERY_OPTIONS);
  // `!login.isPending` IS THE FIX FOR A REAL RACE, not defensiveness. The probe
  // refetches on window focus, which on a jobsite phone means unlocking the
  // handset while typing a password, and on reconnect. Land in that window and
  // this branch mounts while the sign in is still in flight, spends the target,
  // and navigates to the report. The login answer then arrives at a handler
  // that deliberately survives this component unmounting, finds the target
  // already spent, and REPLACES that report with the dashboard. One shot, so
  // there is nothing to recover. The mutation carries `LOGIN_TIMEOUT_MS`, so
  // this branch is only ever deferred: on success the handler navigates, and on
  // the deadline `isPending` drops and this fires with the target still armed.
  if (me?.user && !login.isPending)
    return <LeaveTheSignInScreen userId={me.user.id} />;

  const showProblem = (next: SignInProblem) => {
    setProblem(next);
    setProblemCount((n) => n + 1);
  };

  const clearProblem = () => {
    if (problem) setProblem(null);
  };

  // The submit button stays enabled until the request is in flight; empty fields
  // are caught on submit with an inline message and focus moved to the first
  // offending field, rather than by disabling the button with no explanation.
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (login.isPending) return;

    // Spend the reason on the FIRST submit, before the empty field checks below
    // return early. Once somebody has pressed the button, "why am I here" is
    // answered and what matters is the outcome of their attempt; leaving it up
    // puts two explanations on a 390px screen, 250px apart, with the keyboard
    // covering one of them. Clearing it after the validation returns instead
    // would miss an empty field submit entirely.
    //
    // Not on keystroke, the way the failure box clears. The reason is not a
    // claim about what is typed, so typing does not falsify it, and clearing on
    // keystroke would snatch it away mid sentence from a slow reader.
    if (showReturn) setShowReturn(false);
    if (showReason) {
      setShowReason(false);
      clearSessionEnded();
    }

    const nextErrors: { email?: string; password?: string } = {};
    if (email.trim() === "") nextErrors.email = "Enter your email.";
    if (password === "") nextErrors.password = "Enter your password.";
    setErrors(nextErrors);

    if (nextErrors.email) {
      emailRef.current?.focus();
      return;
    }
    if (nextErrors.password) {
      passwordRef.current?.focus();
      return;
    }

    setProblem(null);
    submitted.current = { email: email.trim(), password };

    login.mutate(
      { data: { email: email.trim(), password } },
      {
        onError: (error) => {
          // A deadline expiry lands here too: it carries no status, so it is a
          // transport failure by the same reader the retry policy uses.
          if (isTransportFailure(error)) {
            consecutiveSignalFailures.current += 1;
            // THE SIGN IN MAY ACTUALLY HAVE WORKED. We stopped waiting; the
            // server may have finished, written the session and set the cookie.
            // Telling that person to check their signal would be flatly wrong.
            // Re-probing costs one request and needs no extra branch: the guard
            // at the top of this component redirects the moment a user comes
            // back.
            void queryClient.invalidateQueries({
              queryKey: getGetCurrentUserQueryKey(),
            });
            showProblem({
              text:
                consecutiveSignalFailures.current >= 2
                  ? SIGNAL_PROBLEM + MAYBE_THE_PASSWORD
                  : SIGNAL_PROBLEM,
              tone: "signal",
            });
            return;
          }

          consecutiveSignalFailures.current = 0;

          if (isServerError(error)) {
            showProblem({ text: SERVER_PROBLEM, tone: "signal" });
            return;
          }

          // A 401 IS AN ANSWER ABOUT THE CREDENTIALS THAT WERE SENT, so it is
          // only worth saying while those are still the ones on screen. Scoped
          // to 401 alone and not to every 4xx: a 429 ("Too many login attempts,
          // try again in a few minutes") and a 400 are statements about the
          // ACCOUNT or the request, true whatever is in the fields now, and
          // swallowing the throttle message is how somebody ends up locked out
          // for a quarter of an hour with nothing on screen at all. Narrowed by
          // the security specialist. Making
          // the fields editable mid request, which is the point of this change,
          // opened a window where a slow "Invalid email or password" lands
          // about a password the PM has already corrected. That is the exact
          // contradiction this card removes, reintroduced by its own fix.
          // Raised by cross model review, not by a test.
          //
          // The transport and 5xx branches above deliberately do NOT do this:
          // those describe the connection, not what was typed, and stay true
          // whatever is in the fields now.
          const credentialsChanged =
            emailRef.current?.value.trim() !== submitted.current.email ||
            passwordRef.current?.value !== submitted.current.password;
          if (isUnauthorized(error) && credentialsChanged) {
            return;
          }

          showProblem({
            text:
              (error as { data?: { error?: string } }).data?.error ??
              "Could not sign you in. Please try again.",
            tone: "answer",
          });
        },
      },
    );
  };

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background px-4 py-10 selection:bg-primary selection:text-primary-foreground">
      <div className="w-full max-w-sm">
        {/* Brand */}
        <div className="flex items-center gap-3 mb-8">
          {/* Bigger than the header's, on purpose. This is the one screen where
              identity does work: it answers "is this the right app, is this
              legitimate" before anyone types a password. */}
          <BrandPlate glyphSize={28} padding="p-2.5" />
          <div className="flex flex-col">
            <span
              className="font-bold text-base tracking-widest uppercase leading-none"
              translate="no"
            >
              Texas Metal
            </span>
            <span
              className="text-xs text-muted-foreground font-mono leading-none mt-1"
              translate="no"
            >
              Equipment Co.
            </span>
          </div>
        </div>

        <div className="border-2 border-primary/20 bg-card p-6 md:p-8">
          <div className="mb-6 border-l-4 border-primary pl-4">
            <h1
              ref={headingRef}
              tabIndex={-1}
              aria-describedby={showReason ? reasonId : undefined}
              className="text-2xl font-bold tracking-tight uppercase text-pretty"
            >
              Sign In
            </h1>
            <p className="text-muted-foreground font-mono mt-1 uppercase text-xs">
              Site readiness report tool
            </p>
          </div>

          {/*
            OUTSIDE the heading block on purpose. Inside it, this would sit
            directly under a decorative subtitle that every returning PM has
            learned to skip, and inherit that skip. It is the one sentence on
            the screen that answers "did the app eat my work".

            Its own surface, in neither of the two tones this screen already
            uses. Amber means a connection problem and red means an answered
            refusal; this is context, not a failure, and giving it a third tone
            in that family would rot a taxonomy that is doing real work. Not
            `text-muted-foreground` either, which would put the faintest token
            on the page under the most important line.
          */}
          {showReason && (
            <p
              id={reasonId}
              data-signin-reason="session-ended"
              className="mb-6 border-l-4 border-foreground/30 bg-muted/50 py-2 pl-4 font-mono text-sm"
            >
              Your session ended. Nothing you saved has been lost
              {showReturn
                ? ", and signing in returns you to the report you were on."
                : "."}
            </p>
          )}

          <form onSubmit={handleSubmit} noValidate className="space-y-5">
            <div className="space-y-2">
              <Label
                htmlFor="email"
                className="font-bold uppercase text-xs tracking-wider"
              >
                Email
              </Label>
              <Input
                id="email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                ref={emailRef}
                placeholder="you@tmeco.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (errors.email)
                    setErrors((p) => ({ ...p, email: undefined }));
                  // The box must not sit there contradicting what is now on
                  // screen. It said the password was wrong about a password
                  // that has since been retyped.
                  clearProblem();
                }}
                // NOT disabled while the request is in flight. Being unable to
                // fix a typo until a hung request finishes was half the defect:
                // on a slow connection that is the whole wait, and the only way
                // out was reloading the page, which nobody does one handed in a
                // glove.
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? "email-error" : undefined}
                className="font-mono bg-background border-2 focus-visible:ring-0 focus-visible:border-primary rounded-none h-12 touch-manipulation"
              />
              {errors.email && (
                <p
                  id="email-error"
                  role="alert"
                  className="text-destructive text-xs font-mono"
                >
                  {errors.email}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label
                htmlFor="password"
                className="font-bold uppercase text-xs tracking-wider"
              >
                Password
              </Label>
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                ref={passwordRef}
                placeholder="Your password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (errors.password)
                    setErrors((p) => ({ ...p, password: undefined }));
                  clearProblem();
                }}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={
                  errors.password ? "password-error" : undefined
                }
                className="font-mono bg-background border-2 focus-visible:ring-0 focus-visible:border-primary rounded-none h-12 touch-manipulation"
              />
              {errors.password && (
                <p
                  id="password-error"
                  role="alert"
                  className="text-destructive text-xs font-mono"
                >
                  {errors.password}
                </p>
              )}
            </div>

            {/*
              ANNOUNCEMENT AND PRESENTATION ARE SEPARATE ELEMENTS, deliberately.
              The old box was mounted only when there was an error and carried
              `role="alert"` and `aria-live="polite"` at once, which contradict.
              Worse, a live region inserted ALREADY POPULATED is announced
              inconsistently, and `error-panel.tsx` records iOS VoiceOver as the
              known silent case on a platform this field tool actually runs on.
              So the region below is mounted always and only its TEXT changes,
              which is the case that reliably speaks. The visible box carries no
              live role of its own, so nothing is announced twice.
            */}
            <p
              aria-live="polite"
              data-live="signin-problem"
              className="sr-only"
            >
              {problem ? `${problem.text} Attempt ${problemCount}.` : ""}
            </p>

            {problem && (
              <div
                id={problemId}
                data-signin-problem={problem.tone}
                className={
                  problem.tone === "signal"
                    ? "flex items-start gap-2 border-2 border-amber-600 bg-amber-50 dark:bg-amber-950/40 p-3 text-sm font-mono"
                    : "flex items-start gap-2 border-2 border-destructive/40 bg-destructive/5 text-destructive p-3 text-sm font-mono"
                }
              >
                <AlertTriangle
                  className="w-4 h-4 mt-0.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="min-w-0 break-words">{problem.text}</span>
              </div>
            )}

            {/*
              `aria-disabled`, NOT `disabled`. A disabled element cannot hold
              focus, so disabling this under the finger that just pressed it
              drops focus to <body>. `delete-report.tsx` documents that and PR
              #81 shipped it twice anyway. The double submit `disabled` would
              have prevented is prevented by the early return in `handleSubmit`,
              which covers the Enter key as well as the tap.
            */}
            <Button
              type="submit"
              aria-disabled={login.isPending}
              aria-busy={login.isPending}
              aria-describedby={problem ? problemId : undefined}
              className={`w-full h-12 text-base font-bold tracking-widest uppercase rounded-none touch-manipulation ${
                login.isPending ? "pointer-events-none opacity-70" : ""
              }`}
            >
              {login.isPending ? (
                <>
                  <Loader2
                    className="mr-2 h-5 w-5 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  Signing in…
                </>
              ) : (
                <>
                  <LogIn className="mr-2 h-5 w-5" aria-hidden="true" />
                  Sign In
                </>
              )}
            </Button>

            {/* Under the button rather than beside the password label: the
                label row is already tight at 390px, and somebody reaches for
                this only after the button has not worked. */}
            <Link
              href="/forgot-password"
              className="block min-h-11 content-center text-center touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring font-mono text-sm underline underline-offset-4"
            >
              Forgot your password?
            </Link>
          </form>
        </div>

        <p className="text-center text-xs font-mono text-muted-foreground mt-6">
          Accounts are provisioned by your administrator.
        </p>
      </div>
    </div>
  );
}
