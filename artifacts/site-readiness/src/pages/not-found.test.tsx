import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import NotFound from "./not-found";

/**
 * The screen a user reaches from a truncated link or a deleted report.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE BROWSER GATE. `mobile-gate.mjs` measures
 * this page properly: geometry, the theme token resolved by a real engine, and
 * the link actually navigating. None of that runs in CI, because playwright is
 * not a repository dependency, so the gate protects this page only on the days
 * somebody runs it by hand. The two assertions below need no browser and no
 * layout, so they belong where every push executes them.
 *
 * They are deliberately the two that are about the READER rather than the
 * rendering: that the page does not ask a project manager a question meant for
 * a developer, and that it is not a dead end. This is the one screen in the
 * product with no header, so a page with no link has no way out at all.
 *
 * `wouter`'s Link renders a plain anchor with no router mounted, which is all
 * this file needs. The gate is what proves tapping it goes somewhere.
 */
describe("the not found screen", () => {
  it("addresses the person who is lost, not the person who wrote the router", () => {
    render(<NotFound />);

    // The Replit scaffold this page came from asked "Did you forget to add the
    // page to the router?", and that shipped. Asserting on the vocabulary
    // rather than on the exact old sentence, so a differently worded developer
    // aside fails too.
    expect(document.body.textContent).not.toMatch(
      /router|developer|forgot|forget/i,
    );
    expect(
      screen.getByRole("heading", { name: /page not found/i }),
    ).toBeInTheDocument();
  });

  it("offers a way back to the dashboard", () => {
    render(<NotFound />);

    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back).toHaveAttribute("href", "/");
  });
});
