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

  it("reaches the terminal state when the SAME load fails twice", async () => {
    const user = userEvent.setup();
    const { load, calls } = deferredLoader();
    const gone = () =>
      new Error("Failed to fetch dynamically imported module: /assets/x.js");

    render(
      <AppErrorBoundary>
        <LazyRoute load={load} label="Loading…" />
      </AppErrorBoundary>,
    );
    calls[0]!.reject(gone());
    await screen.findByRole("button", { name: "Try again" });

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls).toHaveLength(2));

    // THE CASE THIS TEST EXISTS FOR. Retrying commits the waiting state while
    // the second request is still in flight, so anything that treats a commit
    // as recovery has already forgotten the first failure by this line, and a
    // chunk a deploy has replaced would offer Retry for ever without once
    // saying to go back or close the tab.
    calls[1]!.reject(gone());

    expect(
      await screen.findByText(/trying again did not fix it/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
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

  it("moves focus to the heading again when the second failure lands", async () => {
    const user = userEvent.setup();
    render(
      <AppErrorBoundary>
        <ThrowsAlways />
      </AppErrorBoundary>,
    );

    const first = await screen.findByRole("heading", {
      name: /stopped working/i,
    });
    await waitFor(() => expect(first).toHaveFocus());

    // Take focus away, then fail again. Without an announcement at this
    // moment a screen reader user is told nothing while the sentence and the
    // controls both change under them.
    screen.getByRole("link", { name: /back to dashboard/i }).focus();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await screen.findByText(/trying again did not fix it/i);

    // RE-QUERIED, not reused. Resetting the boundary renders the children
    // before they throw again, so the panel is rebuilt rather than updated in
    // place and the node captured above is detached by now. Holding the old
    // reference is how this assertion fails against a correct implementation,
    // and the pin below records which of the two it is.
    expect(first.isConnected).toBe(false);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: /stopped working/i }),
      ).toHaveFocus(),
    );
  });
});

describe("a later, unrelated crash", () => {
  it("starts a NEW incident rather than opening in the exhausted state", async () => {
    const user = userEvent.setup();

    function Throws({ fault }: { fault: string | null }) {
      if (fault) throw new Error(fault);
      return <p>working</p>;
    }

    const { rerender } = render(
      <AppErrorBoundary>
        <Throws fault="the first fault" />
      </AppErrorBoundary>,
    );

    expect(
      await screen.findByRole("heading", { name: /stopped working/i }),
    ).toBeInTheDocument();

    rerender(
      <AppErrorBoundary>
        <Throws fault={null} />
      </AppErrorBoundary>,
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("working")).toBeInTheDocument();

    // A second, genuinely UNRELATED fault. Counting every error as one run of
    // failures would open this in the terminal state and offer no retry for
    // something that had never been retried once.
    rerender(
      <AppErrorBoundary>
        <Throws fault="an unrelated fault, somewhere else entirely" />
      </AppErrorBoundary>,
    );

    expect(
      await screen.findByText(/your saved work is safe/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
  });

  it("tells two faults apart when only their constructor differs", async () => {
    const user = userEvent.setup();

    function Throws({ kind }: { kind: "type" | "range" | null }) {
      if (kind === "type") throw new TypeError("x is not a function");
      if (kind === "range") throw new RangeError("x is not a function");
      return <p>working</p>;
    }

    const { rerender } = render(
      <AppErrorBoundary>
        <Throws kind="type" />
      </AppErrorBoundary>,
    );
    await screen.findByRole("button", { name: "Try again" });

    rerender(
      <AppErrorBoundary>
        <Throws kind={null} />
      </AppErrorBoundary>,
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("working");

    // Same message, different constructor. Identifying a fault by its message
    // alone would fold these into one incident and open the second crash in
    // the terminal state, having never retried it once.
    rerender(
      <AppErrorBoundary>
        <Throws kind="range" />
      </AppErrorBoundary>,
    );

    expect(
      await screen.findByText(/your saved work is safe/i),
    ).toBeInTheDocument();
  });
});
