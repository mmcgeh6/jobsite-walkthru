import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  // @replit
  // Whitespace-nowrap: Badges should never wrap.
  // `hover-elevate` removed rather than implemented. Badge renders a bare div
  // with no tabIndex, no role and no handler, badgeVariants has no other
  // consumer, and its single call site is a static status label. Tinting it
  // under the cursor would advertise an affordance that does not exist, and on
  // a phone the tint would latch after a tap and stay.
  //
  // The `focus:` classes below are left alone on purpose. They are equally dead
  // on a non-focusable div, and swapping them for focus-visible: would be a
  // change with nothing to demonstrate. Removing them is a separate tidy-up.
  "whitespace-nowrap inline-flex items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2",
  {
    variants: {
      // The "no hover because we use hover-elevate" notes that were on these
      // three variants are gone with the utility. A Badge here is a static
      // label, so having no hover state is the correct end state, not a
      // deferred one.
      variant: {
        default:
          // @replit shadow-xs instead of shadow
          "border-transparent bg-primary text-primary-foreground shadow-xs",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        destructive:
          // @replit shadow-xs instead of shadow
          "border-transparent bg-destructive text-destructive-foreground shadow-xs",
          // @replit shadow-xs" - use badge outline variable
        outline: "text-foreground border [border-color:var(--badge-outline)]",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

export { Badge, badgeVariants }
