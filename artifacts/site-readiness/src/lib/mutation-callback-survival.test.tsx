import { describe, expect, it } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
} from "@tanstack/react-query";

function setup(ran: string[]) {
  let answer: (() => void) | undefined;
  function Thing() {
    const m = useMutation({
      mutationFn: () =>
        new Promise<void>((resolve) => {
          answer = resolve;
        }),
      onSuccess: () => ran.push("hook-level"),
    });
    return (
      <button
        onClick={() =>
          m.mutate(undefined, { onSuccess: () => ran.push("per-call") })
        }
      >
        go
      </button>
    );
  }
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <Thing />
    </QueryClientProvider>,
  );
  return {
    ...r,
    resolve: () => answer?.(),
    resolverReady: () => answer !== undefined,
  };
}

describe("react-query mutate() callback survival", () => {
  // The control. Without it a broken probe reports the interesting result.
  it("fires both while the component is still there", async () => {
    const ran: string[] = [];
    const { getByRole, resolve, resolverReady } = setup(ran);
    act(() => getByRole("button").click());
    // Waited for, not slept through: the resolver does not exist until
    // `mutationFn` has run, and an earlier version of this probe resolved an
    // undefined one and reported that NEITHER callback fired.
    await waitFor(() => expect(resolverReady()).toBe(true));
    await act(async () => {
      resolve();
    });
    await waitFor(() => expect(ran).toEqual(["hook-level", "per-call"]));
  });

  it("drops the per-call callback, keeps the one on the hook", async () => {
    const ran: string[] = [];
    const { getByRole, unmount, resolve, resolverReady } = setup(ran);
    act(() => getByRole("button").click());
    await waitFor(() => expect(resolverReady()).toBe(true));
    unmount();
    await act(async () => {
      resolve();
    });
    // The positive half first, so the negative half below cannot pass on a
    // mutation that simply never settled.
    await waitFor(() => expect(ran).toContain("hook-level"));
    expect(ran).not.toContain("per-call");
  });
});
