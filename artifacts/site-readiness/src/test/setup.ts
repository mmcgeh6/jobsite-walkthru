import { afterEach, beforeEach } from "vitest";
import { cleanup } from "@testing-library/react";
import { resetUploadActivityForTest } from "@/lib/upload-activity";
import { resetWakeLockHeldForTest } from "@/components/upload-lifecycle";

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

// The upload store and the wake-lock flag are MODULE state, so unlike component
// state they survive `cleanup()` and leak into the next test in the file and
// into the next file sharing the worker. A left-over "uploading" record makes
// the dashboard block Generate for an upload that no longer exists, which is
// how a whole suite went red on tests that never touched an upload; a left-over
// "settled" one makes an absence assertion pass for the wrong reason, which is
// worse because it is silent.
//
// HERE RATHER THAN IN EACH FILE'S OWN beforeEach, deliberately. Every future
// test file that renders the dashboard needs this and none of them will
// remember, and the failure it prevents does not look like a state leak from
// the failing assertion.
beforeEach(() => {
  resetUploadActivityForTest();
  resetWakeLockHeldForTest();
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

// "URL.createObjectURL is not a function", thrown from the photo preview in
// report-editors.tsx the moment a PM picks a file. jsdom deliberately does not
// implement the object-URL store: there is no renderer to hand a blob: URL to.
//
// Counted rather than returning a constant, and paired with a revoke that
// deletes, because the thing worth checking in these tests is that every URL
// this component creates is released. An object URL pins the whole file in
// memory until revoked, and these are multi-megabyte photos straight off a
// phone; a leak here would never fail a test that only asserted the <img> was
// rendered.
//
// Guarded through a widened alias rather than with `"createObjectURL" in URL`.
// lib.dom already declares both methods, so the `in` check narrows URL to
// `never` inside the branch and typecheck fails on the assignment even though
// the value is genuinely missing at run time. Test files in this package ARE
// typechecked, so that is a build failure rather than a squiggle.
const urlObjectStore = URL as unknown as {
  createObjectURL?: (object: Blob) => string;
  revokeObjectURL?: (url: string) => void;
};
if (typeof urlObjectStore.createObjectURL !== "function") {
  let nextObjectUrl = 0;
  const live = new Set<string>();
  urlObjectStore.createObjectURL = function createObjectURLStub(): string {
    const url = `blob:jsdom/${nextObjectUrl++}`;
    live.add(url);
    return url;
  };
  urlObjectStore.revokeObjectURL = function revokeObjectURLStub(
    url: string,
  ): void {
    live.delete(url);
  };
  // Exposed for the leak assertion in add-finding.test.tsx. Not a shim of a
  // browser API, so it is namespaced rather than hung on URL itself.
  (globalThis as { __liveObjectUrls?: ReadonlySet<string> }).__liveObjectUrls =
    live;
}
