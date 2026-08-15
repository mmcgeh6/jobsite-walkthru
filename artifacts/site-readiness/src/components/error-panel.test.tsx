import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorPanel } from "./error-panel";
import NotFound from "@/pages/not-found";

/**
 * The box both error screens now share.
 *
 * WHAT THESE CAN AND CANNOT PROVE. jsdom implements no layout and no
 * compositing, so nothing here measures the contrast of the way back under a
 * press, which is the defect that caused the hoist. That is measured in
 * `scripts/mobile-gate.mjs`, in a real browser, on BOTH screens. What these pin
 * is the structure that measurement depends on.
 *
 * AND THE FIRST VERSION OF THAT PINNING WAS HOLLOW, which is worth recording
 * because the mistake is not obvious. It asserted the ABSENCE of the outline
 * variant's classes, naming the two that upstream shadcn emits. This
 * repository's `components/ui` is a VENDORED FORK whose outline variant emits
 * neither of them, so the assertions matched nothing in either direction.
 * Measured: restoring the outline variant left all seven tests green, including
 * the one whose docstring said it existed for exactly that regression. The
 * browser gate is not in CI, so that was the only automated protection for this
 * card, and it was protecting nothing.
 *
 * So these assert what the filled variant PAINTS, positively. An absence can be
 * satisfied by a class name that was never going to be there.
 */
describe("the shared error panel", () => {
  it("offers a way back to the dashboard", () => {
    render(
      <ErrorPanel heading="Something Went Wrong">Details here.</ErrorPanel>,
    );

    expect(
      screen.getByRole("link", { name: /return to dashboard/i }),
    ).toHaveAttribute("href", "/");
  });

  it("takes the heading level from its caller", () => {
    // Not cosmetic. The not-found route renders outside Layout and holds the
    // document's only heading; the report screen is a section inside one. A
    // fixed tag would put a wrong level on one of them, and heading level is
    // how a screen reader user navigates a page.
    const { unmount } = render(
      <ErrorPanel heading="Top Level" headingLevel={1}>
        m
      </ErrorPanel>,
    );
    expect(
      screen.getByRole("heading", { level: 1, name: /top level/i }),
    ).toBeInTheDocument();
    unmount();

    render(<ErrorPanel heading="Section Level">m</ErrorPanel>);
    expect(
      screen.getByRole("heading", { level: 2, name: /section level/i }),
    ).toBeInTheDocument();
  });

  it("does not announce the decorative icon", () => {
    const { container } = render(
      <ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>,
    );

    // The heading already says what happened. An announced "alert circle"
    // ahead of it is noise, so the svg is hidden rather than labelled.
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("aria-hidden", "true");
  });

  /**
   * On the report screen this box replaces the page content, so a reader who
   * was waiting is left with no idea it changed, and a keyboard user has to tab
   * through the header to reach the only control on screen.
   *
   * Focus rather than a live region, because a live region inserted ALREADY
   * POPULATED is announced inconsistently, and iOS VoiceOver is the case that
   * often stays silent. The heading is focusable only programmatically.
   */
  it("moves focus to the heading, so the change is not silent", () => {
    render(<ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>);

    const headingEl = screen.getByRole("heading", { name: /heads up/i });
    expect(headingEl).toHaveFocus();
    expect(headingEl).toHaveAttribute("tabindex", "-1");
  });

  /**
   * THE CONTRAST FIX, pinned at the only level jsdom can see it.
   *
   * The two copies this replaced used the outline variant, which paints no
   * background, so the label inherited the box's red. Measured in a browser:
   * 5.05:1 at rest, 4.00:1 while pressed, against a 4.50 floor. A filled button
   * carries its own surface, so the box behind it stops participating.
   *
   * Asserted POSITIVELY, on what this repository's vendored Button emits for
   * the filled variant.
   */
  it("keeps a way back that paints its own surface", () => {
    render(<ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>);

    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back.className).toMatch(/\bbg-primary\b/);
    expect(back.className).toMatch(/\btext-primary-foreground\b/);
    // The fork's outline variant is a bordered, background-less box, and its
    // border colour custom property is the thing it emits that this one cannot.
    expect(back.className).not.toMatch(/button-outline/);
    // And the 44px floor, spelled out at the call site because components/ui is
    // a vendored fork that a re-vendor would reset.
    expect(back.className).toMatch(/\bmin-h-11\b/);
    expect(back.className).toMatch(/\bmin-w-11\b/);
  });

  /**
   * The hook the browser gate measures through. Losing it does not break the
   * page, so nothing here would notice: the gate would find no control, report
   * "no link to measure" and fail. Pinning it says out loud that this attribute
   * has a consumer outside this file.
   */
  it("keeps the hook the browser gate measures the press through", () => {
    render(<ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>);

    expect(
      screen.getByRole("link", { name: /return to dashboard/i }),
    ).toHaveAttribute("data-error-panel", "back");
  });

  /**
   * The hoist is only real if the screens use it. Without this the component
   * can be perfect while a page renders its own copy, which is the state this
   * work was opened to end. The report screen has its own version of this
   * assertion in `pages/report-detail.test.tsx`, because that is the screen
   * that was left broken once already.
   */
  it("is what the not found screen renders", () => {
    render(<NotFound />);

    expect(
      screen.getByRole("heading", { level: 1, name: /page not found/i }),
    ).toBeInTheDocument();
    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back.className).toMatch(/\bbg-primary\b/);
    expect(back.className).toMatch(/\bmin-h-11\b/);
    expect(back).toHaveAttribute("data-error-panel", "back");
  });
});
