import { describe, expect, it, afterEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { queryClient } from "@/App";
import { jsonResponse, stubFetch, TEST_USER } from "@/test/utils";

// A PRODUCT route made to throw. The probe route cannot prove what this file
// claims: a boundary written inside the probe's own Route would catch the
// probe and nothing else, leaving every screen a project manager actually
// opens uncovered, with this file still green.
vi.mock("@/pages/how-to", () => ({
  HowTo: () => {
    throw new Error("a product route threw");
  },
}));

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
      screen.getByRole("link", { name: /return to dashboard/i }),
    ).toBeInTheDocument();
  });

  it("covers a product route, not only the probe", async () => {
    stubFetch((url) =>
      url.endsWith("/api/auth/me")
        ? jsonResponse({ user: TEST_USER })
        : jsonResponse({ detail: "not needed" }, { status: 404 }),
    );

    // The guide, which a project manager reaches from the header on every
    // signed-in screen. A boundary scoped to the probe's own route cannot
    // reach this one, which is the regression the probe case cannot see.
    window.history.pushState({}, "", "/how-to");
    render(<App />);

    expect(
      await screen.findByRole("heading", { name: /stopped working/i }),
    ).toBeInTheDocument();
  });
});
