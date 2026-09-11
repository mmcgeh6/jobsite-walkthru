import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getGetCurrentUserQueryKey } from "@workspace/api-client-react";
import { Route, Switch } from "wouter";
import { Login } from "@/pages/login";
import {
  AUTH_QUERY_OPTIONS,
  RequireAuth,
  clearSessionEnded,
  currentIdentityEpoch,
  hasReturnTarget,
  noteProbeAnswer,
  noteSessionConfirmed,
  rememberReturnTarget,
  resetSessionSignals,
  sessionDidEnd,
  takeReturnTarget,
  useViewerId,
} from "@/lib/auth";
import { draftKey, hasDraft } from "@/lib/draft-stash";
import { queryClient as appQueryClient } from "@/App";
import {
  createTestQueryClient,
  errorResponse,
  jsonResponse,
  renderWithClient,
  stubFetch,
} from "@/test/utils";

const ME = "/api/auth/me";
const USER = { id: 8, name: "Ryan Williamson", email: "ryan@tmeco.com" };

/** A request that never reaches the server: no status, which is the whole point. */
function dropped(): Promise<Response> {
  return Promise.reject(new TypeError("Failed to fetch"));
}

/**
 * Long enough for the probe to spend its OWN retry budget before settling.
 *
 * `createTestQueryClient` disables retries, but `AUTH_QUERY_OPTIONS` sets its
 * own `retry` per query, which is the point of it, so it overrides the harness
 * and a dropped connection here really does take one retry plus a 1s delay to
 * reach the error state. testing-library's async timeout is deliberately left
 * at its 1s default in this repo, so the wait is stated here rather than raised
 * globally for every unrelated test.
 */
const AFTER_THE_PROBE_GIVES_UP = { timeout: 4_000 };

function meKey() {
  return getGetCurrentUserQueryKey();
}

/**
 * The session gate, which used to read every failure as "signed out".
 *
 * WHAT MAKES THESE TESTS WORTH ANYTHING. The old guard was
 * `if (isError || !data?.user) redirect`, so a test that only asserted "a 401
 * sends you to /login" would have passed against it unchanged: it redirected on
 * everything. Every assertion below is therefore paired, and the pair is the
 * test. A 401 redirecting only means something next to a dropped connection
 * that does not.
 */
describe("RequireAuth", () => {
  beforeEach(() => {
    // Module scope outlives a test. Without this, an assertion that the sign
    // in screen is quiet passes or fails on TEST ORDERING, and goes red for
    // whoever adds an unrelated test above it.
    resetSessionSignals();
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    // Real timers here rather than at the end of the one test that fakes them:
    // an assertion throwing before that line would leak frozen timers into
    // every test after it. login.test.tsx already does this; the twin was left.
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends the PM to the sign in screen when the server says they are not signed in", async () => {
    stubFetch(() => errorResponse(401, "unauthorized"));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  });

  it("keeps them exactly where they are when the connection drops instead", async () => {
    stubFetch(() => dropped());

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    // The panel, not the sign in screen. This is the defect the card is about:
    // one dropped packet on a jobsite used to look identical to being logged
    // out.
    expect(
      await screen.findByRole(
        "heading",
        { name: /could not check your sign in/i },
        AFTER_THE_PROBE_GIVES_UP,
      ),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });

  it("does not interrupt a PM who is already working when a background probe fails", async () => {
    const client = createTestQueryClient();
    client.setQueryData(meKey(), { user: USER });
    stubFetch(() => dropped());

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
      client,
    );

    expect(screen.getByText("the report")).toBeInTheDocument();

    await act(async () => {
      await client.invalidateQueries({ queryKey: meKey() });
    });

    // Still working. No redirect, and no full page panel thrown over the top
    // of what they were doing.
    await waitFor(
      () => expect(screen.getByText("the report")).toBeInTheDocument(),
      AFTER_THE_PROBE_GIVES_UP,
    );
    expect(window.location.pathname).toBe("/");
    expect(
      screen.queryByRole("heading", { name: /could not check your sign in/i }),
    ).not.toBeInTheDocument();
  });

  it("signs them out anyway when the failure IS a 401, even with a user already loaded", async () => {
    // THE ORDERING PROPERTY, and the reason the branch for a 401 sits above the
    // branch for cached data. React Query keeps the previous `data` when a
    // refetch errors, so a guard that checked "do we have a user" first would
    // render the whole app for somebody the server has just rejected. Moving
    // that branch down is a silent security regression, and this is what fails.
    const client = createTestQueryClient();
    client.setQueryData(meKey(), { user: USER });
    stubFetch(() => errorResponse(401, "unauthorized"));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
      client,
    );

    expect(screen.getByText("the report")).toBeInTheDocument();

    await act(async () => {
      await client.invalidateQueries({ queryKey: meKey() });
    });

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  });

  it("fails closed when the server rejects the session with something other than a 401", async () => {
    // A 403 from a proxy, or a future disabled-account rule. Keyed on a bare
    // 401 this matched neither the redirect nor the panel, fell through to the
    // cached-user branch, and rendered the whole app for a session the server
    // had already rejected. The API only emits 401 today, which is exactly why
    // no other test here would ever have caught it.
    const client = createTestQueryClient();
    client.setQueryData(meKey(), { user: USER });
    stubFetch(() => errorResponse(403, "forbidden"));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
      client,
    );

    await act(async () => {
      await client.invalidateQueries({ queryKey: meKey() });
    });

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  });

  it("does NOT treat a 429 on the probe as an answer about the session", async () => {
    // The other half: "not now" is not "you are not signed in". Without this,
    // widening the branch to every 4xx would look correct.
    stubFetch(() => errorResponse(429, "slow down"));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    expect(
      await screen.findByRole(
        "heading",
        { name: /could not check your sign in/i },
        AFTER_THE_PROBE_GIVES_UP,
      ),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });

  it("sends them to the sign in screen when the probe answers with no user", async () => {
    stubFetch(() => jsonResponse({ user: null }));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  });

  it("offers a way out that is not the Retry, for someone who is not signed in at all", async () => {
    // This branch is also reached by a signed out visitor whenever the probe
    // fails with anything other than a 401: the API down, a 502 mid deploy, a
    // CORS failure. With only a Retry they are stuck behind a check that will
    // never pass, and editing the URL by hand is not a way out.
    stubFetch(() => dropped());

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    const signIn = await screen.findByRole(
      "link",
      { name: /sign in/i },
      AFTER_THE_PROBE_GIVES_UP,
    );
    expect(signIn).toHaveAttribute("href", "/login");
  });

  it("lets the Retry recover, and puts the app back", async () => {
    let attempt = 0;
    const fetchStub = stubFetch(() => {
      attempt += 1;
      return attempt <= 2 ? dropped() : jsonResponse({ user: USER });
    });

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    const retry = await screen.findByRole(
      "button",
      { name: "Retry" },
      AFTER_THE_PROBE_GIVES_UP,
    );
    const before = fetchStub.callsTo(ME).length;

    await userEvent.click(retry);

    // A real second request has to reach the stub. Asserting the callback fired
    // would prove nothing about whether anything was refetched.
    await waitFor(() =>
      expect(fetchStub.callsTo(ME).length).toBeGreaterThan(before),
    );
    expect(await screen.findByText("the report")).toBeInTheDocument();
  });

  it("says it is retrying while it is retrying", async () => {
    let attempt = 0;
    stubFetch(() => {
      attempt += 1;
      // Fail the first two (the attempt plus its one retry), then hang, so the
      // in-flight state is observable rather than a race.
      return attempt <= 2 ? dropped() : new Promise<Response>(() => {});
    });

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    const retry = await screen.findByRole(
      "button",
      { name: "Retry" },
      AFTER_THE_PROBE_GIVES_UP,
    );
    await userEvent.click(retry);

    // The exact accessible name, because a /retry/i matcher matches both words
    // and would pass against the dead looking button this replaced.
    const busy = await screen.findByRole("button", { name: "Retrying…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).toHaveAttribute("aria-disabled", "true");
  });

  it("tells the PM it is still trying rather than spinning in silence", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubFetch(() => new Promise<Response>(() => {}));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
    );

    expect(screen.getByText(/checking your session/i)).toBeInTheDocument();
    expect(screen.queryByText(/still checking/i)).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect(
      screen.getByText(/still checking your session/i),
    ).toBeInTheDocument();
    vi.useRealTimers();
  });
});

/**
 * The options themselves, asserted directly.
 *
 * These are not decoration. `App.tsx` records in as many words that the test
 * harness builds its own client with `retry: false`, so "no component test can
 * observe this default"; the same is true of everything configured here. A
 * change to any of these lines is invisible to every test above, and two of
 * them are the difference between this feature working and doing nothing at all.
 */
describe("AUTH_QUERY_OPTIONS", () => {
  it("attempts the request even when the browser reports itself offline", () => {
    // THE ONE THAT LOOKS LIKE A DETAIL AND IS NOT. React Query's default
    // network mode gates on `onlineManager.isOnline()`, and `retryer.js` calls
    // `pause().then(run)` rather than `run()` when it is false, so the query
    // function is never invoked: no request, no error, and no deadline, because
    // `customFetch` is never reached. Every mechanism in this file would be
    // inert in exactly the case the card was written about.
    expect(AUTH_QUERY_OPTIONS.query.networkMode).toBe("always");
  });

  it("gives the probe its own retry budget rather than the app's", () => {
    // The app default is three retries with 1s, 2s and 4s of backoff. Inherited
    // here on a 6 second deadline that is a 31 second full page spinner.
    expect(AUTH_QUERY_OPTIONS.query.retry(0, new TypeError("boom"))).toBe(true);
    expect(AUTH_QUERY_OPTIONS.query.retry(1, new TypeError("boom"))).toBe(
      false,
    );
    expect(AUTH_QUERY_OPTIONS.query.retryDelay).toBe(1_000);
  });

  it("does not retry an answer the server has already given", () => {
    expect(AUTH_QUERY_OPTIONS.query.retry(0, { status: 401 } as unknown)).toBe(
      false,
    );
  });

  it("carries a deadline", () => {
    expect(AUTH_QUERY_OPTIONS.request.timeoutMs).toBeGreaterThan(0);
  });

  it("puts no signal in the request options", () => {
    // The generated query function is `getCurrentUser({ signal, ...request })`,
    // spreading these SECOND, so a signal here would silently replace React
    // Query's own cancellation signal and a cancelled query would keep
    // fetching. Nothing needs one; this is the guard that keeps it that way.
    expect("signal" in AUTH_QUERY_OPTIONS.request).toBe(false);
  });
});

/**
 * The app's REAL query client, because the harness's own has no cache handlers.
 *
 * `createTestQueryClient` builds a bare client, so every test above runs with
 * `App.tsx`'s `queryCache.onError` absent. That is right for the gate's own
 * behaviour and wrong for this: the rule below lives in `App.tsx` and nothing
 * else can observe it. A mutation battery is what found the hole, by deleting
 * the line and watching every test stay green.
 */
describe("the cache after a 401 on the session probe", () => {
  // THE SUITES THAT NEED THIS ARE THE ONES USING THE APP'S REAL CLIENT, which
  // is the opposite of where it first went. A bare test client has no cache
  // handlers, so it cannot record a session at all; this describe and the one
  // below can, and leak `sessionEnded` into whatever runs after them.
  beforeEach(resetSessionSignals);

  afterEach(() => {
    appQueryClient.clear();
    vi.unstubAllGlobals();
  });

  it("stops holding a user the server has just rejected", async () => {
    // THE REDIRECT PING PONG THIS PREVENTS. React Query KEEPS the previous
    // `data` when a refetch errors. So after the probe 401s, `RequireAuth` sees
    // the 401 and sends them to /login, and `login.tsx` reads only `data` from
    // the same query, finds the retained user, and sends them straight back.
    // The two guards disagree for ever and the screen flickers between them.
    window.history.pushState({}, "", "/");
    appQueryClient.setQueryData(meKey(), { user: USER });
    stubFetch(() => errorResponse(401, "unauthorized"));

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
      appQueryClient,
    );

    await act(async () => {
      await appQueryClient.invalidateQueries({ queryKey: meKey() });
    });

    await waitFor(() =>
      expect(appQueryClient.getQueryData(meKey())).toEqual({ user: null }),
    );
  });
});

/**
 * Signing in and arriving, which neither file could see on its own.
 *
 * `login.test.tsx` renders the sign in screen with nothing behind it, so the
 * destination cannot bounce; `auth.test.tsx` never signs anybody in. The defect
 * lives exactly between them, which is why a mutation run found it: deleting
 * the cache write after a successful sign in left both files green.
 */
describe("signing in and landing on a guarded route", () => {
  beforeEach(resetSessionSignals);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("arrives at the dashboard without bouncing back to the sign in screen", async () => {
    window.history.pushState({}, "", "/login");
    const client = createTestQueryClient();
    // The state a returning visitor is actually in: a probe already answered
    // "nobody is signed in".
    client.setQueryData(meKey(), { user: null });

    stubFetch((url) => {
      if (url === "/api/auth/login") return jsonResponse({ user: USER });
      // The probe never answers. On jobsite cellular the sign in getting
      // through and the follow up not is the ordinary case, and it is what
      // makes the difference visible: with the answer we were already given
      // written into the cache, none of this needs the probe at all.
      return new Promise<Response>(() => {});
    });

    renderWithClient(
      <Switch>
        <Route path="/login">
          <Login />
        </Route>
        <Route path="/">
          <RequireAuth>
            <p>the dashboard</p>
          </RequireAuth>
        </Route>
      </Switch>,
      client,
    );

    await userEvent.type(
      await screen.findByLabelText(/email/i),
      "pm@tmeco.com",
    );
    await userEvent.type(screen.getByLabelText(/password/i), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(await screen.findByText("the dashboard")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });
});

/**
 * The single place this tab learns who it belongs to, and therefore the only
 * place that can sweep the previous person's stashed drafts.
 *
 * A sign in submitted on this tab is not the only way the person changes. The
 * cookie is shared between tabs and session storage is not, so somebody signing
 * in on a second tab changes THIS tab's person with no sign in and no sign out
 * here at all, and the change arrives as an ordinary probe answer. A sign in
 * here that timed out and was later confirmed by a re-probe takes the same path.
 * Neither reaches the sign in form's own handler.
 */
describe("noteSessionConfirmed and the drafts in this tab", () => {
  const A = 41;
  const B = 42;
  const LEGACY = "tme.report-draft:5:summary";
  const draftFor = (id: number) => draftKey(id, 5, "summary");

  beforeEach(() => {
    resetSessionSignals();
    window.sessionStorage.clear();
  });

  const stash = (id: number) =>
    window.sessionStorage.setItem(
      draftFor(id),
      JSON.stringify(`half a sentence from ${id}`),
    );

  it("takes the previous person's draft when the probe comes back as somebody new", () => {
    noteSessionConfirmed(A);
    stash(A);
    window.sessionStorage.setItem(LEGACY, JSON.stringify("from before owners"));

    // No sign in and no sign out on this tab: another tab signed in, the cookie
    // is shared, and this is how the change arrives here.
    noteSessionConfirmed(B);

    expect(hasDraft(draftFor(A))).toBe(false);
    // A key from before drafts carried an owner belongs to nobody, so it can
    // never be handed over and goes with them.
    expect(hasDraft(LEGACY)).toBe(false);
  });

  /**
   * The guarded version of this was written first and was wrong. Guarding on
   * `tabUserId` having changed reasons about MODULE state, and module state does
   * not survive a reload while session storage does: refresh the tab, sign in as
   * somebody else, and a guarded sweep sees a cold start and does nothing while
   * the previous person's words are still sitting there.
   */
  it("sweeps on a FIRST confirmation too, because a reload forgets who was here", () => {
    stash(A);
    noteSessionConfirmed(B);
    expect(hasDraft(draftFor(A))).toBe(false);
  });

  it("keeps the arriving person's OWN draft", () => {
    stash(B);
    stash(A);
    noteSessionConfirmed(B);
    expect(hasDraft(draftFor(B))).toBe(true);
    expect(hasDraft(draftFor(A))).toBe(false);
  });

  /**
   * The case the stash exists for, and the one an unconditional sweep has to
   * survive: a session expiring under an open editor and the same person
   * signing back in. It also covers the ordinary background probe, which
   * confirms the same person every 60 seconds and must not cost them anything.
   */
  it("keeps the same person's draft across an expiry and a return", () => {
    noteSessionConfirmed(A);
    stash(A);
    noteProbeAnswer(401);
    noteSessionConfirmed(A);
    expect(hasDraft(draftFor(A))).toBe(true);
  });

  /**
   * The invariant the sign out guard rests on, asserted directly rather than
   * through a scenario.
   *
   * A lapse is not an ARRIVAL. Nobody new is here, so anything started under
   * the person whose session just ended is still theirs to finish, and a sign
   * out of theirs that answers afterwards must still clean up. Counting a lapse
   * would put back the regression where a 401 mid sign out left that person's
   * own reports and drafts sitting in the tab.
   */
  it("counts arrivals, not lapses", () => {
    noteSessionConfirmed(A);
    const afterArrival = currentIdentityEpoch();
    noteProbeAnswer(401);
    expect(currentIdentityEpoch()).toBe(afterArrival);
    // And a second lapse, which is the path a sign out intent does not absorb.
    noteProbeAnswer(401);
    expect(currentIdentityEpoch()).toBe(afterArrival);
  });

  it("counts a different person arriving", () => {
    noteSessionConfirmed(A);
    const afterA = currentIdentityEpoch();
    noteSessionConfirmed(B);
    expect(currentIdentityEpoch()).toBeGreaterThan(afterA);
    // But not the same person being re-confirmed, which an ordinary background
    // probe does every staleTime.
    const afterB = currentIdentityEpoch();
    noteSessionConfirmed(B);
    expect(currentIdentityEpoch()).toBe(afterB);
  });

  it("keeps it across a repeated confirmation of the same person", () => {
    noteSessionConfirmed(A);
    stash(A);
    noteSessionConfirmed(A);
    noteSessionConfirmed(A);
    expect(hasDraft(draftFor(A))).toBe(true);
  });
});

/**
 * Coming back to the report a session ended on.
 *
 * THESE RUN AGAINST THE APP'S REAL CLIENT, and that is the test rather than a
 * detail. The whole mechanism hangs off `noteProbeAnswer`, which production
 * installs in `App.tsx`'s `queryCache.onError` and which `createTestQueryClient`
 * does not have at all. Hand-driving the flag would leave every ABSENCE
 * assertion below passing because the feature was switched off, which is this
 * file's own recurring defect and is written up about `renderSignedIn` in
 * `test/utils.tsx`. Driving a real 401 through `appQueryClient` means a deleted
 * line in `App.tsx` goes red here.
 *
 * The first two are a PAIR and neither is worth anything alone. "Returns them
 * to the report" passes against a version that records unconditionally;
 * "a cold start still lands on the dashboard" passes against a version that
 * records nothing at all. Together they pin the gate in both directions.
 */
describe("the report a session ended on", () => {
  beforeEach(() => {
    resetSessionSignals();
    appQueryClient.clear();
    // Both of these are what the sibling describes carry and this one did not.
    // jsdom keeps session storage for the whole FILE, and `signIn()` here runs
    // `noteSessionConfirmed`, which sweeps it.
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    appQueryClient.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The app, enough of it to be redirected out of and signed back into. */
  function theApp() {
    return (
      <Switch>
        <Route path="/login">
          <Login />
        </Route>
        <Route path="/reports/:id">
          <RequireAuth>
            <p>report 47</p>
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

  /** 401 until somebody signs in, then the session they just created. */
  function serverThatEndsTheSession() {
    let signedIn = false;
    return stubFetch((url) => {
      if (url === "/api/auth/login") {
        signedIn = true;
        return jsonResponse({ user: USER });
      }
      return signedIn
        ? jsonResponse({ user: USER })
        : errorResponse(401, "unauthorized");
    });
  }

  async function signIn() {
    await userEvent.type(
      await screen.findByLabelText(/email/i),
      "pm@tmeco.com",
    );
    await userEvent.type(screen.getByLabelText(/password/i), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
  }

  /**
   * A session ending on an arbitrary URL, with the gate rendered on its own.
   *
   * `theApp()` cannot serve this. A path no route matches renders nothing at
   * all, so there is no gate, no redirect, and nothing to refuse: the first
   * version of the test below asserted a refusal that the Switch had made
   * unreachable.
   */
  async function theSessionEndsAt(url: string) {
    window.history.pushState({}, "", url);
    appQueryClient.setQueryData(meKey(), { user: USER });
    noteSessionConfirmed(USER.id);
    serverThatEndsTheSession();
    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
      appQueryClient,
    );
    await theSessionEnds();
  }

  /** The real thing: a probe that comes back 401 while somebody is working. */
  async function theSessionEnds() {
    await act(async () => {
      await appQueryClient.invalidateQueries({ queryKey: meKey() });
    });
    await waitFor(() => expect(window.location.pathname).toBe("/login"));
  }

  it("puts the PM back on it after they sign in again", async () => {
    window.history.pushState({}, "", "/reports/47");
    appQueryClient.setQueryData(meKey(), { user: USER });
    // This tab HELD a user. Without it the probe answering 401 is a cold start
    // and nothing is supposed to be remembered: see the next test.
    noteSessionConfirmed(USER.id);
    serverThatEndsTheSession();

    renderWithClient(theApp(), appQueryClient);
    await theSessionEnds();
    await signIn();

    expect(await screen.findByText("report 47")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/reports/47");
  });

  it("still lands a cold start on the dashboard, however deep the link", async () => {
    // Same URL, same REAL 401 through the app's own cache handlers, same sign
    // in. The ONLY difference from its partner above is the missing
    // `noteSessionConfirmed`, so this tab never held a user and
    // `noteProbeAnswer` returns at its `lost === null` guard.
    //
    // Seeding `{ user: null }` instead is what an earlier version did, and it
    // measured nothing: that lands the query in a fresh success state with a
    // 60s staleTime, so no fetch happens, the 401 stub is never served, and
    // the redirect comes from the no-user branch rather than from the answered
    // 4xx one. Deleting the `lost === null` guard left it green.
    window.history.pushState({}, "", "/reports/47");
    appQueryClient.setQueryData(meKey(), { user: USER });
    serverThatEndsTheSession();

    renderWithClient(theApp(), appQueryClient);
    await theSessionEnds();
    await signIn();

    expect(await screen.findByText("the dashboard")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });

  /**
   * The shared jobsite phone, which needs no reload and no sign out.
   *
   * `noteSessionConfirmed`'s own docblock spells the path out: the cookie is
   * shared between tabs, so a session lapsing and somebody ELSE signing in
   * passes through no sign out at all and the tab stays open all day.
   */
  it("does not hand it to the next person who signs in on the same phone", async () => {
    const SOMEBODY_ELSE = { id: 99, name: "Dana", email: "dana@tmeco.com" };
    window.history.pushState({}, "", "/reports/47");
    appQueryClient.setQueryData(meKey(), { user: USER });
    noteSessionConfirmed(USER.id);

    let signedIn = false;
    stubFetch((url) => {
      if (url === "/api/auth/login") {
        signedIn = true;
        return jsonResponse({ user: SOMEBODY_ELSE });
      }
      return signedIn
        ? jsonResponse({ user: SOMEBODY_ELSE })
        : errorResponse(401, "unauthorized");
    });

    renderWithClient(theApp(), appQueryClient);
    await theSessionEnds();

    // The sentence and the landing are pinned TOGETHER, deliberately. The
    // sentence cannot consult an owner, because nobody has signed in when it is
    // rendered, so it promises a return to whoever is holding the phone while
    // the mechanism behind it refuses. Asserting only the landing invites the
    // next reader to resolve that disagreement by deleting the owner check.
    expect(
      await screen.findByText(/returns you to the report you were on/i),
    ).toBeInTheDocument();

    await signIn();

    expect(await screen.findByText("the dashboard")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });

  /**
   * The probe answering WHILE a sign in is still in flight.
   *
   * `login.tsx` says in its own comment that this window is ordinary: the probe
   * refetches on window focus, which on a jobsite phone is unlocking the handset
   * while typing a password. Without the `isPending` guard the
   * already-authenticated branch mounts mid-flight, SPENDS the target and goes
   * to the report; the login answer then reaches a handler built to survive that
   * unmount, finds nothing left to take, and replaces the report with the
   * dashboard. The target is one shot, so it is gone.
   */
  it("does not lose the report when the probe answers mid sign in", async () => {
    noteSessionConfirmed(USER.id);
    noteProbeAnswer(401);
    rememberReturnTarget("/reports/47");

    window.history.pushState({}, "", "/login");
    appQueryClient.setQueryData(meKey(), { user: null });
    let answerTheLogin: ((response: Response) => void) | undefined;
    stubFetch((url) => {
      if (url === "/api/auth/login")
        return new Promise<Response>((resolve) => {
          answerTheLogin = resolve;
        });
      return jsonResponse({ user: USER });
    });

    renderWithClient(theApp(), appQueryClient);
    await userEvent.type(
      await screen.findByLabelText(/email/i),
      "pm@tmeco.com",
    );
    await userEvent.type(screen.getByLabelText(/password/i), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    await waitFor(() => expect(answerTheLogin).toBeDefined());

    // The phone is unlocked, the probe refetches, and it comes back with a
    // user while the password request is still open.
    await act(async () => {
      appQueryClient.setQueryData(meKey(), { user: USER });
      // React Query notifies its observers on a microtask, so without letting
      // the loop turn the write lands in the cache and no component has seen
      // it yet. A diagnostic proved that: the cache held the user while the
      // sign in form was still on screen, so the race this test exists for was
      // never reached and it passed with the guard deleted.
      await new Promise((settle) => setTimeout(settle, 0));
    });

    // THE ASSERTION THAT PINS THE GUARD, and it has to come here rather than at
    // the end. Asserting only the final landing passed with the guard deleted,
    // because the branch fires, goes to the report, and the login answer then
    // replaces it with the dashboard a tick later: `findByText` had already
    // seen "report 47" on its first poll. Whether the target is still ARMED at
    // this instant is the mechanism, and it is not a race.
    expect(hasReturnTarget()).toBe(true);

    await act(async () => {
      answerTheLogin?.(
        new Response(JSON.stringify({ user: USER }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await new Promise((settle) => setTimeout(settle, 20));
    });

    await waitFor(() => expect(window.location.pathname).toBe("/reports/47"));
    expect(screen.getByText("report 47")).toBeInTheDocument();
    // And it STAYS there. The failure this test exists for is a second
    // navigation landing a tick later, so a settled check is the honest one.
    await act(async () => {
      await new Promise((settle) => setTimeout(settle, 50));
    });
    expect(window.location.pathname).toBe("/reports/47");
    expect(screen.queryByText("the dashboard")).toBeNull();
  });

  /**
   * Reaching a signed-in state SPENDS "a session ended", even with no submit.
   *
   * The already-authenticated branch is a way from the sign in screen to a
   * signed-in state that never touches the form, which is what a second tab
   * signing in does to the first. If the latch survived that, every later
   * redirect would arm a target owned by the session that ended an hour ago,
   * and a 403 on a report would send them back to it after every sign in.
   */
  it("stops claiming a session ended once one is confirmed without a submit", async () => {
    noteSessionConfirmed(USER.id);
    noteProbeAnswer(401);
    rememberReturnTarget("/reports/47");

    window.history.pushState({}, "", "/login");
    // NOT `setQueryData`. That writes the cache without firing the query
    // cache's `onSuccess`, which is the only thing that calls
    // `noteSessionConfirmed`, so a seeded test would confirm nothing and
    // measure a path production never takes. Let the probe answer for real.
    stubFetch(() => jsonResponse({ user: USER }));

    renderWithClient(theApp(), appQueryClient);
    expect(await screen.findByText("report 47")).toBeInTheDocument();

    expect(sessionDidEnd()).toBe(false);
    rememberReturnTarget("/reports/99");
    expect(hasReturnTarget()).toBe(false);
  });

  /**
   * The sentence is spent on the first submit; the TARGET is not.
   *
   * A failed attempt has not taken anybody anywhere, so the way back has to
   * outlive it. Nothing may gate the target's consumption on `sessionDidEnd()`,
   * which the submit handler clears, and this is what would go red if it did.
   */
  it("still returns them after an attempt that failed", async () => {
    noteSessionConfirmed(USER.id);
    noteProbeAnswer(401);
    rememberReturnTarget("/reports/47");

    window.history.pushState({}, "", "/login");
    appQueryClient.setQueryData(meKey(), { user: null });
    let accept = false;
    stubFetch((url) => {
      if (url === "/api/auth/login") {
        if (!accept) {
          // The API's real 401 shape: the sign in screen reads `data.error`,
          // not `detail`, so the harness's `errorResponse` helper would render
          // the generic fallback instead of the server's own sentence.
          return jsonResponse(
            { error: "Invalid email or password" },
            { status: 401 },
          );
        }
        return jsonResponse({ user: USER });
      }
      return accept ? jsonResponse({ user: USER }) : errorResponse(401, "no");
    });

    renderWithClient(theApp(), appQueryClient);
    await userEvent.type(
      await screen.findByLabelText(/email/i),
      "pm@tmeco.com",
    );
    await userEvent.type(screen.getByLabelText(/password/i), "wrong");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    // Two nodes carry it: the visible box and the screen reader live region.
    expect(
      (await screen.findAllByText(/invalid email or password/i)).length,
    ).toBeGreaterThan(0);

    accept = true;
    await userEvent.clear(screen.getByLabelText(/password/i));
    await userEvent.type(screen.getByLabelText(/password/i), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(await screen.findByText("report 47")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/reports/47");
  });

  /**
   * A path that really can come back out of `useLocation()` and really is
   * cross origin, which is the case an "app internal" shape check misses.
   *
   * `wouter/src/paths.js` runs `decodeURI`, so `/%5Cevil.com` arrives as
   * `/\evil.com`. That starts with exactly one slash. The URL parser reads the
   * backslash as a slash, so `history.pushState` refuses it with a
   * `SecurityError` AFTER the session has been created: signed in, screen
   * frozen, uncaught throw on the auth path. The two cases the card names,
   * `https://evil.com` and `//evil.com`, cannot be driven this way at all,
   * because `pushState` refuses to put them in the bar in the first place.
   * They are covered by the table below.
   */
  /**
   * The sign in that succeeded on the server and never said so.
   *
   * A login answer lost on jobsite cellular still created the session, and the
   * probe refetches on window focus and on reconnect, so the next answer
   * confirms a user and the sign in screen's already-authenticated branch fires
   * with the success handler never having run. Leaving the target armed there
   * is worse than a missed return: their NEXT sign in spends it on a report
   * they left an hour ago.
   */
  it("returns them even when the sign in answer never arrived", async () => {
    noteSessionConfirmed(USER.id);
    noteProbeAnswer(401);
    rememberReturnTarget("/reports/47");

    window.history.pushState({}, "", "/login");
    appQueryClient.setQueryData(meKey(), { user: USER });
    stubFetch(() => jsonResponse({ user: USER }));

    renderWithClient(theApp(), appQueryClient);

    expect(await screen.findByText("report 47")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/reports/47");
    expect(hasReturnTarget()).toBe(false);
  });

  // Its control. Without it the test above passes against a branch that sends
  // everybody to a hardcoded report, and neither one alone proves the branch
  // consults the target at all.
  it("sends them to the dashboard from that branch when nothing is held", async () => {
    window.history.pushState({}, "", "/login");
    appQueryClient.setQueryData(meKey(), { user: USER });
    stubFetch(() => jsonResponse({ user: USER }));

    renderWithClient(theApp(), appQueryClient);

    expect(await screen.findByText("the dashboard")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
  });

  /**
   * The sign in screen is a detour, and history must not record detours.
   *
   * A PUSH survives every other test in this suite, which is how it got here
   * with nine lines of docblock arguing for it and nothing measuring it. With a
   * push the entries read report, sign in, report, and Back lands on a sign in
   * screen that immediately sends them onwards again: a two-screen loop with no
   * way past either, on a device where Back is the primary gesture.
   */
  it("replaces the entry it leaves rather than pushing one", async () => {
    window.history.pushState({}, "", "/reports/47");
    const before = window.history.length;
    appQueryClient.setQueryData(meKey(), { user: USER });
    noteSessionConfirmed(USER.id);
    serverThatEndsTheSession();

    renderWithClient(
      <RequireAuth>
        <p>the report</p>
      </RequireAuth>,
      appQueryClient,
    );
    await theSessionEnds();

    expect(window.location.pathname).toBe("/login");
    expect(window.history.length).toBe(before);
  });

  it("refuses a cross origin path that survived being decoded", async () => {
    await theSessionEndsAt("/%5Cevil.com");
    expect(hasReturnTarget()).toBe(false);
  });

  // Its control, the same shape with one thing changed. Without this the test
  // above passes against a version that records nothing, ever.
  it("records one through that same path when it IS a report", async () => {
    await theSessionEndsAt("/reports/47");
    expect(takeReturnTarget(USER.id)).toBe("/reports/47");
  });
});

/**
 * The stored value itself, away from the redirect that produces it.
 *
 * Direct calls, and they are NOT the coverage: the round trip above is. These
 * exist because two of the shapes the card asks for cannot be put in a browser
 * address bar, so nothing can drive them end to end.
 */
describe("what may be stored as a return target", () => {
  const OWNER = 8;

  beforeEach(() => {
    resetSessionSignals();
    // A target is only ever recorded for a session that ENDED, so every case
    // below has to get past that gate before the path is even looked at.
    noteSessionConfirmed(OWNER);
    noteProbeAnswer(401);
  });

  const refused = [
    ["an absolute URL", "https://evil.com/reports/1"],
    ["a protocol relative URL", "//evil.com/reports/1"],
    ["a decoded backslash", "/\\evil.com"],
    ["a javascript URL", "javascript:alert(1)"],
    ["a path outside the router base", "~/reports/1"],
    ["the dashboard, which is the default rather than a target", "/"],
    ["a route this app does not have", "/reprots/47"],
    ["a report id that is not a number", "/reports/abc"],
    ["a traversal", "/reports/47/../../x"],
    ["a query string smuggled in", "/reports/47?next=//evil.com"],
    ["nothing at all", ""],
  ] as const;

  // One assertion, not two. A `takeReturnTarget(OWNER)` on the next line cannot
  // fail once this one has passed, because there is nothing left to take, so it
  // read as coverage of the owner check while pinning nothing. That check is
  // pinned properly two tests down.
  it.each(refused)("refuses %s", (_what, path) => {
    rememberReturnTarget(path);
    expect(hasReturnTarget()).toBe(false);
  });

  // The positive control. Without it every row above passes against a version
  // that stores nothing ever, which is the whole family of vacuous refusals.
  it("accepts a report", () => {
    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(true);
    expect(takeReturnTarget(OWNER)).toBe("/reports/47");
  });

  it("spends it, so a later sign in does not repeat the journey", () => {
    rememberReturnTarget("/reports/47");
    expect(takeReturnTarget(OWNER)).toBe("/reports/47");
    expect(takeReturnTarget(OWNER)).toBeNull();
  });

  it("clears it for the wrong person rather than leaving it armed", () => {
    rememberReturnTarget("/reports/47");
    expect(takeReturnTarget(OWNER + 1)).toBeNull();
    // Not merely refused THIS time: the next person to sign in must not get it
    // either.
    expect(takeReturnTarget(OWNER)).toBeNull();
  });

  /**
   * An expiry REPLACES, it does not merely set on a match.
   *
   * Without the clear, a refused path leaves the previous one armed: lapse on a
   * report, reach the dashboard again by another route, lapse there, and the
   * second expiry records nothing because the dashboard is not a target. The
   * next sign in then returns them to the report they left rather than the
   * dashboard they were actually on.
   */
  it("drops an older target when the next expiry is somewhere unrecordable", () => {
    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(true);

    rememberReturnTarget("/");
    expect(hasReturnTarget()).toBe(false);
  });

  it("records nothing at all when no session ended", () => {
    resetSessionSignals();
    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(false);
  });

  /**
   * The gate is `sessionEnded`, and this is the test that proves it rather than
   * proving something next to it.
   *
   * The reset above clears every signal at once, so it passes against a version
   * with the flag check deleted. `clearSessionEnded` is what the first submit
   * calls, and it deliberately leaves the person who was lost behind, so this
   * is the one state where the two halves of that condition disagree.
   */
  it("records nothing once the reason has already been spent", () => {
    clearSessionEnded();
    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(false);
  });

  /**
   * `resetSessionSignals`'s own docblock explains what forgetting a value costs:
   * every test in this suite becomes order dependent and goes red for whoever
   * adds an unrelated test above it.
   *
   * The path and its owner are one object precisely so that this cannot be half
   * done. An earlier version held them as two variables and carried a second
   * assertion here claiming to pin the owner separately; it pinned nothing,
   * because a lone owner can never be reached and a lone path can never be
   * taken, so neither is observable. Folding them removed the untestable state
   * rather than writing a test that only looked like it covered it.
   */
  it("is forgotten by resetSessionSignals", () => {
    rememberReturnTarget("/reports/47");
    resetSessionSignals();
    expect(hasReturnTarget()).toBe(false);
  });
});

describe("who this tab belongs to, as every per-person cache key asks it", () => {
  beforeEach(resetSessionSignals);

  /** The value itself, painted, because the question is what a render sees. */
  function ViewerIdProbe() {
    return <span data-testid="viewer-id">{String(useViewerId())}</span>;
  }

  it("answers the confirmed person before the render reports them", async () => {
    // THE ONE WINDOW THIS EXISTS FOR. React Query updates its observer before
    // it notifies React, and `noteSessionConfirmed` runs synchronously from the
    // cache's own success handler, so the rendered session still names the
    // previous person while the request goes out on the newcomer's cookie.
    // Asked from the render alone, the uploads list is cached, and the upload
    // owner fenced, under somebody who is no longer here.
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(getGetCurrentUserQueryKey(), { user: USER });
    noteSessionConfirmed(USER.id + 1);

    renderWithClient(<ViewerIdProbe />, queryClient);

    expect(await screen.findByTestId("viewer-id")).toHaveTextContent(
      String(USER.id + 1),
    );
  });

  it("falls back to the rendered session before any probe has confirmed", async () => {
    // The control. Without it the assertion above is satisfied by reading the
    // module and nothing else, which answers null on a first paint and would
    // cache the list under a key no person owns.
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(getGetCurrentUserQueryKey(), { user: USER });

    renderWithClient(<ViewerIdProbe />, queryClient);

    expect(await screen.findByTestId("viewer-id")).toHaveTextContent(
      String(USER.id),
    );
  });
});
