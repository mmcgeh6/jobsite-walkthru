import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// toBeInTheDocument, toBeDisabled and friends.
//
// The "/vitest" entry point specifically, not "/matchers" plus a manual
// expect.extend. Both register the matchers at run time, but only this one
// ships the `declare module "vitest"` augmentation, so with /matchers the suite
// passes while `pnpm run typecheck` fails on every matcher. Test files in this
// package ARE typechecked, unlike the api-server's, so that is a real failure
// rather than a cosmetic one.
//
// It is also safe under `globals: false`: it imports `expect` from "vitest"
// rather than reaching for a global one.
import "@testing-library/jest-dom/vitest";

// testing-library registers this itself when vitest globals are on. They are
// off (see vitest.config.ts), so without this every test renders into the DOM
// the previous one left behind, and a getByRole that should match once starts
// throwing "found multiple elements".
afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// jsdom shims
//
// Only shims an actual test failure proved necessary are here, each with the
// error it fixes. Do not add speculative ones: an unnecessary shim silently
// papers over the next real incompatibility instead of surfacing it.
// ---------------------------------------------------------------------------

// "ResizeObserver is not defined", thrown from Radix's popover positioning the
// moment PopoverContent mounts. jsdom implements no layout, so there is nothing
// for a real implementation to observe; the callback simply never fires. That
// is fine for these tests, which assert what is in the DOM rather than where it
// was placed. A test about actual placement needs a real browser.
if (!("ResizeObserver" in globalThis)) {
  globalThis.ResizeObserver = class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

// "e.scrollIntoView is not a function", thrown by cmdk when it moves the
// selected item into view as the filter changes. jsdom has no viewport to
// scroll, so this is a genuine no-op rather than a simplification.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoViewStub(): void {};
}

// "target.hasPointerCapture is not a function", thrown from Radix Select's
// trigger the moment it is clicked (react-select/src/select.tsx). Radix asks
// whether the pointer that started the gesture is already captured so it can
// avoid re-capturing it; jsdom implements no Pointer Events capture at all.
//
// Answering "no" is the truthful answer here rather than a convenient one:
// nothing in jsdom ever captures a pointer, so the branch Radix takes is the
// same one a real browser takes on a fresh press. releasePointerCapture is
// paired with it and is reached on the way back up.
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture =
    function hasPointerCaptureStub(): boolean {
      return false;
    };
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture =
    function releasePointerCaptureStub(): void {};
}
