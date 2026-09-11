import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Layout } from "@/components/layout";
import {
  LOGOUT_FAILED,
  hasReturnTarget,
  noteDeliberateSignOut,
  noteProbeAnswer,
  noteSessionConfirmed,
  rememberReturnTarget,
  resetSessionSignals,
  takeReturnTarget,
} from "@/lib/auth";
import { QueryClient } from "@tanstack/react-query";
import { jsonResponse, renderWithClient, stubFetch } from "@/test/utils";
import { draftKey, hasDraft } from "@/lib/draft-stash";
import {
  beginUpload,
  getReceiptDoubtOwners,
  getUploadActivity,
  nextUploadId,
  resetUploadActivityForTest,
  settleUpload,
} from "@/lib/upload-activity";

const ME = "/api/auth/me";
const LOGOUT = "/api/auth/logout";
const USER = { id: 8, name: "Ryan Williamson", email: "ryan@tmeco.com" };

/**
 * Signing out, which had no test at all and carries the worst failure in this
 * change.
 *
 * A SIGN OUT THAT DID NOT REACH THE SERVER MUST NOT CLAIM TO HAVE WORKED. The
 * session row and the httpOnly cookie both survive a request that never
 * arrived, so showing the sign in screen anyway is a lie with consequences: on
 * a shared jobsite phone the next person reaches the dashboard, the session
 * probe answers 200 with the PREVIOUS user, and the gate renders the whole app
 * as them. The cookie is httpOnly, so once the request has failed there is
 * nothing the client can do except say so.
 *
 * The first version of this feature had exactly that bug, because it cleared
 * the cache and navigated from `onSettled`, which runs on failure too. Adding
 * the deadline is what made it reachable.
 */
describe("Sign Out", () => {
  beforeEach(() => {
    // Module scope outlives a test. Without this, an assertion that the sign
    // in screen is quiet passes or fails on TEST ORDERING, and goes red for
    // whoever adds an unrelated test above it.
    resetSessionSignals();
    resetUploadActivityForTest();
    // jsdom keeps session storage for the whole FILE. Without this, the draft
    // tests below leak into each other and into the tests above them, and the
    // storage-throws test in particular passed only because the test before it
    // left keys behind for the mock to trip over.
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function arrange(onLogout: () => Response | Promise<Response>) {
    return stubFetch((url) => {
      if (url === LOGOUT) return onLogout();
      if (url === ME) return jsonResponse({ user: USER });
      return jsonResponse({});
    });
  }

  /**
   * A client whose cache actually survives a `setQueryData`.
   *
   * `createTestQueryClient` sets `gcTime: 0`, which collects data with no
   * observer immediately. Seeding the previous person's reports into that and
   * asserting they are gone afterwards passes whether or not anything cleared
   * them, which is the shape of an assertion that measures the harness.
   */
  function clientThatKeepsData() {
    return new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 0 },
        mutations: { retry: false },
      },
    });
  }

  async function pressSignOut() {
    const button = await screen.findByRole("button", { name: "Sign out" });
    await userEvent.click(button);
    return button;
  }

  it("clears up and leaves once the server has actually ended the session", async () => {
    // The stub goes in BEFORE the render: the Sign Out control only exists
    // once the session probe has come back with a user.
    arrange(() => new Response(null, { status: 204 }));
    const { queryClient } = renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
      clientThatKeepsData(),
    );
    queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);
    expect(queryClient.getQueryData(["/api/reports"])).toBeDefined();

    await pressSignOut();

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    // The previous person's reports must not survive the sign out.
    expect(queryClient.getQueryData(["/api/reports"])).toBeUndefined();
  });

  it("does NOT pretend to have signed them out when the request failed", async () => {
    arrange(() => Promise.reject(new TypeError("Failed to fetch")));
    const { queryClient } = renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
      clientThatKeepsData(),
    );
    queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);

    await pressSignOut();

    expect(await screen.findByText(LOGOUT_FAILED)).toBeInTheDocument();
    // Still here, still signed in, and told so. Asserting all three: the
    // navigation is the dangerous half, and the cache surviving is what proves
    // no half-completed sign out happened either.
    expect(window.location.pathname).toBe("/");
    expect(screen.getByText("the dashboard")).toBeInTheDocument();
    expect(queryClient.getQueryData(["/api/reports"])).toBeDefined();
  });

  it("does not drop focus off the button that was just pressed", async () => {
    arrange(() => new Promise<Response>(() => {}));
    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
    );

    const button = await pressSignOut();

    // `disabled` cannot hold focus. This is the same defect PR #81 shipped
    // twice, on the one control that was still hand rolled after RetryButton
    // took over the others. `toBeDisabled` is useless here: jest-dom passes it
    // for aria-disabled too.
    await waitFor(() =>
      expect(button).toHaveAttribute("aria-disabled", "true"),
    );
    expect(button).not.toHaveAttribute("disabled");
    expect(document.activeElement).toBe(button);
  });

  it("sends one request however many times it is pressed", async () => {
    const stub = arrange(() => new Promise<Response>(() => {}));
    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
    );

    const button = await pressSignOut();
    await userEvent.click(button, { pointerEventsCheck: 0 });
    await userEvent.click(button, { pointerEventsCheck: 0 });

    // The guard in onClick, which is the only thing left preventing this now
    // that the button is not `disabled`.
    expect(stub.callsTo(LOGOUT)).toHaveLength(1);
  });

  it("gives up on a sign out that never answers", async () => {
    // The deadline, which nothing else here reaches: every other test resolves
    // or rejects the request itself, so removing `timeoutMs` left them all
    // green. Without it `onSuccess` never runs, no error ever arrives, and the
    // button reads "Signing out" until the page is reloaded.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    arrange(() => new Promise<Response>(() => {}));
    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
    );

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(await screen.findByRole("button", { name: "Sign out" }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(screen.getByText(LOGOUT_FAILED)).toBeInTheDocument();
    vi.useRealTimers();
  });

  /**
   * The stashed drafts, which are the other thing this tab is holding on a
   * shared phone.
   *
   * SIGNING OUT DOES NOT CLOSE THE TAB, so per-tab storage protects nothing on
   * its own. Two of these are about the sweep running at all; the interesting
   * ones are the three after them, which are about it running on the right
   * outcome, surviving a storage that throws, and surviving the button that
   * started it going away.
   */
  describe("the stashed drafts", () => {
    const MINE = draftKey(USER.id, 5, "summary");
    const THEIRS = draftKey(USER.id + 1, 5, "summary");
    const LEGACY = "tme.report-draft:5:summary";

    const seedDrafts = () => {
      window.sessionStorage.setItem(MINE, JSON.stringify("Half a sentence"));
      window.sessionStorage.setItem(THEIRS, JSON.stringify("Somebody else's"));
      window.sessionStorage.setItem(LEGACY, JSON.stringify("From before"));
    };

    it("go, all of them, once the server has ended the session", async () => {
      arrange(() => new Response(null, { status: 204 }));
      renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      seedDrafts();

      await pressSignOut();

      await waitFor(() => expect(window.location.pathname).toBe("/login"));
      expect(hasDraft(MINE)).toBe(false);
      expect(hasDraft(THEIRS)).toBe(false);
      expect(hasDraft(LEGACY)).toBe(false);
    });

    /**
     * The mirror of the rule the editors already follow for saves, and the only
     * thing that catches a sweep moved out of the success handler into the
     * button's own click.
     *
     * A sign out that failed may not have destroyed the session. That person may
     * still be the one holding the phone, they are still looking at the report
     * they were writing, and throwing their paragraph away for a request that
     * never arrived is the failure this whole module exists to prevent.
     */
    it("stay when the sign out FAILED, because the session may still be theirs", async () => {
      arrange(() => Promise.reject(new TypeError("Failed to fetch")));
      renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      seedDrafts();

      await pressSignOut();

      expect(await screen.findByText(LOGOUT_FAILED)).toBeInTheDocument();
      expect(hasDraft(MINE)).toBe(true);
    });

    /**
     * Ordering, asserted from the outside.
     *
     * The sweep cannot throw, because every part of it is guarded. If it ever
     * did, and it ran BEFORE the cache clear, this handler would abort and the
     * button would report "could not sign you out" with the previous person's
     * reports still on screen, for a session the server really had destroyed.
     * That false claim is worse than the bug the guard was added for.
     */
    it("cannot stop the sign out finishing when storage throws", async () => {
      arrange(() => new Response(null, { status: 204 }));
      const { queryClient } = renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);
      // SEEDED HERE, not inherited. With an empty store the sweep's loop reads
      // a length of zero, never reaches the mocked `key`, and nothing throws:
      // the test then proves nothing and passes on whatever the test before it
      // happened to leave behind.
      seedDrafts();
      const key = vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
        throw new Error("SecurityError");
      });

      let enumerated = 0;
      try {
        await pressSignOut();
        await waitFor(() => expect(window.location.pathname).toBe("/login"));
        // Read BEFORE restoring. `mockRestore` resets the call history along
        // with the implementation, so asserting on the spy afterwards reports
        // zero calls whatever happened.
        enumerated = key.mock.calls.length;
      } finally {
        key.mockRestore();
      }

      // The mock actually fired, so the assertions below are about a throw
      // rather than about an empty store.
      expect(enumerated).toBeGreaterThan(0);
      expect(queryClient.getQueryData(["/api/reports"])).toBeUndefined();
      expect(screen.queryByText(LOGOUT_FAILED)).not.toBeInTheDocument();
    });

    /**
     * The callbacks live on the HOOK, not on the `mutate` call, and this is what
     * proves it.
     *
     * React Query drops per-call `mutate(_, {onSuccess})` callbacks when the
     * observer that made the call unmounts. This button is inside `Layout`,
     * inside the gate, inside the page, so any other query answering 401 during
     * the sign out's own deadline takes it away: the server destroys the
     * session and nothing clears the cache or the drafts.
     *
     * Unmounting the tree mid-request is the honest way to reach that, since it
     * is what a redirect does.
     */
    it("go even when the button unmounted before the answer came back", async () => {
      let answer: ((response: Response) => void) | undefined;
      arrange(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      const { queryClient, unmount } = renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);
      seedDrafts();

      await pressSignOut();
      // The request has to have STARTED before the tree goes away, or this
      // measures a mutation that never ran. An earlier version resolved a
      // resolver that fetch had not yet handed over, so nothing fired at all
      // and the assertions below passed against a mutation that never settled.
      await waitFor(() => expect(answer).toBeDefined());
      unmount();
      await act(async () => {
        answer?.(new Response(null, { status: 204 }));
        await new Promise((settle) => setTimeout(settle, 20));
      });

      await waitFor(() =>
        expect(queryClient.getQueryData(["/api/reports"])).toBeUndefined(),
      );
      expect(hasDraft(MINE)).toBe(false);
      expect(hasDraft(THEIRS)).toBe(false);
    });

    /**
     * A probe answering 401 mid sign out must NOT stop the cleanup.
     *
     * This is the path the callback was moved onto the hook to survive, and the
     * first version of the stale-answer guard broke it: a 401 sets the confirmed
     * person to NOBODY, a bare inequality then read that as "the tab moved on",
     * and a perfectly good sign out left the previous person's reports and
     * drafts sitting in the tab. Nobody-confirmed means nobody has anything to
     * lose here. Found by cross-model review, which had asked for the guard in
     * the first place.
     */
    it("still clears up when a probe answered 401 while it was in flight", async () => {
      let answer: ((response: Response) => void) | undefined;
      arrange(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      const { queryClient } = renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      noteSessionConfirmed(USER.id);
      seedDrafts();
      queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);

      await pressSignOut();
      await waitFor(() => expect(answer).toBeDefined());
      // The session lapses under the request. Nobody is confirmed now.
      noteProbeAnswer(401);

      await act(async () => {
        answer?.(new Response(null, { status: 204 }));
        await new Promise((settle) => setTimeout(settle, 20));
      });

      await waitFor(() =>
        expect(queryClient.getQueryData(["/api/reports"])).toBeUndefined(),
      );
      expect(hasDraft(MINE)).toBe(false);
      expect(hasDraft(THEIRS)).toBe(false);
    });

    /**
     * An ordinary background probe must not look like the tab changing hands.
     *
     * The session probe refetches on window focus and on reconnect, so on a
     * jobsite a slow sign out overlaps one routinely. If the guard counted every
     * confirmation rather than every CHANGE, that re-confirmation of the same
     * person would refuse the cleanup: the server destroys the session and the
     * previous person's reports stay on screen for whoever picks the phone up.
     */
    it("still clears up when a background probe re-confirms the SAME person", async () => {
      let answer: ((response: Response) => void) | undefined;
      arrange(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      const { queryClient } = renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      noteSessionConfirmed(USER.id);
      seedDrafts();
      queryClient.setQueryData(["/api/reports"], [{ id: 1 }]);

      await pressSignOut();
      await waitFor(() => expect(answer).toBeDefined());
      // The probe answers, with the same person. Nothing changed hands.
      noteSessionConfirmed(USER.id);

      await act(async () => {
        answer?.(new Response(null, { status: 204 }));
        await new Promise((settle) => setTimeout(settle, 20));
      });

      await waitFor(() =>
        expect(queryClient.getQueryData(["/api/reports"])).toBeUndefined(),
      );
      expect(hasDraft(MINE)).toBe(false);
    });

    /**
     * The sequence a bare "who is here now" guard cannot see.
     *
     * Somebody else arrives while the sign out is in flight, starts work, and
     * then THEIR session lapses too. The tab now reports nobody confirmed,
     * exactly as it would if the original person had never been replaced, so a
     * guard that only compares the current person lets the late answer through
     * and deletes the newcomer's draft. Their draft surviving an expiry is the
     * one thing this whole module exists for.
     */
    it("does not clear up after somebody whose own session then lapsed", async () => {
      let answer: ((response: Response) => void) | undefined;
      arrange(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      const { queryClient } = renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      noteSessionConfirmed(USER.id);
      await pressSignOut();
      await waitFor(() => expect(answer).toBeDefined());

      // Somebody else arrives and starts typing.
      noteSessionConfirmed(USER.id + 1);
      const theirs = draftKey(USER.id + 1, 5, "summary");
      window.sessionStorage.setItem(theirs, JSON.stringify("The newcomer's"));
      queryClient.setQueryData(["/api/reports"], [{ id: 2 }]);
      // And then their session lapses as well, so nobody is confirmed.
      noteProbeAnswer(401);

      await act(async () => {
        answer?.(new Response(null, { status: 204 }));
        await new Promise((settle) => setTimeout(settle, 20));
      });

      expect(hasDraft(theirs)).toBe(true);
      expect(queryClient.getQueryData(["/api/reports"])).toBeDefined();
    });

    /**
     * A sign out that answers LATE must not clear up after somebody else.
     *
     * Surviving an unmount is what moved this callback onto the hook, and it is
     * the same property that makes a stale answer dangerous: if the tab has
     * moved on to another person while the request was in flight, clearing
     * everything now destroys the NEW person's cache and their stashed draft on
     * behalf of a session that is already gone. Raised by cross-model review as
     * a hazard the move introduced.
     */
    it("does not clear up after the NEXT person when the answer is late", async () => {
      let answer: ((response: Response) => void) | undefined;
      arrange(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      const { queryClient } = renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      // The person who pressed Sign out.
      noteSessionConfirmed(USER.id);
      await pressSignOut();
      await waitFor(() => expect(answer).toBeDefined());

      // Somebody else arrives on this tab before the answer does, and starts
      // work: their report cache and their draft.
      noteSessionConfirmed(USER.id + 1);
      const theirs = draftKey(USER.id + 1, 5, "summary");
      window.sessionStorage.setItem(theirs, JSON.stringify("The new person's"));
      queryClient.setQueryData(["/api/reports"], [{ id: 2 }]);

      await act(async () => {
        answer?.(new Response(null, { status: 204 }));
        await new Promise((settle) => setTimeout(settle, 20));
      });

      expect(hasDraft(theirs)).toBe(true);
      expect(queryClient.getQueryData(["/api/reports"])).toBeDefined();
    });
  });

  /**
   * A walkthrough already on the wire is deliberately NOT cancelled by a sign
   * out, so its answer arrives after the session is gone. The person who sent
   * it is the one owed that answer, and a sign out is not the server speaking.
   */
  describe("a walkthrough still going out", () => {
    it("keeps its outcome and its receipt doubt for the person who sent it", async () => {
      arrange(() => new Response(null, { status: 204 }));
      renderWithClient(
        <Layout>
          <p>the dashboard</p>
        </Layout>,
        clientThatKeepsData(),
      );
      const uploadId = nextUploadId();
      act(() =>
        beginUpload({
          uploadId,
          ownerId: USER.id,
          fileName: "walkthrough.mp4",
          projectLabel: "Willow Creek",
          startedAt: 1000,
        }),
      );

      await pressSignOut();
      await waitFor(() => expect(window.location.pathname).toBe("/login"));

      // `requireAuth` runs at header time, so a body that was already
      // authorised is answered whatever happened to the session afterwards.
      act(() => settleUpload(uploadId, { kind: "receipt-unknown" }));

      expect(getUploadActivity().status).toBe("settled");
      expect(getReceiptDoubtOwners().has(USER.id)).toBe(true);
    });
  });
});

/**
 * Signing out must not leave somewhere to be sent back to.
 *
 * TWO INDEPENDENT GUARANTEES, and both are tested because either one alone
 * keeps this suite green while the other is deleted. `lib/auth.tsx` spends
 * thirteen lines on exactly that rule, about a different pair, after a mutation
 * run found one standing in for the other.
 *
 *  1. Nothing is ever recorded, because a deliberate sign out suppresses the
 *     "a session ended" flag the recorder gates on.
 *  2. The success handler clears whatever was there anyway.
 */
describe("Sign Out and the report to come back to", () => {
  const USER_ID = 8;
  const LOGOUT_URL = "/api/auth/logout";
  const ME_URL = "/api/auth/me";

  beforeEach(() => {
    resetSessionSignals();
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Put a real target in place, the way an expiry does. */
  function armATarget() {
    noteSessionConfirmed(USER_ID);
    noteProbeAnswer(401);
    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(true);
  }

  it("replaces the page it leaves rather than pushing the sign in screen", async () => {
    const before = window.history.length;
    stubFetch((url) => {
      if (url === LOGOUT_URL) return new Response(null, { status: 204 });
      if (url === ME_URL)
        return jsonResponse({
          user: { id: USER_ID, name: "Ryan Williamson", email: "r@tmeco.com" },
        });
      return jsonResponse({});
    });
    noteSessionConfirmed(USER_ID);

    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: Infinity, staleTime: 0 },
          mutations: { retry: false },
        },
      }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign out" }),
    );

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(window.history.length).toBe(before);
  });

  it("records nothing when the 401 follows a sign out the PM asked for", () => {
    noteSessionConfirmed(USER_ID);
    // BEFORE the request, which is where `useLogoutAction` puts it, because a
    // sign out that times out may still have destroyed the session.
    noteDeliberateSignOut();
    noteProbeAnswer(401);

    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(false);
  });

  // The control. Without it the test above passes against a recorder that is
  // simply broken, and the suppression it claims to prove is never exercised.
  it("records one for the same 401 when nobody asked to sign out", () => {
    noteSessionConfirmed(USER_ID);
    noteProbeAnswer(401);

    rememberReturnTarget("/reports/47");
    expect(hasReturnTarget()).toBe(true);
  });

  it("clears one that was already there, through the real sign out", async () => {
    armATarget();
    // Signed back in, which is the only way a target and a live session coexist.
    noteSessionConfirmed(USER_ID);

    stubFetch((url) => {
      if (url === LOGOUT_URL) return new Response(null, { status: 204 });
      if (url === ME_URL)
        return jsonResponse({
          user: { id: USER_ID, name: "Ryan Williamson", email: "r@tmeco.com" },
        });
      return jsonResponse({});
    });

    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: Infinity, staleTime: 0 },
          mutations: { retry: false },
        },
      }),
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "Sign out" }),
    );

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(hasReturnTarget()).toBe(false);
  });

  /**
   * The clear sits BELOW the identity guard, beside the draft sweep, and this
   * is the test that holds it there.
   *
   * A sign out whose answer comes back late, after somebody else has arrived in
   * this tab, must not clean up on their behalf. The existing late-answer tests
   * assert only the cache and the drafts, so moving the target clear above the
   * guard leaves every one of them green while it destroys the newcomer's way
   * back. Found by cross-model review of this diff.
   */
  it("leaves the newcomer's target alone when a late answer arrives", async () => {
    const NEWCOMER = 99;
    let answer: ((response: Response) => void) | undefined;
    stubFetch((url) => {
      if (url === LOGOUT_URL)
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      if (url === ME_URL)
        return jsonResponse({
          user: { id: USER_ID, name: "Ryan Williamson", email: "r@tmeco.com" },
        });
      return jsonResponse({});
    });

    noteSessionConfirmed(USER_ID);
    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: Infinity, staleTime: 0 },
          mutations: { retry: false },
        },
      }),
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "Sign out" }),
    );
    // The request has to have STARTED, or this measures a mutation that never
    // ran, which is the trap the test above this one records.
    await waitFor(() => expect(answer).toBeDefined());

    // Somebody else arrives in this tab, works, and their session lapses too.
    // No sign out and no reload on their part: the cookie is shared.
    noteSessionConfirmed(NEWCOMER);
    noteProbeAnswer(401);
    rememberReturnTarget("/reports/99");

    await act(async () => {
      answer?.(new Response(null, { status: 204 }));
      await new Promise((settle) => setTimeout(settle, 20));
    });

    expect(takeReturnTarget(NEWCOMER)).toBe("/reports/99");
  });

  /**
   * The mirror of the draft rule beside it. A sign out that never reached the
   * server may not have ended the session, that person may still be holding the
   * phone, and taking their way back for a request that never arrived is the
   * same failure as taking their draft.
   */
  it("keeps it when the sign out FAILED", async () => {
    armATarget();
    noteSessionConfirmed(USER_ID);

    stubFetch((url) => {
      if (url === LOGOUT_URL)
        return Promise.reject(new TypeError("Failed to fetch"));
      if (url === ME_URL)
        return jsonResponse({
          user: { id: USER_ID, name: "Ryan Williamson", email: "r@tmeco.com" },
        });
      return jsonResponse({});
    });

    renderWithClient(
      <Layout>
        <p>the dashboard</p>
      </Layout>,
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: Infinity, staleTime: 0 },
          mutations: { retry: false },
        },
      }),
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "Sign out" }),
    );

    expect(await screen.findByText(LOGOUT_FAILED)).toBeInTheDocument();
    expect(hasReturnTarget()).toBe(true);
  });
});
