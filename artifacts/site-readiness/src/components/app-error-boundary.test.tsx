import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { AppErrorBoundary } from "./app-error-boundary";
import { LazyRoute } from "./lazy-route";

/**
 * The recovery screen, driven through the REAL SDK boundary.
 *
 * `@sentry/react` is deliberately NOT mocked. The thing under test is what
 * happens when that boundary's reset meets a memoised lazy rejection, so a
 * simplified stand-in would be testing the stand-in. With no DSN configured
 * the capture is a no-op, which is exactly the shape a test process wants.
 *
 * React logs a large error report to the console for every caught throw. That
 * noise is expected here and is not silenced globally: a blanket console stub
 * in a file whose subject is errors would hide the next real one.
 */

/** A loader whose settlement this test controls, one attempt at a time. */
function deferredLoader() {
  const calls: Array<{
    resolve: (value: { default: ComponentType }) => void;
    reject: (reason: Error) => void;
  }> = [];
  const load = vi.fn(
    () =>
      new Promise<{ default: ComponentType }>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );
  return { load, calls };
}

function Recovered() {
  return <p>the screen loaded</p>;
}

/** Throws while rendering, synchronously, as a deterministic crash does. */
function ThrowsAlways(): never {
  throw new Error("deterministic render failure");
}

describe("a failed screen load", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("shows the panel, and a retry issues a SECOND request", async () => {
    const user = userEvent.setup();
    const { load, calls } = deferredLoader();

    render(
      <AppErrorBoundary>
        <LazyRoute load={load} label="Loading…" />
      </AppErrorBoundary>,
    );

    expect(load).toHaveBeenCalledTimes(1);
    calls[0]!.reject(new Error("chunk gone"));

    expect(
      await screen.findByRole("heading", { name: /stopped working/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    // The load count is the assertion that matters. A boundary that only
    // cleared its own state would re-render the SAME rejected payload and
    // never call this again, which is the defect the per-mount payload in
    // lazy-route.tsx exists to prevent.
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    // And the screen must not regress to nothing while that request is in
    // flight: the second attempt is pending here, deliberately unsettled.
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");

    calls[1]!.resolve({ default: Recovered });
    expect(await screen.findByText("the screen loaded")).toBeInTheDocument();
  });

  it("does not re-request on a parent re-render that is not a remount", async () => {
    const { load, calls } = deferredLoader();
    const { rerender } = render(
      <AppErrorBoundary>
        <LazyRoute load={load} label="Loading…" />
      </AppErrorBoundary>,
    );
    calls[0]!.resolve({ default: Recovered });
    expect(await screen.findByText("the screen loaded")).toBeInTheDocument();

    rerender(
      <AppErrorBoundary>
        <LazyRoute load={load} label="Loading…" />
      </AppErrorBoundary>,
    );

    // Building the payload on every render instead of once per mount would
    // show up here, and nowhere else: the screen would still work.
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("a retry that fails again", () => {
  it("removes the control rather than leaving one that does nothing", async () => {
    const user = userEvent.setup();
    render(
      <AppErrorBoundary>
        <ThrowsAlways />
      </AppErrorBoundary>,
    );

    expect(
      await screen.findByRole("heading", { name: /stopped working/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/your saved work is safe/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    // A synchronous throw re-throws inside the same tick, so nothing about
    // the first state would have changed on its own. The panel has to say so.
    expect(
      await screen.findByText(/trying again did not fix it/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /back to dashboard/i }),
    ).toBeInTheDocument();
  });

  it("moves focus again, though the panel never unmounted", async () => {
    const user = userEvent.setup();
    render(
      <AppErrorBoundary>
        <ThrowsAlways />
      </AppErrorBoundary>,
    );

    const heading = await screen.findByRole("heading", {
      name: /stopped working/i,
    });
    await waitFor(() => expect(heading).toHaveFocus());

    // Take focus away, then fail again. The panel is preserved across this,
    // so an effect keyed to mount would never fire and a screen reader user
    // would hear nothing at the moment the sentence changes.
    screen.getByRole("link", { name: /back to dashboard/i }).focus();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(heading).toHaveFocus());
  });
});

describe("a later, unrelated crash", () => {
  it("starts a NEW incident rather than opening in the exhausted state", async () => {
    const user = userEvent.setup();

    /** Throws on the first render of each mount, then behaves. */
    function ThrowsOncePerMount({ fail }: { fail: boolean }) {
      if (fail) throw new Error("first failure");
      return <p>working</p>;
    }

    const { rerender } = render(
      <AppErrorBoundary>
        <ThrowsOncePerMount fail />
      </AppErrorBoundary>,
    );

    expect(
      await screen.findByRole("heading", { name: /stopped working/i }),
    ).toBeInTheDocument();

    rerender(
      <AppErrorBoundary>
        <ThrowsOncePerMount fail={false} />
      </AppErrorBoundary>,
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("working")).toBeInTheDocument();

    // Second, independent crash. Without a counter that clears on a
    // successful render, this would be failure number two and would offer
    // no retry at all for something that had never been retried.
    rerender(
      <AppErrorBoundary>
        <ThrowsOncePerMount fail />
      </AppErrorBoundary>,
    );

    expect(
      await screen.findByText(/your saved work is safe/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
  });
});
