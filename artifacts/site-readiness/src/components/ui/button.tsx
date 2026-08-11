import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  // `touch-manipulation` on the base so a new call site does not have to
  // remember it. The 38 existing occurrences elsewhere in src are deliberately
  // left alone: about 28 are now redundant on Buttons, the rest are on Input,
  // Textarea and CommandInput where this base does not reach, and stripping
  // them is a sweep of its own rather than something to bury here.
  //
  // Without it a tap waits out the double-tap-zoom window before anything
  // happens, which is the same complaint this card is about: the press state
  // can be pixel-perfect and still feel late. It keeps pinch-zoom and drops
  // only double-tap-zoom, and no Button here wraps an image or a zoomable
  // surface.
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0" +
" hover-elevate active-elevate-2",
  {
    variants: {
      variant: {
        default:
           // @replit: no hover, and add primary border
           "bg-primary text-primary-foreground border border-primary-border",
        destructive:
          // `border` added: this variant named a border colour and never set a
          // width, so it rendered 36px tall while every bordered variant
          // rendered 38px. A DialogFooter with Cancel (outline) beside Delete
          // put two different heights side by side. The colour is transparent,
          // so this buys the box model, not a visible edge.
          "bg-destructive text-destructive-foreground shadow-sm border border-destructive-border",
        outline:
          // @replit Shows the background color of whatever card / sidebar / accent background it is inside of.
          // Inherits the current text color. Uses shadow-xs. no shadow on active
          // No hover state
          " border [border-color:var(--button-outline)] shadow-xs active:shadow-none ",
        secondary:
          // @replit border, no hover, no shadow, secondary border.
          "border bg-secondary text-secondary-foreground border border-secondary-border ",
        // @replit no hover, transparent border
        ghost: "border border-transparent",
        // Opted out of the tint via the opacity tokens rather than a competing
        // utility. A second utility would have the same specificity as the one
        // in the base string, so which wins would be decided by Tailwind's
        // emission order, which is not a documented guarantee; a custom
        // property is inherited rather than sorted. A link keeps its underline.
        link: "text-primary underline-offset-4 hover:underline [--elevate-1:0] [--elevate-2:0]",
      },
      size: {
        // @replit changed sizes, then the touch-target work put them all on one
        // floor. The full reasoning is a gotcha bullet in CLAUDE.md, because
        // this directory is a vendored shadcn fork and a re-vendor deletes
        // every comment in it.
        //
        // Height is no longer what separates these. All four carry the same
        // 44px floor and vary only in padding and type scale. Every size is a
        // MINIMUM rather than a fixed box, so a call site can still grow a
        // control, and only `min-h-0 min-w-0` gives one back.
        default: "min-h-11 min-w-11 px-4 py-2",
        sm: "min-h-11 min-w-11 rounded-md px-3 py-1.5 text-xs",
        lg: "min-h-11 min-w-11 rounded-md px-8 py-2.5",
        // Same floor as the rest, deliberately not `size-11`. A fixed size is
        // the one thing the rule above forbids: measured against the installed
        // tailwind-merge, a fixed square and a call site's own height BOTH
        // survive the merge and settle it in the cascade, and the documented
        // opt-out stops working on that size alone. The bigger glyph is not
        // decoration: 16px of ink centred in a 44px box reads as a mis-sized
        // control beside a text button whose label fills it.
        icon: "min-h-11 min-w-11 [&_svg]:size-5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
