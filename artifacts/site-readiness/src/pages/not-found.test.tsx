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
 * They are deliberately the ones about the READER rather than the rendering:
 * that the page explains what happened without asking a project manager a
 * question meant for a developer, and that it is not a dead end. This route
 * renders outside `Layout`, so it carries no header and no navigation, and a
 * page with no link has no way out at all.
 *
 * `wouter`'s Link renders a plain anchor with no router mounted, which is all
 * this file needs. The gate is what proves tapping it goes somewhere.
 *
 * NOT COVERED HERE, and worth knowing: nothing in this package mounts the
 * router, so no test proves an unknown path actually REACHES this component.
 * `App.tsx`'s catch-all `<Route component={NotFound} />` could be deleted and
 * the suite would stay green while a truncated link rendered a blank screen.
 * The browser gate does catch it, because it navigates to a real unknown path,
 * but the gate is exactly what does not run in CI. Closing that needs `Router`
 * exported from `App.tsx`, which is a change to a production file for a test,
 * so it is tracked separately rather than smuggled in here.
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
    // `level: 1` is pinned. This page has no header and no other heading, so
    // it is the document's only one, and `getByRole("heading")` on its own
    // matches any level and would not notice a drop to h2.
    expect(
      screen.getByRole("heading", { level: 1, name: /page not found/i }),
    ).toBeInTheDocument();

    // THE POSITIVE HALF, and without it the sentence this test is named after
    // is protected by nothing. A denylist proves an absence: delete the whole
    // paragraph and the heading is still found, the link still points home,
    // and the forbidden vocabulary is still absent, so every assertion in this
    // file AND in the browser gate stays green while the page goes back to
    // being a dead end with a button on it. Pinned on the two causes a reader
    // can act on rather than on the wording, so a rewrite stays free.
    expect(screen.getByText(/mistyped/i)).toBeInTheDocument();
    expect(screen.getByText(/cut short/i)).toBeInTheDocument();
  });

  it("offers a way back to the dashboard", () => {
    render(<NotFound />);

    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back).toHaveAttribute("href", "/");
  });
});
