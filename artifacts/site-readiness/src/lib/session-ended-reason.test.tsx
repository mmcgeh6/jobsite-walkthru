import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getGetCurrentUserQueryKey } from "@workspace/api-client-react";
import { Route, Switch } from "wouter";
import { Login } from "@/pages/login";
import {
  RequireAuth,
  clearSessionEnded,
  hasReturnTarget,
  noteDeliberateSignOut,
  resetSessionSignals,
  sessionDidEnd,
  useLogoutAction,
} from "@/lib/auth";
import { queryClient as appQueryClient } from "@/App";
import {
  errorResponse,
  jsonResponse,
  renderWithClient,
  stubFetch,
} from "@/test/utils";

const USER = { id: 8, name: "Ryan Williamson", email: "ryan@tmeco.com" };
const REASON = /your session ended/i;

/** No status, because the request never reached anybody. */
function dropped(): Promise<Response> {
  return Promise.reject(new TypeError("Failed to fetch"));
}

/** The probe's own retry budget has to be spent before it settles. */
const AFTER_THE_PROBE_GIVES_UP = { timeout: 4_000 };

function meKey() {
  return getGetCurrentUserQueryKey();
}

/** The REAL sign out action, so the wiring is on the path under test. */
function SignOutButton() {
  const { logout } = useLogoutAction();
  return (
    <button type="button" onClick={logout}>
      Sign out
    </button>
  );
}

function app() {
  return (
    <Switch>
      <Route path="/login" component={Login} />
      <Route path="/">
        <RequireAuth>
          <p>the report</p>
          <SignOutButton />
        </RequireAuth>
      </Route>
    </Switch>
  );
}

/**
 * Arrive signed in, so this tab HAS held a user.
 *
 * IT SIGNS IN FOR REAL rather than seeding the cache, and that is required
 * rather than tidy. `setQueryData` does not fire the cache's `onSuccess`, which
 * is what records that this tab holds a user, so a seeded test would leave the
 * tab looking like it had never signed in and every "stays quiet" assertion
 * would pass for the wrong reason.
 *
 * THE APP'S REAL QUERY CLIENT, not the bare harness one. `App.tsx`'s cache
 * handlers are where this feature lives. Without them React Query keeps the
 * previous user on a failed refetch, so the gate redirects to /login on the
 * error while the sign in screen still sees a user and redirects back: the
 * documented ping pong, which in a test surfaces as "Maximum update depth
 * exceeded" rather than as anything readable.
 *
 * Note also that dispatching a synthetic focus event does NOT make React Query
 * refetch. A test written that way sits on the signed in screen measuring
 * nothing, which produced a clean-looking run against a broken build here.
 */
async function arriveSignedIn() {
  stubFetch(() => jsonResponse({ user: USER }));
  renderWithClient(app(), appQueryClient);
  await screen.findByText("the report");
}

/** Force the probe to run again and meet whatever the stub now answers. */
async function probeAgain() {
  await act(async () => {
    await appQueryClient.invalidateQueries({ queryKey: meKey() });
  });
}

function resetAll() {
  resetSessionSignals();
  appQueryClient.clear();
  window.history.pushState({}, "", "/");
}

/**
 * Telling a PM WHY they are looking at the sign in screen.
 *
 * EVERY ASSERTION HERE IS PAIRED, and the pair is the test. "A lost session
 * shows the message" proves nothing alone: a build that shows it
 * unconditionally passes. It only means something next to a cold start that
 * stays quiet, and the cold start is what the first design of this got wrong.
 */
describe("why the sign in screen appeared", () => {
  beforeEach(resetAll);

  afterEach(() => {
    appQueryClient.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("the pair that is the whole point", () => {
    it("says nothing on a first ever visit, when no session was ever held", async () => {
      stubFetch(() => errorResponse(401, "unauthorized"));

      renderWithClient(app(), appQueryClient);

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      await screen.findByLabelText(/email/i);
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
      expect(sessionDidEnd()).toBe(false);
    });

    it("explains itself when a session this tab was holding ends", async () => {
      await arriveSignedIn();

      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      expect(await screen.findByText(REASON)).toBeInTheDocument();
    });
  });

  describe("what must never trigger it", () => {
    it("stays quiet when the connection dropped and the PM chose to sign in", async () => {
      // THIS TEST SIGNS IN FIRST, and that is the point of it. With no user
      // ever held, hoisting the decision into the panel's branch would be a
      // no-op and this would pass against the very defect it guards. Losing the
      // query state is also the only way to reach `SessionUnavailable` at all:
      // with a user still cached, a dropped connection deliberately keeps the
      // app on screen instead, which is the previous card's whole guarantee.
      await arriveSignedIn();

      stubFetch(() => dropped());
      await act(async () => {
        await appQueryClient.resetQueries({ queryKey: meKey() });
      });

      const signIn = await screen.findByRole(
        "link",
        { name: /sign in/i },
        AFTER_THE_PROBE_GIVES_UP,
      );
      await userEvent.click(signIn);

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
      expect(sessionDidEnd()).toBe(false);
    });

    it("stays quiet when the answer was a 403 rather than a 401", async () => {
      await arriveSignedIn();

      stubFetch(() => errorResponse(403, "forbidden"));
      await probeAgain();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      await screen.findByLabelText(/email/i);
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
      expect(sessionDidEnd()).toBe(false);
    });

    it("stays quiet when the PM asked to sign out", async () => {
      await arriveSignedIn();

      noteDeliberateSignOut();
      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      await screen.findByLabelText(/email/i);
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    });
  });

  describe("the sign out that failed, which has two opposite right answers", () => {
    it("stays quiet when the sign out took, despite failing to say so", async () => {
      await arriveSignedIn();

      // Pressed, no answer came back, but the server did end it.
      noteDeliberateSignOut();
      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    });

    it("stays quiet through the REAL sign out action, not just the helper", async () => {
      // THE OTHER TESTS IN THIS BLOCK CALL `noteDeliberateSignOut()` BY HAND,
      // which tests the function and not the wiring. A mutation run proved the
      // difference: deleting the call from `useLogoutAction` left every one of
      // them green. This one presses the button.
      await arriveSignedIn();

      // The sign out request fails, so the PM stays put, but the server may
      // well have ended the session anyway.
      stubFetch((url) =>
        String(url).includes("/api/auth/logout")
          ? Promise.reject(new TypeError("Failed to fetch"))
          : jsonResponse({ user: USER }),
      );
      await userEvent.click(screen.getByRole("button", { name: /sign out/i }));
      await waitFor(() => expect(window.location.pathname).toBe("/"));

      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    });

    it("STILL explains a real expiry later, when the sign out did not take", async () => {
      await arriveSignedIn();

      // Pressed and failed. The session is still alive, so the next probe
      // answers with the user, and THAT is what makes the intent stale.
      noteDeliberateSignOut();
      await probeAgain();
      expect(screen.getByText("the report")).toBeInTheDocument();

      // An hour later it expires on its own. This must still be explained.
      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      expect(await screen.findByText(REASON)).toBeInTheDocument();
    });
  });

  describe("it is one shot, not a property of the cache", () => {
    it("does not raise it again for a session already reported", async () => {
      await arriveSignedIn();

      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();
      await waitFor(() => expect(sessionDidEnd()).toBe(true));

      // Spend it the way the sign in screen does, then probe again. The cached
      // negative value is unchanged, so a design that read the cache instead of
      // recording a transition would raise it a second time here.
      clearSessionEnded();
      await probeAgain();

      expect(sessionDidEnd()).toBe(false);
    });
  });

  describe("how it is announced", () => {
    it("puts focus on the heading and describes it with the reason", async () => {
      await arriveSignedIn();

      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();

      await screen.findByText(REASON);
      const heading = screen.getByRole("heading", { name: /sign in/i });
      await waitFor(() => expect(document.activeElement).toBe(heading));

      const described = heading.getAttribute("aria-describedby");
      expect(described).toBeTruthy();
      expect(document.getElementById(described as string)).toHaveTextContent(
        REASON,
      );
    });

    it("leaves focus alone on a cold start, with nothing to announce", async () => {
      stubFetch(() => errorResponse(401, "unauthorized"));

      renderWithClient(app(), appQueryClient);
      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      const heading = await screen.findByRole("heading", { name: /sign in/i });

      expect(document.activeElement).not.toBe(heading);
      expect(heading).not.toHaveAttribute("aria-describedby");
    });
  });

  describe("spending it", () => {
    it("clears on the first submit even when the fields are empty", async () => {
      await arriveSignedIn();

      stubFetch(() => errorResponse(401, "unauthorized"));
      await probeAgain();
      expect(await screen.findByText(REASON)).toBeInTheDocument();

      // Nothing typed. The validation returns early, and the reason must still
      // be spent: clearing it below those returns would miss this entirely.
      await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

      await waitFor(() =>
        expect(screen.queryByText(REASON)).not.toBeInTheDocument(),
      );
      expect(await screen.findByText(/enter your email/i)).toBeInTheDocument();
      expect(sessionDidEnd()).toBe(false);
    });
  });
});

/**
 * Guarantees that a mutation run found had NO test behind them.
 *
 * All four survived a mutation battery until these were written. They are
 * grouped because they share a cause: each is a small guard whose absence is
 * invisible unless a test aims at it directly.
 */
describe("the guards a mutation run found unprotected", () => {
  beforeEach(resetAll);

  afterEach(() => {
    appQueryClient.clear();
    vi.unstubAllGlobals();
  });

  it("ignores a successful query that is not the session probe", async () => {
    await arriveSignedIn();

    // A different query answering with something user shaped must not be able
    // to record a session. Without the key guard in App.tsx's onSuccess, any
    // endpoint returning { user } would establish one.
    noteDeliberateSignOut();
    await act(async () => {
      appQueryClient.setQueryData(["/api/reports/owners"], {
        user: { id: 99 },
      });
      await appQueryClient.fetchQuery({
        queryKey: ["/api/reports/owners"],
        queryFn: async () => ({ user: { id: 99 } }),
      });
    });

    // The sign out intent must still stand: nothing about that query confirms
    // this session.
    stubFetch(() => errorResponse(401, "unauthorized"));
    await probeAgain();
    expect(sessionDidEnd()).toBe(false);
  });

  it("resetSessionSignals forgets the user, not just the reason", async () => {
    await arriveSignedIn();

    resetSessionSignals();

    // With the tab's user forgotten, a 401 is a cold start and says nothing.
    stubFetch(() => errorResponse(401, "unauthorized"));
    await probeAgain();
    expect(sessionDidEnd()).toBe(false);
  });

  // `resetSessionSignals` also clears `signOutRequestedFor`, and that line has
  // deliberately NO test, because a mutation run showed it cannot have one.
  // The only writer of `tabUserId` is `noteSessionConfirmed`, which always
  // clears the intent, so an intent that survived the reset is cleared again
  // before anything could observe it. The line stays as hygiene for a helper
  // whose whole job is a clean slate; a test for it would be unfalsifiable, and
  // the first version of this file had exactly that test until the mutant
  // survived it.

  it("records the user on the REAL sign in path, not only on a probe", async () => {
    // THE BUG THIS EXISTS FOR SHIPPED PAST A GREEN SUITE. Signing in writes the
    // user with `setQueryData`, which does not fire the cache's `onSuccess`, so
    // nothing recorded that the tab holds a user. For the whole 60 second
    // staleTime afterwards a revoked session read as a cold start and said
    // nothing, which is the defect this card exists to remove. No test drove
    // the real mutation, which is why it survived.
    window.history.pushState({}, "", "/login");
    let signedIn = false;
    stubFetch((url, init) => {
      const u = String(url);
      if (u.includes("/api/auth/login")) {
        signedIn = true;
        return jsonResponse({ user: USER });
      }
      if (u.includes("/api/auth/me")) {
        return signedIn
          ? jsonResponse({ user: USER })
          : errorResponse(401, "unauthorized");
      }
      return jsonResponse({});
    });

    renderWithClient(app(), appQueryClient);
    await screen.findByLabelText(/email/i);
    await userEvent.type(screen.getByLabelText(/email/i), USER.email);
    await userEvent.type(screen.getByLabelText(/password/i), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    await screen.findByText("the report");

    // Now the session is revoked, inside the staleTime window.
    signedIn = false;
    await probeAgain();

    await waitFor(() => expect(sessionDidEnd()).toBe(true));
    expect(await screen.findByText(REASON)).toBeInTheDocument();
  });

  it("suppresses the reason for a 401 that lands WHILE the sign out is still in flight", async () => {
    // The sign out is recorded BEFORE the request, not when it settles. The
    // logout deadline is 8 seconds and a probe can answer 401 inside that
    // window, so recording it on settle would leave this case unexplained.
    await arriveSignedIn();

    let releaseLogout: (() => void) | undefined;
    const logoutHangs = new Promise<Response>((resolve) => {
      releaseLogout = () => resolve(jsonResponse({}));
    });
    stubFetch((url) =>
      String(url).includes("/api/auth/logout")
        ? logoutHangs
        : errorResponse(401, "unauthorized"),
    );

    await userEvent.click(screen.getByRole("button", { name: /sign out/i }));
    // Still in flight, and the session probe answers 401 right now.
    await probeAgain();

    expect(sessionDidEnd()).toBe(false);

    // Let the sign out finish inside act and wait for it to land, rather than
    // leaving a mutation in flight when the test exits. A dangling one settles
    // after teardown and its state update lands on an unmounted tree.
    await act(async () => {
      releaseLogout?.();
    });
    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  });
});

/**
 * The handoff, which is a separate guarantee from either half.
 *
 * Recording correctly and reading correctly can BOTH hold while the feature is
 * dead, because the fact has to survive a redirect and a remount in between.
 * This repo has already shipped a mutation battery that scored 19 of 20 and
 * proved nothing, for exactly that reason.
 */
describe("the reason survives the redirect", () => {
  beforeEach(resetAll);

  afterEach(() => {
    appQueryClient.clear();
    vi.unstubAllGlobals();
  });

  it("reaches the rendered sign in screen, not just the module", async () => {
    await arriveSignedIn();

    stubFetch(() => errorResponse(401, "unauthorized"));
    await probeAgain();

    // Both halves, deliberately: the module fact AND the pixel it produces.
    await waitFor(() => expect(sessionDidEnd()).toBe(true));
    // The WHOLE sentence, not just the first clause. The second one is the
    // part that answers "did the app eat my work", and a matcher for
    // /your session ended/i alone lets it be deleted with the suite green.
    expect(
      await screen.findByText(
        /your session ended\. nothing you saved has been lost\./i,
      ),
    ).toBeInTheDocument();
    expect(
      document.querySelector('[data-signin-reason="session-ended"]'),
    ).toBeTruthy();
  });
});

/**
 * What that sentence says when there is somewhere to go back to.
 *
 * A CLAUSE ON THE EXISTING SENTENCE, not a second one. `login.tsx` argues at
 * length against two explanations 250px apart on a 390px screen with the
 * keyboard over one of them, and that argument still holds; this is the same
 * paragraph, already wired to the heading's `aria-describedby`, so the
 * announcement costs nothing extra.
 *
 * PAIRED, like everything else in this file. "It says where they are going"
 * passes against a build that says it unconditionally, and saying it after a
 * session that ended on the dashboard would be a promise about a report that
 * does not exist.
 */
describe("where the sign in screen says it is taking them", () => {
  beforeEach(resetAll);
  afterEach(() => {
    appQueryClient.clear();
    vi.unstubAllGlobals();
  });

  function appWithAReport() {
    return (
      <Switch>
        <Route path="/login" component={Login} />
        <Route path="/reports/:id">
          <RequireAuth>
            <p>the report</p>
          </RequireAuth>
        </Route>
        <Route path="/">
          <RequireAuth>
            <p>the dashboard</p>
          </RequireAuth>
        </Route>
      </Switch>
    );
  }

  async function sessionEndsOn(url: string, landing: string) {
    window.history.pushState({}, "", url);
    stubFetch(() => jsonResponse({ user: USER }));
    renderWithClient(appWithAReport(), appQueryClient);
    await screen.findByText(landing);
    stubFetch(() => errorResponse(401, "unauthorized"));
    await probeAgain();
    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  }

  it("promises the report when a session ended on one", async () => {
    await sessionEndsOn("/reports/47", "the report");

    expect(hasReturnTarget()).toBe(true);
    expect(
      await screen.findByText(
        /nothing you saved has been lost, and signing in returns you to the report you were on\./i,
      ),
    ).toBeInTheDocument();
  });

  it("promises nothing when a session ended on the dashboard", async () => {
    await sessionEndsOn("/", "the dashboard");

    // The dashboard is the default, never a target, so there is nothing to
    // promise and the sentence is the one that shipped before this.
    expect(hasReturnTarget()).toBe(false);
    expect(
      await screen.findByText(
        /your session ended\. nothing you saved has been lost\./i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/returns you to the report/i)).toBeNull();
  });

  /**
   * The sentence must not SPEND the target. A consuming read here leaves the
   * success handler with nothing and lands the person on the dashboard, having
   * just told them otherwise, and an end-to-end test that renders no sign in
   * screen would stay green through it.
   */
  it("reads the target without spending it", async () => {
    await sessionEndsOn("/reports/47", "the report");
    await screen.findByText(/returns you to the report you were on/i);
    expect(hasReturnTarget()).toBe(true);
  });
});
