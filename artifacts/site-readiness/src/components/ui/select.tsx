"use client"

import * as React from "react"
import * as SelectPrimitive from "@radix-ui/react-select"
import { Check, ChevronDown, ChevronUp } from "lucide-react"

import { cn } from "@/lib/utils"

const Select = SelectPrimitive.Root

const SelectGroup = SelectPrimitive.Group

const SelectValue = SelectPrimitive.Value

const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      // `min-h-*` rather than `h-*`, for the reason recorded in `button.tsx`:
      // `cn` merges, and a call site's `h-*` silently wins over a fixed height
      // while it cannot touch a minimum.
      "flex min-h-11 w-full items-center justify-between whitespace-nowrap rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm ring-offset-background data-[placeholder]:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1",
      className
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="h-4 w-4 opacity-50" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
))
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName

const SelectScrollUpButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    ref={ref}
    className={cn(
      // These do not render while a list fits. Raising the item height is what
      // makes them appear, so a change that stopped at the items would have
      // manufactured a fresh sub-44 control on the screen it set out to fix.
      "flex min-h-11 cursor-default items-center justify-center",
      className
    )}
    {...props}
  >
    <ChevronUp className="h-4 w-4" />
  </SelectPrimitive.ScrollUpButton>
))
SelectScrollUpButton.displayName = SelectPrimitive.ScrollUpButton.displayName

const SelectScrollDownButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    ref={ref}
    className={cn(
      // These do not render while a list fits. Raising the item height is what
      // makes them appear, so a change that stopped at the items would have
      // manufactured a fresh sub-44 control on the screen it set out to fix.
      "flex min-h-11 cursor-default items-center justify-center",
      className
    )}
    {...props}
  >
    <ChevronDown className="h-4 w-4" />
  </SelectPrimitive.ScrollDownButton>
))
SelectScrollDownButton.displayName =
  SelectPrimitive.ScrollDownButton.displayName

const SelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = "popper", ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      ref={ref}
      className={cn(
        // The max-height wraps the custom property in var(). Without that
        // wrapper Tailwind emits the bare property name as the value, which is
        // not a value at all, so the browser drops the declaration and the
        // popover has NO height cap. Measured in Chromium before this change:
        // the computed max-height read "none". The dropdown menu already had
        // the wrapper, and so does the trigger-height utility on the viewport
        // three lines below, so this was a slip rather than a convention. It
        // had to be fixed before the rows grew: an uncapped popover of 44px
        // rows runs off a 390x844 phone.
        //
        // Both leftovers this comment used to defer are now closed. The
        // identical unwrapped max-height in ui/context-menu.tsx, and the
        // transform-origin on this very line, which was unwrapped across nine
        // vendored files. Twenty-three occurrences in total, and the guard
        // against them coming back is the custom-property-syntax test beside
        // the other stylesheet tests in src/components: it scans the source AND
        // pins the Tailwind behaviour that makes the scan mean something. A re-vendor of this directory reintroduces all of them at
        // once, which is what that guard is for.
        //
        // Class names are described rather than quoted on purpose: Tailwind v4
        // scans this file as plain text, comments included, so a quoted class
        // becomes a real rule in the shipped stylesheet.
        // The max-WIDTH is the same defect as the max-height and was never
        // there at all. Nothing bounded this popover horizontally and the rows
        // do not truncate, so a long jobsite name grows it past the screen:
        // measured at 390x844, a 49-character project name produced a 413px
        // popover whose rows ended 33px off the right edge, unreachable because
        // the portal is fixed-position. The page-level overflow probe cannot
        // see that, and the one dropdown the gate drives holds short names.
        "relative z-50 max-h-[var(--radix-select-content-available-height)] max-w-[var(--radix-select-content-available-width)] min-w-[8rem] overflow-y-auto overflow-x-hidden rounded-md border bg-popover text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-(--radix-select-content-transform-origin)",
        position === "popper" &&
          "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
        className
      )}
      position={position}
      {...props}
    >
      <SelectScrollUpButton />
      <SelectPrimitive.Viewport
        className={cn(
          // 8px of pitch between adjacent rows. Height alone does not stop the
          // adjacent mis-tap: two 44px rows sharing an edge still put the seam
          // under the thumb. 4px is inside thumb-tremor range; 8px is the
          // smallest gap where a near miss lands on inert padding, where Radix
          // ignores it and the menu simply stays open.
          //
          // Targeted at an option that FOLLOWS an option, at any depth, rather
          // than at the viewport's direct children. `SelectGroup` renders a
          // wrapper between the viewport and its items, so a direct-child rule spaces the
          // groups and leaves the rows inside them touching, which is the
          // opposite of the point. It also spaced `SelectLabel` and
          // `SelectSeparator`, which are not targets. Every product select is
          // ungrouped today, so that version would have shipped green with the
          // shared primitive wrong for its own exported API.
          //
          // A first option after a label correctly gets no top margin, because
          // a label is not an option.
          "p-2 [&_[role=option]+[role=option]]:mt-2",
          position === "popper" &&
            "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)]"
        )}
      >
        {children}
      </SelectPrimitive.Viewport>
      <SelectScrollDownButton />
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
))
SelectContent.displayName = SelectPrimitive.Content.displayName

const SelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn("px-2 py-1.5 text-sm font-semibold", className)}
    {...props}
  />
))
SelectLabel.displayName = SelectPrimitive.Label.displayName

const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      // 32px before this, stacked with no gap. This is the row a PM taps to set
      // a finding's status, and it is the one control here whose mis-tap is not
      // self-announcing: a missed button does nothing and gets tapped again,
      // while the adjacent row selects silently and ships a wrong readiness
      // classification to the general contractor.
      "relative flex min-h-11 w-full cursor-default select-none items-center rounded-sm py-2.5 pl-2 pr-8 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
      className
    )}
    {...props}
  >
    <span className="absolute right-2 flex h-3.5 w-3.5 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="h-4 w-4" />
      </SelectPrimitive.ItemIndicator>
    </span>
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
  </SelectPrimitive.Item>
))
SelectItem.displayName = SelectPrimitive.Item.displayName

const SelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    className={cn("-mx-1 my-1 h-px bg-muted", className)}
    {...props}
  />
))
SelectSeparator.displayName = SelectPrimitive.Separator.displayName

export {
  Select,
  SelectGroup,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectLabel,
  SelectItem,
  SelectSeparator,
  SelectScrollUpButton,
  SelectScrollDownButton,
}
