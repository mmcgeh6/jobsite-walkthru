import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { RetryButton } from "@/components/retry-button";

/**
 * The shared Retry control.
 *
 * WHY THE ASSERTIONS ARE ON EXACT ACCESSIBLE NAMES. The obvious spelling,
 * `getByRole("button", { name: /retry/i })`, matches both "Retry" and
 * "Retrying…", so every assertion written that way passes identically against
 * the dead looking button this replaced. That is the whole defect: a control
 * that renders the same whether or not it is working.
 */
describe("RetryButton", () => {
  it("changes what it says while it is working", () => {
    const { rerender } = render(
      <RetryButton
        variant="outline"
        isRetrying={false}
        label="Retry"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    rerender(
      <RetryButton
        variant="outline"
        isRetrying
        label="Retry"
        onRetry={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Retrying…" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("says it is busy to assistive technology, not only in ink", () => {
    render(
      <RetryButton
        variant="outline"
        isRetrying
        label="Retry"
        onRetry={vi.fn()}
      />,
    );

    const button = screen.getByRole("button", { name: "Retrying…" });
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
  });

  it("refuses a second press while the first is still running", async () => {
    const onRetry = vi.fn();
    render(
      <RetryButton
        variant="outline"
        isRetrying
        label="Retry"
        onRetry={onRetry}
      />,
    );

    // The guard is what actually prevents the second request. `aria-disabled`
    // is advice to assistive technology and stops nothing on its own.
    await userEvent.click(screen.getByRole("button", { name: "Retrying…" }), {
      pointerEventsCheck: 0,
    });

    expect(onRetry).not.toHaveBeenCalled();
  });

  it("is still focusable while it is working", () => {
    render(
      <RetryButton
        variant="outline"
        isRetrying
        label="Retry"
        onRetry={vi.fn()}
      />,
    );

    // NOT `disabled`. A disabled element cannot hold focus, so the obvious
    // spelling drops focus to <body> at the instant of the press, which is the
    // bug PR #81 shipped twice.
    //
    // A correction to what this comment used to say. It claimed `toBeDisabled`
    // also passes for aria-disabled in jest-dom, and it does not: measured
    // while sweeping the editors, `expect(el).toBeDisabled()` FAILS on a button
    // carrying only `aria-disabled="true"`. That matters in the opposite
    // direction to the one the old note warned about. Any test still written as
    // `toBeDisabled` against one of these controls goes red rather than quietly
    // passing, which is the safe way round, but a reader who believed the note
    // would think the matcher was the problem instead of the contract. The
    // assertions here read the raw attribute and watch focus actually land,
    // which is right either way.
    const button = screen.getByRole("button", { name: "Retrying…" });
    expect(button).not.toHaveAttribute("disabled");
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  it("forwards a ref and the focus handlers the call site needs", async () => {
    const ref = createRef<HTMLButtonElement>();
    const onFocus = vi.fn();
    const onBlur = vi.fn();

    render(
      <RetryButton
        ref={ref}
        variant="outline"
        isRetrying={false}
        label="Retry"
        onRetry={vi.fn()}
        onFocus={onFocus}
        onBlur={onBlur}
      />,
    );

    // Where focus LANDS after a panel unmounts is a question only the call site
    // can answer, so this control has to let it track focus rather than owning
    // it. report-detail.tsx is the worked example.
    expect(ref.current).toBe(screen.getByRole("button", { name: "Retry" }));
    await userEvent.tab();
    expect(onFocus).toHaveBeenCalled();
    await userEvent.tab();
    expect(onBlur).toHaveBeenCalled();
  });

  it("adds no data handle of its own, only the one a call site passes", () => {
    // TWO BUTTONS, and that is the whole test. With one on screen the count is
    // 1 whether the component bakes the attribute in or not, so a single render
    // cannot see the defect: a mutant that hardcoded the handle survived that
    // version of this test.
    //
    // Why it matters: the browser gate finds report-detail's Retry by this
    // attribute, and a selector matching more than one element THROWS there,
    // which reads as "not measured" rather than as a failure. Five buttons
    // sharing one handle would quietly disarm a measurement rather than fail it.
    render(
      <>
        <RetryButton
          variant="default"
          isRetrying={false}
          label="Retry"
          onRetry={vi.fn()}
          data-stale-refresh-retry=""
        />
        <RetryButton
          variant="outline"
          isRetrying={false}
          label="Try again"
          onRetry={vi.fn()}
        />
      </>,
    );

    expect(
      document.querySelectorAll("[data-stale-refresh-retry]"),
    ).toHaveLength(1);
  });

  it("keeps the call site's own word", () => {
    render(
      <RetryButton
        variant="outline"
        isRetrying={false}
        label="Try again"
        onRetry={vi.fn()}
      />,
    );

    // Four surfaces say Retry and the dashboard says Try again. Unifying them
    // would be a user visible copy change with no defect behind it.
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
  });
});
