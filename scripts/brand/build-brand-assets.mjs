// Builds every derived brand asset from the one file Texas Metal supplied.
//
// Run it from the repo root:
//   node scripts/brand/build-brand-assets.mjs
//
// It is committed with its outputs so the derivation is reproducible rather
// than folklore. Read scripts/brand/README.md first: the source is a 2010
// raster with its background baked in, and every decision below exists because
// of that. Nothing here runs in CI or at build time; the outputs are committed.
//
// WHY A FLOOD FILL AND NOT A BRIGHTNESS THRESHOLD, which is the obvious way and
// is wrong. The mark is a chrome bevel, so it carries near-white specular
// highlights INSIDE the strokes of the letters. Keying on brightness removes
// those too and punches holes straight through the glyphs. What separates
// background from highlight is not brightness, it is whether a pixel connects
// to the edge of the image. Measured on the supplied file: 55,125 pixels are
// bright enough for a threshold to drop and are enclosed by darker strokes.
//
// The alpha boundary is a ramp, not a binary test. A hard cut leaves a stair
// stepped edge that is visible the moment the mark is scaled.

import crypto from "crypto";
import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

// Resolved from the api-server, which already depends on sharp for photo
// normalisation. Deliberately NOT added to this package: `pnpm add` rewrites
// pnpm-workspace.yaml wholesale, stripping the comment block that documents
// minimumReleaseAge and pinning every catalog range. A one-off generator is not
// worth that. See the pnpm rule in CLAUDE.md.
const require = createRequire(
  path.join(REPO, "artifacts/api-server/package.json"),
);
let sharp;
try {
  sharp = require("sharp");
} catch {
  console.error(
    "sharp not found. Run `pnpm install` first; it is a dependency of\n" +
      "@workspace/api-server and this script borrows it rather than adding its own.",
  );
  process.exit(2);
}
const { writeFileSync } = require("fs");
const SOURCE = path.join(HERE, "source/tme-logo-final.jpg");

const WEB_PUBLIC = path.join(REPO, "artifacts/site-readiness/public");
const WEB_ASSETS = path.join(REPO, "artifacts/site-readiness/src/assets");
const API_ASSET_MODULE = path.join(
  REPO,
  "artifacts/api-server/src/lib/brand-mark.ts",
);

// The plate behind the glyph on baked assets: favicon, home-screen icons and
// the link preview. It matches `--primary` in the shipped theme, so a tab icon
// and the in-app header read as the same object.
//
// Baked, not themed, because a .ico or an og:image has no CSS. The in-app mark
// does NOT hardcode this; it is a mask painted in currentColor, so it follows
// the theme wherever it is used.
const PLATE = { r: 23, g: 23, b: 23 };

/** Alpha from connectivity to the border, not from brightness. See the header. */
async function knockOutBackground(file) {
  const REACH = 200; // a pixel this bright can be flooded through
  const FULL_OUT = 250; // reachable and this bright -> fully transparent
  const FULL_IN = 205; // this dark -> fully opaque

  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width: W, height: H, channels: C } = info;

  const lum = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) {
    lum[i] =
      (0.2126 * data[i * C] +
        0.7152 * data[i * C + 1] +
        0.0722 * data[i * C + 2]) |
      0;
  }

  const reachable = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let head = 0;
  let tail = 0;
  const push = (i) => {
    if (!reachable[i] && lum[i] >= REACH) {
      reachable[i] = 1;
      queue[tail++] = i;
    }
  };
  for (let x = 0; x < W; x++) {
    push(x);
    push((H - 1) * W + x);
  }
  for (let y = 0; y < H; y++) {
    push(y * W);
    push(y * W + W - 1);
  }
  while (head < tail) {
    const i = queue[head++];
    const x = i % W;
    const y = (i / W) | 0;
    if (x > 0) push(i - 1);
    if (x < W - 1) push(i + 1);
    if (y > 0) push(i - W);
    if (y < H - 1) push(i + W);
  }

  let enclosedHighlights = 0;
  for (let i = 0; i < W * H; i++) {
    if (!reachable[i]) {
      if (lum[i] >= FULL_OUT) enclosedHighlights++;
      continue;
    }
    const l = lum[i];
    data[i * C + 3] =
      l >= FULL_OUT
        ? 0
        : l <= FULL_IN
          ? 255
          : Math.round((255 * (FULL_OUT - l)) / (FULL_OUT - FULL_IN));
  }

  const png = await sharp(data, { raw: { width: W, height: H, channels: C } })
    .png()
    .toBuffer();
  return {
    buffer: await sharp(png).trim({ threshold: 1 }).png().toBuffer(),
    enclosedHighlights,
  };
}

const { buffer: mark, enclosedHighlights } = await knockOutBackground(SOURCE);
const markMeta = await sharp(mark).metadata();

// THE APP AND THE PDF GET DIFFERENT MARKS, and this is the decision the whole
// file turns on.
//
// The supplied mark is a chrome bevel: three or more tonal bands plus a drop
// shadow. A bevel needs roughly 96px before the light-to-dark transition is
// more than a couple of pixels. The app draws this thing at 16px in the tab,
// 20px in the header, 16px in the footer and 24px on the sign-in screen. At
// those sizes it is grey mush on any background, measured, not feared.
//
// So the PDF keeps the mark exactly as Texas Metal supplied it. That document
// goes to a general contractor, it renders at print resolution from a 1447px
// source where the bevel is genuinely fine, and their trademark on their own
// deliverable is not ours to redraw.
//
// App chrome gets a REDUCED glyph: the mark's silhouette, one colour. Reducing
// a corporate mark for icon sizes is ordinary brand-system practice rather than
// an alteration of the trademark, and it is the only version that resolves at
// 16px. It ships as a MASK, so it paints in `currentColor` and inherits the
// theme with no second asset and no colour pinned anywhere.
async function reducedGlyph(source, height) {
  const { data, info } = await sharp(source)
    .resize({ height, fit: "inside" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width: W, height: H, channels: C } = info;
  const out = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const a = data[i * C + 3];
    const l =
      0.2126 * data[i * C] +
      0.7152 * data[i * C + 1] +
      0.0722 * data[i * C + 2];
    // Ink where the source is opaque and not a highlight. A mask only carries
    // alpha, so the colour written here is irrelevant; the element behind it is
    // what shows through.
    const ink = a > 128 && l < 200 ? 255 : 0;
    out[i * 4] = 255;
    out[i * 4 + 1] = 255;
    out[i * 4 + 2] = 255;
    out[i * 4 + 3] = ink;
  }
  return sharp(out, { raw: { width: W, height: H, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

const glyph = await reducedGlyph(mark, 256);
const glyphModule = `// GENERATED by scripts/brand/build-brand-assets.mjs. Do not hand-edit.
//
// Texas Metal's mark reduced to a single-colour silhouette, for app chrome only.
// The PDF uses the full chrome mark; see scripts/brand/README.md for why they
// differ.
//
// A data URI rather than a file, and a MASK rather than an <img>. The mask makes
// it paint in currentColor, so it needs no theme variant. Inlining removes the
// loading, error, images-disabled and layout-shift states entirely, which
// matters on a jobsite LTE connection where this is the first paint.
export const TME_GLYPH_MASK =
  "data:image/png;base64,${glyph.toString("base64")}";
`;
writeFileSync(path.join(WEB_ASSETS, "tme-glyph.ts"), glyphModule);

// Browser tab and phone home screen: the reduced glyph, knocked white out of
// the plate. A chrome mark at 16px is a grey smear indistinguishable from any
// other tab; a solid plate with a silhouette is recognisable.
async function glyphOnPlate(size, inset = 0.18) {
  const inner = Math.round(size * (1 - inset * 2));
  const g = await reducedGlyph(mark, inner);
  const gm = await sharp(g).metadata();
  return sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { ...PLATE, alpha: 1 },
    },
  })
    .composite([
      {
        input: g,
        top: Math.round((size - gm.height) / 2),
        left: Math.round((size - gm.width) / 2),
      },
    ])
    .png({ compressionLevel: 9 });
}

await (await glyphOnPlate(180)).toFile(path.join(WEB_PUBLIC, "favicon.png"));
await (await glyphOnPlate(192)).toFile(path.join(WEB_PUBLIC, "icon-192.png"));
await (await glyphOnPlate(512)).toFile(path.join(WEB_PUBLIC, "icon-512.png"));

// Link preview. Deliberately carries NO report content: a jobsite photo, a
// project name or a finding in an unfurled link is a client confidentiality
// leak, and this file replaces one that leaked the scaffolder instead.
const OG_W = 1200;
const OG_H = 630;
const ogMark = await reducedGlyph(mark, 200);
const ogMarkMeta = await sharp(ogMark).metadata();
const ogText = Buffer.from(
  `<svg width="${OG_W}" height="${OG_H}" xmlns="http://www.w3.org/2000/svg">
     <text x="600" y="450" text-anchor="middle" font-family="Helvetica, Arial, sans-serif"
           font-size="54" font-weight="bold" letter-spacing="8" fill="#fafafa">SITE READINESS REPORT</text>
     <text x="600" y="510" text-anchor="middle" font-family="Helvetica, Arial, sans-serif"
           font-size="26" letter-spacing="6" fill="#a0a0a8">TEXAS METAL EQUIPMENT CO.</text>
   </svg>`,
);
await sharp({
  create: {
    width: OG_W,
    height: OG_H,
    channels: 4,
    background: { ...PLATE, alpha: 1 },
  },
})
  .composite([
    {
      input: ogMark,
      top: 150,
      left: Math.round((OG_W - ogMarkMeta.width) / 2),
    },
    { input: ogText, top: 0, left: 0 },
  ])
  .jpeg({ quality: 88 })
  .toFile(path.join(WEB_PUBLIC, "opengraph.jpg"));

// The PDF copy is EMBEDDED IN SOURCE as base64 rather than read from disk at
// runtime, and that is load bearing. `build.mjs` bundles the API to a single
// ESM file at dist/index.mjs, so any path relative to this module is rebased by
// the bundler and resolves to a directory that does not exist in the image.
// `generatePdf` omits an image it cannot embed and only logs, so that mistake
// ships a PDF with no logo and a green test suite. A base64 constant has no
// path to get wrong.
//
// It also lands the asset inside PDF_LAYOUT_VERSION's dependency graph, so
// changing the logo invalidates stored PDFs the same way changing the drawing
// code does. That is the correct behaviour and it is free.
// 384px against a 90pt slot is 307 DPI, the print standard, and the cost curve
// is still flat there: measured at 11ms per render with no event-loop lag. It
// climbs steeply with size, because an alpha channel forces pdfkit to inflate
// the PNG and run two deflateSync calls on the result, on the same process that
// serves requests. The full 1447px source costs 222ms and blocks the loop for
// 134ms of it, so this is a real ceiling rather than a rounded number.
const pdfMark = await sharp(mark)
  .resize({ height: 384, fit: "inside" })
  .png({ compressionLevel: 9 })
  .toBuffer();
const pdfMeta = await sharp(pdfMark).metadata();

const module_ = `// GENERATED by scripts/brand/build-brand-assets.mjs. Do not hand-edit.
//
// Texas Metal's mark, base64 rather than a file path on purpose: the API is
// bundled to a single ESM file, so a runtime path relative to this module does
// not survive the build, and a failed image embed is silent in generatePdf.
// See scripts/brand/README.md for where the pixels came from.
export const TME_MARK_PNG_BASE64 =
  "${pdfMark.toString("base64")}";

/** Decoded once per process, not once per rendered page. */
export const TME_MARK_PNG = Buffer.from(TME_MARK_PNG_BASE64, "base64");

/** Intrinsic size, so the renderer can reserve a box without decoding first. */
export const TME_MARK_ASPECT = ${(pdfMeta.width / pdfMeta.height).toFixed(6)};
`;
writeFileSync(API_ASSET_MODULE, module_);

// A manifest of what went in and what came out, so the committed outputs can be
// checked without re-running sharp in CI. Without it the generator is
// documentation: someone can drop a new logo into source/, forget to run this,
// and every derived asset stays stale with the whole suite green. That is the
// same failure mode the codegen and layout-digest gates already exist for.
const OUTPUTS = [
  "artifacts/site-readiness/src/assets/tme-glyph.ts",
  "artifacts/site-readiness/public/favicon.png",
  "artifacts/site-readiness/public/icon-192.png",
  "artifacts/site-readiness/public/icon-512.png",
  "artifacts/site-readiness/public/opengraph.jpg",
  "artifacts/api-server/src/lib/brand-mark.ts",
];
const sha = (file) =>
  crypto
    .createHash("sha256")
    .update(require("fs").readFileSync(file))
    .digest("hex");

writeFileSync(
  path.join(HERE, "manifest.json"),
  JSON.stringify(
    {
      note: "Generated by build-brand-assets.mjs. scripts/src/brand-assets-gate.test.ts checks it.",
      inputs: {
        "scripts/brand/source/tme-logo-final.jpg": sha(SOURCE),
        "scripts/brand/build-brand-assets.mjs": sha(
          path.join(HERE, "build-brand-assets.mjs"),
        ),
      },
      outputs: Object.fromEntries(
        OUTPUTS.map((rel) => [rel, sha(path.join(REPO, rel))]),
      ),
    },
    null,
    2,
  ) + "\n",
);

console.log(
  JSON.stringify(
    {
      source: `${(await sharp(SOURCE).metadata()).width}x${(await sharp(SOURCE).metadata()).height}`,
      knockedOut: `${markMeta.width}x${markMeta.height}`,
      enclosedHighlightsSaved: enclosedHighlights,
      appGlyph: "artifacts/site-readiness/src/assets/tme-glyph.ts",
      favicon: "artifacts/site-readiness/public/favicon.png",
      opengraph: "artifacts/site-readiness/public/opengraph.jpg",
      pdfMarkBytes: pdfMark.length,
      pdfModule: "artifacts/api-server/src/lib/brand-mark.ts",
    },
    null,
    2,
  ),
);
