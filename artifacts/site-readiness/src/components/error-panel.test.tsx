import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorPanel } from "./error-panel";
import NotFound from "@/pages/not-found";

/**
 * The box both error screens now share.
 *
 * WHAT THESE CAN AND CANNOT PROVE. jsdom implements no layout and no
 * compositing, so nothing here can measure the contrast of the way back under a
 * press, which is the defect that caused the hoist. That is measured in
 * `scripts/mobile-gate.mjs`, in a real browser, on BOTH screens. What these
 * pin is the structure that measurement depends on: that the button paints its
 * own surface rather than inheriting the box's colour, and that both screens
 * really do render this component rather than a copy that drifts again.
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
   * THE CONTRAST FIX, pinned at the only level jsdom can see it.
   *
   * The two copies this replaced used `variant="outline"`, which paints no
   * background, so the label inherited `text-destructive` and sat on the tinted
   * box. Measured in a browser: 5.05:1 at rest, but the press overlay is
   * `currentColor` at 0.15, which took the label to 4.00:1 against a 4.50
   * floor. A filled button carries its own surface, so the box behind it stops
   * participating.
   *
   * Asserting the ABSENCE of the outline classes rather than the presence of a
   * variant name, because that is the shape of the regression: someone restores
   * `variant="outline"` for visual consistency with a neighbouring screen.
   */
  it("keeps a way back that paints its own surface", () => {
    render(<ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>);

    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back.className).not.toMatch(/\bborder-input\b/);
    expect(back.className).not.toMatch(/\bbg-background\b/);
    // And the 44px floor, spelled out at the call site because components/ui is
    // a vendored fork that a re-vendor would reset.
    expect(back.className).toMatch(/\bmin-h-11\b/);
    expect(back.className).toMatch(/\bmin-w-11\b/);
  });

  /**
   * The hook the browser gate measures through. Losing it does not break the
   * page, so nothing here would notice: the gate would simply find no control,
   * report "no link to measure" and keep going as a FAIL. Pinning it here says
   * out loud that this attribute has a consumer outside this file.
   */
  it("keeps the hook the browser gate measures the press through", () => {
    render(<ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>);

    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back).toHaveAttribute("data-error-panel", "back");
  });

  /**
   * On the report screen this box REPLACES a loading state, so without a live
   * region a screen reader user hears the loading message and then silence.
   * Found by the design-guideline audit, not by the card.
   */
  it("announces itself when it replaces what the reader was waiting for", () => {
    render(<ErrorPanel heading="Heads Up">Something happened.</ErrorPanel>);

    const panel = screen.getByRole("alert");
    expect(panel).toHaveTextContent(/heads up/i);
    expect(panel).toHaveTextContent(/something happened/i);
  });

  /**
   * The hoist is only real if the screens use it. Without this, the component
   * can be perfect while `report-detail.tsx` still renders its own copy, which
   * is exactly the state this card was opened to end.
   */
  it("is what the not found screen renders", () => {
    render(<NotFound />);

    expect(
      screen.getByRole("heading", { level: 1, name: /page not found/i }),
    ).toBeInTheDocument();
    const back = screen.getByRole("link", { name: /return to dashboard/i });
    expect(back.className).toMatch(/\bmin-h-11\b/);
    expect(back.className).not.toMatch(/\bborder-input\b/);
  });
});
