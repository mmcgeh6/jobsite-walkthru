"use client"

import * as React from "react"
import * as ProgressPrimitive from "@radix-ui/react-progress"

import { cn } from "@/lib/utils"

const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>
>(({ className, value, ...props }, ref) => (
  <ProgressPrimitive.Root
    ref={ref}
    // `value` is FORWARDED, not only consumed for the transform below. Upstream
    // shadcn destructures it out and never passes it on, so Radix falls back to
    // its indeterminate state: the bar moves correctly and the root renders
    // data-state="indeterminate" with no aria-valuenow at all. The bar is then
    // visually right and silent to a screen reader. Caught the first time this
    // component was used in the product, by a test asserting the value.
    //
    // This directory is a vendored fork and a re-vendor deletes every comment
    // in it, so if this ever regresses, the assertion in
    // home-upload-progress.test.tsx is what will say so.
    value={value}
    className={cn(
      "relative h-2 w-full overflow-hidden rounded-full bg-primary/20",
      className
    )}
    {...props}
  >
    <ProgressPrimitive.Indicator
      // `transition-transform`, not `transition-all`: the transform is the only
      // thing that animates here, and `all` also transitions flex, width and
      // background-color. `motion-reduce` matches every other animated element
      // in this product, and this one steps on every whole percent.
      className="h-full w-full flex-1 bg-primary transition-transform motion-reduce:transition-none"
      style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
    />
  </ProgressPrimitive.Root>
))
Progress.displayName = ProgressPrimitive.Root.displayName

export { Progress }
