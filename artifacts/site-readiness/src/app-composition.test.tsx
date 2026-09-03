import { describe, expect, it, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { queryClient } from "@/App";
import { jsonResponse, stubFetch, TEST_USER } from "@/test/utils";

/**
 * Proof that the boundary is ABOVE the routes, in the composition that ships.
 *
 * A source scan was the obvious way to assert this and it is the wrong one: a
 * text scan sees token order, and token order is not nesting. It would pass
 * against a boundary written INSIDE a single route, or beside the switch, or
 * anywhere else the two names happen to appear in that sequence.
 *
 * So this renders the real `App` and makes a real route throw, through the
 * deliberate probe that exists for the same reason in production. If the
 * boundary were not above the routes, the tree would go blank and this would
 * fail rather than pass quietly.
 *
 * The only stub is `fetch`, the way the rest of this package tests: the app's
 * own `QueryClient`, its router, its providers and its route table are all the
 * real ones.
 */
describe("the app's own composition", () => {
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
  });

  it("catches a throw from a route and paints the recovery screen", async () => {
    const user = userEvent.setup();
    stubFetch((url) => {
      if (url.endsWith("/api/auth/me")) {
        return jsonResponse({ user: TEST_USER });
      }
      return jsonResponse({ detail: "not needed" }, { status: 404 });
    });

    window.history.pushState({}, "", "/lab/crash");
    render(<App />);

    await user.click(
      await screen.findByRole("button", { name: /trigger a crash/i }),
    );

    expect(
      await screen.findByRole("heading", { name: /stopped working/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /back to dashboard/i }),
    ).toBeInTheDocument();
  });
});
