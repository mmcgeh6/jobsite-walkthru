# Texas Metal's brand assets

Everything the app and the PDF draw is derived from one file, by one script, and
both the source and the outputs are committed.

```text
source/tme-logo-final.jpg     what Texas Metal supplied
build-brand-assets.mjs        the derivation
```

Regenerate with `node scripts/brand/build-brand-assets.mjs` from the repo root.
Nothing runs it in CI or at build time; the outputs are committed and reviewed
like any other file.

## Provenance, and why it is written down

The supplied file is a **1500x1500 JPEG on a white background, produced in
Photoshop CS4 in 2010**. It has no transparency and it is the monogram only,
with no wordmark. A second supplied file carried the full lockup with the
wordmark but measured 308x179, which is too low resolution to print.

So the mark this product draws is a **reconstruction**, not the client's
original: the background was removed algorithmically and the wordmark is set in
live type rather than taken from artwork. That is worth knowing before anyone
treats these files as Texas Metal's master assets. **If a vector arrives (SVG,
EPS, AI) or a PNG with a real alpha channel, replace `source/` and regenerate.**

## The two marks, and why they are not the same

| Where                                                                         | Which mark                  | Why                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The PDF a general contractor receives                                         | the full artwork, untouched | It renders at print resolution, where the chrome bevel it was drawn with actually reads. Their trademark on their own deliverable is not ours to redraw.                                                                                   |
| App chrome: header, footer, sign-in, favicon, home-screen icons, link preview | a reduced one-colour glyph  | A bevel needs roughly 96px before its tonal bands are more than a couple of pixels. The app draws this at 16 to 28px, where the original is grey mush on any background. Reducing a mark for icon sizes is ordinary brand-system practice. |

## Why the background removal is a flood fill and not a threshold

The obvious approach is to drop every pixel brighter than some cutoff. It is
wrong here, and not subtly: the chrome bevel puts near-white specular highlights
**inside** the strokes of the letters, so a brightness key punches holes straight
through the glyphs.

What separates background from highlight is not brightness, it is whether a
pixel connects to the edge of the image. So the script floods inward from the
border and only the pixels it reaches become transparent. Measured on the
supplied file: **55,125 pixels are bright enough for a threshold to have removed
them and are enclosed by darker strokes**. That number is the whole argument.

## Outputs, and the one that is not an image file

Most outputs are ordinary files under `artifacts/site-readiness/public/` and
`src/assets/`. Two are not:

- `artifacts/site-readiness/src/assets/tme-glyph.ts` is a **data URI**, applied
  as a CSS mask so the glyph paints in `currentColor`. Inlining it removes the
  loading, failure, images-disabled and layout-shift states, which matters when
  it is the first thing painted on a jobsite LTE connection.
- `artifacts/api-server/src/lib/brand-mark.ts` is **base64 in a TypeScript
  module**, and that is load bearing twice over. The API bundles to a single ESM
  file, so a path relative to the source does not survive the build, and
  `doc.image()` throws synchronously on a missing file, which would fail every
  PDF render rather than merely dropping a logo. Bytes in a module have no path
  to get wrong.

  It also lands the asset inside `PDF_LAYOUT_VERSION`'s dependency graph. That
  is deliberate: the day the logo is replaced, every stored PDF invalidates and
  rebuilds by itself. An image read from disk would be invisible to that digest,
  and every already-delivered report would keep the old mark for ever.

## Two things that will rot if nobody is watching

**The outputs are committed, so they can go stale.** `scripts/src/brand-assets-gate.test.ts`
hashes the source artwork, this generator, and every output, and fails if any of
them moves without the others. Change the artwork or the derivation, run the
generator, and commit the regenerated assets **together with `manifest.json`**.

**The link preview depends on fonts this repo does not own.** `opengraph.jpg`
draws its text with `Helvetica, Arial, sans-serif`, resolved from whatever the
machine running the generator has installed, so regenerating elsewhere can
change those bytes even when nothing else did. The gate above turns that from a
silent difference into a failing test. If you regenerate and only
`opengraph.jpg` moves, that is why, and the new bytes are the ones that ship.
