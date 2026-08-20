import { describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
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
  return { ...r, resolve: () => answer?.() };
}

describe("react-query mutate() callback survival", () => {
  // The control. Without it a broken probe reports the interesting result.
  it("fires both while the component is still there", async () => {
    const ran: string[] = [];
    const { getByRole, resolve } = setup(ran);
    act(() => getByRole("button").click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      resolve();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ran).toEqual(["hook-level", "per-call"]);
  });

  it("drops the per-call callback, keeps the one on the hook", async () => {
    const ran: string[] = [];
    const { getByRole, unmount, resolve } = setup(ran);
    act(() => getByRole("button").click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    unmount();
    await act(async () => {
      resolve();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(ran).toEqual(["hook-level"]);
  });
});
