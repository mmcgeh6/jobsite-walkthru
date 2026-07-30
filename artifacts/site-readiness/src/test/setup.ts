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
