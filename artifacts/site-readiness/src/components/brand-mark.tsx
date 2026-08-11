import { TME_GLYPH_MASK } from "@/assets/tme-glyph";
import { cn } from "@/lib/utils";

/**
 * Texas Metal's mark, as this app draws it.
 *
 * FOUR THINGS ABOUT THIS ARE LOAD BEARING and none of them are obvious.
 *
 * 1. IT IS A MASK, NOT AN IMAGE. The glyph paints in `currentColor`, so it
 *    inherits whatever the surrounding element is coloured and needs no second
 *    asset for a second surface. An `img` would need one file per background.
 *
 * 2. THE MASK IS AN INLINE DATA URI, so there is no network request. That
 *    deletes four states that would otherwise all need designing: first paint
 *    on a jobsite LTE connection, load failure, images disabled, and the layout
 *    shift when a logo pops in. This is the first thing painted on every screen
 *    of a tool used on a construction site, so none of those are hypothetical.
 *
 * 3. THIS IS THE REDUCED GLYPH, NOT THE MARK ON THE CLIENT'S REPORTS. The
 *    supplied artwork is a chrome bevel with three tonal bands and a drop
 *    shadow, and a bevel needs roughly 96px before those bands are more than a
 *    couple of pixels. Measured at the sizes below it is grey mush on any
 *    background. The PDF, which is the document a general contractor receives,
 *    still carries the full artwork untouched at print resolution. Reducing a
 *    mark for icon sizes is ordinary brand-system practice; redrawing the one
 *    on a client's deliverable would not be.
 *
 * 4. IN FORCED COLORS MODE IT DISAPPEARS, AND THAT IS THE CORRECT OUTCOME.
 *    Windows High Contrast overrides background-color, and a mask painted with
 *    a background has nothing left to show. Nothing is lost: the mark is
 *    decorative and every placement sits beside live text naming the company,
 *    so a user in that mode still reads Texas Metal Equipment. Do not "fix"
 *    this by forcing a colour through; that would paint a solid block.
 *
 * 5. IT IS ALWAYS DECORATIVE. Every placement sits beside live text naming the
 *    company, so an accessible name here would make a screen reader announce
 *    Texas Metal twice. If a placement ever drops that text, that call site
 *    gives the mark its own label rather than changing this default.
 */
export function BrandMark({
  size,
  className,
}: {
  /** Rendered size of the glyph in CSS pixels. */
  size: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      // The attribute is the hook for the no-mask fallback in index.css. Without
      // it, a browser that cannot carve the glyph paints the whole box in
      // currentColor: a solid black square in the header rather than a mark.
      data-brand-mark=""
      className={cn("block shrink-0 bg-current", className)}
      style={{
        width: size,
        height: size,
        WebkitMaskImage: `url("${TME_GLYPH_MASK}")`,
        maskImage: `url("${TME_GLYPH_MASK}")`,
        WebkitMaskRepeat: "no-repeat",
        maskRepeat: "no-repeat",
        WebkitMaskPosition: "center",
        maskPosition: "center",
        WebkitMaskSize: "contain",
        maskSize: "contain",
      }}
    />
  );
}

/**
 * The plate the mark sits on, and the reason it is a component rather than a
 * class list repeated four times.
 *
 * `print-color-adjust: exact` is the part that is easy to lose. Browsers drop
 * background colours when printing by default, and without this the plate
 * disappears and a light glyph lands on white paper as nothing at all. Someone
 * will print a report page.
 */
export function BrandPlate({
  glyphSize,
  className,
  padding = "p-2",
}: {
  glyphSize: number;
  className?: string;
  padding?: string;
}) {
  return (
    <div
      className={cn(
        "bg-primary text-primary-foreground flex items-center justify-center",
        padding,
        className,
      )}
      style={{
        printColorAdjust: "exact",
        WebkitPrintColorAdjust: "exact",
      }}
    >
      <BrandMark size={glyphSize} />
    </div>
  );
}
