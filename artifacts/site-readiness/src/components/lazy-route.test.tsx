import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { LazyRoute } from "./lazy-route";

describe("the waiting state of a code split screen", () => {
  it("takes focus, because nothing else is on screen to announce it", async () => {
    // The moment this exists for is a retry from the recovery panel: that
    // panel unmounts, focus would otherwise fall to the document body, and
    // this paragraph is the only thing left. A live region would be the
    // obvious alternative and is the one `error-panel.tsx`, `lib/auth.tsx`
    // and `crash-panel.tsx` all argue against, because a region inserted with
    // its text already in it is announced inconsistently and iOS VoiceOver is
    // the known silent case on the platform this tool runs on.
    const load = vi.fn(() => new Promise<{ default: ComponentType }>(() => {}));

    render(<LazyRoute load={load} label="Loading the check…" />);

    const waiting = await screen.findByText("Loading the check…");
    await waitFor(() => expect(waiting).toHaveFocus());
  });
});
