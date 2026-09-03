import { Suspense, lazy, useState } from "react";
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

function LazyRouteFallback({ label }: { label: string }): ReactNode {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4 py-10">
      <p
        data-lazy-route="loading"
        role="status"
        className="font-mono text-sm text-muted-foreground text-center text-balance"
      >
        {label}
      </p>
    </div>
  );
}
