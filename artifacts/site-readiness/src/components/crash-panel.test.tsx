import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { CrashPanel } from "./crash-panel";

describe("the way out of the crash panel", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is a real anchor, so the browser performs a document load", () => {
    render(<CrashPanel failures={1} onRetry={() => {}} />);
    const back = screen.getByRole("link", { name: /return to dashboard/i });

    // A client-side link would keep the module state, the query cache and the
    // tree that just crashed. The tag is the mechanism, so the tag is the
    // assertion: this must be a plain anchor the browser navigates.
    expect(back.tagName).toBe("A");
    expect(back).toHaveAttribute("href");
  });

  it("follows the app's base path rather than the site root", () => {
    // THE POINT OF THIS TEST. The base under test defaults to the root, so
    // asserting a literal slash passes against a hardcoded slash and proves
    // nothing. Stubbing a sub-path is what separates reading the base from
    // guessing it, and a wrong answer here strands a project manager outside
    // the application entirely on any non-root deployment.
    vi.stubEnv("BASE_URL", "/field/");
    render(<CrashPanel failures={1} onRetry={() => {}} />);

    expect(
      screen.getByRole("link", { name: /return to dashboard/i }),
    ).toHaveAttribute("href", "/field/");
  });
});

describe("the crash panel's two states", () => {
  it("offers a retry on the first failure", () => {
    render(<CrashPanel failures={1} onRetry={() => {}} />);
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/your saved work is safe/i)).toBeInTheDocument();
    expect(screen.queryByText(/close this tab/i)).not.toBeInTheDocument();
  });

  it("names the tab as the way out once retrying has failed", () => {
    render(<CrashPanel failures={2} onRetry={() => {}} />);

    // Not decoration. Session storage survives a refresh and does not survive
    // the tab, so for the one white screen this repository has written down,
    // in lib/draft-stash.ts, closing the tab is the recovery and reloading is
    // not.
    expect(screen.getByText(/close this tab/i)).toBeInTheDocument();
  });

  it("removes the retry rather than disabling it", () => {
    render(<CrashPanel failures={2} onRetry={() => {}} />);

    // A disabled control still reads as "this is the thing to press", and a
    // reader who has already pressed it once has no reason to believe a
    // greyed version of it. Asserting absence rather than a disabled state is
    // the difference.
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("announces the change when the same panel moves to the second state", () => {
    const { rerender } = render(<CrashPanel failures={1} onRetry={() => {}} />);
    screen.getByRole("link", { name: /return to dashboard/i }).focus();

    rerender(<CrashPanel failures={2} onRetry={() => {}} />);

    // ONE mount, two states, which is the case an effect keyed to mount alone
    // would miss. The boundary happens to rebuild this panel between failures
    // today, so nothing else in the suite can tell the two dependency arrays
    // apart, and the announcement is the whole reason the effect exists.
    expect(
      screen.getByRole("heading", { name: /stopped working/i }),
    ).toHaveFocus();
  });

  it("carries the changing sentence into the announcement", () => {
    render(<CrashPanel failures={2} onRetry={() => {}} />);
    const heading = screen.getByRole("heading", { name: /stopped working/i });

    // The heading is the SAME words in both states, so the focus move on its
    // own tells a reader who is listening nothing at all. Everything that
    // changed is in the paragraph, and this attribute is the only thing that
    // makes the move carry it. Losing it is silent and invisible to a sighted
    // reader, which is why it is asserted rather than assumed.
    const describedBy = heading.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      /this keeps happening/i,
    );
  });

  it("paints both controls on their own surface", () => {
    render(<CrashPanel failures={1} onRetry={() => {}} />);
    const back = screen.getByRole("link", { name: /return to dashboard/i });
    const retry = screen.getByRole("button", { name: "Try again" });

    // error-panel.tsx measured a transparent control on this tinted ground at
    // 4.00:1 under a press, below the floor index.css pins. Both controls
    // therefore have to carry a background of their own. The painted result
    // is what the browser gate measures; this only pins that each control
    // asks for a variant that paints one.
    //
    // Matching a filled variant by name, NOT the absence of the word outline:
    // the shared base classes carry a focus ring built from an outline
    // utility, so a "does not mention outline" assertion fails on a correct
    // control and would have been deleted rather than fixed.
    for (const control of [back, retry]) {
      expect(control.className).toMatch(/\bbg-(primary|secondary)\b/);
    }
  });
});
