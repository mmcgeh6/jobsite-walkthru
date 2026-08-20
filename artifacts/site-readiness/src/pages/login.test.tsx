import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RequestTimeoutError } from "@workspace/api-client-react";
import { LOGIN_MUTATION_OPTIONS, Login } from "@/pages/login";
import {
  errorResponse,
  jsonResponse,
  renderWithClient,
  stubFetch,
  type FetchStub,
} from "@/test/utils";
import { resetSessionSignals } from "@/lib/auth";
import { draftKey, hasDraft } from "@/lib/draft-stash";

const ME = "/api/auth/me";
const LOGIN = "/api/auth/login";
const USER = { id: 3, name: "Dana Cruz", email: "pm@tmeco.com" };

/**
 * The sign in screen, which had no test file at all.
 *
 * THE SENTENCE THIS IS ABOUT. On a jobsite with two bars, a sign in that fails
 * because the connection dropped used to say "Something went wrong. Please try
 * again." That is the vaguest sentence in the product, on the one screen where
 * a PM cannot otherwise tell "I typed my password wrong" from "I have no
 * signal", and the two need opposite actions.
 *
 * A TRAP WORTH NAMING: an assertion that the server's own message is shown
 * would pass against the code being replaced, which already read
 * `error.data.error`. It is only worth something next to the connection case,
 * so the two are asserted together throughout.
 */
describe("Login", () => {
  beforeEach(() => {
    // Module scope outlives a test. Without this, an assertion that the sign
    // in screen is quiet passes or fails on TEST ORDERING, and goes red for
    // whoever adds an unrelated test above it.
    resetSessionSignals();
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/login");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Signed out, and whatever the login attempt should do. */
  function arrange(onLogin: () => Response | Promise<Response>): FetchStub {
    return stubFetch((url) => {
      if (url === LOGIN) return onLogin();
      return jsonResponse({ user: null });
    });
  }

  /**
   * The sign in screen with nobody in the cache, which is the state it is
   * reached in. Named rather than inlined so the draft tests below read as
   * "arrive signed out, sign in" rather than repeating the render.
   */
  function renderSignedOut() {
    return renderWithClient(<Login />);
  }

  async function signIn() {
    await userEvent.type(screen.getByLabelText(/email/i), "pm@tmeco.com");
    await userEvent.type(screen.getByLabelText(/password/i), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
  }

  it("blames the signal when nothing came back, and says so in the app's own words", async () => {
    arrange(() => Promise.reject(new TypeError("Failed to fetch")));
    renderWithClient(<Login />);

    await signIn();

    // Names the TASK, not the infrastructure, which is what the other seven
    // failure sentences in this app do. "Could not reach the server" reads as
    // "the tool is down" and invites waiting, when the fix is to move.
    expect(
      await screen.findByText(
        "Could not sign you in. Check your signal and try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
  });

  it("passes the server's own words through when the password is wrong", async () => {
    // Checked against the route rather than assumed: it answers 401 with this
    // exact sentence, which is more specific than anything we would invent.
    arrange(() =>
      jsonResponse({ error: "Invalid email or password" }, { status: 401 }),
    );
    renderWithClient(<Login />);

    await signIn();

    expect(
      await screen.findByText("Invalid email or password"),
    ).toBeInTheDocument();
  });

  it("shows the two failures with different weight, not just different words", async () => {
    // Amber for something to carry on through and put right, red for a stop.
    // Rendering both in the same red box means that at arm's length, in direct
    // sun, a wrong password and a dead connection look identical.
    arrange(() => Promise.reject(new TypeError("Failed to fetch")));
    const { unmount } = renderWithClient(<Login />);
    await signIn();
    // The EXACT sentence, because the sr-only announcement carries the same
    // words plus an attempt counter and a loose matcher finds both.
    await screen.findByText(
      "Could not sign you in. Check your signal and try again.",
    );
    // THE CLASS, NOT ONLY THE ATTRIBUTE. Both are computed from `problem.tone`,
    // so asserting the attribute alone proves the tone was worked out and says
    // nothing about whether it reached the screen. A mutant that painted every
    // failure red survived exactly that assertion.
    const signalBox = document.querySelector('[data-signin-problem="signal"]');
    expect(signalBox).not.toBeNull();
    expect(signalBox?.className).toContain("border-amber-600");
    expect(signalBox?.className).not.toContain("border-destructive");
    expect(document.querySelector('[data-signin-problem="answer"]')).toBeNull();
    unmount();

    vi.unstubAllGlobals();
    stubFetch((url) =>
      url === LOGIN
        ? jsonResponse({ error: "Invalid email or password" }, { status: 401 })
        : jsonResponse({ user: null }),
    );
    renderWithClient(<Login />);
    await signIn();
    await screen.findByText("Invalid email or password");
    const answerBox = document.querySelector('[data-signin-problem="answer"]');
    expect(answerBox).not.toBeNull();
    expect(answerBox?.className).toContain("border-destructive");
    expect(answerBox?.className).not.toContain("border-amber-600");
    expect(document.querySelector('[data-signin-problem="signal"]')).toBeNull();
  });

  it("uses our words for a 5xx, because the server's are useless there", async () => {
    // The route answers 500 with "Login failed", which is exactly as vague as
    // the sentence this screen is losing.
    arrange(() => jsonResponse({ error: "Login failed" }, { status: 500 }));
    renderWithClient(<Login />);

    await signIn();

    expect(
      await screen.findByText(
        "Could not sign you in. The server had a problem. Try again in a moment.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Login failed")).not.toBeInTheDocument();
  });

  it("gives up on a sign in that never answers, rather than spinning for ever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    arrange(() => new Promise<Response>(() => {}));
    renderWithClient(<Login />);

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(screen.getByLabelText(/email/i), "pm@tmeco.com");
    await user.type(screen.getByLabelText(/password/i), "hunter2");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    expect(await screen.findByText(/signing in/i)).toBeInTheDocument();

    // Past the deadline. Without one the button reads "Signing in" until the
    // page is reloaded, which is not a thing anyone does one handed in a glove.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(
      screen.getByText(
        "Could not sign you in. Check your signal and try again.",
      ),
    ).toBeInTheDocument();
  });

  it("keeps both fields editable while the request is in flight", async () => {
    arrange(() => new Promise<Response>(() => {}));
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText(/signing in/i);

    const email = screen.getByLabelText(/email/i) as HTMLInputElement;
    const password = screen.getByLabelText(/password/i) as HTMLInputElement;

    await userEvent.clear(email);
    await userEvent.type(email, "corrected@tmeco.com");
    await userEvent.type(password, "3");

    // Asserting the VALUE changed, not `not.toBeDisabled()`. The weaker
    // assertion passes against a control that is aria-disabled and
    // pointer-events-none, which is a state deliberately introduced next door
    // on the submit button.
    expect(email.value).toBe("corrected@tmeco.com");
    expect(password.value).toBe("hunter23");
  });

  it("does not drop focus off the button that was just pressed", async () => {
    arrange(() => new Promise<Response>(() => {}));
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText(/signing in/i);

    // `disabled` cannot hold focus, so the obvious spelling drops focus to
    // <body> at the instant of the press. PR #81 shipped that twice.
    const submit = screen.getByRole("button", { name: /signing in/i });
    expect(document.activeElement).toBe(submit);
    expect(submit).toHaveAttribute("aria-disabled", "true");
  });

  it("sends one request however many times the form is submitted", async () => {
    const stub = arrange(() => new Promise<Response>(() => {}));
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText(/signing in/i);

    // The Enter key path, not the click path: `aria-disabled` does not stop a
    // form submitting, only the early return in the handler does.
    await userEvent.type(screen.getByLabelText(/password/i), "{Enter}");
    await userEvent.type(screen.getByLabelText(/email/i), "{Enter}");

    expect(stub.callsTo(LOGIN)).toHaveLength(1);
  });

  it("stops contradicting the PM as soon as they retype", async () => {
    arrange(() =>
      jsonResponse({ error: "Invalid email or password" }, { status: 401 }),
    );
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText("Invalid email or password");

    await userEvent.type(screen.getByLabelText(/password/i), "3");

    await waitFor(() =>
      expect(
        screen.queryByText("Invalid email or password"),
      ).not.toBeInTheDocument(),
    );
  });

  it("does not blame a password the PM has already corrected", async () => {
    // THE WINDOW THIS CHANGE ITSELF OPENED. Making the fields editable mid
    // request is the point of the card; it also means a slow "Invalid email or
    // password" can land about a password that is no longer on screen, which is
    // the exact contradiction the card removes. Found by cross model review.
    let answer: (r: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    arrange(() => held);
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText(/signing in/i);

    // They spot the typo and fix it while the old request is still in flight.
    await userEvent.type(screen.getByLabelText(/password/i), "9");

    answer(
      jsonResponse({ error: "Invalid email or password" }, { status: 401 }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /signing in/i })).toBeNull(),
    );
    expect(screen.queryByText("Invalid email or password")).toBeNull();
  });

  it("still blames the connection even after they retype, because that is not about the password", async () => {
    // The pair that stops the rule above being written too widely. A dropped
    // connection describes the connection, not what was typed, and stays true
    // whatever is in the fields now. Without this, "suppress a stale answer"
    // would silently swallow every connection failure the moment anyone edited.
    let fail: (e: unknown) => void = () => {};
    const held = new Promise<Response>((_resolve, reject) => {
      fail = reject;
    });
    arrange(() => held);
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText(/signing in/i);

    await userEvent.type(screen.getByLabelText(/password/i), "9");
    fail(new TypeError("Failed to fetch"));

    expect(
      await screen.findByText(
        "Could not sign you in. Check your signal and try again.",
      ),
    ).toBeInTheDocument();
  });

  it("admits the password might be wrong too, before the lockout hits", async () => {
    // The API throttles at ten failures per fifteen minutes per email, and
    // records one for an attempt that reached it even when the answer did not
    // come back. Somebody with a bad signal AND a typo would otherwise be told
    // to check their signal until they are locked out with no explanation.
    arrange(() => Promise.reject(new TypeError("Failed to fetch")));
    renderWithClient(<Login />);

    await signIn();
    expect(
      await screen.findByText(
        "Could not sign you in. Check your signal and try again.",
      ),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(
      await screen.findByText(
        "Could not sign you in. Check your signal and try again. If this keeps happening, the password may be wrong too.",
      ),
    ).toBeInTheDocument();
  });

  it("still shows a lockout even after they retype, because it is not about the password", async () => {
    // The pair that keeps the stale-answer rule narrow. A 429 says the ACCOUNT
    // is throttled and stays true whatever is in the fields now; swallowing it
    // is how somebody retypes into a fifteen minute lockout with a blank
    // screen. Suppressing every 4xx rather than only the 401 passed every other
    // test in this file. Found by the security specialist.
    let answer: (r: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    arrange(() => held);
    renderWithClient(<Login />);

    await signIn();
    await screen.findByText(/signing in/i);
    await userEvent.type(screen.getByLabelText(/password/i), "9");

    answer(
      jsonResponse(
        { error: "Too many login attempts. Try again in a few minutes." },
        { status: 429 },
      ),
    );

    expect(
      await screen.findByText(
        "Too many login attempts. Try again in a few minutes.",
      ),
    ).toBeInTheDocument();
  });

  it("checks whether the sign in actually worked before blaming the connection", async () => {
    // WE STOPPED WAITING; THE SERVER MAY HAVE FINISHED. A login that timed out
    // client side can have written the session and set the cookie, and telling
    // that person to check their signal is flatly wrong. Re-probing needs no
    // extra branch: the guard at the top of the component redirects the moment
    // a user comes back.
    let signedIn = false;
    stubFetch((url) => {
      if (url === LOGIN) {
        signedIn = true;
        return Promise.reject(
          new RequestTimeoutError(12_000, { method: "POST", url: LOGIN }),
        );
      }
      return jsonResponse(
        signedIn
          ? { user: { id: 8, name: "Ryan", email: "r@tmeco.com" } }
          : { user: null },
      );
    });
    renderWithClient(<Login />);

    await signIn();

    await waitFor(() => expect(window.location.pathname).toBe("/"));
  });

  it("does not keep saying it is signing in after it already signed them in", async () => {
    // The probe never answers here, which is the jobsite case: the sign in got
    // through and the follow-up did not. Awaiting a session refetch before
    // navigating left the button on "Signing in…" for the whole probe budget
    // AFTER the sign in had succeeded, because React Query does not clear
    // isPending until the onSuccess promise settles.
    stubFetch((url) => {
      if (url === LOGIN) return jsonResponse({ user: USER });
      return new Promise<Response>(() => {});
    });
    renderWithClient(<Login />);

    await signIn();

    await waitFor(() => expect(window.location.pathname).toBe("/"));
    expect(screen.queryByRole("button", { name: /signing in/i })).toBeNull();
  });

  it("announces a repeat failure instead of falling silent", async () => {
    // A live region only speaks when its contents CHANGE, so two identical
    // failures would be one announcement without something in the region that
    // differs.
    arrange(() =>
      jsonResponse({ error: "Invalid email or password" }, { status: 401 }),
    );
    renderWithClient(<Login />);

    await signIn();
    const live = await screen.findByText(/Attempt 1\./);
    expect(live).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    expect(await screen.findByText(/Attempt 2\./)).toBeInTheDocument();
  });

  it("never asks for the session probe more than the once it needs", async () => {
    const stub = arrange(() => jsonResponse({ user: null }));
    renderWithClient(<Login />);

    // Exactly one. `toBeLessThanOrEqual(2)` tolerated precisely the doubling
    // this test's name forbids, which is the shape of a bound that measures
    // nothing.
    await waitFor(() => expect(stub.callsTo(ME).length).toBeGreaterThan(0));
    expect(stub.callsTo(ME)).toHaveLength(1);
  });

  it("attempts the sign in even when the browser reports itself offline", () => {
    // Asserted on the options rather than through a render, because jsdom
    // reports navigator.onLine as true for ever: the paused path this prevents
    // is unreachable from a component test, so without this assertion the
    // option can be deleted with the whole file still green. The twin
    // assertion for the session probe lives in auth.test.tsx.
    expect(LOGIN_MUTATION_OPTIONS.mutation.networkMode).toBe("always");
    expect(LOGIN_MUTATION_OPTIONS.request.timeoutMs).toBeGreaterThan(0);
  });

  /**
   * The stashed drafts of whoever used this tab before.
   *
   * SIGNING IN IS THE SWEEP THAT MATTERS, and the sign out one is the smaller
   * half. Signing out is not how a session usually ends here: it expires, the
   * tab stays open on the sign in screen, and the next person signs in having
   * passed through no sign out at all. Nothing had ever removed the previous
   * person's half-written words on that path.
   */
  describe("drafts left in this tab", () => {
    const THEIRS = draftKey(USER.id + 1, 5, "summary");
    const MINE = draftKey(USER.id, 5, "summary");
    // Written by a build from before drafts carried an owner. Nothing records
    // who typed it, so it can never be handed to anybody.
    const LEGACY = "tme.report-draft:5:summary";

    const seedDrafts = () => {
      window.sessionStorage.setItem(THEIRS, JSON.stringify("Not mine"));
      window.sessionStorage.setItem(MINE, JSON.stringify("Mine, from before"));
      window.sessionStorage.setItem(LEGACY, JSON.stringify("From before"));
    };

    it("go when somebody ELSE signs in, with no sign out anywhere", async () => {
      arrange(() => jsonResponse({ user: USER }));
      renderSignedOut();
      seedDrafts();

      await signIn();

      await waitFor(() => expect(hasDraft(THEIRS)).toBe(false));
      expect(hasDraft(LEGACY)).toBe(false);
    });

    /**
     * The case the stash exists for, and the one the sweep must not break: a
     * session expiring under an open editor, and the SAME person signing back
     * in to carry on. This is why the sweep is scoped rather than total.
     */
    it("survive when the SAME person signs back in", async () => {
      arrange(() => jsonResponse({ user: USER }));
      renderSignedOut();
      seedDrafts();

      await signIn();

      await waitFor(() => expect(hasDraft(THEIRS)).toBe(false));
      expect(hasDraft(MINE)).toBe(true);
    });

    /**
     * The sign in handler is on the HOOK, and this is what proves it.
     *
     * `Login` unmounts itself: the guard above returns a redirect the moment the
     * session probe answers with a user, and that probe refetches on window
     * focus (unlocking the phone while typing a password), on reconnect, and
     * from this screen's own transport-failure branch. Landing in that window
     * took a per-call callback with it, so the sweep never ran and the tab went
     * on rendering as the PREVIOUS person for the probe's whole staleTime.
     */
    it("go even when the sign in screen unmounted before the answer", async () => {
      let answer: ((response: Response) => void) | undefined;
      arrange(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      );
      const { unmount } = renderSignedOut();
      seedDrafts();

      await signIn();
      // The request has to have STARTED, or this measures a mutation that never
      // ran and passes for the wrong reason.
      await waitFor(() => expect(answer).toBeDefined());
      unmount();
      await act(async () => {
        answer?.(jsonResponse({ user: USER }));
        await new Promise((settle) => setTimeout(settle, 20));
      });

      await waitFor(() => expect(hasDraft(THEIRS)).toBe(false));
      expect(hasDraft(MINE)).toBe(true);
    });

    /**
     * A sign in that FAILED sweeps nothing. Nobody arrived, so nobody's words
     * are stale, and the person still holding the phone may be the one who
     * typed them.
     */
    it("survive a sign in that did not work", async () => {
      arrange(() =>
        jsonResponse({ error: "Invalid email or password" }, { status: 401 }),
      );
      renderSignedOut();
      seedDrafts();

      await signIn();

      expect(
        await screen.findByText("Invalid email or password"),
      ).toBeInTheDocument();
      expect(hasDraft(THEIRS)).toBe(true);
      expect(hasDraft(MINE)).toBe(true);
    });
  });
});
