import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Layout } from "@/components/layout";
import { LOGOUT_FAILED, resetSessionSignals } from "@/lib/auth";
import { QueryClient } from "@tanstack/react-query";
import { jsonResponse, renderWithClient, stubFetch } from "@/test/utils";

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
});
