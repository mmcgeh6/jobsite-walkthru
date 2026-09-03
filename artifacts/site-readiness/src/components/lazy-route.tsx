import { Suspense, lazy, useEffect, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";

/**
 * A code split route whose failed load can actually be tried again.
 *
 * THE WHOLE POINT IS THE PER MOUNT PAYLOAD, and it is not a style choice.
 * React invokes a lazy loader only while its payload is uninitialised. A
 * rejection is written onto that payload and every later render of it ends at
 * a re-throw of the stored error, with the loader never called again. So a
 * module scope `lazy(...)` that has failed once is failed for the life of the
 * tab, and any Retry above it is a control that cannot work. Building the
 * payload inside a state initialiser gives each mount a fresh one, so a
 * remount is a real second request.
 *
 * `useState` rather than `useMemo`, because only the state initialiser is
 * guaranteed to run exactly once per mount. A memo may be discarded and
 * recomputed, which here would mean a new component type mid-life and a
 * remount of a screen that was working.
 *
 * THE LOADER IS A PARAMETER so a test can drive a REJECTED load. The real
 * module cannot be made to fail from a test, so without this seam the retry
 * path would ship with nothing exercising it.
 *
 * CODE SPLITTING IS UNAFFECTED. The bundler splits on the dynamic import
 * expression, not on where the lazy wrapper is built, and a module that has
 * already loaded is served from the browser's registry, so a remount of a
 * working screen costs no request.
 *
 * IT DOES COST A FLASH, THOUGH, and that is the part "no request" does not
 * cover. The router unmounts a route it is not showing, so leaving one of
 * these screens and coming back builds a fresh payload, which React suspends
 * on for a tick and commits this full page waiting state for, even though the
 * module is already in memory. Both routes using this today are unlinked
 * diagnostics nobody navigates between, so the flash costs nothing. BEFORE
 * putting this on a screen a project manager moves between, keep a module
 * scope payload for the success path and rebuild only when the boundary
 * resets, or accept the flash deliberately rather than inheriting it.
 *
 * THE FALLBACK IS FULL PAGE ON PURPOSE. This replaces the entire routed
 * output, and a retry reached from the crash panel goes straight from a loud
 * panel to this. A line of small grey text in the corner of an otherwise empty
 * phone screen reads as a second crash rather than as progress.
 */
export function LazyRoute({
  load,
  label,
}: {
  load: () => Promise<{ default: ComponentType }>;
  /** What the reader is waiting for, as a sentence. */
  label: string;
}) {
  const [Loaded] = useState(() => lazy(load));
  return (
    <Suspense fallback={<LazyRouteFallback label={label} />}>
      <Loaded />
    </Suspense>
  );
}

/**
 * FOCUS RATHER THAN A LIVE REGION, for the reason three other files in this
 * package already argue: a region inserted with its text already in it is
 * announced inconsistently, and iOS VoiceOver is the known silent case on the
 * platform this tool runs on. An earlier version of this used a status role
 * here, which contradicted the docblock two files away.
 *
 * It matters most immediately after a retry from the recovery panel: that
 * panel unmounts, focus would otherwise drop to the document body, and this is
 * the only thing on screen that could say anything at all.
 */
function LazyRouteFallback({ label }: { label: string }): ReactNode {
  const waiting = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    waiting.current?.focus();
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4 py-10">
      <p
        ref={waiting}
        tabIndex={-1}
        className="font-mono text-sm text-muted-foreground text-center text-balance"
      >
        {label}
      </p>
    </div>
  );
}
