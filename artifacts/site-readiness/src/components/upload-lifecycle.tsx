import { useEffect, useState } from "react";
import {
  getUploadActivity,
  subscribeToUploadActivity,
} from "@/lib/upload-activity";
import {
  releaseWakeLock,
  requestWakeLock,
  type WakeLockSentinelLike,
} from "@/lib/wake-lock";

/**
 * The two things that belong to an UPLOAD's lifetime rather than to a screen's.
 *
 * IT IS MOUNTED BESIDE `Toaster`, outside the router, and that placement is the
 * whole point. Both of these lived on `home.tsx` in the first draft, and
 * `home.tsx` unmounts the instant the project manager taps How To or opens a
 * report. Its cleanup would have released both at exactly the moment this card
 * exists to support: the upload carries on, the unload guard is gone, and the
 * screen lock comes back. The guard would have been armed only while it was
 * least needed.
 *
 * Headless on purpose. It renders nothing, so it can sit above the router
 * without taking a position in any layout.
 */
export function UploadLifecycle() {
  const [inFlight, setInFlight] = useState(false);

  useEffect(() => {
    const read = () => setInFlight(getUploadActivity().status === "uploading");
    // READ ONCE ON SUBSCRIBE, not only on later changes. An upload already in
    // flight when this mounts, or one starting between the render and this
    // effect, publishes nothing further, so a listener alone would never learn
    // about it and both guards would stay off for the whole transfer.
    //
    // The initial `useState` deliberately does NOT seed itself from the store.
    // It would make this line untestable by covering the same case one frame
    // earlier, and there is no paint to be early for: this component renders
    // null.
    read();
    return subscribeToUploadActivity(read);
  }, []);

  useUnloadWarningWhileUploading(inFlight);
  useScreenWakeLock(inFlight);

  return null;
}

/**
 * Ask the browser to confirm before a page unload discards an upload.
 *
 * Same shape as `useUnsavedChangesWarning` in `report-editors.tsx`, including
 * the `returnValue` assignment, which is what still raises the prompt in
 * Safari. This covers closing the tab, reloading and pull-to-refresh. It does
 * NOT fire for in-app routing, because wouter routes with `pushState` and no
 * unload happens, and that is correct here rather than a gap: an in-app
 * navigation no longer needs stopping.
 *
 * THE WORDS ARE NOT OURS. Browsers ignore `returnValue`'s content and show
 * their own sentence, which in Chrome is about unsaved changes and is not
 * strictly true here. Nothing can be done about it, so nobody should spend an
 * afternoon trying.
 *
 * Armed for `finishing` too, since that is derived from the same store record.
 * Closing the tab once the body is sent loses the ANSWER rather than the
 * walkthrough, and the answer is what tells the project manager whether a
 * report exists. That ambiguity is worth a prompt.
 */
function useUnloadWarningWhileUploading(inFlight: boolean): void {
  useEffect(() => {
    if (!inFlight) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [inFlight]);
}

/**
 * Hold a screen wake lock while a walkthrough is going out.
 *
 * THE HELD FLAG IS DERIVED FROM THE SENTINEL, never from having asked. The
 * request is refused outright on browsers without the API and on a low battery,
 * and the system takes the lock back on its own: on every page hide, and for
 * its own reasons at other times, announcing it through the sentinel's
 * `release` event. Both are subscribed, so the claim the upload screen paints
 * can never outlive the lock it describes. Saying the screen will stay awake
 * when it will not is worse than saying nothing.
 *
 * RE-REQUESTED WHEN THE PAGE BECOMES VISIBLE AGAIN, which is what makes it
 * useful across an app switch, and its honest limit: re-acquiring cannot
 * protect anything during the hidden period, because there was no lock then.
 *
 * The epoch is what makes a late resolution safe. A request started before the
 * upload settled can resolve after it, and without the fence that sentinel
 * would be held for the rest of the session with nothing tracking it.
 */
function useScreenWakeLock(inFlight: boolean): void {
  useEffect(() => {
    if (!inFlight) return;

    const releaseListeners = new Map<WakeLockSentinelLike, () => void>();
    let epoch = 0;
    let sentinel: WakeLockSentinelLike | null = null;
    let disposed = false;

    /**
     * Let go, and make any request still in flight let go too.
     *
     * THE EPOCH MOVES EVEN WHEN THERE IS NO SENTINEL YET, which an earlier
     * version got wrong by returning early. Hiding the page while a request was
     * pending left the epoch untouched, so that request resolved, passed the
     * fence, and claimed the screen would stay awake while the page was hidden
     * and the system had already refused to keep it.
     */
    const drop = () => {
      epoch += 1;
      if (!sentinel) return;
      sentinel.removeEventListener("release", releaseListeners.get(sentinel)!);
      releaseListeners.delete(sentinel);
      releaseWakeLock(sentinel);
      sentinel = null;
      setWakeLockHeld(false);
    };

    const acquire = async () => {
      if (disposed || sentinel) return;
      if (document.visibilityState !== "visible") return;
      const mine = ++epoch;
      const next = await requestWakeLock();
      if (!next) return;
      // Settled, disposed, hidden or superseded while the request was in
      // flight. Let go immediately rather than leaving an untracked lock behind,
      // or claiming one the page is no longer visible enough to hold.
      if (
        disposed ||
        mine !== epoch ||
        document.visibilityState !== "visible"
      ) {
        releaseWakeLock(next);
        return;
      }
      // BOUND TO THIS SENTINEL, not shared. A single shared callback lets a
      // stale sentinel's release event clear the flag for a newer one that is
      // genuinely held.
      const onRelease = () => {
        if (sentinel !== next) return;
        releaseListeners.delete(next);
        sentinel = null;
        setWakeLockHeld(false);
      };
      releaseListeners.set(next, onRelease);
      sentinel = next;
      next.addEventListener("release", onRelease);
      setWakeLockHeld(true);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void acquire();
      else drop();
    };

    void acquire();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      epoch += 1;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      drop();
    };
  }, [inFlight]);
}

/**
 * Whether a wake lock is held right now, for the one line of copy that claims
 * it.
 *
 * A second tiny store rather than a field on the upload activity, because it is
 * a property of this browser at this instant and not of the upload: it flips
 * when the page is hidden while the upload's own state does not change at all.
 */
const heldListeners = new Set<() => void>();
let wakeLockHeld = false;

function setWakeLockHeld(next: boolean): void {
  if (wakeLockHeld === next) return;
  wakeLockHeld = next;
  heldListeners.forEach((listener) => listener());
}

export function subscribeToWakeLockHeld(listener: () => void): () => void {
  heldListeners.add(listener);
  return () => {
    heldListeners.delete(listener);
  };
}

export function getWakeLockHeld(): boolean {
  return wakeLockHeld;
}

/** For a test that needs a clean slate; the flag is module state. */
export function resetWakeLockHeldForTest(): void {
  // The VALUE only, matching `resetUploadActivityForTest`. Clearing the
  // listener set would silently unsubscribe any component that outlives the
  // reset, which turns a real subscription bug into a green test.
  wakeLockHeld = false;
}
