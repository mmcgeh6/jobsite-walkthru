import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getGetCurrentUserQueryKey } from "@workspace/api-client-react";
import { Route, Switch } from "wouter";
import { Login } from "@/pages/login";
import {
  AUTH_QUERY_OPTIONS,
  RequireAuth,
  currentIdentityEpoch,
  noteProbeAnswer,
  noteSessionConfirmed,
  resetSessionSignals,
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
