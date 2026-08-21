// Captures the offline typeface snapshot the mobile gate measures against.
//
// This is the ONLY part of the arrangement that touches the network, and it is
// run by hand. The gate itself never reaches out; see `font-snapshot.mjs` for why
// the faces are not committed and why there is no expiry.
//
// USAGE:
//   PORT=5000 BASE_PATH=/ pnpm --filter @workspace/site-readiness run build
//   PLAYWRIGHT_PACKAGE_ROOT=<dir with playwright> \
//     MOBILE_GATE_FONT_ROOT=<somewhere outside this repo> \
//     node artifacts/site-readiness/scripts/capture-font-snapshot.mjs
//
// Then paste the digest it prints into `font-snapshot.trusted.json` and commit
// THAT. The snapshot directory itself stays off the repository.
//
// THE STYLESHEET IS FETCHED BY THE BROWSER, not by node, and that is the point.
// The font host negotiates behind a byte-identical url. Measured on the real
// endpoint, same request, three callers:
//
//   the browser, as a real stylesheet subresource   33 blocks, 18 woff2, 215.6 KB
//   node fetch carrying a copied browser UA         33 blocks, 18 woff2, 215.6 KB
//   node fetch with no UA override                   9 blocks,  9 TTF,   844.9 KB
//
// The last row is not a smaller set, it is a different font programme: no
// unicode-range subsetting and a different file format. Copying the UA header on
// to a node fetch gets today's answer right, but it copies ONE header out of the
// several the negotiation may read (Accept, client hints, language), so the
// honest capture is the browser making the request it will later make for real.
// The faces themselves are static bytes behind opaque urls with nothing to
// negotiate, so those go through the browser context's request API.
//
// The gate refuses a snapshot captured with a different User-Agent than it sends,
// so the browser is launched through the same helper the gate uses: passing
// `executablePath` changes the reported UA on an identical binary.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchOptions, resolvePlaywright } from "./resolve-playwright.mjs";

import {
  FACE_ORIGIN,
  SNAPSHOT_ENV,
  canonicalise,
  digestedContent,
  faceUrlsIn,
  familiesIn,
  localName,
  manifestDigest,
  readImportUrl,
  sha256,
} from "./font-snapshot.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "..", "dist", "public");
const TRUSTED = path.join(HERE, "font-snapshot.trusted.json");

/**
 * OFL 1.1 requires the licence to travel with the binaries, so it is captured
 * too. Pinned to a COMMIT rather than to `main`: a mutable ref means a snapshot
 * captured today cannot be reproduced tomorrow, and neither of these two files
 * has changed since 2022 and 2021 respectively, so tracking the branch buys
 * nothing.
 *
 * WHICH families are captured comes from the app's own request, not from these
 * keys. Iterating this map instead would mean a family added to `index.css` is
 * silently redistributed with no licence text: the capture would write exactly
 * the two it knows, the digest would still validate, and `loadSnapshot` only
 * requires the list to be non-empty. That is the same "several copies of the
 * family list" defect `familiesIn` was added to remove.
 */
const LICENCES = {
  Chivo:
    "https://raw.githubusercontent.com/google/fonts/a72c00288cd95c1461f78f64203bb37235f7c405/ofl/chivo/OFL.txt",
  "IBM Plex Mono":
    "https://raw.githubusercontent.com/google/fonts/465b90c97b4de569e0b546bb2536900194cf7187/ofl/ibmplexmono/OFL.txt",
};

function die(message) {
  console.error(`capture-font-snapshot: ${message}`);
  process.exit(1);
}

const root = process.env[SNAPSHOT_ENV];
if (!root) die(`set ${SNAPSHOT_ENV} to a directory OUTSIDE this repository.`);

/**
 * Refuse to write the snapshot anywhere inside the repository.
 *
 * `startsWith(repoRoot + sep)` was the first version, and it is a strict
 * descendant test, so the repository ROOT ITSELF passed: the script would have
 * written 18 woff2 files and two licence texts next to `package.json`, none of
 * them gitignored, which is the exact outcome the guard exists to prevent. It
 * also missed a symlink pointing back inside, because `path.resolve` does not
 * follow links. Both are closed by comparing realpaths with `path.relative` and
 * treating the empty result as inside.
 */
{
  const realpathOfNearestExisting = (p) => {
    let cur = path.resolve(p);
    for (;;) {
      if (fs.existsSync(cur)) return fs.realpathSync(cur);
      const up = path.dirname(cur);
      if (up === cur) return cur;
      cur = up;
    }
  };
  const repoRoot = fs.realpathSync(path.resolve(HERE, "..", "..", ".."));
  const rel = path.relative(repoRoot, realpathOfNearestExisting(root));
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    die(
      `${SNAPSHOT_ENV} resolves inside the repository (${root}). The snapshot is\n` +
        `  third-party binary plus its licence text and must not be committed. Pick a\n` +
        `  path outside.`,
    );
  }
}

// Read the request out of the BUILT stylesheet, not out of `src/index.css`, so
// the snapshot is captured for exactly what a browser will ask for.
function builtStylesheet() {
  const assets = path.join(DIST, "assets");
  if (!fs.existsSync(assets)) {
    die(
      `${DIST} has no assets directory. Build first:\n` +
        `  PORT=5000 BASE_PATH=/ pnpm --filter @workspace/site-readiness run build`,
    );
  }
  const css = fs.readdirSync(assets).filter((f) => f.endsWith(".css"));
  if (css.length !== 1)
    die(`expected exactly one built stylesheet, found ${css.length}`);
  return fs.readFileSync(path.join(assets, css[0]), "utf8");
}

const importUrl = readImportUrl(builtStylesheet());
if (!importUrl)
  die(
    "the built stylesheet contains no Google Fonts import. Nothing to capture.",
  );
console.log("app asks for:", importUrl);

const playwright = resolvePlaywright();
if (!playwright) {
  die(
    `no playwright resolved. Point PLAYWRIGHT_PACKAGE_ROOT at a directory whose\n` +
      `  package.json can resolve one. The browser has to make the request, and its\n` +
      `  User-Agent is the one mistake this snapshot cannot detect later.`,
  );
}
const launch = launchOptions(playwright);
if (!launch) {
  die(
    `playwright resolved but its chromium is not downloaded. Run:\n` +
      `    cd <that directory> && npx playwright install chromium`,
  );
}

const browser = await playwright.chromium.launch(launch);
const ctx = await browser.newContext();
const page = await ctx.newPage();
const userAgent = await page.evaluate(() => navigator.userAgent);
const chromiumVersion = browser.version();
console.log("captured with:", userAgent);

async function bail(message) {
  await browser.close();
  die(message);
}

// The stylesheet, as a real stylesheet subresource of a real document, so the
// request carries whatever the renderer sends rather than a hand-assembled
// header set.
const stylesheetBodies = [];
page.on("response", async (r) => {
  if (r.url() !== importUrl) return;
  try {
    stylesheetBodies.push({ status: r.status(), body: await r.text() });
  } catch {
    // A body that cannot be read shows up as the emptiness check below.
  }
});
await page.setContent(
  `<!doctype html><link rel="stylesheet" href="${importUrl}">`,
  {
    waitUntil: "load",
  },
);
await page.waitForTimeout(1500);

if (stylesheetBodies.length === 0) {
  await bail(
    `the browser made no response for ${importUrl}. Nothing to capture.`,
  );
}
const ok = stylesheetBodies.find((r) => r.status === 200);
if (!ok) {
  await bail(
    `the stylesheet request answered ${stylesheetBodies.map((r) => r.status).join(", ")}`,
  );
}
const stylesheet = ok.body;

// DISTINCT urls, through the shared parser so the capture and the gate cannot
// disagree about what the snapshot contains. One file is declared in several
// `unicode-range` blocks: measured, 33 blocks resolve to 18 files, and recording
// one entry per block would list 15 duplicates and download each twice.
const blocks = faceUrlsIn(stylesheet);
const faceUrls = [...new Set(blocks)];
if (faceUrls.length === 0)
  await bail("the stylesheet response declares no faces");

// Every face url comes out of a third-party response body and later decides what
// the gate serves into the page under test, so the origin is required rather than
// assumed. Origin equality, not a prefix: `https://fonts.gstatic.com.evil/x`
// passes a `startsWith`.
for (const u of faceUrls) {
  let origin = null;
  try {
    origin = new URL(u).origin;
  } catch {
    await bail(`the stylesheet declares a face that is not a url: ${u}`);
  }
  if (origin !== FACE_ORIGIN) {
    await bail(
      `the stylesheet declares a face from an unexpected origin: ${u}`,
    );
  }
}
console.log(
  `stylesheet declares ${blocks.length} @font-face blocks resolving to ${faceUrls.length} distinct files`,
);

fs.mkdirSync(root, { recursive: true });

const previous = (() => {
  const p = path.join(root, "manifest.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
})();

/** Through the browser context, so the request carries its headers. */
async function get(url) {
  const res = await ctx.request.get(url, { timeout: 30_000, maxRedirects: 0 });
  if (!res.ok()) await bail(`GET ${url} answered ${res.status()}`);
  return Buffer.from(await res.body());
}

const faces = [];
let bytesTotal = 0;
for (const url of faceUrls) {
  const bytes = await get(url);
  const file = localName(url);
  fs.writeFileSync(path.join(root, file), bytes);
  bytesTotal += bytes.length;
  faces.push({ url, file, sha256: sha256(bytes), bytes: bytes.length });
}
console.log(
  `captured ${faces.length} faces, ${(bytesTotal / 1024).toFixed(1)} KB`,
);

const licences = [];
for (const family of familiesIn(importUrl)) {
  const url = LICENCES[family];
  if (!url) {
    await bail(
      `the app asks for ${family} and no licence url is recorded for it. OFL 1.1\n` +
        `  requires the licence to travel with the binaries, so add it to LICENCES.`,
    );
  }
  const text = await get(url);
  const file = `OFL-${family.replace(/\s+/g, "-")}.txt`;
  fs.writeFileSync(path.join(root, file), text);
  licences.push({ family, file, source: url, sha256: sha256(text) });
}
console.log(`captured ${licences.length} licence texts`);

await browser.close();

const stylesheetFile = "stylesheet.css";
fs.writeFileSync(path.join(root, stylesheetFile), stylesheet);

const manifest = {
  importUrl,
  stylesheet: {
    file: stylesheetFile,
    sha256: sha256(Buffer.from(stylesheet, "utf8")),
  },
  faces,
  licences,
  capturedWith: { userAgent, chromiumVersion },
  // Information for a human, and deliberately OUTSIDE the digest. See
  // `digestedContent`: hashing a wall-clock timestamp would make the committed
  // digest pin a capture instant rather than a set of bytes, so a re-capture of
  // identical fonts would churn a committed file and a fresh checkout would be
  // told its own snapshot is wrong.
  capturedAt: new Date().toISOString(),
};
fs.writeFileSync(
  path.join(root, "manifest.json"),
  JSON.stringify(manifest, null, 2) + "\n",
);

const digest = manifestDigest(manifest);

// The diff that replaces an expiry. Run this whenever you want the truth about
// whether upstream moved, rather than guessing on a calendar.
if (previous) {
  const was = new Map(previous.faces?.map((f) => [f.url, f.sha256]) ?? []);
  const now = new Map(faces.map((f) => [f.url, f.sha256]));
  const changed = [...now].filter(([u, h]) => was.has(u) && was.get(u) !== h);
  const added = [...now.keys()].filter((u) => !was.has(u));
  const removed = [...was.keys()].filter((u) => !now.has(u));
  console.log(
    `\nagainst the previous snapshot (captured ${previous.capturedAt ?? "unknown"}):\n` +
      `  faces changed upstream: ${changed.length}\n` +
      `  faces added:            ${added.length}\n` +
      `  faces removed:          ${removed.length}\n` +
      `  stylesheet changed:     ${previous.stylesheet?.sha256 !== manifest.stylesheet.sha256}`,
  );
}

const trustedNow = fs.existsSync(TRUSTED)
  ? JSON.parse(fs.readFileSync(TRUSTED, "utf8")).manifestSha256
  : null;

console.log(`\nsnapshot written to ${root}`);
console.log(`manifest digest: ${digest}`);
if (trustedNow === digest) {
  // Reachable, now that the digest covers content rather than a timestamp: a
  // re-capture of the same upstream bytes lands here and asks for no commit.
  console.log(
    "font-snapshot.trusted.json already names this digest. Nothing to commit.",
  );
} else {
  console.log(
    `\nfont-snapshot.trusted.json names ${trustedNow ?? "(nothing yet)"}.\n` +
      `Update it and commit THAT file, not the snapshot:\n\n` +
      `  ${JSON.stringify({ manifestSha256: digest }, null, 2)}\n`,
  );
}

// Printed so a reader can tell the digest is over the canonical CONTENT rather
// than over the file as written.
console.log(
  `(digest is over ${canonicalise(digestedContent(manifest)).length} canonical bytes)`,
);
