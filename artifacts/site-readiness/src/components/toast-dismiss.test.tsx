import { render, screen, act } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Toaster } from "@/components/ui/toaster";
import { toast } from "@/hooks/use-toast";

import {
  Toast,
  ToastClose,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "@/components/ui/toast";

/**
 * The toast dismiss control, which used to be invisible on the device this
 * product runs on.
 *
 * WHAT WAS WRONG. Upstream ships the control fully transparent until the toast
 * is hovered. This is a phone-first field tool, hover never fires on a touch
 * screen, and so the button was not merely small at 24px: it was not there.
 * Growing an invisible button would have achieved nothing, which is why the
 * touch-target card deliberately left it alone and this is a separate change.
 *
 * WHAT THIS FILE CAN PROVE. That the transparency is gone from the source, that
 * the control carries a name, and that the size floor and the toast's right
 * padding still agree with each other. jsdom has no layout and paints nothing,
 * so "visible on a touch screen" is not provable here; that is
 * `scripts/mobile-gate.mjs`, which forces a real toast open in Chromium and
 * measures it.
 *
 * ON WRITING CLASS NAMES DOWN. Tailwind v4 scans source files as plain text,
 * test files included, so a rejected class quoted here would be emitted into
 * the shipped stylesheet as a real rule. Every token this file forbids is
 * assembled from pieces at run time for that reason.
 */

/** Assembled, never written as one literal. See the note above. */
const TRANSPARENT = ["opacity", "0"].join("-");
const HOVER_REVEAL = ["group", "hover:opacity", "100"].join("-");
const FIXED_BOX = ["h", "w", "size"].map((axis) => `${axis}-11`);

function renderToast() {
  return render(
    <ToastProvider>
      <Toast open>
        <ToastTitle>Upload received</ToastTitle>
        <ToastClose />
      </Toast>
      <ToastViewport />
    </ToastProvider>,
  );
}

const dismiss = () => screen.getByRole("button", { name: /dismiss/i });

describe("the dismiss control is reachable without a pointer", () => {
  it("carries an accessible name", () => {
    renderToast();
    // The visible content is an icon with no text, so without an explicit name
    // a screen reader announces "button" and nothing else. There is no visible
    // label to conflict with, which is why a label here rather than on the
    // dropzone, where the visible text IS the name.
    expect(dismiss()).toHaveAccessibleName("Dismiss notification");
  });

  it("is not hidden behind hover", () => {
    renderToast();
    const cls = dismiss().className;
    // The classes are gone rather than overridden. An override would leave two
    // rules competing at the same specificity, which is decided by emission
    // order, which Tailwind sorts on its own.
    expect(cls.split(/\s+/)).not.toContain(TRANSPARENT);
    expect(cls).not.toContain(HOVER_REVEAL);
  });

  it("keeps the size floor as a minimum rather than a fixed box", () => {
    renderToast();
    const cls = dismiss().className;
    // Same rule as every other primitive here: `cn` is twMerge, which resolves
    // same-group conflicts before the cascade sees them, so a fixed height
    // loses to a call site's own height while a minimum survives it. See the
    // touch-target section of CLAUDE.md.
    //
    // Compared as whole tokens, not with a word-boundary regex. A hyphen IS a
    // word boundary, so a pattern for the fixed-height token also matches
    // inside the minimum-height one, and the "no fixed box" assertion fails on
    // correct code. That is not hypothetical: it is what the first version of
    // this test did.
    const tokens = cls.split(/\s+/);
    expect(tokens).toContain("min-h-11");
    expect(tokens).toContain("min-w-11");
    for (const fixed of FIXED_BOX) {
      expect(tokens).not.toContain(fixed);
    }
  });
});

describe("the app's own Toaster mounts the control", () => {
  it("renders a dismiss button for a toast raised through the app's hook", async () => {
    // EVERY OTHER CASE IN THIS FILE BUILDS ITS OWN <ToastClose />, so every
    // other case stays green if the control is deleted from toaster.tsx, which
    // is the only place a toast is rendered in production. That was measured,
    // not guessed: removing it left all 352 tests passing. This case is the
    // one that fails.
    render(<Toaster />);
    act(() => {
      toast({ title: "Invalid file type", description: "Pick a video." });
    });

    expect(
      await screen.findByRole("button", { name: /dismiss notification/i }),
    ).toBeInTheDocument();
  });
});

describe("the control and the toast's padding stay consistent", () => {
  /** Tailwind spacing steps are 0.25rem each, so a step is 4px. */
  const px = (step: number) => step * 4;

  it("leaves room for the control instead of putting it over the message", () => {
    renderToast();
    const button = dismiss();
    // Located by tag, deliberately. The obvious selector here is a role, and
    // it does not work: Radix's Toast.Root renders a bare <li> with no role
    // attribute, so closest('[role="status"]') returns null on every run. The
    // first version of this test used it with a `?? button.parentElement`
    // fallback, which meant the selector was dead AND no run would ever say
    // so. No fallback now: if the root stops being an <li>, this fails.
    const toast = button.closest("li");
    expect(toast, "the toast root is no longer an <li>").not.toBeNull();

    const step = (cls: string, prefix: string) => {
      const m = cls.match(new RegExp(`\\b${prefix}-(\\d+)\\b`));
      if (!m) throw new Error(`no ${prefix}-* token in: ${cls}`);
      return Number(m[1]);
    };

    const inset = step(button.className, "right");
    const width = step(button.className, "min-w");
    const padding = step((toast as HTMLElement).className, "pr");

    // THIS IS THE ASSERTION THAT EARNS THIS FILE. The control is absolutely
    // positioned, so nothing in the layout stops it sitting on top of the
    // message text; the only thing that does is the toast reserving enough
    // right padding for it. Those two numbers live in different components and
    // there is no compiler, no type and no lint rule connecting them. Lowering
    // the padding back to what upstream ships passes every other test in this
    // repository and puts a 44px button across the words.
    expect(
      px(inset) + px(width),
      `the control spans the rightmost ${px(inset) + px(width)}px but the toast only reserves ${px(padding)}px`,
    ).toBeLessThanOrEqual(px(padding));
  });
});
