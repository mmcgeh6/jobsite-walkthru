import { forwardRef } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ButtonProps } from "@/components/ui/button";

/**
 * The Retry control every failed panel in this app offers, which now says when
 * it is working.
 *
 * THE DEFECT. Four of the five Retry controls in this product rendered
 * identically whether or not a request was in flight. On jobsite cellular the
 * request that failed once takes seconds to fail again, so the PM taps, nothing
 * on screen changes, and the only reasonable conclusion is that the button is
 * dead. They tap it again. `report-detail.tsx` had already fixed this inline and
 * the other four had not, which is the "fix one twin, leave the other" mistake
 * this project has made repeatedly. Hence one control.
 *
 * IT OWNS BEHAVIOUR AND NEVER LAYOUT, and that split is the whole design. The
 * five call sites genuinely differ: a compact panel, a required form field dead
 * end, a passive monitor, a centred empty state, and a stale data warning. A
 * component that also owned the surrounding box would be a false consolidation
 * and four of them would have to fight it.
 *
 * `variant` IS REQUIRED AND HAS NO DEFAULT, which looks like an oversight and
 * is not. `report-detail`'s Retry is the filled variant because the outline
 * variant paints no background, so its label inherits the box's own colour and
 * sits on the tinted surface; `error-panel.tsx` records that pairing measuring
 * 4.00:1 under a press, below the floor `index.css` pins. A default here would
 * silently re-decide a measured choice on four grounds it was never measured
 * against. Making the caller say it keeps the decision where the measurement is.
 *
 * NO `data-*` HANDLE IS BAKED IN. `error-panel.tsx` records that a browser gate
 * selector matching more than one element throws, and a throw reads as "not
 * measured" rather than as a failure. Five buttons carrying one shared
 * attribute would quietly disarm an existing measurement instead of extending
 * it. Call sites pass their own through the rest props.
 *
 * `aria-disabled` RATHER THAN `disabled`, for the reason `delete-report.tsx`
 * already documents: a disabled element cannot hold focus, so disabling the
 * control under the finger that just pressed it drops focus to `<body>`. PR #81
 * shipped that bug twice. The double submit it would have prevented is
 * prevented by the guard in `onClick` instead.
 *
 * FOCUS ON RECOVERY IS THE CALL SITE'S JOB, deliberately. Every panel using this
 * unmounts itself when the retry succeeds, with this button inside it, so focus
 * has to be put somewhere by whoever owns the thing that unmounts. This
 * component cannot know where. It forwards a ref and the focus handlers so the
 * call site can track it; `report-detail.tsx` is the worked example.
 */
export type RetryButtonProps = Omit<ButtonProps, "disabled" | "children"> & {
  /** Whether the retry this button starts is currently in flight. */
  isRetrying: boolean;
  /** Word this surface uses at rest. Four say Retry, the dashboard says Try again. */
  label: string;
  /** Word shown while in flight. */
  retryingLabel?: string;
  onRetry: () => void;
};

export const RetryButton = forwardRef<HTMLButtonElement, RetryButtonProps>(
  function RetryButton(
    {
      isRetrying,
      label,
      retryingLabel = "Retrying…",
      onRetry,
      className,
      ...rest
    },
    ref,
  ) {
    return (
      <Button
        type="button"
        ref={ref}
        onClick={() => {
          // The guard that replaces `disabled`. Without it, `aria-disabled`
          // is advice to assistive technology and nothing else, and a second
          // tap fires a second request.
          if (isRetrying) return;
          onRetry();
        }}
        aria-disabled={isRetrying}
        aria-busy={isRetrying}
        className={`${isRetrying ? "pointer-events-none " : ""}${className ?? ""}`}
        {...rest}
      >
        {isRetrying && (
          <Loader2
            className="w-3 h-3 mr-2 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        )}
        {isRetrying ? retryingLabel : label}
      </Button>
    );
  },
);
