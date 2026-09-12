// Manual mobile gate: drives the built frontend in real Chromium at 390x844
// with touch emulation and the API stubbed at the network layer.
//
// WHY THIS EXISTS: jsdom implements no layout, so the vitest suite can assert
// that a class is present but never that a control is 44px tall or that it fits
// on the screen. Card 86bb4p734 and card 86bb0vk3r both had acceptance criteria
// that only a real browser can answer, and both times this script was written
// ad hoc in a temp directory and then lost. Committing it is cheaper than
// rebuilding it a third time.
//
// NOT part of `pnpm test` and NOT run in CI, deliberately: playwright is not a
// dependency of this repo and adding it would put a browser download in every
// install for a check that runs a handful of times per card. It resolves a
// playwright that is already installed somewhere on the machine and skips with
// a clear message when there is none.
//
// USAGE:
//   PORT=5000 BASE_PATH=/ pnpm --filter @workspace/site-readiness run build
//   node artifacts/site-readiness/scripts/mobile-gate.mjs
//   TARGET_BASE=https://tme-site-visit-web.onrender.com node .../mobile-gate.mjs
//
// If playwright is not installed in this repo (it deliberately is not) point
// PLAYWRIGHT_PACKAGE_ROOT at the directory holding the package that has it:
//   PLAYWRIGHT_PACKAGE_ROOT=/path/to/somewhere node .../mobile-gate.mjs
//
// It ALSO needs an offline typeface snapshot, and exits 2 without one, because
// every pixel floor here reads painted glyphs and the app fetches its typeface
// from a third party. Capture one into a directory OUTSIDE this repository:
//   MOBILE_GATE_FONT_ROOT=/path/to/snapshot \
//     node artifacts/site-readiness/scripts/capture-font-snapshot.mjs
// then pass the same variable to this script. See font-snapshot.mjs for why the
// faces are not committed and what the committed digest does and does not prove.
//
// FONT_DEBUG=1 traces every stylesheet the route rewrote and every request it
// blocked, with the document that asked. Useful when a run reports the wrong
// typeface and you need to know which page.
//
// The TARGET_BASE form points the same assertions at the DEPLOYED bundle, which
// is how production was verified without needing the QA account's password.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import zlib from "node:zlib";
import path from "node:path";
import { createHandler, resolveFile } from "./serve-dist.mjs";
import {
  launchOptions,
  resolveChromium,
  resolvePlaywright,
} from "./resolve-playwright.mjs";
import {
  FONT_MOUNT,
  FontSnapshotError,
  SNAPSHOT_ENV,
  assertCapturedWith,
  familiesIn,
  loadSnapshot,
  localName,
  paintedFaceVerdict,
  readImportUrl,
  rewriteStylesheet,
} from "./font-snapshot.mjs";

const VIEWPORT = { width: 390, height: 844 };
const MIN_TOUCH_TARGET_PX = 44;
// The decided pitch between adjacent dropdown rows. Named, because the first
// version asserted a looser 6 while the rule shipped 8, so a regression to the
// value the design notes explicitly reject would have passed.
const MIN_ROW_GAP_PX = 8;
/**
 * How far under a floor a LAID-OUT box may measure before it counts as short.
 *
 * Not slack in the design rule. The rule is 44 CSS pixels and the control is
 * built to it; this is the difference between the rule and the measuring tape.
 * Chromium stores layout in LayoutUnits of 1/64 px (0.015625), so a row that is
 * 44 by construction reports a fraction under it whenever its container lands
 * off a whole pixel.
 *
 * Measured, and it cost two red runs to find: the duplicate-name row check
 * failed intermittently while printing `286x44`, because the detail rounded to
 * whole pixels and hid the very digits that failed. At full precision it reads
 * `285.90x43.98`, a shortfall of 0.02, or roughly one LayoutUnit.
 *
 * 0.1 rather than a rounder 0.5, which is what the first version used and what
 * review pushed back on. 0.1 is about six LayoutUnits of headroom, five times
 * the largest shortfall observed, and still fails anything a tenth of a pixel
 * short. Half a pixel would have let a control built at 43.5 through, and a
 * floor that tolerates that is not enforcing 44.
 */
const SUBPIXEL_TOLERANCE_PX = 0.1;

// WCAG relative luminance and contrast ratio. Declared up here rather than next
// to their first use, because they are `const` arrows and the dropzone section
// on the home page samples pixels ~800 lines before the interaction-feedback
// section does. A const is not hoisted, so the earlier call site would hit the
// temporal dead zone and the gate would die with a ReferenceError partway
// through a run that had already printed passes.
const relLum = ([r, g, b]) => {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => {
  const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// Hoisted for the same temporal-dead-zone reason as the helpers above, and for
// a second one: this floor is no longer only the interaction-feedback
// section's. THREE sections assert it now, the earliest of them long before
// that one: the not found screen and the report error screen both measure their
// way back against it, after a review found one of those controls at 4.00 while
// pressed. A duplicate literal in any of them would let one copy drift, which
// is the whole failure those two screens were hoisted to end.
const LABEL_FLOOR = 4.5;

/**
 * Contrast of the "Return to Dashboard" label against its own fill, WHILE THE
 * CONTROL IS PRESSED, on whichever page is handed in.
 *
 * ONE FUNCTION, TWO SCREENS, and that is the point of the card it comes from
 * (86bbetba6). The not-found screen and the report error screen render the same
 * box, and they had already drifted once on exactly this measurement: both used
 * an outline button, which paints no surface, so the label inherited the box's
 * red and the press overlay (`currentColor` at `--elevate-2`) closed the gap to
 * 4.00 against a 4.50 floor. PR #77 fixed one of them. A second copy of this
 * measurement would have let them drift again in the other direction.
 *
 * Forced through CDP rather than held with the mouse, matching the
 * interaction-feedback section: `:hover` and `:active` TOGETHER are what a real
 * press is, and forcing `:active` alone measures a state no pointer user is
 * ever in.
 *
 * THE LABEL IS FOUND BY SCANNING, not by sampling the centre, and the
 * difference is not pedantry. A single sample at 0.5 measured 4.00 on a control
 * whose real contrast is above 11, because on a label this long the exact
 * centre falls on a subpixel-antialiased glyph EDGE: rgb(80,62,56) against a
 * rgb(56,56,56) fill. An earlier version failed a correctly built page for that
 * reason. The band is scanned and the pixel FURTHEST in luminance from the fill
 * wins, which is the label's own colour by construction; an edge pixel can only
 * understate it, so the measurement errs in the safe direction. It can fail a
 * good control, never pass a bad one.
 *
 * Returns null when there is no link to measure, so the caller reports "no link
 * to measure" rather than a number it did not take.
 *
 * THE SELECTOR IS A PARAMETER, and it stays defaulted to the screen this was
 * written for. The recovery screen a thrown render paints carries two controls
 * of its own, on a tinted ground, and the press overlay that closed the gap to
 * 4.00 on an outline control is the same overlay there. Measuring them with a
 * second copy of this scan is how the two error screens drifted apart in the
 * first place.
 */
async function measurePressedWayBack(
  target,
  selector = '[data-error-panel="back"]',
) {
  const cdp = await target.context().newCDPSession(target);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector,
  });
  if (!nodeId) {
    await cdp.detach();
    return null;
  }
  // THE FORCED STATE AND THE SESSION ARE RELEASED IN A FINALLY. A throw part
  // way through the scan would otherwise leave this control stuck in hover and
  // active for the rest of the run, and leak the session; every later
  // measurement on that page would then be reading a pressed button, which is
  // the kind of failure that reads as a product bug rather than an instrument
  // one. Raised by a review bot.
  try {
    await cdp.send("CSS.forcePseudoState", {
      nodeId,
      forcedPseudoClasses: ["hover", "active"],
    });
    // The scan below samples GLYPHS, so the face that painted them is recorded
    // like every other glyph measurement in this file. Without it the "every
    // glyph sampled" claim was false for this path.
    const backFonts = await cdp
      .send("CSS.getPlatformFontsForNode", { nodeId })
      .then((r) => r.fonts)
      .catch(() => null);
    recordPaintedFace("app", `${selector} pressed`, backFonts);
    // 6% across is inside the horizontal padding on every control this is
    // pointed at (~199px wide on the two error screens, ~306px on the recovery
    // panel), so it is the pressed surface rather than any glyph. Both labels
    // are centred, which is what keeps a wider control safe here rather than
    // luckier.
    const fill = await pixelAt(target, selector, 0.06, 0.5);
    const fillLum = relLum(fill);
    let label = fill;
    let best = 0;
    for (let i = 0; i <= 24; i++) {
      // 0.12 to 0.88 keeps the scan clear of the padding at both ends.
      const xFrac = 0.12 + (0.76 * i) / 24;
      const sample = await pixelAt(target, selector, xFrac, 0.5);
      const distance = Math.abs(relLum(sample) - fillLum);
      if (distance > best) {
        best = distance;
        label = sample;
      }
    }
    return ratio(fill, label);
  } finally {
    await cdp
      .send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] })
      .catch(() => {});
    await cdp.detach().catch(() => {});
  }
}

const DIST = path.resolve(import.meta.dirname, "..", "dist", "public");
const OUT = process.env.OUT_DIR ?? path.join(os.tmpdir(), "tme-mobile-gate");

/**
 * What a skip exits with, and why it is no longer `0`.
 *
 * CLAUDE.md has called this out as a defect rather than a convention for
 * several cards: exiting `0` makes "nothing was checked" indistinguishable from
 * "everything passed", and says new gates should exit `2` the way the Dropbox
 * one does. It was left alone because nothing had been measured to go wrong.
 *
 * Something has now. While closing card 86bbezkmf this gate was run ten times
 * in a row with `PLAYWRIGHT_PACKAGE_ROOT` pointing at a playwright whose
 * matching chromium build had never been downloaded. All ten skipped, all ten
 * exited `0`, and all ten were read as ten clean passes, on the very card whose
 * acceptance criterion is the sentence "ten consecutive gate runs pass". A gate
 * that can fake its own acceptance criterion is worth two lines to fix.
 *
 * `2` rather than `1` so a skip stays distinguishable from a real failure,
 * matching dropbox-sync-sql-gate.mjs.
 */
const EXIT_NOTHING_CHECKED = 2;

const playwright = resolvePlaywright();
const executablePath = playwright ? resolveChromium(playwright) : null;
if (!playwright || !executablePath) {
  console.log(
    "SKIPPED (nothing was checked): no playwright/chromium found.\n" +
      "  This is a manual gate, not a CI check. Install playwright anywhere on\n" +
      "  this machine and point PLAYWRIGHT_PACKAGE_ROOT at the directory that\n" +
      "  holds its package.json, then re-run.\n" +
      // Named separately because it is the half that actually bit: the module
      // resolving and the browser being present are two different failures and
      // the old message only described the first.
      (playwright
        ? `  playwright resolved, but its chromium is not downloaded. Run:\n` +
          `    cd <that directory> && npx playwright install chromium`
        : "  playwright itself could not be resolved from that directory."),
  );
  process.exit(EXIT_NOTHING_CHECKED);
}
if (!fs.existsSync(DIST) && !process.env.TARGET_BASE) {
  console.log(
    `SKIPPED (nothing was checked): ${DIST} does not exist.\n` +
      "  Build first: PORT=5000 BASE_PATH=/ pnpm --filter @workspace/site-readiness run build",
  );
  process.exit(EXIT_NOTHING_CHECKED);
}

// ---------------------------------------------------------------------------
// The offline typeface snapshot. Validated BEFORE the browser launches, because
// none of this needs one, and a snapshot problem should be readable without
// waiting for a browser to come up.
//
// The two failure kinds get DIFFERENT exit codes on purpose. No snapshot at all
// is `2`, nothing was checked, the same as an absent playwright. A snapshot that
// is PRESENT and wrong is `1`, a failure: it is not a skip, and giving it the
// skip code would rebuild the confusion this gate's exit codes exist to prevent.
//
// The import URL is deliberately NOT compared here. Under TARGET_BASE there is
// no local build to read, so a preflight comparison would either read a stale
// local `dist` or be skipped in exactly the mode where the stylesheet is least
// under our control. The interceptor compares against the bytes it actually
// received instead, which is correct in both modes.
const TRUSTED_PATH = path.resolve(
  import.meta.dirname,
  "font-snapshot.trusted.json",
);
let fontSnapshot = null;
try {
  // Read, never guarded on existence. `loadSnapshot` treats an absent digest as
  // `invalid`, because this is a tracked file: on a working checkout it is never
  // missing, and an earlier version that passed `null` when it could not find it
  // disarmed the only external check while every other validation still passed.
  let trusted = null;
  try {
    trusted = JSON.parse(fs.readFileSync(TRUSTED_PATH, "utf8"));
  } catch {
    trusted = null;
  }
  fontSnapshot = loadSnapshot({ root: process.env[SNAPSHOT_ENV], trusted });
  console.log(
    `font snapshot: ${fontSnapshot.manifest.faces.length} faces from ${process.env[SNAPSHOT_ENV]}`,
  );
} catch (e) {
  if (!(e instanceof FontSnapshotError)) throw e;
  if (e.kind === "missing") {
    console.log(
      `SKIPPED (nothing was checked): ${e.message}\n` +
        "  Every pixel floor in this gate reads PAINTED glyphs, and the app fetches its\n" +
        "  typeface from a third party, so without a local snapshot the numbers are only\n" +
        "  as reliable as somebody else's font server. Measured: with the face absent,\n" +
        "  two readability floors are crossed by the fallback alone.\n" +
        "  Capture one, outside this repository, then re-run:\n" +
        `    ${SNAPSHOT_ENV}=<dir> PLAYWRIGHT_PACKAGE_ROOT=<dir> \\\n` +
        "      node artifacts/site-readiness/scripts/capture-font-snapshot.mjs",
    );
    process.exit(EXIT_NOTHING_CHECKED);
  }
  console.error(
    `FAILED: the font snapshot is present and wrong.\n  ${e.message}`,
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Which typeface actually painted the glyphs that were sampled.
//
// WHY THIS IS NOT OPTIONAL, and why it is the load-bearing half of the whole
// snapshot arrangement. Measured with the typeface absent: `outline`, `ghost`
// and `default` all still clear the 4.5 readability floor (4.974, 4.974, 6.752).
// Only `destructive` and `secondary` fail. So a COMPLETE font failure is
// detected by 2 of the 5 variants today, and any theme change that lifts those
// two makes it invisible to every pixel assertion in this file. The pixel floors
// cannot be the detector; this can.
//
// WHY NOT `document.fonts.check`, which is the obvious in-page answer: it was
// probed and it returns TRUE with the typeface entirely absent. It is a false
// instrument, so anything built on it is hollow.
const paintedFaces = [];

/** Every platform font Chromium actually used to paint a node. */
async function platformFontsFor(target, selector) {
  const cdp = await target.context().newCDPSession(target);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) return null;
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

// `surface` separates the two populations, and the separation is the point. Most
// records come from the two synthetic harnesses; only four come from real app
// pages. A single global "at least one was recorded" floor is satisfied by the
// harness records alone, so all four app-page samples could stop being recorded
// and the check would still pass. That is the same `>= 1` shape this file rejects
// for the stylesheet counters.
function recordPaintedFace(surface, where, fonts) {
  const verdict = paintedFaceVerdict(fonts, familiesIn(fontSnapshot.importUrl));
  paintedFaces.push({ surface, where, ...verdict });
  return verdict;
}

fs.mkdirSync(OUT, { recursive: true });

// The handler and its MIME table live in ./serve-dist.mjs so that vitest can
// import them. It used to be inline here, which meant the only thing that could
// have caught its path traversal was a person running this gate by hand.
const server = http.createServer(createHandler(DIST));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base =
  process.env.TARGET_BASE ?? `http://127.0.0.1:${server.address().port}`;
console.log("target:", base);

/**
 * A 16x9 grey JPEG, so the strip's tiles decode and occupy their real box.
 *
 * Named for what it is. It was `ONE_PIXEL_JPEG`, which contradicted both this
 * line and its own SOF0 header, and the name is what every later reader sees.
 *
 * Base64 rather than a committed file: this repository is a deliverable and a
 * binary fixture would have to travel with it, and the geometry this gate
 * measures comes from the CSS box rather than from the picture. What matters is
 * that the decode SUCCEEDS, because a broken image collapses to its alt text
 * and the pitch would then be measured on something no project manager sees.
 */
const TINY_GREY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
    "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAJABABAREA/8QAHwAAAQUBAQEB" +
    "AQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1Fh" +
    "ByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZ" +
    "WmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG" +
    "x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+iiiiiiiiiiiiiii" +
    "iiiiiiiv/9k=",
  "base64",
);

const REPORTS = [
  {
    id: 12,
    project_id: 1,
    project_name: "Perry's - Cypress Wood",
    overall_status: "PARTIALLY READY",
    findings_count: 4,
    created_at: "2026-07-14T09:30:00Z",
    pdf_url: "/api/reports/12/pdf",
    created_by: 8,
    created_by_name: "Ryan Williamson",
  },
  {
    id: 13,
    // The longest realistic jobsite name, because truncation only fails on one.
    project_name: "Willow Creek Bldg 3 - North Elevation Phase Two",
    project_id: 2,
    overall_status: "NOT READY",
    findings_count: 11,
    created_at: "2026-07-16T14:05:00Z",
    pdf_url: "/api/reports/12/pdf",
    created_by: null,
    created_by_name: null,
  },
  {
    id: 14,
    project_id: 3,
    project_name: "136 30th Street",
    overall_status: "COMPLETE",
    findings_count: 0,
    created_at: "2026-07-19T08:00:00Z",
    pdf_url: "/api/reports/12/pdf",
    created_by: 3,
    created_by_name: "Dana Cruz",
  },
];

// The pushable delivery state, NAMED because two places need it: the fixture
// below starts here, and the folder-link failure section has to put it back.
// That section runs after the push, which leaves the row queued and the control
// natively disabled, and an invariant about where a control sits is worth
// nothing when measured on a control nobody can press.
const DROPBOX_SYNC_PUSHABLE = {
  state: "stuck",
  synced_at: "2026-07-14T11:00:00Z",
  has_stale_copy: true,
  next_attempt_at: null,
  can_push: true,
  push_unavailable_reason: null,
};

// The detail page's own fixture, mutable so a PATCH can be seen to land. The
// finding's id and display_order differ on purpose: a control that edits the
// wrong finding is invisible when both are 1.
let REPORT_DETAIL = {
  id: 12,
  // Required on Report since 0.24.0. Empty here, because the ordinary report
  // has left nothing behind; the section that measures the populated block
  // supplies its own and puts this back afterwards.
  abandoned_copies: [],
  project_id: 1,
  project_name: "Perry's - Cypress Wood",
  walkthrough_date: "July 14, 2026",
  summary: "The east bay slab is not cured and the north approach is blocked.",
  overall_status: "PARTIALLY READY",
  findings: [
    {
      id: 91,
      display_order: 1,
      timestamp: "00:42",
      title: "Slab edge undercut",
      location: "East bay",
      description: "The slab edge is undercut by roughly two inches.",
      status: "NOT READY",
      trade: "Concrete",
      screenshot_url: "/api/reports/12/screenshots/frame_1.jpg",
      // REQUIRED on Finding since 0.16.0 and absent here until the picker
      // shipped, so this page was measured with no frame control at all: the
      // component reads this block and renders nothing without it.
      frames: { available: true, count: 3 },
      // Required by the contract since PR #53. It was missing here, so this
      // page has been measured with no Added chip ever since: report-detail
      // renders one from this field and its own comment says the null branch
      // "only fires if the contract broke". Nothing could see that, because
      // nothing compares this fixture to the schema.
      added_on: "2026-07-14",
    },
    {
      // A finding a PM has already resolved, so the restore control is measured
      // in a real browser at all. Its armed label is the longest string on any
      // control in this feature and the one most likely to wrap through the
      // 44px floor, which jsdom cannot see.
      id: 93,
      display_order: 2,
      timestamp: "01:15",
      title: "Hood trim gap",
      location: "North bay",
      description: "The hood trim is short by an inch at the north end.",
      status: "NOT READY",
      trade: null,
      screenshot_url: "/api/reports/12/screenshots/frame_1042.jpg",
      added_on: "2026-07-14",
      frames: {
        available: false,
        count: 0,
        reason: "chosen",
        can_restore: true,
      },
    },
  ],
  action_items_for_gc: ["Cure the slab before Friday"],
  created_at: "2026-07-14T09:30:00Z",
  pdf_url: "/api/reports/12/pdf",
  created_by: 8,
  created_by_name: "Ryan Williamson",
  revision: 1,
  updated_at: "2026-07-14T09:30:00Z",
  updated_by: null,
  updated_by_name: null,
  // Absent until now, and dropbox-delivery.tsx returns null without it, so the
  // whole panel rendered NOTHING and a section written against the old fixture
  // would have measured an empty region and passed.
  //
  // This absence was legal, unlike the two contract violations above: the field
  // is optional and the component documents its absence as a valid old-server
  // state. It was simply the one legal shape that renders nothing.
  //
  // `stuck` is the ONLY state with can_push true, so it is the only one from
  // which the push control can be exercised at all. next_attempt_at is null
  // because the spec requires that on this state.
  dropbox_sync: DROPBOX_SYNC_PUSHABLE,
};

// The state the push flips REPORT_DETAIL into. synced_at is deliberately
// IDENTICAL to the pushable state above: rename-project derives `delivered`
// from it, so keeping it stable means the rename consequences block renders the
// same paragraph on both sides of the transition and rename can be measured
// without the section order mattering.
const DROPBOX_SYNC_QUEUED = {
  state: "pending",
  synced_at: "2026-07-14T11:00:00Z",
  has_stale_copy: true,
  next_attempt_at: "2026-07-14T11:30:00Z",
  can_push: false,
  push_unavailable_reason: "A delivery is already queued for this report.",
};
/**
 * A real Dropbox shared-link URL shape, query string and all.
 *
 * Written out rather than shortened because the panel puts it straight into an
 * `href` and the gate measures the rendered control: a bare path would not
 * exercise the same rendering, and the `&` is the character most likely to
 * expose an escaping mistake.
 */
/**
 * The two halves of the folder-link failure, addressed by handle.
 *
 * They carry the same sentence on purpose: one is read at focus as the Retry's
 * description, the other is announced. Every lookup here has to say which, or
 * it matches both and throws.
 */
const VISIBLE_REASON = "[data-folder-reason]";
const ANNOUNCEMENT = '[data-live="dropbox-folder-link"]';
const FOLDER_RETRY = "[data-dropbox-folder-retry]";

const DROPBOX_FOLDER_URL =
  "https://www.dropbox.com/scl/fo/2bwfz31jyag6zaw/AIfZMo9qVNjHPXi7FVY6oLA?rlkey=a34wbotzifpwolv1p1cbwa7oi&dl=0";

const patchRequests = [];
const createRequests = [];

/**
 * Three failures this fixture can be told to produce on demand.
 *
 * All three are states a PM reaches on a jobsite and none can be measured in
 * jsdom, because all three are about where a person is looking on a 390px
 * screen.
 *
 * `rejectNextPhoto` makes the server refuse an uploaded photo (card 86bb9ap6n).
 * `failReportGet` makes a REFRESH of an already loaded report fail, which is
 * what a weak signal does when the app refetches on regaining focus (card
 * 86bbeuwkm). The first load must still succeed, or there is nothing on screen
 * to keep and the assertion becomes one about the error page instead.
 * `failFolderLink` makes the folder-link lookup fail, which is the arm that
 * changes the panel's HEIGHT and therefore where the recovery control below it
 * sits. It shipped unmeasured and shipped wrong, so it is a third failure this
 * fixture can produce rather than a state nobody looks at. It carries the status
 * and body rather than being a bare flag, because the panel's copy is keyed off
 * the server's `reason` and the three reasons produce three differently shaped
 * arms.
 */
let rejectNextPhoto = false;
let failReportGet = false;
let failFolderLink = false;

// Through the shared helper, because passing executablePath changes the
// User-Agent and the font snapshot is captured against it. See
// resolve-playwright.mjs for the measurement.
// Checked here rather than relying on the skip guard 280 lines above: that guard
// is what makes this unreachable today, and `launch(null)` throws a property
// access rather than the readable message the guard exists to print.
const launch = launchOptions(playwright);
if (!launch) {
  console.log(
    "SKIPPED (nothing was checked): playwright resolved but its chromium is not downloaded.",
  );
  process.exit(EXIT_NOTHING_CHECKED);
}
const browser = await playwright.chromium.launch(launch);

// The launched browser's own User-Agent, checked against the one the snapshot was
// captured with. This is the one mistake nothing else in the arrangement can
// catch: `fonts.googleapis.com` negotiates on the UA behind a BYTE IDENTICAL
// url. Measured on the real endpoint, same request: this Chromium's UA gets 18
// woff2 files split by unicode-range, 215.6 KB, while a bare fetch with no UA
// override gets 9 TTF files with no subsetting, 844.9 KB. That is a different
// font programme, not a smaller one, and comparing the url cannot see it.
{
  const uaCtx = await browser.newContext();
  const uaPage = await uaCtx.newPage();
  const userAgent = await uaPage.evaluate(() => navigator.userAgent);
  await uaCtx.close();
  // Through the shared module, so the message has ONE home. An earlier version
  // re-implemented the comparison here while `loadSnapshot` carried a
  // near-identical copy that no caller ever reached, so the tested branch and
  // the shipped branch were different code.
  try {
    assertCapturedWith(fontSnapshot.manifest, userAgent);
  } catch (e) {
    await browser.close();
    server.close();
    console.error(
      `FAILED: the font snapshot is present and wrong.\n  ${e.message}`,
    );
    process.exit(1);
  }
}

// How many stylesheet responses each context REWROTE, and how many the browser
// actually SAW. Two independent recorders, compared at the end.
//
// A bare "no request left the origin" assertion cannot carry this on its own:
// with the faces served locally, zero outbound font requests is the EXPECTED
// steady state, so it reads identically to "the interception never ran", "this
// context was never routed", and "no stylesheet loaded at all". That is an
// absence with no live recorder, which is a defect this repository has shipped
// more than once.
//
// `>= 1` per context would not do either: it passes when eight of nine page
// loads silently bypassed the route. Counting SEEN separately, from the page's
// own `response` event rather than from inside the route handler, is what makes
// the comparison mean something: a load that missed the route still produces a
// seen stylesheet with no matching rewrite.
const fontRouting = new Map();

/**
 * ONE definition of "this request is out of scope", used by the route's abort
 * arm, the `request` recorder and the `requestfailed` collector.
 *
 * Two things were wrong before it existed. The test was `url.startsWith(base)`,
 * and a serialised-string prefix is not an origin: under TARGET_BASE, where the
 * base is a real host, `https://app.example.com.evil.com/x.woff2` satisfies it,
 * so the request skips the abort AND is recorded by neither witness. The
 * two-recorder design was sharing one flawed predicate. And the exemptions
 * disagreed between the arms: `blob:` and `chrome-extension:` were exempt from
 * the recorder but not from the abort, so a routed `blob:` was aborted with zero
 * evidence anywhere. The photo preview in this app renders
 * `URL.createObjectURL(file)`, so that is real traffic on a measured page.
 */
const BASE_ORIGIN = (() => {
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
})();

/** Schemes that never leave the machine and are nobody's business here. */
const LOCAL_SCHEMES = [
  "data:",
  "about:",
  "blob:",
  "chrome-extension:",
  "chrome:",
];

function isOutOfScope(url) {
  if (LOCAL_SCHEMES.some((scheme) => url.startsWith(scheme))) return false;
  try {
    return new URL(url).origin !== BASE_ORIGIN;
  } catch {
    // An unparseable url is out of scope by definition: nothing here can serve
    // it and nothing should let it through unexamined.
    return true;
  }
}

/**
 * Off-origin hosts this run is allowed to reach for, named explicitly.
 *
 * CLOSED BY DEFAULT: with nothing set, EVERY off-origin request fails the run.
 *
 * An earlier version decided by playwright's resource type, failing only a
 * `font` or a `stylesheet` and merely printing the rest. That is a claim about
 * the transport rather than about what the bytes become: a face fetched with
 * `fetch` and installed through the `FontFace` constructor reports as `fetch`,
 * so the one thing this exists to catch could land in the bucket that is only
 * printed.
 *
 * The exception it existed for is real, which is why there is an escape hatch
 * rather than no allowance at all. Under TARGET_BASE the deployed bundle
 * initialises error monitoring when its DSN is configured, and `render.yaml`
 * does set `VITE_SENTRY_DSN` on the static site, so it posts to an ingest host
 * that has nothing to do with the typeface. Naming that host is a deliberate and
 * visible act rather than a category the code decides for itself.
 *
 * Everything off-origin is ABORTED either way. This only decides the verdict.
 */
const ALLOWED_OFF_ORIGIN = new Set(
  (process.env.MOBILE_GATE_ALLOWED_OFF_ORIGIN ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean),
);

function isAllowedOffOrigin(url) {
  try {
    return ALLOWED_OFF_ORIGIN.has(new URL(url).host);
  } catch {
    return false;
  }
}

/**
 * A request for a face out of the snapshot.
 *
 * The PATHNAME, not the whole url. `url.includes(FONT_MOUNT)` also matches a url
 * that merely carries the string in its query, which would be diverted into the
 * face arm and aborted as a missing face while the asset collector deliberately
 * ignores anything containing the mount.
 */
function isFontMount(url) {
  try {
    return new URL(url).pathname.startsWith(`${FONT_MOUNT}/`);
  } catch {
    return false;
  }
}

// Asset failures from EVERY page in every context.
//
// The original collector further down is attached to `page` alone, so the six
// secondary pages and the desktop harness have none: a same-origin stylesheet
// could 404 on any of them and never reach an assertion. That hole predates this
// change, but the snapshot mechanism's entire surface is those pages, so leaving
// it would mean the mechanism's own failures land in an array nobody reads.
// Declared before `installFontSnapshot` because that is where it is filled, and a
// `const` referenced by a listener that fires earlier would throw on the
// temporal dead zone rather than collect anything.
const crossPageAssetFailures = [];

// The primary page, for the "its own collector already has this" exclusions
// below. A `let` declared HERE rather than a read of the `const page` 250 lines
// down, for the same temporal-dead-zone reason as the array above: these
// listeners are attached before that binding is initialised, and the margin is
// one request wide. If a page were ever added above it, or `newPage()` ever
// produced traffic, the read would throw inside an event handler and surface as
// an unhandled rejection rather than as a gate failure.
let primaryPage = null;

/**
 * The app stylesheet, rewritten, fetched ONCE and kept.
 *
 * Read outside the browser rather than with `route.fetch()`. Both work; this one
 * keeps the browser's CSS parser off the path of a response that is only ever
 * meant to reach this script, and it costs one read instead of thirteen.
 *
 * Keeping the result matters on its own: the app loads this stylesheet 13 times
 * in one run, and recomputing a 131 KB rewrite each time is pure waste.
 */
const preparedStylesheets = new Map();
function prepareStylesheet(url, { mount } = {}) {
  const key = `${url}|${mount ?? ""}`;
  // The PROMISE is memoised, not the resolved value. Storing the value leaves a
  // window between the first await and the first write in which concurrent
  // callers all miss the cache, so under TARGET_BASE every one of them performs
  // its own fetch and its own 131 KB rewrite, and the docstring above is false in
  // the one mode where the read is expensive.
  if (!preparedStylesheets.has(key)) {
    preparedStylesheets.set(key, prepareStylesheetOnce(url, mount));
  }
  return preparedStylesheets.get(key);
}

async function prepareStylesheetOnce(url, mount) {
  let source = null;
  if (process.env.TARGET_BASE) {
    // Outside the browser, for the deployed-bundle mode. `redirect: "error"`
    // because a same-origin css url that redirects to a CDN would otherwise be
    // fetched off-origin here and reported as a same-origin fulfilled response,
    // with the "nothing left the target origin" assertion still green. Bounded,
    // because a hung fetch inside a route handler hangs the whole run with no
    // message.
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (res?.ok) source = await res.text().catch(() => null);
  } else {
    // THROUGH THE SERVER'S OWN RESOLVER, not a second copy of it. `resolveFile`
    // already decodes the percent encoding, clamps a malformed sequence rather
    // than throwing, refuses a sibling directory whose name merely begins with
    // the same characters, and repeats the containment decision on the paths the
    // filesystem actually resolves to, so a symlink cannot walk out. A
    // hand-rolled `startsWith` here disagreed with it on all four counts, and
    // the harness would then have measured css the app server would never serve.
    const { file, clamped } = resolveFile(DIST, new URL(url).pathname);
    // `clamped` is the containment refusal. An unknown path is NOT clamped: it
    // falls through to the app shell, which for a `.css` request means HTML
    // dressed as a stylesheet, so the extension is checked too.
    if (!clamped && path.extname(file) === ".css") {
      source = fs.readFileSync(file, "utf8");
    }
  }
  if (source === null) return null;

  // Matched by CONTENT, never by filename. The built name is hashed
  // (`index-DJYIQqqh.css`) and changes on every content change, so a filename
  // match would silently stop matching after any rebuild and the whole
  // mechanism would quietly do nothing.
  if (!readImportUrl(source)) return { rewritten: false, body: source };
  // A rewrite REFUSAL is a failure of this mechanism, and the caller already has
  // one shape for that. `rewriteStylesheet` throws for two reasons besides the
  // absent import: a face url the captured stylesheet does not reference, and a
  // third-party host surviving into the result. Letting either escape rejects
  // inside a route handler, so the request is never resolved, the reason is lost,
  // and the memoised promise re-throws on every later load of the same
  // stylesheet. Caught here, it lands in `stats.unprepared` with the url and the
  // reason, aborts the request and fails the run.
  try {
    return {
      rewritten: true,
      body: rewriteStylesheet(source, {
        importUrl: fontSnapshot.importUrl,
        stylesheet: fontSnapshot.stylesheet,
        faceUrls: [...fontSnapshot.faces.keys()],
        ...(mount ? { mount } : {}),
      }),
    };
  } catch (e) {
    if (!(e instanceof FontSnapshotError)) throw e;
    return { rewritten: false, body: null, reason: e.message.split("\n")[0] };
  }
}

/**
 * Serve the app's typeface from this origin, for every page in a context.
 *
 * Installed at CONTEXT scope and BEFORE any page exists, which matters twice
 * over. Every other route in this file is page-scoped, so a page-scoped version
 * here would miss the six secondary pages; and this gate has TWO contexts, the
 * second one created 3800 lines further down for the desktop harness. That
 * second context is the trap: its assertions read fills and heights, both of
 * which are font-independent, so a desktop context with no typeface at all
 * measures GREEN. Verified by probe: a context route does reach pages created
 * after it, and it does intercept the stylesheet subresource of an
 * `about:blank` document produced by `setContent`, which is how both harnesses
 * are built.
 */
async function installFontSnapshot(context, label) {
  const stats = {
    label,
    rewritten: 0,
    seen: 0,
    passedThrough: 0,
    facesServed: 0,
    offOrigin: [],
    offOriginOther: [],
    unprepared: [],
  };
  fontRouting.set(label, stats);

  // Attached through the context's own `page` event rather than to each page by
  // hand, so a page added to this file later is covered without anybody
  // remembering to. That is the same failure this helper exists to fix.
  context.on("page", (p) => {
    p.on("response", (r) => {
      const u = r.url();
      if (!isOutOfScope(u) && new URL(u).pathname.endsWith(".css"))
        stats.seen++;
      // Same exclusions as the original collector: /api/** is fulfilled by the
      // route handler and the login section provokes a 401 on purpose, so
      // neither is an asset that failed to arrive.
      //
      // `p !== page` because the original page already carries its own collector
      // pair from before this change. Without the exclusion every failure on the
      // busiest page is recorded twice, and the label prefix stops the `Set`
      // below from collapsing them, so the printed count doubles.
      if (p !== primaryPage && r.status() >= 400 && !u.includes("/api/")) {
        crossPageAssetFailures.push(`${label}: ${r.status()} ${u}`);
      }
    });
    // OFF-ORIGIN REQUESTS ARE RECORDED HERE, not only in the route's abort arm.
    //
    // Recording inside the arm that aborts makes the record and the guard the
    // same line, so deleting the guard deletes the evidence: nothing leaves the
    // origin, nothing is recorded, and "no request left the target origin"
    // passes while every face comes from Google. This listener records
    // independently of whether anything aborts, which is the same two-recorder
    // shape as `rewritten` against `seen` below.
    p.on("request", (req) => {
      const u = req.url();
      if (!isOutOfScope(u)) return;
      const record = `${u} <- ${req.resourceType()} asked for by ${req.frame()?.url() ?? "unknown frame"}`;
      if (isAllowedOffOrigin(u)) stats.offOriginOther.push(record);
      else stats.offOrigin.push(record);
    });

    // The network-layer half. A blocked or refused request never fires a
    // `response` event at all, which is precisely the shape this gate is exposed
    // to now that the off-origin guard aborts.
    p.on("requestfailed", (req) => {
      const u = req.url();
      if (p === primaryPage) return; // its own collector already has this
      if (u.includes("/api/")) return;
      // An abort by the off-origin guard is reported by its own check, with the
      // url. Counting it here too would report one defect twice and make the
      // asset assertion fire for something that is not a missing asset.
      if (isFontMount(u) || isOutOfScope(u)) return;
      crossPageAssetFailures.push(
        `${label}: ${req.failure()?.errorText ?? "request failed"} ${u}`,
      );
    });
  });

  await context.route("**/*", async (route) => {
    const url = route.request().url();

    // The origin check comes FIRST, so nothing off-origin can be diverted into
    // an arm below by carrying the right string in its path.
    //
    // WITHIN THIS HANDLER everything out of scope is aborted, and the recorder
    // above decides whether that fails the run. Not "globally": playwright gives
    // page routes precedence over context routes, so the six page-scoped
    // `**/api/**` handlers elsewhere in this file are consulted first and would
    // fulfil a matching url whatever its origin. Nothing off-origin matches that
    // pattern today, because this app's api is same-origin, but the claim is
    // about this handler rather than about every request the run makes.
    if (isOutOfScope(url)) {
      // Recorded by the `request` listener above, not here, so that deleting
      // this abort cannot also delete the evidence that it was needed.
      if (process.env.FONT_DEBUG) {
        console.error(
          `[off-origin] type=${route.request().resourceType()} frame=${route.request().frame()?.url()}`,
        );
      }
      return route.abort("blockedbyclient");
    }

    // The faces themselves, from the snapshot in memory. An allowlist: `wanted`
    // is matched against the names the snapshot actually holds, so no arbitrary
    // file is reachable through this arm.
    //
    // Synthetic same-origin urls rather than `data:` urls embedded in the
    // stylesheet, deliberately. A deployed host can carry `font-src 'self'`,
    // which rejects `data:` fonts and lands us back on the fallback, and
    // TARGET_BASE points these same assertions at that host. It also avoids
    // base64 inflating 215.6 KB to about 290 KB on every stylesheet response.
    if (isFontMount(url)) {
      const wanted = path.basename(new URL(url).pathname);
      const face = [...fontSnapshot.faces.values()].find(
        (f) => localName(f.url) === wanted,
      );
      if (!face) {
        stats.unprepared.push(`snapshot has no face for ${wanted}`);
        return route.abort("blockedbyclient");
      }
      stats.facesServed++;
      return route.fulfill({
        status: 200,
        contentType: "font/woff2",
        body: face.bytes,
      });
    }

    if (new URL(url).pathname.endsWith(".css")) {
      const prepared = await prepareStylesheet(url);
      // NOT `route.continue()`. Passing an unpreparable stylesheet through hands
      // the browser the original, import and all, and the run then measures the
      // fallback while every counter here still reads clean. A stylesheet this
      // mechanism cannot prepare is a failure of the mechanism.
      if (!prepared) {
        stats.unprepared.push(url);
        return route.abort("blockedbyclient");
      }
      if (prepared.body === null) {
        stats.unprepared.push(`${url}: ${prepared.reason}`);
        return route.abort("blockedbyclient");
      }
      if (prepared.rewritten) stats.rewritten++;
      else stats.passedThrough++;
      // Fresh headers, deliberately. The upstream response may be compressed,
      // and copying its `content-encoding` or `content-length` onto a decoded,
      // rewritten body describes bytes that are not there.
      if (process.env.FONT_DEBUG) {
        console.error(
          `[css ${label}] rewritten=${prepared.rewritten} bytes=${prepared.body.length} url=${url} frame=${route.request().frame()?.url()}`,
        );
      }
      return route.fulfill({
        status: 200,
        contentType: "text/css",
        body: prepared.body,
      });
    }

    // `fallback`, not `continue`. Playwright specifies that `continue()` sends
    // the request immediately without consulting any other handler, while
    // `fallback()` passes it to the next matching one. This handler matches
    // everything, so `continue` here would shadow any handler registered before
    // it; `fallback` defers to the next handler and then to the network,
    // leaving a request this mechanism has no business in untouched.
    return route.fallback();
  });
}

const ctx = await browser.newContext({
  viewport: VIEWPORT,
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  // So a service worker added to this app later cannot serve a stylesheet from
  // its own cache and bypass the routing above.
  serviceWorkers: "block",
});
await installFontSnapshot(ctx, "mobile");
const page = await ctx.newPage();
primaryPage = page;
// The dropzone click handler opens a real file chooser, and the focus-ring
// section clicks it on purpose. Headless Chromium has no dialog to show, so
// this costs nothing today; without it, anyone who flips `headless: false` to
// debug a failure gets a modal dialog and a run that HANGS rather than fails.
page.on("filechooser", (chooser) => {
  chooser.setFiles([]).catch(() => {});
});
const errors = [];

/**
 * Console noise this gate CAUSES on purpose, and must not then report.
 *
 * Three checks now drive the fixture into failing on purpose: a photo the
 * server refuses (400), a refresh that fails (500), and a folder-link lookup
 * that fails (502). Chromium logs a "Failed to load resource" line for each, so
 * the console would be dirty by design and the "no console errors" check would
 * fail for a reason that is not a defect.
 *
 * Matched narrowly, by status, rather than by dropping "Failed to load
 * resource" wholesale: an unexpected 404 on a real asset is exactly what that
 * check exists to catch, and a broad filter would swallow it. Whether these
 * failures were HANDLED is asserted by the checks around them, not here.
 *
 * AND EACH WINDOW CARRIES ITS OWN STATUS, which the earlier one union did not.
 * A single pattern covering every deliberate status excuses all of them for the
 * duration of any window, so an unexpected 502 arriving inside the photo window
 * (which only ever asks for a 400) was invisible. The window declares what it
 * expects and nothing else is forgiven.
 */
const deliberateFailurePattern = (statuses) =>
  new RegExp(
    `Failed to load resource: the server responded with a status of (${statuses.join("|")})`,
  );
/**
 * Which deliberate failure window is open, LATCHED rather than read live.
 *
 * Scoping the suppression to the windows that cause the failures is the point:
 * filtering by status alone hid every 400 and 500 for the entire journey, so a
 * genuine unexpected one elsewhere became invisible to the console check.
 *
 * But the flags cannot be read directly. Chromium delivers console events
 * asynchronously, so a message caused inside a window can arrive after the flag
 * that opened it has been cleared, and the check then fails for a failure the
 * gate itself asked for. The latch closes a beat late, which is what covers
 * that gap. The race was the half of it that took a second pass to see.
 */
let deliberateWindow = null;
const openDeliberateWindow = (...statuses) => {
  if (statuses.length === 0) {
    throw new Error(
      "openDeliberateWindow needs the status codes this window expects; a window with no pattern forgives everything.",
    );
  }
  deliberateWindow = deliberateFailurePattern(statuses);
};
const closeDeliberateWindow = async () => {
  // Waits on the transport rather than on the app, which is what a fixed delay
  // is actually for: console events already in flight land while the latch is
  // still open.
  await new Promise((resolve) => setTimeout(resolve, 250));
  deliberateWindow = null;
};
page.on(
  "console",
  (m) =>
    m.type() === "error" &&
    !(deliberateWindow && deliberateWindow.test(m.text())) &&
    errors.push(m.text()),
);
page.on("pageerror", (e) => errors.push(String(e)));

// Assets that never arrived, kept apart from console errors because they
// invalidate a DIFFERENT class of assertion.
//
// WHY THIS EXISTS, measured rather than imagined. Fifteen consecutive local
// runs of this gate produced three failures. One of them failed three checks at
// once: a 404 on a resource, and two press-contrast measurements below their
// floor. That is one cause, not three. Every pixel assertion in this file reads
// painted colour, so a stylesheet or font that did not load makes them measure
// the unstyled page and report a product defect that does not exist. Card
// 86bbezkmf describes the same shape from production: the focus ring measured
// contrast 1.000, which means nothing was painted at all.
//
// Collected here and asserted once, so the next occurrence names its own cause
// instead of sending someone to look at the stylesheet.
const assetFailures = [];
page.on("response", (r) => {
  if (r.status() < 400) return;
  const url = r.url();
  // /api/** is fulfilled by the route handler above, and the login section
  // deliberately provokes a 401. Neither is an asset that failed to arrive.
  if (url.includes("/api/")) return;
  assetFailures.push(`${r.status()} ${url}`);
});
// BOTH LISTENERS ARE NEEDED, and the response one alone is the easy mistake.
// A request that fails at the network layer never produces a response event at
// all: DNS failure, connection refused, TLS error, or a blocked host. That is
// precisely the shape this gate is exposed to, since the stylesheet fetches a
// webfont from a third party, so the collector that exists to catch the font
// would have been blind to the font being unreachable rather than answering
// 404.
page.on("requestfailed", (req) => {
  const url = req.url();
  if (url.includes("/api/")) return;
  // The same two exclusions the cross-page collector carries. Without them every
  // request the off-origin guard deliberately aborts lands here as a missing
  // asset and fails this check for something that is not one, which is the
  // outcome the newer collector's own comment argues against. One shared pair of
  // predicates rather than two lists that can drift.
  if (isFontMount(url) || isOutOfScope(url)) return;
  assetFailures.push(`${req.failure()?.errorText ?? "request failed"} ${url}`);
});

const listRequests = [];
await page.route("**/api/**", (route) => {
  const url = new URL(route.request().url());
  const json = (body) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });

  // Adding a finding by hand (card 86bb0vk99). Multipart rather than JSON,
  // because it carries a photo, so the body is read as raw bytes and the
  // fields are pulled out by name: playwright does not parse multipart, and
  // what matters here is only whether the photo made it into the request at
  // all.
  if (
    route.request().method() === "POST" &&
    url.pathname === "/api/reports/12/findings"
  ) {
    const raw = route.request().postData() ?? "";
    createRequests.push({
      path: url.pathname,
      hasPhoto: raw.includes('name="photo"'),
      title: /name="title"\r?\n\r?\n([^\r\n]*)/.exec(raw)?.[1] ?? "",
      expectedRevision:
        /name="expected_revision"\r?\n\r?\n([^\r\n]*)/.exec(raw)?.[1] ?? "",
    });
    if (rejectNextPhoto) {
      // The real sentence, from photo-normalizer.ts, for the case an iPhone
      // actually produces: a file LABELLED as a format we take whose bytes do
      // not decode. The `code` matters as much as the prose: the app renders a
      // server message only when the code says the PM can act on it.
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error:
            'That photo could not be opened. It arrived as "image/heic", which is a format we accept, but the file itself did not decode, so it may be damaged or only partly uploaded.',
          code: "photo_not_readable",
        }),
      });
    }
    REPORT_DETAIL = {
      ...REPORT_DETAIL,
      findings: [
        ...REPORT_DETAIL.findings,
        {
          id: 92,
          display_order: REPORT_DETAIL.findings.length + 1,
          // Null, which is the whole point: a manual finding has no moment in
          // the video, and the page must not render a clock badge with nothing
          // in it or a sentence ending in "at".
          timestamp: null,
          title: "Missing handrail",
          location: "Mezzanine stair",
          description: "No handrail on the east stair.",
          status: "NOT READY",
          trade: null,
          screenshot_url: null,
          // Required, same as the seeded finding above. Missing here too, so
          // the finding this gate ADDS also rendered with no Added chip.
          added_on: "2026-07-20",
          // A hand-added finding has no video moment, so there is nothing to
          // pick from and the reason says which of the five absences this is.
          // Omitting it is what this gate caught: the page threw reading
          // `frames.available` and the whole findings list vanished, and no
          // jsdom test could see it because every one of them builds a
          // contract-shaped fixture.
          frames: {
            available: false,
            count: 0,
            reason: "manual_photo",
            can_restore: false,
          },
        },
      ],
      revision: REPORT_DETAIL.revision + 1,
      updated_at: "2026-07-20T10:00:00Z",
      updated_by: 3,
      updated_by_name: "Dana Cruz",
    };
    return route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify(REPORT_DETAIL),
    });
  }

  // The folder link. An EXPLICIT arm, for the same reason the push below has one
  // and spelled out there: `default: json([])` answers 200 with an empty array,
  // `customFetch` throws only on `!response.ok`, so the panel would read
  // `data.url` as undefined, React omits an `href` whose value is undefined, and
  // the gate would measure an anchor that is not a link and not reachable by
  // keyboard. It would still be FOUND by its text, which is why the assertion
  // below reads the href rather than the label.
  //
  // TOP LEVEL, and that is not obvious. A first version of this arm was written
  // one nesting level in, inside the PATCH branch, so it never ran for a POST:
  // the request fell through to the default arm and the gate measured exactly
  // the hrefless anchor described above. The href assertion is what caught it.
  if (
    route.request().method() === "POST" &&
    url.pathname === "/api/reports/12/dropbox-folder-link"
  ) {
    // The SHAPE comes from the caller, because the panel keys its copy off the
    // server's `reason` and never off the status, and the three reasons produce
    // three different arms: a one-line sentence with a Retry, a longer sentence
    // that wraps, and one that offers no Retry at all because no retry can help.
    // A single hardcoded failure here measured only the shortest of the three.
    if (failFolderLink) {
      return route.fulfill({
        status: failFolderLink.status,
        contentType: "application/json",
        body: JSON.stringify(failFolderLink.body),
      });
    }
    return json({ url: DROPBOX_FOLDER_URL });
  }

  // The write paths, which the list-only version of this fixture never had.
  if (route.request().method() === "PATCH") {
    const body = JSON.parse(route.request().postData() ?? "{}");
    patchRequests.push({ path: url.pathname, body });
    if (url.pathname === "/api/reports/12") {
      if (body.expected_revision !== REPORT_DETAIL.revision) {
        return route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: "stale" }),
        });
      }
      REPORT_DETAIL = {
        ...REPORT_DETAIL,
        ...(body.summary !== undefined ? { summary: body.summary } : {}),
        ...(body.overall_status !== undefined
          ? { overall_status: body.overall_status }
          : {}),
        ...(body.action_items_for_gc !== undefined
          ? { action_items_for_gc: body.action_items_for_gc }
          : {}),
        ...(body.walkthrough_date !== undefined
          ? { walkthrough_date: body.walkthrough_date }
          : {}),
        revision: REPORT_DETAIL.revision + 1,
        updated_at: "2026-07-20T10:00:00Z",
        updated_by: 3,
        updated_by_name: "Dana Cruz",
      };
      return json(REPORT_DETAIL);
    }
    if (url.pathname === "/api/reports/12/findings/91") {
      if (body.expected_revision !== REPORT_DETAIL.revision) {
        return route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: "stale" }),
        });
      }
      REPORT_DETAIL = {
        ...REPORT_DETAIL,
        // PATCHED IN PLACE, not collapsed to the first finding. This used to
        // rebuild the array as `[{...findings[0], ...body}]`, which silently
        // DELETED every other finding the moment any patch landed: the report
        // this gate walks lost the hand-added finding and any fixture added
        // after it, and every later section measured a page with one card on
        // it while believing it had three. Found when a control that renders
        // only on a particular finding reported zero.
        findings: REPORT_DETAIL.findings.map((f, i) =>
          i === 0 ? { ...f, ...body } : f,
        ),
        revision: REPORT_DETAIL.revision + 1,
        updated_at: "2026-07-20T10:00:00Z",
        updated_by: 3,
        updated_by_name: "Dana Cruz",
      };
      return json(REPORT_DETAIL);
    }
  }

  // The Dropbox push. Explicit rather than left to the `default: json([])` arm
  // at the bottom, and that is not tidiness: customFetch throws only on
  // !response.ok, so an empty array with a 200 reads as SUCCESS, and the panel
  // renders fallback success copy for an unknown state. An assertion on
  // "Recorded" would then pass while the panel never changed at all.
  //
  // 202, not 200, because that is the only success the contract defines for
  // this endpoint, and the json() helper writes 200. Reaching for it here would
  // reintroduce a smaller copy of the exact fixture defect this pass fixes.
  //
  // REPORT_DETAIL is replaced WHOLE, matching the three existing mutations in
  // this handler. An in-place property write can be clobbered by an overlapping
  // PATCH whose spread captured the pre-mutation object. `revision` is
  // untouched, because two later assertions PATCH with an expected_revision.
  if (
    route.request().method() === "POST" &&
    url.pathname === "/api/reports/12/dropbox-sync"
  ) {
    REPORT_DETAIL = { ...REPORT_DETAIL, dropbox_sync: DROPBOX_SYNC_QUEUED };
    return route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify(DROPBOX_SYNC_QUEUED),
    });
  }

  // The picker's strip. Three frames, one on each side of the narrated moment
  // and one on it, because the rail's labels and its 8px pitch are both only
  // measurable with neighbours.
  if (url.pathname === "/api/reports/12/findings/91/frames") {
    return json({
      frames: [
        {
          frame_index: 1,
          offset_ms: 37000,
          relative_ms: -5000,
          thumb_url: "/api/reports/12/findings/91/frames/1/thumbnail",
          full_url: "/api/reports/12/findings/91/frames/1/image",
        },
        {
          frame_index: 2,
          offset_ms: 42000,
          relative_ms: 0,
          thumb_url: "/api/reports/12/findings/91/frames/2/thumbnail",
          full_url: "/api/reports/12/findings/91/frames/2/image",
        },
        {
          frame_index: 3,
          offset_ms: 45000,
          relative_ms: 3000,
          thumb_url: "/api/reports/12/findings/91/frames/3/thumbnail",
          full_url: "/api/reports/12/findings/91/frames/3/image",
        },
      ],
    });
  }

  // A real JPEG, because the strip's geometry depends on images that decode.
  // A 404 here would leave every tile at its alt-text height and the pitch
  // measurement would be of something the PM never sees.
  if (
    /^\/api\/reports\/12\/(screenshots|findings\/91\/frames)/.test(
      url.pathname,
    ) &&
    /\.jpg$|thumbnail$|image$/.test(url.pathname)
  ) {
    return route.fulfill({
      status: 200,
      contentType: "image/jpeg",
      body: TINY_GREY_JPEG,
    });
  }

  if (url.pathname === "/api/reports/12") {
    // A refresh that fails while the report is already on screen (card
    // 86bbeuwkm). 500 rather than 404 on purpose: a 404 is a settled answer
    // the client deliberately does not retry, and this is the transport
    // failure a jobsite actually produces.
    if (failReportGet && route.request().method() === "GET") {
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "upstream" }),
      });
    }
    return json(REPORT_DETAIL);
  }

  switch (url.pathname) {
    case "/api/auth/me":
      return json({
        user: { id: 3, email: "qa@example.test", name: "Dana Cruz" },
      });
    // failed_upload_count joins them, and jobsite 3 carries a non-zero one on
    // purpose: it is the only fixture that reaches the confirmation's longer
    // sentence, which names a count and pluralises around it and is therefore
    // the variant that can push a 390px column sideways. The Manage Projects
    // pass OPENS that confirmation on this row and measures it; a value here
    // with nothing tapping it would be a fixture pretending to be coverage.
    //
    // report_count and active_upload_count became REQUIRED on Project in
    // PR #75 and were missing here. manage-projects reads `report_count > 0`,
    // and `undefined > 0` is false, so every jobsite looked deletable and
    // neither blocked state was reachable. Rename reads the same field and
    // rendered its SHORTEST consequences block, which is the opposite of the
    // one that threatens a 390px column.
    //
    // The values are pinned per jobsite rather than chosen for realism, because
    // each one makes a specific state reachable:
    //   1  blocked by reports, AND > 1 so rename renders its longest variant.
    //      It has to be project 1: that is the id REPORT_DETAIL is filed under.
    //   2  blocked by an upload, so the OTHER disabled reason is reachable.
    //   3  removable, so an enabled Remove control still exists to measure.
    case "/api/projects":
      return json([
        {
          id: 1,
          name: "Perry's - Cypress Wood",
          created_at: "2026-07-01",
          report_count: 3,
          active_upload_count: 0,
          failed_upload_count: 0,
        },
        {
          id: 2,
          name: "Willow Creek Bldg 3 - North Elevation Phase Two",
          created_at: "2026-07-02",
          report_count: 0,
          active_upload_count: 1,
          failed_upload_count: 0,
        },
        {
          id: 3,
          name: "136 30th Street",
          created_at: "2026-07-03",
          report_count: 0,
          active_upload_count: 0,
          failed_upload_count: 2,
        },
      ]);
    case "/api/reports/owners":
      return json({
        owners: [
          { id: 3, name: "Dana Cruz" },
          { id: 8, name: "Ryan Williamson" },
        ],
        has_unowned: true,
      });
    case "/api/reports/stats":
      return json({
        total_reports: 3,
        not_ready_count: 1,
        partially_ready_count: 1,
        complete_count: 1,
        total_findings: 15,
      });
    case "/api/jobs":
      return json([]);
    case "/api/reports": {
      listRequests.push(url.search || "(none)");
      const q = url.searchParams;
      let rows = REPORTS;
      if (q.get("owner") === "none")
        rows = rows.filter((r) => r.created_by === null);
      else if (q.get("owner"))
        rows = rows.filter((r) => String(r.created_by) === q.get("owner"));
      if (q.get("project_id"))
        rows = rows.filter((r) => String(r.project_id) === q.get("project_id"));
      if (q.get("search"))
        rows = rows.filter((r) =>
          r.project_name.toLowerCase().includes(q.get("search").toLowerCase()),
        );
      if (q.get("sort") === "oldest") rows = [...rows].reverse();
      return json(rows);
    }
    default:
      return json([]);
  }
});

const results = [];
const check = (label, ok, detail = "") => {
  results.push({ label, ok });
  console.log(
    `  ${ok ? "PASS" : "FAIL"} ${label}${detail ? ` ${detail}` : ""}`,
  );
};

await page.goto(`${base}/`, { waitUntil: "networkidle" });
await page
  .locator("#report-search")
  .waitFor({ state: "visible", timeout: 15000 });
await page.screenshot({ path: `${OUT}/01-filters.png` });

// Touch targets, measured rather than inferred from a class name.
for (const [label, selector] of [
  ["search input", "#report-search"],
  ["project select", "#report-project"],
  ["owner select", "#report-owner"],
  ["sort select", "#report-sort"],
]) {
  const box = await page.locator(selector).boundingBox();
  const ok =
    box &&
    box.height >= MIN_TOUCH_TARGET_PX &&
    box.x >= 0 &&
    box.x + box.width <= VIEWPORT.width;
  check(
    `${label} >= ${MIN_TOUCH_TARGET_PX}px and inside the viewport`,
    Boolean(ok),
    box
      ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
      : "(not found)",
  );
}

// Filtering actually filters, and the request carries the parameter.
await page.locator("#report-search").fill("cypress");
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/02-search.png` });
check(
  "a search narrows the list and reaches the API as a query parameter",
  (await page.locator('a[href^="/reports/"]').count()) === 1 &&
    listRequests.at(-1) === "?search=cypress",
  `(last request ${JSON.stringify(listRequests.at(-1))})`,
);

const clearBox = await page
  .getByRole("button", { name: /clear filters/i })
  .boundingBox();
check(
  `clear button >= ${MIN_TOUCH_TARGET_PX}px`,
  Boolean(clearBox && clearBox.height >= MIN_TOUCH_TARGET_PX),
  clearBox
    ? `(${clearBox.width.toFixed(0)}x${clearBox.height.toFixed(0)})`
    : "",
);

// The two empty states are distinct, and neither is asserted over stale rows.
await page.locator("#report-search").fill("zzzzz");
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/03-nomatch.png` });
check(
  "a zero-match search says the filters are hiding reports, not that none exist",
  (await page.getByText(/no reports match these filters/i).isVisible()) &&
    !(await page
      .getByText(/no reports yet/i)
      .isVisible()
      .catch(() => false)),
);

await page
  .getByRole("button", { name: /clear filters/i })
  .first()
  .click();
await page.waitForTimeout(800);
check(
  "clearing a zero-match filter never claims there are no reports at all",
  !(await page
    .getByText(/no reports yet/i)
    .isVisible()
    .catch(() => false)),
);

// The owner dropdown must not shrink to whatever is selected.
await page.locator("#report-owner").click();
await page.waitForTimeout(400);
const optionsBefore = await page.getByRole("option").allInnerTexts();
await page.getByRole("option", { name: "Ryan Williamson" }).click();
await page.waitForTimeout(900);
await page.locator("#report-owner").click();
await page.waitForTimeout(400);
const optionsAfter = await page.getByRole("option").allInnerTexts();
await page.screenshot({ path: `${OUT}/04-owner.png` });

// The dropdown rows, measured. Nothing measured these before, and they are the
// highest-consequence control on the screen: a missed button does nothing and
// gets tapped again, while the row next to the one you meant selects silently
// and ships the wrong readiness classification to the general contractor.
//
// Geometry, never a synthesised tap. Measured on an isolated 16x16 control,
// `touchscreen.tap` still registers from 24px away, because Chromium snaps a
// near miss onto the nearest clickable target. A tap-based assertion passes on
// a control a third of the required size.
const optionRows = await page.getByRole("option").all();
const rowBoxes = await Promise.all(optionRows.map((r) => r.boundingBox()));
check(
  "the dropdown rendered rows to measure",
  rowBoxes.length >= 2 && rowBoxes.every(Boolean),
  `(${rowBoxes.length} rows)`,
);
for (const [i, box] of rowBoxes.entries()) {
  check(
    `dropdown row ${i + 1} is a real touch target`,
    Boolean(
      box &&
      box.height >= MIN_TOUCH_TARGET_PX &&
      box.x >= 0 &&
      box.x + box.width <= VIEWPORT.width,
    ),
    `(${box ? `${box.height.toFixed(0)}px at x=${box.x.toFixed(0)}..${(box.x + box.width).toFixed(0)}` : "no box"})`,
  );
}

// Height is not what stops the adjacent mis-tap; pitch is. Two 44px rows
// sharing an edge still put the seam under the thumb.
for (let i = 1; i < rowBoxes.length; i++) {
  const prev = rowBoxes[i - 1];
  const cur = rowBoxes[i];
  const gap = prev && cur ? cur.y - (prev.y + prev.height) : NaN;
  check(
    `dropdown rows ${i} and ${i + 1} are separated`,
    gap >= MIN_ROW_GAP_PX,
    `(${Number.isNaN(gap) ? "no box" : gap.toFixed(0)}px between them)`,
  );
}

// The cap has to be real, not merely written. A max-height whose value is a bare
// custom-property name, without the var() wrapper, is not a value at all: the
// browser drops the declaration and the popover
// grows without limit; `getComputedStyle(...).maxHeight` read "none" before
// this was fixed. An uncapped list of 44px rows runs off a 390x844 screen, so
// growing the rows without this assertion would have traded one defect for a
// worse one.
const popover = await page.evaluate(() => {
  const lb = document.querySelector('[role="listbox"]');
  if (!lb) return null;
  const r = lb.getBoundingClientRect();
  return {
    maxHeight: getComputedStyle(lb).maxHeight,
    bottom: r.bottom,
    top: r.top,
  };
});
check(
  "the dropdown has a real height cap",
  Boolean(popover && popover.maxHeight !== "none"),
  `(max-height: ${popover ? popover.maxHeight : "no listbox"})`,
);
check(
  "the dropdown fits on the screen",
  Boolean(popover && popover.top >= 0 && popover.bottom <= VIEWPORT.height),
  popover
    ? `(${popover.top.toFixed(0)}..${popover.bottom.toFixed(0)} of ${VIEWPORT.height})`
    : "",
);

// NOT MEASURED HERE, and saying so rather than pretending. Radix's scroll
// buttons carry no locatable attribute at all: the primitive renders a bare div
// with `aria-hidden` and a class, so the obvious `[data-radix-select-scroll-*]`
// locator matches nothing whether or not the list overflows, and a loop built
// on it records zero checks while reading as a pass. That was in this file for
// exactly one review round. Their floor is asserted against the component
// source in `src/components/touch-targets.test.tsx` instead; measuring them
// here would need a fixture whose list overflows, which is its own change.
await page.keyboard.press("Escape");

check(
  "filter state is carried in the URL",
  new URL(page.url()).search.includes("owner=8"),
  `(${new URL(page.url()).search})`,
);

check(
  "no horizontal overflow",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

// ─── The upload dropzone, as a control (card 86bbbuj8j) ────────────────────
//
// It used to be a div with an onClick: no role, no tab stop, no keyboard. It is
// the only way a walkthrough enters the product and the screen offers no second
// path to the file picker, so a keyboard or screen-reader user was simply
// stopped. `src/pages/home-dropzone.test.tsx` proves the semantics in jsdom.
// What is left for here is everything that needs layout and paint: the size,
// the position, and whether the focus ring can actually be seen.

const dropzone = page.locator('[data-dropzone="empty"]');
await dropzone.waitFor({ state: "visible", timeout: 15000 });

// The 44px height floor is NOT asserted here, and saying so rather than
// implying it. The shared class list pins a 300px minimum height, so a 44px
// conjunct cannot fail: it would read as a size guarantee for a control whose
// size it does not constrain. What a 390px-wide phone can actually get wrong is
// the horizontal fit, so that is what this measures. The height is still
// printed, so a reader sees it even though nothing gates it.
const dropzoneBox = await dropzone.boundingBox();
check(
  "the dropzone fits horizontally in the viewport",
  Boolean(
    dropzoneBox &&
    dropzoneBox.x >= 0 &&
    dropzoneBox.x + dropzoneBox.width <= VIEWPORT.width,
  ),
  dropzoneBox
    ? `(${dropzoneBox.width.toFixed(0)}x${dropzoneBox.height.toFixed(0)} at x=${dropzoneBox.x.toFixed(0)})`
    : "(not found)",
);

// Reached by Tab, not by calling .focus(). Scripted focus works on controls the
// keyboard cannot reach at all: an element with tabIndex="-1" focuses happily
// and is skipped by every Tab press, so a .focus() based assertion passes on
// precisely the defect this card was opened for. Walking from the top of the
// document is the only thing that proves the tab order contains it.
//
// THE RESET IS ONE ROUND TRIP AND ONE ASSERTION THAT CAN TELL TWO STATES
// APART, and both of those are the fix for card 86bbetbay. Read this before
// simplifying it back.
//
// It failed at random: twice in roughly twenty runs during PR #77, reporting
// only that the walk did not start from a known point. It could NOT be
// reproduced afterwards, across fifteen consecutive clean runs, nine on an idle
// machine and six under a full CPU load, with the reset instrumented. What the
// instrument did find is a defect that needed no race at all.
//
// THE OLD ASSERTION PASSED ON THE STATE IT EXISTED TO EXCLUDE.
// `document.activeElement === document.body` is true when body HOLDS focus and
// equally true when NOTHING does, because activeElement falls back to body in a
// document with no focused element. Those are different starting points and
// they produce different walks: measured here, the dropzone is 3 tab stops from
// a focused body and 7 from a merely blurred one. Deleting the tabindex line,
// or deleting the focus() call, both measured green against the old assertion
// and moved the walk to 7. `body.matches(":focus")` is what separates them.
//
// The reset and the check also used to be two separate `page.evaluate` calls,
// so a round trip sat between doing the thing and reading the result, and
// anything that moved focus inside that window left no trace. They are one call
// now, which is the only part of this that speaks to the original flake.
//
// A retry loop and a two-frame hold were written here and then REMOVED, because
// they could not be shown to do anything: an asynchronous focus steal injected
// at 0, 16, 32 and 60ms was absorbed identically with and without them. An
// unprovable guard is not defence, it is furniture.
//
// The line below is the one exception, kept deliberately and labelled as
// precautionary. The new assertion carries a precondition the old one did not:
// `:focus` matches NOTHING in a page whose window is backgrounded, so this page
// has to be the front one when the reset runs, and nothing earlier in this
// script guarantees the harness left it that way. Deleting it still measures
// green here, because this window is frontmost anyway. It stays where the retry
// loop went because the mechanism is documented browser behaviour rather than a
// guess, and because the sections that open further pages and a second browser
// context are one reordering away from sitting above this one.
await page.bringToFront();
const resetLandedOn = await page.evaluate(() => {
  // Body carries no tabindex of its own, so focusing it is a no-op without
  // this. The blur on the next line empties the focus either way, so what the
  // tabindex changes is not WHERE the walk begins but whether body is FOCUSED
  // or merely the fallback, which is the 3-versus-7 difference measured above.
  document.body.setAttribute("tabindex", "-1");
  document.activeElement?.blur();
  document.body.focus();

  const el = document.activeElement;
  if (el === document.body && document.body.matches(":focus")) return "BODY";
  // Three failure shapes, named apart because they call for different
  // answers. A failure that does not say which one it is leaves re-running as
  // the only available response, which is the habit that makes a real failure
  // easy to ignore.
  if (!document.hasFocus()) return "no one (the document is not focused)";
  if (el === document.body)
    return "no one (body is the fallback, not the focus)";
  return `${el?.tagName ?? "nothing"}#${el?.id || "(no id)"}`;
});
check(
  "the tab walk starts from a known point",
  resetLandedOn === "BODY",
  resetLandedOn === "BODY" ? "" : `(focus was held by ${resetLandedOn})`,
);
let tabsUsed = 0;
let dropzoneReached = false;
while (tabsUsed < 30 && !dropzoneReached) {
  await page.keyboard.press("Tab");
  tabsUsed += 1;
  dropzoneReached = await page.evaluate(
    () => document.activeElement?.getAttribute("data-dropzone") === "empty",
  );
}
check(
  "the dropzone is reachable by Tab",
  dropzoneReached,
  dropzoneReached ? `(${tabsUsed} tab stops in)` : "(never focused in 30 tabs)",
);

// The 30-press budget is a hang guard, not a measurement, and on its own it
// hides the thing this section is about: from a focused body the dropzone is 3
// stops away, from a merely blurred one it is 7, and BOTH pass a 30-press
// budget silently. That number is the only place the reset's effect is visible
// as a quantity, so it is asserted rather than merely printed.
//
// It fails loudly when the tab order genuinely changes, which is the point: a
// control added before the dropzone is worth a deliberate look, and the failure
// prints the count. Same shape as the ring-offset constant below.
// The count is state-dependent by design: the stops before the dropzone are the
// brand link, the guide link and Sign Out, and the last two only render when
// someone is signed in, so 3 and 4 are both legitimate. The cap allows one more
// than the measurement, and it moved from 4 when the guide link joined the
// header.
const MAX_TAB_STOPS_TO_DROPZONE = 5;
check(
  "the dropzone is where the reset says it should be in the tab order",
  dropzoneReached && tabsUsed <= MAX_TAB_STOPS_TO_DROPZONE,
  // The detail is conditional, because an unconditional one reports the wrong
  // cause. When the walk never reaches the dropzone at all, `tabsUsed` is the
  // 30-press hang budget rather than a position, and printing "30 of at most 4"
  // beside a hint about the reset states one fault twice and misnames it. Both
  // live causes are named, since the check above already tells them apart.
  !dropzoneReached
    ? "(never reached the dropzone, so there is no position to judge)"
    : `(${tabsUsed} of at most ${MAX_TAB_STOPS_TO_DROPZONE}; either a control was added ahead of the dropzone, or the reset only blurred, which measures 8)`,
);

// The focus ring, read as PIXELS rather than as a computed style, for the same
// reason the interaction-feedback section does: a ring that resolves to a
// colour two steps from the background satisfies any `!==` assertion and no
// human can see it.
//
// THE SAMPLE OFFSET IS MEASURED, NOT GUESSED, AND GETTING IT WRONG IS SILENT.
// The ring carries a 2px offset, so going out from the border box the pixels
// are: 1-2px of offset colour (white, the page background), then the 2px ring
// itself at 3-4px. The first version of this sampled at 2px, landed in the
// white gap, and reported contrast 1.000 in EVERY state. That reads as "the
// ring is missing" on the positive check and as a clean pass on the negative
// one below, which is the worse half: a dead sample point cannot tell a ring
// that is absent from a ring it never looked at.
//
// If the offset ever changes, this fails loudly rather than drifting: the
// positive check drops to 1.000 and says so.
const RING_SAMPLE_OFFSET_PX = 3;
const ringSample = async () =>
  page.evaluate((offset) => {
    const el = document.querySelector('[data-dropzone="empty"]');
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left - offset),
      y: Math.round(r.top + r.height / 2),
    };
  }, RING_SAMPLE_OFFSET_PX);

// WHAT IS ACTUALLY FOCUSED AT THE MOMENT THE PIXEL IS READ, asserted before
// the colour is judged. Card 86bbezkmf recorded this assertion failing one run
// in four against production with `contrast 1.000`, which means the two
// screenshots were byte-identical and no ring was painted at all. That single
// number has at least three causes and the old check could not tell them apart:
//
//   1. the product genuinely does not paint a ring,
//   2. the tab walk did not land on the dropzone, so nothing was focused,
//   3. the browser WINDOW lost focus, in which case `:focus-visible` matches
//      nothing at all while `document.activeElement` still names the dropzone,
//      so the control looks focused to the script and is not to the renderer.
//
// Only (1) is a defect in the product. The other two are the instrument, and
// they are the ones a re-run "fixes", which is how a flaky gate teaches people
// to re-run until green. Reading the state directly makes the failure say which
// one it was.
const ringContext = await page.evaluate(() => {
  const el = document.activeElement;
  return {
    documentFocused: document.hasFocus(),
    onDropzone: el?.getAttribute("data-dropzone") === "empty",
    focusVisible: el instanceof Element ? el.matches(":focus-visible") : false,
    who: `${el?.tagName ?? "nothing"}#${el?.id || "(no id)"}`,
  };
});
check(
  "the focus ring measurement had something to measure",
  ringContext.documentFocused &&
    ringContext.onDropzone &&
    ringContext.focusVisible,
  ringContext.documentFocused &&
    ringContext.onDropzone &&
    ringContext.focusVisible
    ? ""
    : `(document focused: ${ringContext.documentFocused}, focus on dropzone: ${ringContext.onDropzone} [${ringContext.who}], :focus-visible: ${ringContext.focusVisible}) — the ring check below is not a product verdict unless all three are true`,
);

const ringPoint = await ringSample();
const focusedPixel = await pixelAtPoint(page, ringPoint.x, ringPoint.y);
// Taken while the ring is up. A screenshot after the click below would show the
// unfocused control under a filename that says "focus", which is the kind of
// artifact that gets read as evidence of the opposite of what happened.
await page.screenshot({ path: `${OUT}/12-dropzone-focus.png` });
await page.evaluate(() => document.activeElement?.blur());
const blurredPixel = await pixelAtPoint(page, ringPoint.x, ringPoint.y);
check(
  "the keyboard focus ring is actually visible",
  ratio(focusedPixel, blurredPixel) >= 1.2,
  `contrast ${ratio(focusedPixel, blurredPixel).toFixed(3)} (floor 1.200)`,
);

// And the other half: a MOUSE click must not paint it. Without this, a control
// that shows the ring permanently passes the assertion above, and the ring
// stops meaning "you are here" for anybody.
await dropzone.click();
const clickedPixel = await pixelAtPoint(page, ringPoint.x, ringPoint.y);
check(
  "a mouse click does not paint the focus ring",
  ratio(clickedPixel, blurredPixel) === 1,
  `contrast ${ratio(clickedPixel, blurredPixel).toFixed(3)}`,
);

// ─── The project picker's popover animates from the right corner (86bbbujqt) ─
//
// Twenty-three arbitrary values across nine vendored components named a custom
// property without wrapping it. Tailwind v4 emits those as a declaration whose
// value is the bare property name, which is not a value, so the browser drops
// the declaration and the rule does nothing at all: no error, no warning, and
// the class still in the markup. `src/components/custom-property-syntax.test.ts`
// proves the compiler behaviour and scans the source. Only TWO of the
// twenty-three reach a user, and they are in DIFFERENT components: the popover
// this picker opens, and the select content behind the report filters. Both are
// asserted below. An earlier version of this comment said they were "both here"
// while only the popover was covered, which is the kind of sentence that stops
// anyone going to look.
//
// Asserted as a resolved value rather than "checked by eye", which is what the
// card asked for and is not something a run can record. The eye still gets its
// turn: the screenshot below is the artifact for that.

/**
 * Does this element's transform-origin actually come from its Radix variable,
 * or did the declaration get dropped and leave the browser default?
 *
 * Percentages in transform-origin resolve to pixels once computed, so the
 * variable has to be resolved the same way before the two can be compared. The
 * centre is computed too, because "not the default" is the half that catches
 * the dropped declaration: an unset transform-origin computes to the centre of
 * the box.
 */
const originFromRadixVar = (locator, varName) =>
  locator.evaluate((el, name) => {
    const cs = getComputedStyle(el);
    const raw = cs.getPropertyValue(name);
    const box = el.getBoundingClientRect();
    const resolve = (part, extent) =>
      part.trim().endsWith("%")
        ? (parseFloat(part) / 100) * extent
        : parseFloat(part);
    const parts = raw.trim().split(/\s+/).filter(Boolean);
    const centre = `${box.width / 2}px ${box.height / 2}px`;
    // A missing variable, an empty one, or a calc() that contains no space
    // gives fewer than two components, and resolving `undefined` throws from
    // inside page.evaluate. That kills the whole gate run partway through,
    // after it has already printed passes, which reads as a crashed harness
    // rather than as the failure it is. Returning an impossible `expected`
    // instead lets the caller print the raw value and record a named FAIL.
    if (parts.length !== 2) {
      return {
        raw: raw.trim() || "(empty)",
        computed: cs.transformOrigin,
        expected: "(unreadable: the Radix variable is not two components)",
        centre,
      };
    }
    return {
      raw: raw.trim(),
      computed: cs.transformOrigin,
      expected: `${resolve(parts[0], box.width)}px ${resolve(parts[1], box.height)}px`,
      centre,
    };
  }, varName);

await page.locator("#project-picker").click();
const popoverContent = page.locator(
  "[data-radix-popper-content-wrapper] [data-state=open]",
);
await popoverContent.waitFor({ state: "visible", timeout: 5000 });
// Past the open animation, so the sample is of the settled element.
await page.waitForTimeout(400);

const originCheck = await originFromRadixVar(
  popoverContent,
  "--radix-popover-content-transform-origin",
);

check(
  "the popover's animation origin comes from Radix, not the default centre",
  originCheck.computed === originCheck.expected &&
    originCheck.computed !== originCheck.centre,
  `(computed ${originCheck.computed}, from var ${originCheck.raw}; centre would be ${originCheck.centre})`,
);
await page.screenshot({ path: `${OUT}/13-popover-origin.png` });
await page.keyboard.press("Escape");
await popoverContent.waitFor({ state: "hidden", timeout: 5000 });

// The other one. SelectContent carries its own transform-origin from a
// different Radix variable, and it is rendered by all three report filters, so
// it is at least as visible as the popover. The gate's earlier select section
// measures max-height and viewport fit and never touched this.
await page.locator("#report-project").click();
const selectContent = page.locator("[data-radix-select-viewport]").first();
await selectContent.waitFor({ state: "visible", timeout: 5000 });
await page.waitForTimeout(400);
const selectOrigin = await originFromRadixVar(
  // The viewport is a child of the content element that carries the class.
  selectContent.locator("xpath=.."),
  "--radix-select-content-transform-origin",
);
check(
  "the select's animation origin comes from Radix, not the default centre",
  selectOrigin.computed === selectOrigin.expected &&
    selectOrigin.computed !== selectOrigin.centre,
  `(computed ${selectOrigin.computed}, from var ${selectOrigin.raw}; centre would be ${selectOrigin.centre})`,
);
await page.keyboard.press("Escape");
await selectContent.waitFor({ state: "hidden", timeout: 5000 });

// ─── The toast dismiss control (card 86bbbujd6) ────────────────────────────
//
// This gate reached no toast at all before, which is how a control that is
// invisible on every touch device survived. It is driven here by dropping a
// non-video file, which is a real user path rather than a synthetic event: the
// same gesture a PM makes when they grab the wrong file.

await page.evaluate(() => {
  const dt = new DataTransfer();
  dt.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
  const el = document.querySelector('[data-dropzone="empty"]');
  el.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt }));
});

const toastClose = page.getByRole("button", { name: /dismiss notification/i });
const toastAppeared = await toastClose
  .waitFor({ state: "visible", timeout: 5000 })
  .then(() => true)
  .catch(() => false);
check("dropping a non-video raises a toast", toastAppeared);

if (toastAppeared) {
  const closeBox = await toastClose.boundingBox();
  check(
    "the toast dismiss control is a full touch target",
    Boolean(
      closeBox &&
      closeBox.width >= MIN_TOUCH_TARGET_PX &&
      closeBox.height >= MIN_TOUCH_TARGET_PX,
    ),
    closeBox
      ? `(${closeBox.width.toFixed(0)}x${closeBox.height.toFixed(0)})`
      : "(not found)",
  );

  // THE ASSERTION THIS CARD EXISTS FOR. The control used to be fully
  // transparent until hover, and hover never happens here: this context is
  // created with touch emulation and `hover: none`. Opacity is read rather
  // than inferred, because a 44px box of nothing measures exactly like a 44px
  // button.
  const opacity = await toastClose.evaluate(
    (el) => getComputedStyle(el).opacity,
  );
  check(
    "the toast dismiss control is visible without hover",
    Number(opacity) >= 0.99,
    `(opacity ${opacity})`,
  );

  // It must not sit on top of the words it is next to. The reserved right
  // padding on the toast and the width of this control live in two different
  // components with nothing connecting them; this is where they meet.
  const overlap = await page.evaluate(() => {
    const btn = document.querySelector("[toast-close]");
    const text = btn.closest("li, [role=status]")?.querySelector("div");
    if (!text) return null;
    const b = btn.getBoundingClientRect();
    const t = text.getBoundingClientRect();
    return t.right - b.left;
  });
  check(
    "the toast dismiss control does not overlap the message",
    overlap !== null && overlap <= 0,
    overlap === null ? "(no message found)" : `(${overlap.toFixed(0)}px)`,
  );

  await page.screenshot({ path: `${OUT}/14-toast.png` });
  await toastClose.click();
  check(
    "tapping it dismisses the toast",
    await toastClose
      .waitFor({ state: "hidden", timeout: 5000 })
      .then(() => true)
      .catch(() => false),
  );
}

// Remove File, which is the only way to undo a wrong video on a phone and had
// never been measured. A review claimed it was under the floor because the
// shadcn `sm` size ships at 36px upstream; this fork puts every size on the
// 44px minimum, so the claim was wrong. Measuring it is still the right
// outcome: the assertion is what makes the answer true tomorrow, and the
// primitives here are a vendored fork that a re-vendor resets.
await page.evaluate(() => {
  const dt = new DataTransfer();
  dt.items.add(new File(["v"], "walkthrough.mp4", { type: "video/mp4" }));
  const el = document.querySelector('[data-dropzone="empty"]');
  el.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt }));
});
const removeFile = page.getByRole("button", { name: /remove file/i });
await removeFile.waitFor({ state: "visible", timeout: 5000 });
const removeFileBox = await removeFile.boundingBox();
check(
  '"remove file" is a real touch target',
  Boolean(
    removeFileBox &&
    removeFileBox.height >= MIN_TOUCH_TARGET_PX &&
    removeFileBox.width >= MIN_TOUCH_TARGET_PX,
  ),
  removeFileBox
    ? `(${removeFileBox.width.toFixed(0)}x${removeFileBox.height.toFixed(0)})`
    : "(not found)",
);
// And put the page back the way the later sections expect to find it.
await removeFile.click();
await page
  .locator('[data-dropzone="empty"]')
  .waitFor({ state: "visible", timeout: 5000 });

// ─── The oversized-walkthrough refusal (card 86bbu3f5w) ────────────────────
//
// WHY IT IS HERE AND NOT IN VITEST. jsdom proves the panel renders the right
// words, and cannot prove they fit a 390px column or that a project manager
// standing in the sun can read them. This is also the ONLY refusal on this
// screen a PM has to act on after leaving the app, so it is the one whose
// legibility actually decides whether the walkthrough gets uploaded at all.
//
// The file is SPARSE. `truncate` sets the length without writing the bytes, so
// creating something over the ceiling costs no disk and no time, and nothing
// ever reads it: the page refuses the file before any upload starts, which is
// the behaviour under test. A real oversized file would make this gate slow
// for no extra proof.
//
// Its size is DERIVED from the ceiling the page is painting, never typed. A
// literal would keep passing until somebody raised the ceiling, at which point
// the fixture would be ACCEPTED, the panel would never appear, and this gate
// would fail saying the refusal is broken when the refusal is fine and only
// the constant is stale. That is the drift the frame-strip gate refuses to run
// under, for the same reason.
{
  const hintText = await page.locator('[data-dropzone="empty"]').innerText();
  const ceilingMib = Number(/up to (\d+)MB/.exec(hintText)?.[1]);
  check(
    "the gate can read the ceiling the page states",
    Number.isInteger(ceilingMib) && ceilingMib > 0,
    `parsed ${ceilingMib} from ${JSON.stringify(hintText.replace(/\s+/g, " "))}`,
  );

  const oversizedDir = fs.mkdtempSync(path.join(os.tmpdir(), "tme-oversized-"));
  try {
    const oversizedPath = path.join(oversizedDir, "site-3-walkthrough.mov");
    fs.closeSync(fs.openSync(oversizedPath, "w"));
    fs.truncateSync(oversizedPath, (ceilingMib + 1) * 1024 * 1024);

    await page.locator('input[type="file"]').setInputFiles(oversizedPath);

    const panel = page.locator('[data-testid="oversized-refusal"]');
    await panel.waitFor({ state: "visible", timeout: 5000 });

    const panelBox = await panel.boundingBox();
    check(
      "the oversized-video refusal fits the phone column",
      Boolean(
        panelBox &&
        panelBox.x >= 0 &&
        panelBox.x + panelBox.width <= VIEWPORT.width,
      ),
      panelBox
        ? `(${panelBox.width.toFixed(0)}px at x=${panelBox.x.toFixed(0)}, viewport ${VIEWPORT.width})`
        : "(not found)",
    );

    // VERTICAL containment, the dimension actually at risk: the panel sits under
    // a 300px dropzone, and a PM who sees no change when the picker returns
    // reads the control as dead.
    //
    // This replaced a check that compared scrollHeight against clientHeight on
    // the panel root. That root is an auto-height flex container with visible
    // overflow, so it could not report an overflow under any input: the check
    // passed because it was incapable of failing, on the gate whose own history
    // is a skip being read as ten clean passes.
    //
    // What this does NOT prove: the viewport here is 390x844 with no browser
    // chrome, and Safari on the handset eats 100 to 140px of it. The panel's
    // bottom lands near the foot of the card, so at a realistic height it can
    // sit below the fold. What handles that is the scrollIntoView the page
    // runs on every refusal, which this check cannot see. Read the number
    // rather than only the PASS.
    check(
      "the refusal is on screen, not below the fold",
      Boolean(panelBox && panelBox.y + panelBox.height <= VIEWPORT.height),
      panelBox
        ? `(bottom at y=${(panelBox.y + panelBox.height).toFixed(0)} of ${VIEWPORT.height})`
        : "(not found)",
    );

    // The two lines that are INSTRUCTIONS must not be truncated. The filename
    // line is `truncate` on purpose and is excluded: it is reference, and the
    // verdict was split away from it precisely so a long name cannot eat it.
    const instructionClipped = await panel.evaluate((el) => {
      const lines = [
        el.querySelector("p"),
        el.querySelector('[data-testid="oversized-refusal-recovery"]'),
      ];
      return lines.some((n) => !n || n.scrollWidth > n.clientWidth + 1);
    });
    check(
      "neither instruction line is truncated",
      instructionClipped === false,
    );

    const panelText = await panel.innerText();
    check(
      "the refusal names the file, the ceiling and the file's own size",
      panelText.includes("site-3-walkthrough.mov") &&
        /upload limit/.test(panelText) &&
        /This one is \d+MB/.test(panelText),
      panelText.replace(/\s+/g, " ").slice(0, 90),
    );

    // Selected by its own hook rather than by position. A fifth line in this
    // panel would move a positional selector onto different text and the check
    // would still report a pass. Painted contrast under-reports short strings,
    // so it measures the recovery sentence, the text that has to survive
    // daylight, rather than the heading.
    const refusalContrast = await paintedTextContrast(
      page,
      '[data-testid="oversized-refusal-recovery"]',
    ).catch(() => null);
    check(
      "the refusal's recovery sentence is legible",
      refusalContrast !== null && refusalContrast >= LABEL_FLOOR,
      refusalContrast === null
        ? "(not measured)"
        : `contrast ${refusalContrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
    );

    // The refusal must not have taken the file: the dropzone stays empty, which
    // is what proves nothing was queued for upload.
    check(
      "a refused walkthrough is not selected",
      await page.locator('[data-dropzone="empty"]').isVisible(),
    );

    // Put the page back the way the sections after this one expect it, through
    // the product's own path rather than by resetting the input: choosing a
    // small file clears the refusal, and Remove File clears the choice. That
    // also measures the clear in a real browser, which is where it matters,
    // since a stale panel beside an empty dropzone is the failure mode.
    const smallPath = path.join(oversizedDir, "small.mp4");
    fs.writeFileSync(smallPath, Buffer.alloc(1024));
    await page.locator('input[type="file"]').setInputFiles(smallPath);
    const removeAfterRefusal = page.getByRole("button", {
      name: /remove file/i,
    });
    await removeAfterRefusal.waitFor({ state: "visible", timeout: 5000 });
    check(
      "choosing a good video clears the refusal",
      (await panel.count()) === 0,
    );
    await removeAfterRefusal.click();
    await page
      .locator('[data-dropzone="empty"]')
      .waitFor({ state: "visible", timeout: 5000 });
    await page.evaluate(() => window.scrollTo(0, 0));
  } finally {
    // In the finally, because every waitFor above throws on failure, so the one
    // path where this gate reports a problem was also the path that left the
    // directory behind. Sparse, so this is tidiness rather than disk, but the
    // gate is documented as one people run ten times in a row.
    fs.rmSync(oversizedDir, { recursive: true, force: true });
  }
}

// ─── Manage jobsites (card 86bb0vkqd) ──────────────────────────────────────
//
// PLACEMENT IS LOAD-BEARING, in both directions. This component is mounted
// only on `/` (home.tsx), and this run never returns to `/` after the
// navigation below, so it has to be measured here. It also sits directly ABOVE
// the filter bar, and the open panel is full width, so measuring it earlier
// would push the owner filter down under the popover-containment assertion
// that has already run. Hence: last thing on the home page, and the panel is
// closed again with Done before leaving.
//
// jsdom already proves this component renders the right words. What it cannot
// prove is that three bordered rows, TWO of them refusing with a reason and its
// own 44px control and one still enabled, fit a 390px column. The mix is what
// makes the assertions mean anything: an all-refusing fixture cannot tell a
// working guard from a component that refuses everything.
{
  const toggle = page.getByRole("button", { name: /manage projects/i });
  const toggleBox = await toggle.boundingBox();
  check(
    `the Manage Projects toggle is a real touch target`,
    Boolean(
      toggleBox &&
      toggleBox.height >= MIN_TOUCH_TARGET_PX &&
      toggleBox.x >= 0 &&
      toggleBox.x + toggleBox.width <= VIEWPORT.width,
    ),
    toggleBox
      ? `(${toggleBox.width.toFixed(0)}x${toggleBox.height.toFixed(0)} at x=${toggleBox.x.toFixed(0)})`
      : "(not found)",
  );

  await toggle.click();
  // Wait on the rows, not on a stopwatch. `count()` does NOT auto-wait, and
  // these rows arrive through a routed fetch plus a render, so a fixed sleep is
  // a race: on a loaded machine the count reads 0 and the predicates below go
  // vacuously true. Same hazard the Dropbox block further down calls out.
  await page
    .getByRole("button", { name: /^remove$/i })
    .first()
    .waitFor({ state: "visible", timeout: 10000 });
  await page.screenshot({ path: `${OUT}/12-manage-jobsites.png` });

  check(
    "opening the panel does not push the page sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The fixture makes both refusals reachable on purpose: project 1 is blocked
  // by reports, project 2 by an upload. Before the fixture was corrected, every
  // row looked removable and neither of these existed to measure.
  const removes = page.getByRole("button", { name: /^remove$/i });
  const removeCount = await removes.count();
  check(
    "every jobsite row carries a Remove control",
    removeCount === 3,
    `(${removeCount})`,
  );

  // getAttribute("aria-disabled"), not isDisabled(). Two earlier versions of
  // this comment gave reasons that were MEASURED FALSE, so here is what was
  // actually observed on the playwright this machine runs (1.56.0):
  // isDisabled() returns TRUE for an aria-disabled control, and such a control
  // also fails the actionability check, so .tap() on one times out after 30s
  // with "element is not enabled".
  //
  // Reading the attribute is still the right call, because it is
  // version-independent and this file must survive a playwright bump it does
  // not pin. But note the real constraint it implies: this browser gate
  // structurally CANNOT tap these controls without force, so the answer to a
  // refused tap (focus moving to the reason) is pinned in
  // project-management.test.tsx rather than here.
  const states = [];
  for (let i = 0; i < removeCount; i += 1) {
    const b = removes.nth(i);
    states.push({
      ariaDisabled: await b.getAttribute("aria-disabled"),
      describedBy: await b.getAttribute("aria-describedby"),
      box: await b.boundingBox(),
    });
  }
  // Every predicate below carries the POPULATION SIZE, because `.every()` on an
  // empty array is true. Without it, reverting the fixture correction prints one
  // FAIL for the count and three PASSes for a panel nothing was measured in,
  // which is the exact false green this pass exists to remove.
  check(
    "two jobsites refuse removal and one allows it",
    states.length === 3 &&
      states.filter((s) => s.ariaDisabled === "true").length === 2 &&
      states.filter((s) => s.ariaDisabled !== "true").length === 1,
    `(${states.map((s) => s.ariaDisabled ?? "false").join(", ")})`,
  );

  // A refusal the PM cannot read is the same as a control that does nothing.
  check(
    "every refusing Remove names the reason it refuses",
    states.filter((s) => s.ariaDisabled === "true").length === 2 &&
      states
        .filter((s) => s.ariaDisabled === "true")
        .every((s) => Boolean(s.describedBy)),
    `(describedby: ${states.map((s) => s.describedBy ?? "none").join(", ")})`,
  );

  check(
    "every Remove is a real touch target, refusing or not",
    states.length === 3 &&
      states.every(
        (s) =>
          s.box &&
          s.box.height >= MIN_TOUCH_TARGET_PX &&
          s.box.width >= MIN_TOUCH_TARGET_PX &&
          s.box.x >= 0 &&
          s.box.x + s.box.width <= VIEWPORT.width,
      ),
    `(${states.map((s) => (s.box ? `${s.box.width.toFixed(0)}x${s.box.height.toFixed(0)}` : "none")).join(", ")})`,
  );

  // THE TAP HAS TO REACH THE CONTROL, and then the control has to ANSWER it.
  // Only the first half lives here: computed style in a real browser is the
  // only place "the touch was delivered" exists, and a vitest test stays green
  // with the pointer-events utility put back. The ANSWER, focus moving to the
  // reason, is pinned in project-management.test.tsx, where jsdom can hold it.
  //
  // Worth stating why delivery alone is not the point, because the first
  // version of this work got it wrong: both elevate utilities exclude
  // aria-disabled controls, so no press tint can fire on these no matter what
  // pointer events do. Delivering the tap only matters because the handler
  // answers it.
  const pointerEvents = await removes.evaluateAll((els) =>
    els.map((el) => getComputedStyle(el).pointerEvents),
  );
  check(
    "a refusing Remove still receives the tap rather than swallowing it",
    pointerEvents.length === 3 && pointerEvents.every((v) => v !== "none"),
    `(${pointerEvents.join(", ")})`,
  );

  // The escape hatch from "I cannot remove this" to the reports that block it.
  const show = page
    .getByRole("button", { name: /show these reports/i })
    .first();
  const showBox = await show.boundingBox();
  check(
    "the route out of a refusal is a real touch target",
    Boolean(
      showBox &&
      showBox.height >= MIN_TOUCH_TARGET_PX &&
      showBox.x >= 0 &&
      showBox.x + showBox.width <= VIEWPORT.width,
    ),
    showBox
      ? `(${showBox.width.toFixed(0)}x${showBox.height.toFixed(0)} at x=${showBox.x.toFixed(0)})`
      : "(not found)",
  );

  // A long jobsite name a PM typed is the thing most likely to break the row,
  // and the fixture carries one at 46 characters for exactly this.
  check(
    "a long jobsite name does not push the panel sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // THE CONFIRMATION ITSELF, at 390px, which nothing else can measure.
  //
  // The panel's destructive question renders one of two sentences, and the
  // longer one names a count and pluralises around it. jsdom pins the words;
  // only a real browser can say whether the resulting block wraps inside a
  // phone column or pushes the row sideways, and whether the two controls
  // underneath it are still reachable with a thumb. Jobsite 3 is the fixture
  // that carries a non-zero failed count AND the one Remove that is enabled,
  // so it is the only row that can open this.
  const enabledAt = states.findIndex((s) => s.ariaDisabled !== "true");
  check(
    "the panel offers exactly one jobsite whose confirmation can be opened",
    enabledAt !== -1,
    `(index ${enabledAt})`,
  );
  if (enabledAt !== -1) {
    await removes.nth(enabledAt).click();
    const question = page.locator("p", { hasText: /go with it/i }).first();
    await question.waitFor({ state: "visible", timeout: 5000 });

    const questionText = (await question.textContent()) ?? "";
    check(
      "the question names how many failed uploads go with the jobsite",
      /\b2 failed uploads\b/.test(questionText),
      `(${questionText.trim().slice(0, 80)})`,
    );

    check(
      "the destructive question wraps inside the phone column",
      !(await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      )),
    );

    const questionBox = await question.boundingBox();
    check(
      "the question stays inside the viewport rather than clipping",
      Boolean(
        questionBox &&
        questionBox.x >= 0 &&
        questionBox.x + questionBox.width <= VIEWPORT.width,
      ),
      questionBox
        ? `(${questionBox.width.toFixed(0)}x${questionBox.height.toFixed(0)} at x=${questionBox.x.toFixed(0)})`
        : "(not found)",
    );

    // Both answers to the question, measured. These are the controls the whole
    // panel exists to offer, and they are the two the closed-panel pass above
    // structurally cannot see.
    // Located through the question, never by name. The two blocked rows keep
    // rendering their own Remove, so a page-wide match answers with row 1's
    // control and every measurement below passes while the destructive button
    // is undersized or off screen.
    const questionId = await question.getAttribute("id");
    const panel = page.locator(`div:has(> p[id="${questionId}"])`);
    const answers = [
      ["cancel", panel.getByRole("button", { name: /^cancel$/i })],
      ["confirm", page.locator(`button[aria-describedby="${questionId}"]`)],
    ];
    check(
      "the measured confirm control is the one the question describes",
      (await answers[1][1].getAttribute("aria-describedby")) === questionId,
      `(describedby ${(await answers[1][1].getAttribute("aria-describedby")) ?? "none"}, question ${questionId ?? "none"})`,
    );
    const answerBoxes = [];
    for (const [name, locator] of answers) {
      answerBoxes.push([name, await locator.boundingBox()]);
    }
    check(
      "both answers to the question are real touch targets",
      answerBoxes.length === 2 &&
        answerBoxes.every(
          ([, box]) =>
            box &&
            box.height >= MIN_TOUCH_TARGET_PX &&
            box.width >= MIN_TOUCH_TARGET_PX &&
            box.x >= 0 &&
            box.x + box.width <= VIEWPORT.width,
        ),
      `(${answerBoxes.map(([n, b]) => (b ? `${n} ${b.width.toFixed(0)}x${b.height.toFixed(0)}` : `${n} none`)).join(", ")})`,
    );

    await page.screenshot({ path: `${OUT}/12-remove-confirm.png` });

    // Back out, so the closing check below still measures what it always did.
    await page
      .getByRole("button", { name: /^cancel$/i })
      .first()
      .click();
    await page.waitForTimeout(200);
    check(
      "cancelling the question returns the row to its Remove control",
      (await removes.count()) === 3,
      `(${await removes.count()})`,
    );
  }

  await page.getByRole("button", { name: /^done$/i }).click();
  await page.waitForTimeout(200);
  check(
    "closing the panel returns to the bare toggle",
    (await page.getByRole("button", { name: /manage projects/i }).count()) ===
      1 && (await removes.count()) === 0,
  );
}

// ─── The report detail page, now that it is editable (card 86bb0vk6y) ───────
//
// Everything below is what jsdom cannot answer: whether a control a PM has to
// hit one-handed on a phone is actually big enough, and whether the form fits
// on the screen once it is open.

await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
await page
  .getByRole("button", { name: /edit the executive summary/i })
  .waitFor({ state: "visible", timeout: 15000 });
await page.screenshot({ path: `${OUT}/05-detail.png` });

for (const name of [
  /edit the executive summary/i,
  /edit the action items/i,
  /edit the overall status and date/i,
  /edit finding 1/i,
]) {
  const box = await page.getByRole("button", { name }).first().boundingBox();
  const ok =
    box &&
    box.height >= MIN_TOUCH_TARGET_PX &&
    box.width >= MIN_TOUCH_TARGET_PX &&
    box.x >= 0 &&
    box.x + box.width <= VIEWPORT.width;
  check(
    // .source, not String(regex). A character class of "/" and "i" strips the
    // delimiters AND every letter i in the label, which printed "edt the
    // executve summary" in a passing run and read like a broken assertion.
    `"${name.source}" is a real touch target`,
    Boolean(ok),
    box
      ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
      : "(not found)",
  );
}

await page.getByRole("button", { name: /edit the executive summary/i }).click();
await page.waitForTimeout(200);
await page.screenshot({ path: `${OUT}/06-summary-edit.png` });

// A Save that is dead with no stated reason is how someone retypes the same
// paragraph twice trying to work out what is wrong with it.
check(
  "an unchanged summary disables Save and says why, on screen",
  (await page.getByRole("button", { name: /save summary/i }).isDisabled()) &&
    (await page.getByText(/no changes to save/i).isVisible()),
);

for (const [label, locator] of [
  ["summary textarea", page.getByRole("textbox").first()],
  ["save button", page.getByRole("button", { name: /save summary/i })],
  ["cancel button", page.getByRole("button", { name: /^cancel$/i })],
]) {
  const box = await locator.boundingBox();
  const ok =
    box &&
    box.height >= MIN_TOUCH_TARGET_PX &&
    box.x >= 0 &&
    box.x + box.width <= VIEWPORT.width;
  check(
    `${label} is usable at ${VIEWPORT.width}px`,
    Boolean(ok),
    box
      ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
      : "(not found)",
  );
}

await page.getByRole("textbox").first().fill("The east bay slab is cured.");
await page.getByRole("button", { name: /save summary/i }).click();
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/07-summary-saved.png` });

check(
  "saving the summary sends only that field and shows the new text",
  patchRequests.some(
    (r) =>
      r.path === "/api/reports/12" &&
      r.body.summary === "The east bay slab is cured." &&
      typeof r.body.expected_revision === "number",
  ) && (await page.getByText("The east bay slab is cured.").isVisible()),
  `(sent ${JSON.stringify(patchRequests.map((r) => r.body))})`,
);

// The revision is what a general contractor reads off the PDF to tell two
// copies apart, so the PM has to be able to see which one they are about to
// hand over.
check(
  "the page shows the revision the next downloaded PDF will carry",
  await page.getByText(/^2, edited/).isVisible(),
);

// ─── Rename a jobsite, and Dropbox delivery (card 86bb0vkqd) ───────────────
//
// PLACEMENT, both bounds load-bearing. Not before this line: the summary flow
// above reads `getByRole("textbox").first()` twice, and an open rename editor
// would win that locator. Not after the delete-finding flow below either: that
// flow uses a bare /^cancel$/i button name, and rename's own Cancel is named
// exactly "Cancel", which makes the locator ambiguous under strict mode.
// Rename is therefore opened and CLOSED again inside this block.
//
// Rename is measured BEFORE the Dropbox push, deliberately: the push triggers a
// refetch that re-renders this whole column with a new report object, and a
// boundingBox() read that straddles it measures neither state.
{
  const renameOpen = page.getByRole("button", { name: /^rename$/i });
  const renameBox = await renameOpen.boundingBox();
  check(
    "the Rename control is a real touch target",
    Boolean(
      renameBox &&
      renameBox.height >= MIN_TOUCH_TARGET_PX &&
      renameBox.width >= MIN_TOUCH_TARGET_PX &&
      renameBox.x >= 0 &&
      renameBox.x + renameBox.width <= VIEWPORT.width,
    ),
    renameBox
      ? `(${renameBox.width.toFixed(0)}x${renameBox.height.toFixed(0)} at x=${renameBox.x.toFixed(0)})`
      : "(not found)",
  );

  await renameOpen.click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/13-rename.png` });

  // The consequences block is the reason this card cares about rename at all.
  // The fixture now puts 3 reports on project 1 and a delivered Dropbox copy on
  // this report, which is what makes the LONGEST variant render: without those
  // the shortest one renders and this measures the easy case.
  // The one fixture value in this pass that nothing observed. Without an
  // assertion, deleting `added_on` again returns the page to rendering no Added
  // chip, silently, which is how it went unnoticed for a month.
  check(
    "a finding carries the day it was added",
    await page
      .getByText(/^Added/)
      .first()
      .isVisible(),
  );

  check(
    "the rename consequences say what the rename reaches",
    (await page.getByText(/all 3 of its reports/i).isVisible()) &&
      (await page.getByText(/filed under the wrong jobsite/i).isVisible()) &&
      (await page.getByText(/dropbox keeps the copy/i).isVisible()),
  );

  check(
    "the longest consequences block does not push the page sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // Save is refused while the name is unchanged, and the refusal is on screen.
  // The wiring half of this is what the shared primitives cannot give you: a
  // reason a sighted PM can read is not the same as a reason a screen reader
  // can reach, and this control has to do both.
  // Scoped to the rename form. Its Save is named just "Save", and the page
  // also carries "Save Summary" and "Save Finding"; an unscoped /^save$/i is
  // one copy change away from resolving to the wrong control.
  const renameForm = page
    .locator("form")
    .filter({ has: page.getByLabel(/project name/i) });
  const save = renameForm.getByRole("button", { name: /^save$/i });
  check(
    "the refused Save names the reason it refuses",
    Boolean(await save.getAttribute("aria-describedby")),
    `(aria-disabled=${await save.getAttribute("aria-disabled")}, describedby=${(await save.getAttribute("aria-describedby")) ?? "NONE"})`,
  );

  check(
    "the refused Save still receives the tap rather than swallowing it",
    (await save.evaluate((el) => getComputedStyle(el).pointerEvents)) !==
      "none",
    `(${await save.evaluate((el) => getComputedStyle(el).pointerEvents)})`,
  );

  const saveBox = await save.boundingBox();
  check(
    "the Save control is a real touch target while refusing",
    Boolean(
      saveBox &&
      saveBox.height >= MIN_TOUCH_TARGET_PX &&
      saveBox.x >= 0 &&
      saveBox.x + saveBox.width <= VIEWPORT.width,
    ),
    saveBox
      ? `(${saveBox.width.toFixed(0)}x${saveBox.height.toFixed(0)})`
      : "(not found)",
  );

  await renameForm.getByRole("button", { name: /^cancel$/i }).click();
  await page.waitForTimeout(200);
  check(
    "cancelling rename closes the editor",
    (await page.getByLabel(/project name/i).count()) === 0,
  );
}

{
  // Re-filing a report, card 86bb0vkvw. Nothing else measures this control:
  // jsdom has no layout, so the component suite proves a class token survives
  // twMerge and nothing about the geometry a thumb meets.
  //
  // TWO fixtures, because the two halves are different product rules. The
  // detail fixture arrives DELIVERED, which is the state a move is refused in,
  // and that refusal is worth measuring on its own. The open section then needs
  // a report Dropbox has not received, so the fixture is flipped and put back,
  // the same way the folder-link section below borrows and restores it.
  const openMove = page.getByRole("button", {
    name: /move the report .* to another jobsite/i,
  });
  const openBox = await openMove.boundingBox();
  check(
    "the Move control is a real touch target",
    Boolean(
      openBox &&
      openBox.height >= MIN_TOUCH_TARGET_PX &&
      openBox.x >= 0 &&
      openBox.x + openBox.width <= VIEWPORT.width,
    ),
    openBox
      ? `(${openBox.width.toFixed(0)}x${openBox.height.toFixed(0)} at x=${openBox.x.toFixed(0)})`
      : "(not found)",
  );

  // Told apart from Rename by more than the words inside them, which is the
  // defect card 86bbhdt30 shipped a fix for on the panel below.
  const renameBox = await page
    .getByRole("button", { name: /^rename$/i })
    .boundingBox();
  check(
    "Move and Rename are not two identical chips in one row",
    Boolean(openBox && renameBox && openBox.width !== renameBox.width),
    openBox && renameBox
      ? `(move ${openBox.width.toFixed(0)}, rename ${renameBox.width.toFixed(0)})`
      : "(not found)",
  );

  // THE INVERSE OF WHAT THIS ASSERTED BEFORE API 0.24.0, when a delivered
  // report had the control switched off. The server accepts the move now and
  // records the copy left behind, so an offered control is the correct state
  // and a disabled one would be the defect.
  check(
    "a delivered report is offered the move rather than refused",
    await openMove.isEnabled(),
  );

  // THE WARNING, ON THE STEP THAT PRECEDES THE TAP. It is the informed half of
  // an operation nothing can undo, and it is the reason the control may be
  // offered at all. A browser is the only place to check it is actually
  // reachable: a jsdom test can find text in a tree that is scrolled off a
  // 390px screen or clipped by a parent.
  await openMove.click();
  await page.getByRole("combobox").click();
  await page.getByRole("option").first().click();
  await page.getByRole("button", { name: /review move/i }).click();
  const staysWarning = page.getByText(/stays in the old jobsite's folder/i);
  check(
    "the confirm step says the delivered copy stays behind",
    await staysWarning.isVisible(),
  );
  const warnBox = await staysWarning.boundingBox();
  check(
    "and that warning fits the screen rather than running off it",
    Boolean(
      warnBox && warnBox.x >= 0 && warnBox.x + warnBox.width <= VIEWPORT.width,
    ),
    warnBox
      ? `(${warnBox.width.toFixed(0)} wide at x=${warnBox.x.toFixed(0)})`
      : "(not found)",
  );
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });

  // Now the undelivered half.
  const deliveredSync = REPORT_DETAIL.dropbox_sync;
  REPORT_DETAIL = {
    ...REPORT_DETAIL,
    dropbox_sync: {
      state: "pending",
      synced_at: null,
      has_stale_copy: false,
      next_attempt_at: null,
      can_push: false,
      push_unavailable_reason: "Already queued.",
    },
  };
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
  await openMove.click();
  await page.waitForTimeout(200);

  const review = page.getByRole("button", { name: /review move/i });
  check(
    "the review control says why it is off before a jobsite is chosen",
    (await review.getAttribute("aria-disabled")) === "true" &&
      Boolean(await review.getAttribute("aria-describedby")),
    `(aria-disabled=${await review.getAttribute("aria-disabled")}, describedby=${(await review.getAttribute("aria-describedby")) ?? "NONE"})`,
  );

  // The dim is what a sighted PM reads. index.css excludes aria-disabled from
  // both press utilities, so without it a full-contrast 44px control answers a
  // tap with nothing at all.
  check(
    "the switched-off review control is visibly dimmed",
    (await review.evaluate((el) => Number(getComputedStyle(el).opacity))) < 1,
    `(opacity ${await review.evaluate((el) => getComputedStyle(el).opacity)})`,
  );

  const trigger = page.getByRole("combobox").first();
  const triggerBox = await trigger.boundingBox();
  check(
    "the jobsite selector is a real touch target",
    Boolean(
      triggerBox &&
      triggerBox.height >= MIN_TOUCH_TARGET_PX &&
      triggerBox.x >= 0 &&
      triggerBox.x + triggerBox.width <= VIEWPORT.width,
    ),
    triggerBox
      ? `(${triggerBox.width.toFixed(0)}x${triggerBox.height.toFixed(0)})`
      : "(not found)",
  );

  check(
    "opening the move section does not push the page sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // ---- the copies left behind, which is the widest text this panel can hold.
  //
  // A Dropbox path is a slug with NO SPACES, so word-boundary wrapping finds
  // nowhere to break it and the PAGE scrolls sideways instead of the path
  // wrapping inside its own block. That is invisible to jsdom, which has no
  // layout, and it is the exact failure `break-all` rather than `break-words`
  // exists to prevent here. Measured against a deliberately long jobsite name,
  // because the realistic ones are short enough to pass by accident.
  const withoutAbandoned = REPORT_DETAIL.abandoned_copies;
  REPORT_DETAIL = {
    ...REPORT_DETAIL,
    dropbox_sync: deliveredSync,
    abandoned_copies: [
      {
        path: "perrys-cypress-wood-north-approach-staging-yard-1/perrys-cypress-wood-north-approach-staging-yard-report-12.pdf",
        delivered_at: "2026-08-20T10:00:00.000Z",
        abandoned_at: "2026-08-29T10:00:00.000Z",
      },
    ],
  };
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });

  const abandonedPath = page.getByText(/perrys-cypress-wood-north-approach/i);
  check(
    "a copy left in another jobsite's folder is named on the panel",
    await abandonedPath.isVisible(),
  );
  const pathBox = await abandonedPath.boundingBox();
  check(
    "the abandoned path wraps inside its block rather than off the screen",
    Boolean(
      pathBox && pathBox.x >= 0 && pathBox.x + pathBox.width <= VIEWPORT.width,
    ),
    pathBox
      ? `(${pathBox.width.toFixed(0)} wide at x=${pathBox.x.toFixed(0)})`
      : "(not found)",
  );
  check(
    "and the panel with it does not push the page sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );
  // The heading says what to DO, not only what happened. The only resolution is
  // a person deleting the file in Dropbox, so a block that reported the problem
  // without naming who can fix it would be a warning nobody can action.
  check(
    "the block says this app cannot remove it and a person can",
    await page.getByText(/you can, from Dropbox/i).isVisible(),
  );

  // Put the fixture back, or every section after this one measures a report
  // whose delivery state this one invented.
  REPORT_DETAIL = {
    ...REPORT_DETAIL,
    dropbox_sync: deliveredSync,
    abandoned_copies: withoutAbandoned,
  };
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
}

{
  // Dropbox delivery. The panel rendered NOTHING before the fixture carried a
  // dropbox_sync, so none of this was reachable.
  const push = page.getByRole("button", { name: /send (again|to dropbox)/i });
  const pushBox = await push.boundingBox();
  check(
    "the Dropbox control is a real touch target",
    Boolean(
      pushBox &&
      pushBox.height >= MIN_TOUCH_TARGET_PX &&
      pushBox.x >= 0 &&
      pushBox.x + pushBox.width <= VIEWPORT.width,
    ),
    pushBox
      ? `(${pushBox.width.toFixed(0)}x${pushBox.height.toFixed(0)} at x=${pushBox.x.toFixed(0)})`
      : "(not found)",
  );

  check(
    "the delivery panel does not push the page sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The folder link. A LINK, not a button, and asserted as one on purpose:
  // `role="link"` is what separates `Button asChild` wrapping an anchor from a
  // `Button` with an onClick, and only the anchor survives a popup blocker after
  // an await. It is also outside every other check in this file, because
  // interaction-feedback.test.ts and the feedback section below both measure a
  // synthetic harness of <button> elements and the push check above queries
  // role="button".
  const folderLink = page.getByRole("link", {
    name: /open the jobsite folder/i,
  });
  await folderLink.waitFor({ state: "visible", timeout: 5000 });

  const linkBox = await folderLink.boundingBox();
  check(
    "the folder link is a real touch target and fits the screen",
    Boolean(
      linkBox &&
      linkBox.height >= MIN_TOUCH_TARGET_PX &&
      linkBox.x >= 0 &&
      linkBox.x + linkBox.width <= VIEWPORT.width,
    ),
    linkBox
      ? `(${linkBox.width.toFixed(0)}x${linkBox.height.toFixed(0)} at x=${linkBox.x.toFixed(0)})`
      : "(not found)",
  );

  // The href, read off the DOM. This is what the `default: json([])` fixture arm
  // would have broken silently: React omits an href whose value is undefined, so
  // the control would still be found by text and would not be a link at all.
  const href = await folderLink.getAttribute("href");
  check(
    "the folder link actually carries the address it was given",
    href === DROPBOX_FOLDER_URL,
    `(${href ?? "NO HREF"})`,
  );

  check(
    "the folder link opens in a new tab without handing over the session",
    (await folderLink.getAttribute("target")) === "_blank" &&
      (await folderLink.getAttribute("rel"))?.includes("noopener") === true,
    `(target=${await folderLink.getAttribute("target")}, rel=${await folderLink.getAttribute("rel")})`,
  );

  // The link sits ABOVE the push control, which is the placement decision this
  // panel was reviewed on: a PM's second question is "can I see what they have"
  // and the recovery control is disabled in five of six states. Measured rather
  // than asserted in prose, because appending the row at the bottom is the path
  // of least resistance and nothing else here would notice.
  check(
    "the folder link is placed above the recovery control",
    Boolean(linkBox && pushBox && linkBox.y < pushBox.y),
    linkBox && pushBox
      ? `(link y=${linkBox.y.toFixed(0)}, push y=${pushBox.y.toFixed(0)})`
      : "(not found)",
  );

  await push.click();

  // WAIT ON STATE, NOT ON TIME. The mutation's onSuccess fires an invalidate it
  // does not await, so there are three observable moments and the middle one is
  // a panel that contradicts itself: the live region already says "Queued"
  // while the panel still reads the old state and the button is still enabled.
  // A fixed timeout lands in whichever one the machine feels like.
  await push.waitFor({ state: "attached" });
  await page.waitForFunction(
    () => {
      const b = [...document.querySelectorAll("button")].find((el) =>
        /send (again|to dropbox)/i.test(el.textContent ?? ""),
      );
      // The missing-button case has to be FALSE, explicitly. An earlier version
      // read `b?.getAttribute("disabled") !== null`, and on a missing button
      // that is `undefined !== null`, which is true: the wait would satisfy
      // instantly if the panel disappeared, and every assertion after it would
      // measure a page with no panel and pass. Raised by review.
      if (!b) return false;
      return b.disabled === true;
    },
    { timeout: 10000 },
  );
  await page.screenshot({ path: `${OUT}/14-dropbox-queued.png` });

  check(
    "after a push the control refuses, and says why on screen",
    Boolean(await push.getAttribute("aria-describedby")) ||
      (await page.getByText(/already queued/i).isVisible()),
    `(describedby=${(await push.getAttribute("aria-describedby")) ?? "none"})`,
  );

  check(
    "the queued panel still does not push the page sideways",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );
}

{
  // THE FOLDER LINK'S FAILURE ARM, which is the one that shipped wrong.
  //
  // This arm is taller than the row, so it moves the recovery control below it
  // down, and the version that shipped put its Retry at the BOTTOM: measured on
  // the deployed build, Send again went from y=1703 to y=1727 while Retry
  // occupied 1671 to 1715, so Retry lay across the box Send again had just
  // vacated. A thumb already travelling toward Send again pressed Retry.
  //
  // WHY IT WAS MISSED, stated correctly, because the first version of this
  // comment claimed the other two arms had been measured and only one had. The
  // RESOLVED arm was measured before release. The resolving arm was not, and
  // still is not by this section: the fixture answers the folder-link POST
  // immediately, so that arm is never on screen long enough to read. The
  // component's claim that resolving and resolved are the same 44px row is
  // pinned by the vitest sibling, on the class rather than on the geometry.
  //
  // The invariant asserted here is NOT that Send again holds still. That cannot
  // be made to hold: the arm's height is a wrapped sentence, so any reserved
  // number is right at one width and wrong at the next. It is that nothing which
  // responds to a press sits at the bottom of this arm, which holds at any width
  // and for any message. That is a claim about the ARM's own growth and not
  // about absolute position; the component records the bound and why the
  // stronger version is false.
  //
  // MEASURED IN THE STATE WHERE THE DEFECT IS POSSIBLE. The section above ends
  // by pressing Send again, which leaves the fixture queued and the control
  // natively disabled, and an unpressable control cannot be mis-tapped: the
  // whole invariant would have been asserted about a button nobody can reach.
  // So the sync goes back to the pushable shape first.
  //
  // Every reading is taken on its own navigation, which is the only way to reach
  // this arm at all: the resolved query is fresh for ten minutes and no
  // interaction on the page can make it fail. Two things make readings from
  // different navigations comparable, and both are asserted rather than assumed:
  // the scroll offset, and an anchor box above the row.
  REPORT_DETAIL = { ...REPORT_DETAIL, dropbox_sync: DROPBOX_SYNC_PUSHABLE };

  const PANEL_ANCHOR = "section:has([data-dropbox-push]) h2";
  const readPanel = async () => {
    const box = (locator) => locator.boundingBox().catch(() => null);
    return {
      scrollY: await page.evaluate(() => window.scrollY),
      anchor: await box(page.locator(PANEL_ANCHOR)),
      push: await box(page.locator("[data-dropbox-push]")),
      link: await box(
        page.getByRole("link", { name: /open the jobsite folder/i }),
      ),
      // BY HANDLE. The by-name lookup is what this file already records as
      // unsafe page-wide: a second control named Retry threw a strict-mode
      // violation here once, and a throw reads as "not measured" rather than as
      // a failure. The count-based absence check further down deliberately
      // keeps the role query, because "no button named Retry anywhere" is a
      // broader claim than "this handle is gone".
      retry: await box(page.locator(FOLDER_RETRY)),
      row: await box(
        page
          .locator("[data-dropbox-push]")
          .locator("..")
          .locator("..")
          .locator("div.min-h-11"),
      ),
    };
  };

  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
  await page
    .getByRole("link", { name: /open the jobsite folder/i })
    .waitFor({ state: "visible", timeout: 5000 })
    .catch(() => {});
  const resolved = await readPanel();

  check(
    "the resolved row was measured at all, before anything is compared to it",
    Boolean(resolved.link && resolved.push && resolved.anchor && resolved.row),
    `(link=${resolved.link ? "yes" : "NO"}, push=${resolved.push ? "yes" : "NO"}, anchor=${resolved.anchor ? "yes" : "NO"}, row=${resolved.row ? "yes" : "NO"})`,
  );

  // FOUR SHAPES, because the arm has four and only one of them was measured.
  // Measured lengths of the sentences the component can render: generic 44,
  // `no_folder_yet` 49, `folder_unknown` 49, `folder_missing` 62. The generic
  // one fits a line; the others wrap to two, which is the case the component's
  // argument against a reserved height rests on and which nothing exercised.
  // `folder_missing` is the longest and therefore the one that says how far
  // this row can grow: at 97 characters an earlier draft of it took a THIRD
  // line and moved the recovery control 1078 to 1082, which is what the pair of
  // position checks below exists to refuse. `folder_unknown` and
  // `folder_missing` render NO Retry at all, so those arms are text only and
  // the recovery control should not move by a single pixel.
  const SHAPES = [
    {
      label: "the generic failure",
      body: { error: "Dropbox did not answer." },
      status: 502,
      sentence: /could not get a link to the folder/i,
      expectRetry: true,
    },
    {
      label: "the longer sentence that wraps",
      body: { error: "nothing there", reason: "no_folder_yet" },
      status: 409,
      sentence: /nothing has reached dropbox/i,
      expectRetry: true,
    },
    {
      label: "the failure that can never clear",
      body: { error: "cannot work out the folder", reason: "folder_unknown" },
      status: 409,
      sentence: /folder link is not available/i,
      expectRetry: false,
    },
    {
      // The jobsite folder is gone from Dropbox. Same no-Retry arm as the one
      // above and a DIFFERENT sentence, which is why it is measured rather
      // than assumed covered: at 97 characters it is twice the length of any
      // other and it is the one that decides how many lines this row can grow
      // to at 390px.
      label: "the folder that is gone from Dropbox",
      body: {
        error:
          "This jobsite's folder was moved, renamed or deleted in Dropbox.",
        reason: "folder_missing",
      },
      status: 409,
      // THE WHOLE SENTENCE, second clause included. Matching the first clause
      // alone would stay green if the clause naming the delivered copy were
      // deleted, and that clause is what stops this row contradicting the
      // delivery date two rows above it.
      sentence:
        /this jobsite's folder was moved, renamed or deleted in dropbox/i,
      expectRetry: false,
    },
  ];

  for (const shape of SHAPES) {
    failFolderLink = { status: shape.status, body: shape.body };
    openDeliberateWindow(shape.status);
    await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
    // BY HANDLE, NOT BY WORDS, and this is not a style preference. The failure
    // sentence is deliberately on screen twice since the row began announcing
    // itself: once here and once in the permanently mounted region a screen
    // reader hears. `getByText` matches both, which is a strict-mode violation,
    // and the `.catch(() => null)` below turns that into "not found" rather
    // than into a failure anyone can read. Worse, the wait above would stop
    // waiting for this arm to paint at all, and every geometric reading after
    // it would be taken against a row that may still be resolving.
    await page
      .locator(VISIBLE_REASON)
      .waitFor({ state: "visible", timeout: 5000 })
      .catch(() => {});
    const failed = await readPanel();
    const reason = await page
      .locator(VISIBLE_REASON)
      .boundingBox()
      .catch(() => null);
    // The words are still checked, just separately from the geometry, so
    // moving to a handle did not quietly stop asserting what it says.
    const reasonText = await page
      .locator(VISIBLE_REASON)
      .textContent()
      .catch(() => null);
    check(
      `${shape.label}: the visible reason says what this failure means`,
      Boolean(reasonText && shape.sentence.test(reasonText)),
      reasonText ? `("${reasonText.trim().slice(0, 60)}")` : "(not found)",
    );

    // WHAT A SCREEN READER IS TOLD, in the arm where it is told anything at
    // all. COUNTED rather than read off a null box: a null comes back for an
    // absent element, a present-but-unlaid-out one, and a selector that matched
    // more than one and threw, and an assertion on null goes green for all
    // three. A count separates absence from a failure to measure.
    const regionCount = await page.locator(ANNOUNCEMENT).count();
    const regionText =
      (await page
        .locator(ANNOUNCEMENT)
        .first()
        .textContent()
        .catch(() => null)) ?? "";
    // THE ATTRIBUTE, NOT ONLY THE TEXT. An earlier version counted the element
    // and read its words, which a plain paragraph satisfies: deleting
    // `aria-live` left it green while nothing was announced at all.
    //
    // NAMED FOR WHAT IT PROVES, which is less than "the failure is announced".
    // This reads a settled page, so a region mounted already carrying its first
    // message would satisfy it while breaking the one property that makes an
    // announcement happen. Node continuity across the transition is the unit
    // tests' job and they do it directly, by holding the same element across an
    // empty-to-failed change; what this adds is that the thing in the real
    // browser is a live region at all, and that there is exactly one of it.
    const regionLive = await page
      .locator(ANNOUNCEMENT)
      .first()
      .getAttribute("aria-live")
      .catch(() => null);
    check(
      `${shape.label}: the reason reaches exactly one polite live region`,
      regionCount === 1 &&
        regionLive === "polite" &&
        shape.sentence.test(regionText),
      `(${regionCount} region(s), aria-live=${regionLive ?? "MISSING"}, "${regionText.trim().slice(0, 60)}")`,
    );

    check(
      `${shape.label}: the panel above the row did not move, so the two readings compare`,
      Boolean(
        resolved.anchor &&
        failed.anchor &&
        resolved.scrollY === 0 &&
        failed.scrollY === 0 &&
        Math.abs(resolved.anchor.y - failed.anchor.y) < 1,
      ),
      `(anchor ${resolved.anchor?.y?.toFixed(0)} -> ${failed.anchor?.y?.toFixed(0)}, scroll ${resolved.scrollY} -> ${failed.scrollY})`,
    );

    check(
      `${shape.label}: the reason is on screen and inside the panel`,
      Boolean(
        reason &&
        reason.height > 0 &&
        reason.x >= 0 &&
        reason.x + reason.width <= VIEWPORT.width,
      ),
      reason
        ? `(${reason.width.toFixed(0)}x${reason.height.toFixed(0)} at x=${reason.x.toFixed(0)}, ${Math.round(reason.height / 16)} line(s))`
        : "(not found)",
    );

    if (shape.expectRetry) {
      // AND IT IS STILL A FULL-WIDTH BAR, which is the half of this row's
      // appearance that did NOT change and is load-bearing for everything
      // above. Narrowing it was considered and measured out: the label morphs
      // from Retry to Retrying… and the base string's icon sizing outranks the
      // spinner's own, so a content-width control would roughly double under
      // the finger that just pressed it. Fill is what tells it apart from Send
      // again; width is what keeps it still.
      check(
        `${shape.label}: the Retry still spans the row, so it cannot resize under a thumb`,
        Boolean(
          failed.retry &&
          resolved.push &&
          Math.abs(failed.retry.width - resolved.push.width) < 2,
        ),
        failed.retry && resolved.push
          ? `(retry ${failed.retry.width.toFixed(0)}px, send again ${resolved.push.width.toFixed(0)}px)`
          : "(not found)",
      );

      check(
        `${shape.label}: the Retry is a full-size target that fits the width`,
        Boolean(
          failed.retry &&
          failed.retry.height >= MIN_TOUCH_TARGET_PX - SUBPIXEL_TOLERANCE_PX &&
          failed.retry.x >= 0 &&
          failed.retry.x + failed.retry.width <= VIEWPORT.width,
        ),
        failed.retry
          ? `(${failed.retry.width.toFixed(0)}x${failed.retry.height.toFixed(1)} at x=${failed.retry.x.toFixed(0)})`
          : "(not found)",
      );

      // The positive half of the design: the control inherits the position the
      // resolved link held, so a thumb reaching for the link finds a control
      // where it expected one. Two pixels rather than equality, because both
      // boxes are fractional.
      check(
        `${shape.label}: the Retry takes the position the folder link had`,
        Boolean(
          failed.retry &&
          resolved.link &&
          reason &&
          Math.abs(failed.retry.y - resolved.link.y) < 2 &&
          failed.retry.y < reason.y,
        ),
        failed.retry && resolved.link && reason
          ? `(retry y=${failed.retry.y.toFixed(0)}, link y=${resolved.link.y.toFixed(0)}, reason y=${reason.y.toFixed(0)})`
          : "(not found)",
      );
    } else {
      // COUNTED, not read off a null box. `boundingBox().catch(() => null)`
      // returns null for three different reasons: no control exists, one exists
      // but is not laid out, and the name lookup matched more than one element
      // and threw a strict-mode violation. An assertion on null goes green on all
      // three, which is the hollow shape this file warns about elsewhere and
      // which a second page-wide Retry has already caused once here. A count
      // distinguishes absence from a failure to measure. Raised by review.
      const retryCount = await page
        .getByRole("button", { name: /^retry$/i })
        .count();
      // THE ARM THE ANNOUNCEMENT MATTERS MOST IN. No Retry means no
      // `aria-describedby`, so before the region existed this reason reached a
      // screen reader through nothing at all, permanently, with no control to
      // discover. The generic check above already asserts it; this records why
      // this shape is the one that proves the feature rather than decorates it.
      check(
        `${shape.label}: offers no control at all, so nothing can move under a thumb`,
        retryCount === 0,
        `(${retryCount} Retry control(s) on the page)`,
      );
      check(
        `${shape.label}: leaves the recovery control exactly where it was`,
        Boolean(
          resolved.push &&
          failed.push &&
          Math.abs(failed.push.y - resolved.push.y) < 1,
        ),
        resolved.push && failed.push
          ? `(${resolved.push.y.toFixed(0)} -> ${failed.push.y.toFixed(0)})`
          : "(not found)",
      );
    }

    // THE DISPLACEMENT EQUALS THE ROW'S OWN GROWTH, which is the falsifiable
    // form of what an earlier version of this section asserted. That version
    // read `failedPush.y >= resolvedPush.y`, which cannot fail: the row floors
    // at 44px and the failure arm is never shorter, so the control can only move
    // down, and the check passed identically on the implementation that shipped
    // the defect. This one goes red if anything ELSE in the panel starts moving.
    check(
      `${shape.label}: the recovery control moved by the row's growth and nothing else`,
      Boolean(
        resolved.push &&
        failed.push &&
        resolved.row &&
        failed.row &&
        Math.abs(
          failed.push.y -
            resolved.push.y -
            (failed.row.height - resolved.row.height),
        ) < 1,
      ),
      resolved.push && failed.push && resolved.row && failed.row
        ? `(push +${(failed.push.y - resolved.push.y).toFixed(0)}px, row +${(failed.row.height - resolved.row.height).toFixed(0)}px)`
        : "(not found)",
    );

    // THE SWEEP, and it reports what it EXAMINED rather than only what it found.
    // A bare `length === 0` reads the same whether the layout is right, the
    // selector list matched nothing, the two rects are in different frames, or
    // the evaluate ran against a page with no panel on it. So the unfiltered set
    // is measured first and has to contain the push control, which necessarily
    // overlaps its own old box whenever it moved by less than its height. That is
    // the live recorder this check needs to mean anything.
    const sweep = await page.evaluate((vacated) => {
      const overlaps = (r) =>
        r.width > 0 &&
        r.height > 0 &&
        r.top < vacated.y + vacated.height &&
        r.bottom > vacated.y &&
        r.left < vacated.x + vacated.width &&
        r.right > vacated.x;
      const push = document.querySelector("[data-dropbox-push]");
      const candidates = [
        ...document.querySelectorAll(
          "button, a[href], input, select, textarea, summary, label[for], [contenteditable='true'], [role='button'], [role='link'], [role='menuitem'], [role='menuitemradio'], [role='option'], [role='tab'], [role='checkbox'], [role='switch'], [tabindex]:not([tabindex='-1'])",
        ),
      ];
      const name = (el) =>
        `${el.tagName.toLowerCase()}:${(el.textContent ?? "").trim().slice(0, 24) || el.getAttribute("aria-label") || "(no name)"}`;
      const over = candidates.filter((el) =>
        overlaps(el.getBoundingClientRect()),
      );
      return {
        scanned: candidates.length,
        pushFound: Boolean(push),
        overlapping: over.map(name),
        intruders: over.filter((el) => el !== push).map(name),
      };
    }, resolved.push);

    check(
      `${shape.label}: the sweep is alive, and found the control it excludes`,
      sweep.scanned > 0 &&
        sweep.pushFound &&
        sweep.overlapping.length > sweep.intruders.length,
      `(scanned ${sweep.scanned}, over the box ${sweep.overlapping.length}, excluded ${sweep.overlapping.length - sweep.intruders.length})`,
    );

    check(
      `${shape.label}: no control sits where the recovery control was`,
      sweep.intruders.length === 0,
      sweep.intruders.length ? `(${sweep.intruders.join(", ")})` : "(none)",
    );

    await page.screenshot({
      path: `${OUT}/15-dropbox-link-failed-${SHAPES.indexOf(shape)}.png`,
    });
    failFolderLink = false;
    await closeDeliberateWindow();
  }

  // PRESS IT AND LET IT WORK, which is the transition the fix creates and
  // nothing measured. Retry occupies exactly the box the anchor will occupy, so a
  // successful retry swaps a control that opens Dropbox in a new tab into the
  // place the finger just pressed, and the component moves focus there on
  // purpose. Both halves are decisions, so both are recorded here rather than
  // left as side effects. The label is "Retrying…" while in flight, which is why
  // the press is found by the resting name and the outcome by the link's.
  failFolderLink = { status: 502, body: { error: "Dropbox did not answer." } };
  openDeliberateWindow(502);
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
  const pressed = page.getByRole("button", { name: /^retry$/i });
  await pressed.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  // IN DOCUMENT COORDINATES, not viewport ones, and this cost a red run to
  // learn. `boundingBox()` is relative to the viewport, and moving focus to the
  // recovered link makes the browser scroll it into view, so the two readings
  // came back 1022 and 400 for boxes that are in the same place on the page. Any
  // comparison across an action that can scroll has to add the offset back.
  const docBox = async (locator) => {
    const box = await locator.boundingBox().catch(() => null);
    if (!box) return null;
    const scrollY = await page.evaluate(() => window.scrollY);
    return { ...box, y: box.y + scrollY };
  };
  const pressedBox = await docBox(pressed);

  // WHICH CONTROL IS PROMOTED, AND IS IT LEGIBLE, measured here rather than in
  // the shape loop above because it has to SCROLL and every reading in that
  // loop asserts the page is still at the top. This block already works in
  // document coordinates for exactly that reason, so a scroll costs nothing.
  //
  // BOTH RANKS ARE MEASURED, and one alone would have been worse than none.
  // The panel fills at most one of its two controls and picks which by what is
  // actually broken: the folder-link Retry when the report IS delivered and
  // only the lookup failed, Send again when the contractor does not have the
  // report and a push will help. This fixture is `stuck`, so the promoted
  // control here is Send again. An earlier version of this check asserted the
  // Retry was filled and ran only on this fixture, so it measured the single
  // state where the wrong answer looked right.
  const styleOf = (sel, prop) =>
    page
      .locator(sel)
      .evaluate((el, p) => getComputedStyle(el)[p], prop)
      .catch(() => null);
  // ONE SPELLING. This predicate is already written once elsewhere in this
  // file, and a second variant is how the pair drifts apart.
  const unpainted = (c) =>
    c === null || /rgba\(0, 0, 0, 0\)|transparent/.test(c);

  const measureRank = async (label, promoted, demoted) => {
    await page
      .locator(promoted)
      .scrollIntoViewIfNeeded()
      .catch(() => {});
    const paints = {
      promoted: await styleOf(promoted, "backgroundColor"),
      demoted: await styleOf(demoted, "backgroundColor"),
    };
    // BOTH HALVES OF THE SENTENCE. An earlier version applied the predicate to
    // one control and left the claim about the other resting on an inequality,
    // so giving the demoted control any different fill would have kept this
    // green while its own name was false.
    check(
      `${label}: exactly the control that mends the problem is filled`,
      Boolean(
        paints.promoted &&
        paints.demoted &&
        !unpainted(paints.promoted) &&
        unpainted(paints.demoted),
      ),
      `(promoted ${paints.promoted ?? "not found"}, demoted ${paints.demoted ?? "not found"})`,
    );
    // A fill is only worth having if the label clears the floor against it.
    // Nothing in the unit tests can see a painted pixel.
    // EXACT, NOT SAMPLED, and the sampled version is why. `paintedTextContrast`
    // hunts the pixel furthest in luminance from the ground across a 9x5 grid,
    // which is enough ink for a paragraph and not enough for a short
    // letter-spaced label: the samples land between strokes. Measured here on
    // the FILLED control of each rank, one reading per fixture rather than two
    // controls at once, which the panel no longer produces: the ten-character
    // label came back 12.519 and the five-character one 2.828, against a true
    // ratio of 17.176 for the `rgb(250, 250, 250)` on `rgb(23, 23, 23)` both of
    // them carry. Both understate it; only the short one crossed the floor and
    // failed on the most legible thing in the panel. The helper's own guard
    // catches a total miss and cannot see a partial one.
    //
    // So the ratio is computed from the two solid colours instead, and ONE REAL
    // PIXEL is read first to earn that. An earlier version of this comment said
    // the arithmetic was safe because the paint check above had already proved
    // the fill was rendered; that was false, because both readings come from
    // `getComputedStyle` and neither touches the page. `opacity: 0`, a filter,
    // an overlay or a zero-height box all leave the computed colours intact and
    // every check here green, which is the exact hazard painted sampling exists
    // to close. Sampling one pixel inside the control and requiring it to match
    // the computed fill closes it without inheriting the grid's blind spot.
    const rgbOf = (c) =>
      (c ?? "").match(/\d+/g)?.slice(0, 3).map(Number) ?? null;
    const ink = rgbOf(await styleOf(promoted, "color"));
    const ground = rgbOf(paints.promoted);
    // The pixel that makes the arithmetic mean something. 2px inside the
    // corner, the same offset the sampling helper uses for its own ground.
    const box = await page
      .locator(promoted)
      .boundingBox()
      .catch(() => null);
    const painted = box
      ? await pixelAtPoint(page, box.x + 2, box.y + 2).catch(() => null)
      : null;
    const paintedMatchesComputed =
      painted &&
      ground &&
      painted.slice(0, 3).every((c, i) => Math.abs(c - ground[i]) <= 2);
    check(
      `${label}: the fill the arithmetic uses is the fill on the screen`,
      Boolean(paintedMatchesComputed),
      painted && ground
        ? `(painted ${painted.slice(0, 3).join(",")}, computed ${ground.join(",")})`
        : "(not measured)",
    );
    const contrast = ink && ground ? ratio(ink, ground) : null;
    check(
      `${label}: the filled label clears the floor on its own fill`,
      contrast !== null && contrast >= LABEL_FLOOR,
      contrast === null
        ? "(not measured)"
        : `contrast ${contrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
    );
    // THE TYPE, which nothing measured and which inverted once already. The
    // promoted control may not be the smaller or lighter of the two; an earlier
    // version made it 12px/500 against 14px/700 and every check on this row
    // stayed green, because they all read geometry and colour and none of them
    // read the font.
    const typeOf = async (sel) => ({
      size: parseFloat((await styleOf(sel, "fontSize")) ?? "0"),
      weight: parseInt((await styleOf(sel, "fontWeight")) ?? "0", 10),
    });
    const a = await typeOf(promoted);
    const b = await typeOf(demoted);
    check(
      `${label}: the promoted control is not the smaller or lighter of the two`,
      a.size > 0 && b.size > 0 && a.size >= b.size && a.weight >= b.weight,
      `(promoted ${a.size}px/${a.weight}, demoted ${b.size}px/${b.weight})`,
    );
  };

  await measureRank(
    "delivery is what is broken",
    "[data-dropbox-push]",
    FOLDER_RETRY,
  );

  await page.evaluate(() => window.scrollTo(0, 0));

  failFolderLink = false;
  await pressed.click().catch(() => {});
  const recovered = page.getByRole("link", {
    name: /open the jobsite folder/i,
  });
  await recovered.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  const recoveredBox = await docBox(recovered);

  check(
    "a retry that works puts the folder link exactly where the Retry was",
    Boolean(
      pressedBox &&
      recoveredBox &&
      Math.abs(pressedBox.y - recoveredBox.y) < 2 &&
      Math.abs(pressedBox.height - recoveredBox.height) < 2,
    ),
    pressedBox && recoveredBox
      ? `(retry y=${pressedBox.y.toFixed(0)}h${pressedBox.height.toFixed(0)}, link y=${recoveredBox.y.toFixed(0)}h${recoveredBox.height.toFixed(0)}, both in page coordinates)`
      : "(not found)",
  );

  // jsdom can prove focus moved; only a browser can prove it moved to something
  // a person can act on. Without this the successful retry drops focus to
  // `body`, which is the focus-loss class this codebase has shipped twice.
  check(
    "and the focus lands on it rather than on the document body",
    await page.evaluate(
      () =>
        document.activeElement instanceof HTMLAnchorElement &&
        /open the jobsite folder/i.test(
          document.activeElement.textContent ?? "",
        ),
    ),
    `(activeElement=${await page.evaluate(() => `${document.activeElement?.tagName}:${(document.activeElement?.textContent ?? "").trim().slice(0, 24)}`)})`,
  );

  await closeDeliberateWindow();

  // THE OTHER RANK, on the fixture that produces it. Everything above runs on
  // a `stuck` report, where the contractor does not have this version and Send
  // again is the control that mends it. The opposite case is a DELIVERED report
  // whose folder-link lookup failed: nothing is wrong with the delivery, so the
  // Retry is the only control that fixes anything and it takes the fill.
  //
  // Measured separately because a fixture cannot be in both states, and
  // measuring only one is what let a constant fill look correct: the wrong
  // answer agreed with the `stuck` fixture on the geometry, the contrast and
  // the paint, and disagreed only about which control should be loud.
  REPORT_DETAIL = {
    ...REPORT_DETAIL,
    dropbox_sync: {
      state: "synced",
      synced_at: "2026-07-14T11:00:00Z",
      has_stale_copy: false,
      next_attempt_at: null,
      can_push: false,
      push_unavailable_reason: "Dropbox already has this version.",
    },
  };
  failFolderLink = { status: 502, body: { error: "Dropbox did not answer." } };
  openDeliberateWindow(502);
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
  await page
    .locator(FOLDER_RETRY)
    .waitFor({ state: "visible", timeout: 5000 })
    .catch(() => {});
  await measureRank(
    "only the lookup is broken",
    FOLDER_RETRY,
    "[data-dropbox-push]",
  );
  failFolderLink = false;
  await closeDeliberateWindow();
  REPORT_DETAIL = { ...REPORT_DETAIL, dropbox_sync: DROPBOX_SYNC_PUSHABLE };

  // BACK TO A RESOLVED ROW BEFORE LEAVING, and this is not tidiness. The
  // stale-refresh section far below reuses this same `page`, and a failed folder
  // link leaves a SECOND control labelled Retry on the report page: that section
  // looked one up by name page-wide, found two, threw on the strict-mode
  // violation and reported "not found" for a control that was on screen. Its
  // lookups are narrowed to their own data attribute now, so this is the second
  // of two guards rather than the only one. Worth knowing: this block re-loads
  // the shared page, so it is the load every section after it starts from.
  await page.goto(`${base}/reports/12`, { waitUntil: "networkidle" });
  await page
    .getByRole("link", { name: /open the jobsite folder/i })
    .waitFor({ state: "visible", timeout: 5000 })
    .catch(() => {});
}

// ─── The sign in screen (card 86bb0vkqd) ───────────────────────────────────
//
// A SECOND PAGE, not a second context. Routing in this file is per page, so a
// new page needs its own handler, and being in the same context is what makes
// it inherit the 390x844 viewport, the device scale and the touch emulation. A
// fresh context created without those measures a 1280x720 desktop, where every
// touch-target and overflow assertion passes for free.
//
// It also gets its OWN error array. The whole point is to render the page a
// signed-out PM sees, which means answering the session probe with a 401, and
// Chromium logs a failed resource load as a console error. Feeding that into
// the shared array would fail the aggregate assertion below deterministically.
// Asserting against its own array is both robust to that and a truer statement:
// the only console error this page may produce is the 401 we asked for.
{
  const loginPage = await ctx.newPage();
  // Each entry carries WHERE it came from, not only what it said. This section
  // refuses two endpoints with 401: the session probe on load, and the sign in
  // attempt further down. A check that only matches the number therefore
  // cannot tell them apart, and would be satisfied entirely by the refused
  // sign in on a run where the probe never fired at all.
  const loginErrors = [];
  //
  // The KIND is recorded too, because the two are not equally forgivable. A
  // console error carrying a 401 is the refusal we asked for. A `pageerror` is
  // an uncaught exception, which is a crash whatever its message says, and
  // "Error: Request failed with status code 401" is a plausible shape for an
  // unhandled rejection out of the very auth path this section refuses. Under
  // a text-only rule that crash would satisfy the assertion.
  loginPage.on(
    "console",
    (m) =>
      m.type() === "error" &&
      loginErrors.push({
        kind: "console",
        text: m.text(),
        url: m.location()?.url ?? "",
      }),
  );
  loginPage.on("pageerror", (e) =>
    loginErrors.push({ kind: "pageerror", text: String(e), url: "" }),
  );

  await loginPage.route("**/api/**", (route) => {
    const u = new URL(route.request().url());
    // 401 rather than a 200 carrying a null user: the contract requires a
    // non-null user on that response, so faking one would be a fixture
    // violation of exactly the kind this pass just removed.
    if (u.pathname === "/api/auth/me") {
      return route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Not signed in" }),
      });
    }
    if (u.pathname === "/api/auth/login") {
      return route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Invalid email or password." }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });

  await loginPage.goto(`${base}/login`, { waitUntil: "networkidle" });
  await loginPage
    .getByLabel(/^email$/i)
    .waitFor({ state: "visible", timeout: 15000 });
  await loginPage.screenshot({ path: `${OUT}/15-login.png` });

  for (const [label, locator] of [
    ["email field", loginPage.getByLabel(/^email$/i)],
    ["password field", loginPage.getByLabel(/^password$/i)],
    ["sign in button", loginPage.getByRole("button", { name: /sign in/i })],
  ]) {
    const box = await locator.boundingBox();
    check(
      `login ${label} >= ${MIN_TOUCH_TARGET_PX}px and inside the viewport`,
      Boolean(
        box &&
        box.height >= MIN_TOUCH_TARGET_PX &&
        box.x >= 0 &&
        box.x + box.width <= VIEWPORT.width,
      ),
      box
        ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
        : "(not found)",
    );
  }

  check(
    "the sign in screen does not push the page sideways",
    !(await loginPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The whole form fits above the fold on a 390x844 phone. Not decoration: the
  // PM has to see the button they are about to press without scrolling past
  // the fields they just filled.
  const submitBox = await loginPage
    .getByRole("button", { name: /sign in/i })
    .boundingBox();
  check(
    "the sign in button is on screen without scrolling",
    Boolean(submitBox && submitBox.y + submitBox.height <= VIEWPORT.height),
    submitBox
      ? `(bottom at y=${(submitBox.y + submitBox.height).toFixed(0)} of ${VIEWPORT.height})`
      : "(not found)",
  );

  // An empty submit mounts BOTH field errors, not one: handleSubmit populates
  // both keys and only then returns. An earlier draft of this section asserted
  // the opposite and would have been wrong.
  await loginPage.getByRole("button", { name: /sign in/i }).click();
  await loginPage.waitForTimeout(200);
  check(
    "an empty submit says what is missing, for both fields at once",
    (await loginPage.getByText(/enter your email/i).isVisible()) &&
      (await loginPage.getByText(/enter your password/i).isVisible()),
  );

  await loginPage.getByLabel(/^email$/i).fill("pm@tmeco.com");
  await loginPage.getByLabel(/^password$/i).fill("wrong");
  await loginPage.getByRole("button", { name: /sign in/i }).click();
  // Scoped to the VISIBLE box by its data attribute rather than by its words.
  // The sign in screen now carries a permanently mounted screen-reader region
  // that repeats the same sentence plus an attempt counter, so a bare text
  // matcher resolves to two elements and Playwright's strict mode THROWS. A
  // throw here reads as "not measured" rather than as a failure, which is the
  // trap `error-panel.tsx` already records about a selector matching more than
  // one element.
  const refusalBox = loginPage.locator('[data-signin-problem="answer"]');
  await refusalBox.waitFor({ state: "visible", timeout: 10000 });
  await loginPage.screenshot({ path: `${OUT}/16-login-refused.png` });

  check(
    "a wrong password is shown as a stop, in the server's own words",
    (await refusalBox.innerText()).includes("Invalid email or password"),
  );

  // The two failures must not look the same at arm's length. A connection
  // failure is the amber "carry on and put this right" case; a wrong password
  // is a red stop. Asserting the signal panel is ABSENT here is what stops the
  // two collapsing back into one treatment.
  check(
    "a wrong password is not dressed as a connection problem",
    (await loginPage.locator('[data-signin-problem="signal"]').count()) === 0,
  );

  check(
    "a refused sign in stays on screen and does not push the page sideways",
    !(await loginPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The refusal must not push the button the PM is about to press again off
  // the screen, which is what an error block rendered above it would do.
  const afterBox = await loginPage
    .getByRole("button", { name: /sign in/i })
    .boundingBox();
  check(
    "the button stays on screen after the refusal",
    Boolean(afterBox && afterBox.y + afterBox.height <= VIEWPORT.height),
    afterBox
      ? `(bottom at y=${(afterBox.y + afterBox.height).toFixed(0)} of ${VIEWPORT.height})`
      : "(not found)",
  );

  // Two claims, and they need each other. `every` on an empty array is TRUE,
  // so on its own this passes on a run where nothing was ever requested. And a
  // bare count is satisfied by the refused SIGN IN a few lines up, which is
  // also a 401, so on its own it passes on a run where the session probe never
  // fired. The positive half therefore names the endpoint.
  const probeRefused = loginErrors.some(
    (e) => /\/api\/auth\/me/.test(e.url) && /401/.test(e.text),
  );
  // A third-party asset that did not arrive is separated out rather than
  // counted as an unexpected console error, and it is asserted on its own line
  // below.
  //
  // WHY, measured: this check failed one run in eight with the webfont's 404 in
  // its list, and the message it printed was about 401s. That sends the reader
  // to the sign in path to look for a bug that is not there, which is the exact
  // habit card 86bbezkmf exists to stop. The font is fetched from Google by
  // `src/index.css`, so this gate is only as reliable as somebody else's server
  // until 86bbf16pb makes it independent of one.
  // Third party means "not this app", and the only honest way to say that is by
  // comparing origins against the base this run was pointed at.
  //
  // The first version tested for `127.0.0.1|localhost`. Correct for a local
  // build, and completely wrong under TARGET_BASE: against the deployed bundle
  // the app itself is on onrender.com, so the DELIBERATE 401 from
  // `/api/auth/me` was classified as a missing third-party asset and this check
  // failed on all eight production runs. The check written to stop a flaky gate
  // blaming the product shipped by blaming the product. Caught by running it
  // against production rather than by reading it.
  const baseOrigin = new URL(base).origin;
  const isThirdPartyAsset = (e) => {
    if (!/^https?:\/\//.test(e.url || "")) return false;
    try {
      return new URL(e.url).origin !== baseOrigin;
    } catch {
      return false;
    }
  };
  const loginAssetFailures = loginErrors.filter(isThirdPartyAsset);
  const loginRealErrors = loginErrors.filter((e) => !isThirdPartyAsset(e));
  check(
    "the sign in screen logs nothing but the two 401s we asked for, one of them the session probe",
    probeRefused &&
      loginRealErrors.every((e) => e.kind === "console" && /401/.test(e.text)),
    loginRealErrors.length
      ? `(${loginRealErrors.map((e) => `${e.text} @ ${e.url || "no url"}`).join(" | ")})`
      : "(nothing was logged at all)",
  );
  check(
    "the sign in screen got every third-party asset it asked for",
    loginAssetFailures.length === 0,
    loginAssetFailures.length
      ? `(${loginAssetFailures.map((e) => e.url).join(" | ")}) — an instrument fault, not a sign in defect. See 86bbf16pb.`
      : "",
  );

  await loginPage.close();
}

// ─── The screen for a session that could not be CHECKED ────────────────────
//
// The panel a PM gets when the probe fails for a reason OTHER than being
// signed out (card 86bbemw93). It is a full page replacement with two ways out
// and nothing else on screen, and none of it can be measured in jsdom: the
// 44px floors, whether the panel fits a 390px phone without pushing the page
// sideways, and whether the way out sits above the fold are all layout
// questions.
//
// THE FIXTURE IS A DROPPED CONNECTION, not a status code. `route.abort()` is
// the only faithful way to produce a request that never reaches the server,
// which is the whole distinction this card turns on: a 401 means "the server
// says no" and takes the redirect, while an abort means "we never got there"
// and is the only way to reach this panel at all. Fulfilling a 500 would
// exercise a different branch.
{
  const sessionPage = await ctx.newPage();
  await sessionPage.route("**/api/**", (route) =>
    new URL(route.request().url()).pathname === "/api/auth/me"
      ? route.abort("connectionfailed")
      : route.fulfill({
          status: 200,
          contentType: "application/json",
          body: "{}",
        }),
  );

  await sessionPage.goto(`${base}/`, { waitUntil: "domcontentloaded" });

  const panel = sessionPage.locator('[data-session-panel="box"]');
  // Generous: the probe legitimately spends its own budget, one deadline plus
  // a retry, before this panel is allowed to appear.
  await panel.waitFor({ state: "visible", timeout: 25000 });
  await sessionPage.screenshot({ path: `${OUT}/24-session-unavailable.png` });

  check(
    "a probe that never reached the server does NOT show the sign in screen",
    new URL(sessionPage.url()).pathname !== "/login",
    `(at ${new URL(sessionPage.url()).pathname})`,
  );

  for (const [label, locator] of [
    ["Retry", sessionPage.locator('[data-session-panel="retry"]')],
    [
      "the way to sign in",
      sessionPage.locator('[data-session-panel="signin"]'),
    ],
  ]) {
    const box = await locator.boundingBox();
    check(
      `the session panel's ${label} is a real touch target on screen`,
      Boolean(
        box &&
        box.height >= 44 &&
        box.width >= 44 &&
        box.x >= 0 &&
        box.x + box.width <= VIEWPORT.width &&
        box.y + box.height <= VIEWPORT.height,
      ),
      box
        ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)}, bottom y=${(box.y + box.height).toFixed(0)} of ${VIEWPORT.height})`
        : "(not found)",
    );
  }

  check(
    "the session panel does not push the page sideways",
    !(await sessionPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The announcement mechanism. This panel replaces the whole page, so without
  // focus landing on its heading a keyboard or screen reader user has no idea
  // it arrived, and `error-panel.tsx` records why a pre-populated live region
  // is not a substitute on iOS.
  check(
    "focus lands on the panel's heading rather than nowhere",
    (await sessionPage.evaluate(
      () => document.activeElement?.tagName ?? "",
    )) === "H1",
  );

  // Pressing Retry must not make the panel vanish. React Query returns a
  // data-less query to pending the moment a refetch starts, so a panel keyed
  // on `isError` alone unmounts with the pressed button inside it, and focus
  // falls to <body>. Measured here as well as in jsdom because the focus half
  // is only true in a real browser.
  await sessionPage.locator('[data-session-panel="retry"]').click();
  await sessionPage.waitForTimeout(300);
  check(
    "the panel survives its own Retry, and says it is retrying",
    (await panel.isVisible()) &&
      (await sessionPage
        .locator('[data-session-panel="retry"]')
        .getAttribute("aria-busy")) === "true",
  );
  check(
    "pressing Retry does not drop focus to the body",
    (await sessionPage.evaluate(
      () => document.activeElement !== document.body,
    )) === true,
  );

  await sessionPage.close();
}

// ─── The screen for a render that THREW ────────────────────────────────────
//
// The recovery panel, reached through the diagnostic route that throws on
// purpose. Same shape as the session panel above: a full page replacement with
// nothing else on screen, so the 44px floors, the separation between two
// stacked controls, whether it fits a 390px phone, and whether either label
// survives a press are all layout questions jsdom cannot answer.
//
// THE CONSOLE ERROR IS EXPECTED HERE, and it is handled by scope rather than by
// switching anything off. The run-wide console collector is attached to the
// primary page only, and the context-level listeners installed with the font
// snapshot cover responses and requests, never console output, so a deliberate
// crash on a page of its own reaches no existing assertion. Rather than leave
// that as silence, this page carries its own collector and asserts that the
// only thing it logged is the throw that was asked for, the same way the sign
// in section asserts its two deliberate 401s. Nothing about console checking
// elsewhere in the run is relaxed.
//
// REACHING THE SECOND STATE TAKES A SECOND TRIGGER, not a second press of
// Retry, and that was measured rather than assumed. Retry resets the boundary,
// which unmounts the subtree and mounts it fresh, so the probe comes back
// unarmed and the screen genuinely recovers. The panel counts consecutive
// failures of the SAME fault, so the terminal state is reached by throwing the
// same error again, which is exactly what a deterministic crash does on its
// own.
{
  const crashPage = await ctx.newPage();
  const crashLogs = [];
  crashPage.on(
    "console",
    (m) => m.type() === "error" && crashLogs.push(m.text()),
  );
  crashPage.on("pageerror", (e) => crashLogs.push(String(e)));

  // The route is behind the auth gate, so the probe has to answer before the
  // screen under test exists at all.
  await crashPage.route("**/api/**", (route) =>
    new URL(route.request().url()).pathname === "/api/auth/me"
      ? route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            user: { id: 8, email: "qa@example.test", name: "Dana Cruz" },
          }),
        })
      : route.fulfill({
          status: 200,
          contentType: "application/json",
          body: "{}",
        }),
  );

  const trigger = crashPage.locator('[data-crash-probe="trigger"]');
  const crashBox = crashPage.locator('[data-crash-panel="box"]');
  const crashRetry = crashPage.locator('[data-crash-panel="retry"]');
  const crashBack = crashPage.locator('[data-crash-panel="back"]');

  await crashPage.goto(`${base}/lab/crash`, { waitUntil: "domcontentloaded" });
  await trigger.waitFor({ state: "visible", timeout: 15000 });
  await trigger.click();
  await crashBox.waitFor({ state: "visible", timeout: 15000 });
  await crashPage.screenshot({ path: `${OUT}/24b-crash-recovery.png` });

  const controlBoxes = [];
  for (const [label, locator] of [
    ["Try again", crashRetry],
    ["Return to Dashboard", crashBack],
  ]) {
    const box = await locator.boundingBox();
    controlBoxes.push(box);
    check(
      `the recovery panel's ${label} is a real touch target on screen`,
      Boolean(
        box &&
        box.height >= MIN_TOUCH_TARGET_PX - SUBPIXEL_TOLERANCE_PX &&
        box.width >= MIN_TOUCH_TARGET_PX &&
        box.x >= 0 &&
        box.x + box.width <= VIEWPORT.width &&
        box.y + box.height <= VIEWPORT.height,
      ),
      box
        ? `(${box.width.toFixed(2)}x${box.height.toFixed(2)} at x=${box.x.toFixed(0)}, bottom y=${(box.y + box.height).toFixed(0)} of ${VIEWPORT.height})`
        : "(not found)",
    );
  }

  // Height is not what stops the adjacent mis-tap; pitch is. These two sit one
  // above the other and are the only controls on screen, so a thumb aiming at
  // the way out with the retry directly above it is the whole risk.
  const [retryBox, backBox] = controlBoxes;
  const controlGap =
    retryBox && backBox ? backBox.y - (retryBox.y + retryBox.height) : NaN;
  check(
    "the recovery panel's two controls are separated",
    controlGap >= MIN_ROW_GAP_PX,
    `(${Number.isNaN(controlGap) ? "no box" : controlGap.toFixed(0)}px between them)`,
  );

  const panelBox = await crashBox.boundingBox();
  check(
    "the recovery panel itself fits across the screen",
    Boolean(
      panelBox &&
      panelBox.x >= 0 &&
      panelBox.x + panelBox.width <= VIEWPORT.width,
    ),
    panelBox
      ? `(${panelBox.width.toFixed(0)}px at x=${panelBox.x.toFixed(0)} of ${VIEWPORT.width})`
      : "(not found)",
  );
  check(
    "the recovery panel does not push the page sideways",
    !(await crashPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The same scan the two error screens use, against the same floor. Both
  // controls, because both carry their own surface on a tinted ground and the
  // press overlay is what closed an outline control to 4.00 once already.
  for (const [label, selector] of [
    ["Try again", '[data-crash-panel="retry"]'],
    ["Return to Dashboard", '[data-crash-panel="back"]'],
  ]) {
    const pressed = await measurePressedWayBack(crashPage, selector);
    check(
      `the recovery panel's ${label} stays readable while it is pressed`,
      pressed !== null && pressed >= LABEL_FLOOR,
      pressed === null
        ? "(no control to measure)"
        : `contrast ${pressed.toFixed(3)} (floor ${LABEL_FLOOR})`,
    );
  }

  // Retry really recovers, which is what makes the second trigger below the
  // honest way to reach the terminal state rather than an arbitrary extra step.
  await crashRetry.click();
  await trigger.waitFor({ state: "visible", timeout: 15000 });
  check(
    "Try again puts the screen back rather than leaving the panel up",
    (await crashBox.count()) === 0,
    `(${await crashBox.count()} panel(s) left on screen)`,
  );

  await trigger.click();
  await crashBox.waitFor({ state: "visible", timeout: 15000 });
  await crashPage.screenshot({ path: `${OUT}/24c-crash-exhausted.png` });

  check(
    "a second failure of the same fault takes the retry away",
    (await crashRetry.count()) === 0,
    `(${await crashRetry.count()} retry control(s) still on screen)`,
  );
  const exhaustedBack = await crashBack.boundingBox().catch(() => null);
  check(
    "and leaves the way out on screen at the touch floor",
    Boolean(
      exhaustedBack &&
      exhaustedBack.height >= MIN_TOUCH_TARGET_PX - SUBPIXEL_TOLERANCE_PX &&
      exhaustedBack.width >= MIN_TOUCH_TARGET_PX &&
      exhaustedBack.x >= 0 &&
      exhaustedBack.x + exhaustedBack.width <= VIEWPORT.width &&
      exhaustedBack.y + exhaustedBack.height <= VIEWPORT.height,
    ),
    exhaustedBack
      ? `(${exhaustedBack.width.toFixed(2)}x${exhaustedBack.height.toFixed(2)} at x=${exhaustedBack.x.toFixed(0)}, bottom y=${(exhaustedBack.y + exhaustedBack.height).toFixed(0)} of ${VIEWPORT.height})`
      : "(not found)",
  );
  // THE INVARIANT THE RESERVED SLOT EXISTS TO HOLD, and nothing else measures
  // it. The retry is removed in this state, and if its space went with it the
  // way out would rise into the pixels a finger has just pressed, where the
  // second press of a double tap lands on a full page load nobody asked for.
  // Both numbers were already taken above; only the comparison was missing,
  // and deleting the empty slot passes every other check in both packages.
  check(
    "the way out never rises into where the retry was",
    Boolean(
      exhaustedBack &&
      backBox &&
      exhaustedBack.y >= backBox.y - SUBPIXEL_TOLERANCE_PX,
    ),
    exhaustedBack && backBox
      ? `(y ${backBox.y.toFixed(0)} then ${exhaustedBack.y.toFixed(0)})`
      : "(no box)",
  );
  // MEASURED AGAIN, not carried over from above. The way out changes its
  // variant in this state, so it is a different fill under the same press, and
  // the earlier number says nothing about it.
  const exhaustedPressed = await measurePressedWayBack(
    crashPage,
    '[data-crash-panel="back"]',
  );
  check(
    "and it is still readable while it is pressed",
    exhaustedPressed !== null && exhaustedPressed >= LABEL_FLOOR,
    exhaustedPressed === null
      ? "(no control to measure)"
      : `contrast ${exhaustedPressed.toFixed(3)} (floor ${LABEL_FLOOR})`,
  );

  // Both halves are needed. `every` on an empty array is true, so on its own
  // the second half passes on a run where the throw never happened and the
  // panel came from somewhere else entirely.
  check(
    "the crash screen logs the deliberate throw and nothing else",
    crashLogs.length > 0 &&
      crashLogs.every((t) => /Deliberate crash probe/.test(t)),
    crashLogs.length
      ? `(${crashLogs.length} logged, all naming the probe)`
      : "(nothing was logged at all, so nothing threw)",
  );

  await crashPage.close();
}

// ─── The screen for a URL this app does not serve ──────────────────────────
//
// FOUND BY OPENING IT. Every other section here was written against a surface
// somebody had already decided to protect; this one exists because a QA pass
// typed a wrong path and got the Replit scaffold's page, which asked the
// reader "Did you forget to add the page to the router?" and offered no link
// anywhere. That question was shipped to a client's field tool.
//
// A real user reaches this page by a truncated link or a mistyped path. NOT by
// a bookmark to a deleted report: `/reports/:id` matches its own route
// whatever the id, so that case renders report-detail's own error instead.
// This route renders outside `Layout`, so it carries no header and no
// navigation, which makes a page without a link back a dead end rather than an
// inconvenience. Every assertion below is about that reader: the copy, the way
// back and whether it can be seen, the theme, and that tapping it works.
//
// The colour assertion compares against a PROBE rather than a literal. A
// hard-coded hex passes the day it is written and then silently disagrees with
// the theme; resolving `hsl(var(--destructive))` in the same browser that
// painted the heading is a comparison the stylesheet cannot drift away from.
// It pins the HEADING's colour specifically; the box fill and border are not
// sampled, so this is not a claim that every colour on the page is a token.
{
  const lostPage = await ctx.newPage();
  const unknownPath = "/a-link-that-was-truncated";

  // Signed out is the realistic case for a shared link, and this page makes no
  // API call of its own, so the probe is all there is to answer.
  await lostPage.route("**/api/**", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "Not signed in" }),
    }),
  );

  await lostPage.goto(`${base}${unknownPath}`, { waitUntil: "networkidle" });
  const heading = lostPage.getByRole("heading", { name: /page not found/i });
  await heading.waitFor({ state: "visible", timeout: 15000 });
  await lostPage.screenshot({ path: `${OUT}/17-not-found.png` });

  const bodyText = await lostPage.evaluate(() => document.body.innerText);
  check(
    "the not found screen says nothing about routers or developers",
    !/router|developer|forgot|forget/i.test(bodyText),
    `(${bodyText.replace(/\s+/g, " ").slice(0, 90)})`,
  );

  const home = lostPage.getByRole("link", { name: /return to dashboard/i });
  const homeBox = await home.boundingBox().catch(() => null);
  check(
    "the not found screen offers a way back, at the touch floor",
    Boolean(
      homeBox &&
      homeBox.height >= MIN_TOUCH_TARGET_PX &&
      homeBox.width >= MIN_TOUCH_TARGET_PX,
    ),
    homeBox
      ? `(${homeBox.width.toFixed(0)}x${homeBox.height.toFixed(0)})`
      : "(no link at all)",
  );

  // `.getAttribute` on a locator that matches nothing THROWS, and a throw here
  // is not a failed check: it ends the run, so a page that lost its only link
  // reports one finding and takes every assertion after it down with it. The
  // href is therefore read ONCE, guarded, and the two checks that need it (the
  // destination assertion and the tap) consult that value rather than touching
  // the locator again.
  const homeHref = await home.getAttribute("href").catch(() => null);
  check(
    "the way back points at the dashboard",
    homeHref === "/",
    `(href ${homeHref === null ? "no link to read" : homeHref})`,
  );

  // The heading's colour against the theme token, resolved by the browser.
  //
  // THE PROBE IS SEEDED WITH A SENTINEL FIRST, and that is not ceremony. The
  // first version of this asked for `var(--destructive)`, which in this theme
  // holds bare HSL COMPONENTS (`0 72% 42%`) rather than a colour, so the
  // declaration was invalid, the span kept its inherited near-black, and the
  // check compared the heading against body text. It failed here, loudly, on a
  // page that was correctly themed. Had the inherited colour happened to match,
  // it would have PASSED while measuring nothing at all. Seeding magenta means
  // an unresolved token is reported as an unresolved token.
  const themedHeading = await lostPage.evaluate(() => {
    const SENTINEL = "rgb(255, 0, 255)";
    const probe = document.createElement("span");
    probe.style.color = SENTINEL;
    document.body.appendChild(probe);
    probe.style.color = "hsl(var(--destructive))";
    const token = getComputedStyle(probe).color;
    probe.remove();
    return {
      token,
      resolved: token !== SENTINEL,
      // Read defensively. `getByRole("heading")` above matches ANY level, so a
      // regression from h1 to h2 sails past the wait and would then throw
      // inside this evaluate, ending the run instead of reporting.
      heading: document.querySelector("h1")
        ? getComputedStyle(document.querySelector("h1")).color
        : null,
    };
  });
  check(
    "the not found screen is painted in this product's colours",
    themedHeading.resolved &&
      themedHeading.heading !== null &&
      themedHeading.token === themedHeading.heading,
    !themedHeading.resolved
      ? "(the token did not resolve, so nothing was compared)"
      : themedHeading.heading === null
        ? "(no h1 on the page, so nothing was compared)"
        : `(heading ${themedHeading.heading} vs --destructive ${themedHeading.token})`,
  );

  // THE WAY BACK HAS TO STAY READABLE WHILE IT IS BEING PRESSED. This is the
  // check that was missing when a review found this page's control at 4.00
  // against a 4.50 floor. How the measurement is taken, and why it is forced
  // through CDP and scanned rather than sampled once, lives on
  // `measurePressedWayBack`; duplicating that reasoning here is the same
  // failure the shared component was hoisted to end, moved into comments.
  const pressedLabelContrast = await measurePressedWayBack(lostPage);
  check(
    "the way back stays readable while it is pressed (not found)",
    pressedLabelContrast !== null && pressedLabelContrast >= LABEL_FLOOR,
    pressedLabelContrast === null
      ? "(no link to measure)"
      : `contrast ${pressedLabelContrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
  );

  // The PANEL's own body text, which nothing measured before. It carries
  // `text-destructive` on a `bg-destructive/10` ground: a red foreground on a
  // red-tinted ground, which is the pairing this branch rejected on the
  // add-finding box. Whether it is legible here is a measurement, not an
  // inference from that one. Raised by the maintainability and design
  // specialists as an unfixed twin.
  const lostPanelContrast = await paintedTextContrast(
    lostPage,
    '[data-error-panel="box"]',
  ).catch(() => null);
  check(
    "the not found panel's own text is legible",
    lostPanelContrast !== null && lostPanelContrast >= LABEL_FLOOR,
    lostPanelContrast === null
      ? "(not measured)"
      : `contrast ${lostPanelContrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
  );

  check(
    "no horizontal overflow on the not found screen",
    !(await lostPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // The link is only a way back if tapping it leaves. A signed-out user lands
  // on the sign in screen rather than the dashboard, so what is asserted is
  // that this page is behind them, not which page is in front.
  //
  // Guarded on the link existing for the same reason the href read is: with no
  // link there is nothing to tap, and an unguarded `tap()` would throw and end
  // the run rather than report. The failure is recorded either way.
  //
  // THE PROBE'S OWN FAILURE MUST READ AS FAILURE, and the first version of
  // this got it exactly backwards: `!(await heading.isVisible().catch(() =>
  // false))` turns a broken instrument into a pass. `isVisible` is an
  // immediate, non-retrying check, and it rejects with "Execution context was
  // destroyed" precisely when it is called in the window this code calls it
  // in, right after a tap that navigates. So the one assertion proving the
  // dead end is escapable reported green both when the user got out and when
  // the measurement fell over. `.catch(() => true)` now reads as "assume the
  // heading is still there unless proven otherwise".
  //
  // The pathname is a SECOND, independent witness, read off the page's own URL
  // rather than through a query the navigation can destroy, so the two cannot
  // fail silently in the same way. It was already being collected and was only
  // being printed.
  let left = false;
  let landedOn = "did not move";
  if (homeHref !== null) {
    await home.tap().catch(() => {});
    await lostPage
      .waitForFunction(
        (stale) => window.location.pathname !== stale,
        unknownPath,
        { timeout: 10000 },
      )
      .catch(() => {});
    landedOn = new URL(lostPage.url()).pathname;
    const stillThere = await heading.isVisible().catch(() => true);
    left = landedOn !== unknownPath && !stillThere;
  }
  check(
    "tapping it actually leaves the dead end",
    left,
    `(now at ${landedOn})`,
  );

  await lostPage.close();
}

// ─── The report screen's error state, the other half of one box (86bbetba6) ──
//
// THIS IS THE SCREEN THAT WAS LEFT BROKEN. PR #77 measured the not-found way
// back at 4.00 against a 4.50 floor, fixed it there, and deliberately did not
// touch this one, because fixing one of two identical copies is a mistake this
// project had already made twice. Both now render `components/error-panel.tsx`,
// and the whole point of asserting it HERE as well as there is that one shared
// component with one measurement cannot drift apart the way two copies did.
//
// Reached by asking for a report id the stub refuses. That is also the honest
// route for a real user: `/reports/:id` matches whatever id it is given, so a
// bookmark to a deleted report renders THIS, not the not-found page.
//
// The 404 matters twice over. It is also what card 86bbetb55 is about: this
// screen used to sit behind a loading bar for 7.1 seconds while React Query
// retried an answered 404 three times. The elapsed time is measured below, so
// a regression to the default retry policy fails here rather than being
// noticed by a project manager on a job site.
{
  const deadPage = await ctx.newPage();
  const missingReport = "/reports/404404";
  let reportRequests = 0;

  await deadPage.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (/^\/api\/reports\/404404$/.test(url.pathname)) {
      reportRequests += 1;
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Report not found" }),
      });
    }
    // Everything else this page needs (the session probe, Layout's stats) is
    // answered so the only failure on screen is the one being measured.
    if (/\/api\/auth\/me$/.test(url.pathname)) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          user: { id: 8, email: "qa@example.test", name: "Dana Cruz" },
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({}),
    });
  });

  const startedAt = Date.now();
  await deadPage.goto(`${base}${missingReport}`);
  const deadHeading = deadPage.getByRole("heading", {
    name: /error loading report/i,
  });
  await deadHeading.waitFor({ state: "visible", timeout: 15000 });
  const msToError = Date.now() - startedAt;
  await deadPage.screenshot({ path: `${OUT}/18-report-error.png` });

  // A 404 is an answer. The old policy sent four requests, the first plus
  // three retries, and took 7.1s to
  // reach this state; the budget is deliberately far below that and far above
  // the ~200ms a single round trip against a local stub takes, so it fails on
  // a restored retry policy and not on a slow machine.
  check(
    "a dead report link says so instead of pretending to load",
    msToError < 3000,
    `(${msToError}ms to the error state)`,
  );
  check(
    "and it asks the server once, not four times",
    reportRequests === 1,
    `(${reportRequests} request${reportRequests === 1 ? "" : "s"} for a 404)`,
  );

  // The measurement this section exists for, taken with the SAME function the
  // not-found screen uses.
  const deadPressed = await measurePressedWayBack(deadPage);
  check(
    "the way back stays readable while it is pressed (report error)",
    deadPressed !== null && deadPressed >= LABEL_FLOOR,
    deadPressed === null
      ? "(no link to measure)"
      : `contrast ${deadPressed.toFixed(3)} (floor ${LABEL_FLOOR})`,
  );

  const deadBack = deadPage.getByRole("link", { name: /return to dashboard/i });
  const deadBox = await deadBack.boundingBox().catch(() => null);
  check(
    "the report error screen keeps a way back at the touch floor",
    Boolean(
      deadBox &&
      deadBox.height >= MIN_TOUCH_TARGET_PX &&
      deadBox.width >= MIN_TOUCH_TARGET_PX,
    ),
    deadBox
      ? `(${deadBox.width.toFixed(0)}x${deadBox.height.toFixed(0)})`
      : "(no link at all)",
  );

  check(
    "no horizontal overflow on the report error screen",
    !(await deadPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  await deadPage.close();
}

// ─── Two jobsites with the same name, in the picker (card 86bbetbae) ────────
//
// Names are not unique BY DESIGN and the API contract says so: several distinct
// jobsites are called "Perry's", clients must key on id, and PMs disambiguate by
// naming. What was missing is the other half. Two rows carrying the same name
// read identically, so a project manager choosing a jobsite for an upload was
// choosing blind, and a report could be filed against the wrong site.
//
// ITS OWN PAGE AND ITS OWN STUB, rather than a colliding pair added to the
// shared project fixture. Three assertions in the manage-jobsites section
// depend on that list being exactly three rows, one per reachable state, and
// widening it to make room for this would have changed what those measure.
//
// The fixture sends INSTANTS, matching what the server actually serialises
// (`createdAt.toISOString()`). The shared fixture above uses date-only strings,
// which no endpoint produces; a fixture that lies in a way the application
// cannot is how an afternoon goes missing here.
{
  const dupPage = await ctx.newPage();
  await dupPage.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (/\/api\/auth\/me$/.test(url.pathname)) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          user: { id: 3, email: "qa@example.test", name: "Dana Cruz" },
        }),
      });
    }
    if (/\/api\/projects$/.test(url.pathname)) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: 71,
            name: "Perry's",
            created_at: "2026-03-04T15:00:00.000Z",
            report_count: 3,
            active_upload_count: 0,
            failed_upload_count: 0,
          },
          {
            id: 72,
            name: "Perry's",
            created_at: "2026-09-12T15:00:00.000Z",
            report_count: 1,
            active_upload_count: 0,
            failed_upload_count: 0,
          },
          {
            id: 73,
            name: "Katy Mills",
            created_at: "2026-03-04T15:00:00.000Z",
            report_count: 2,
            active_upload_count: 0,
            failed_upload_count: 0,
          },
        ]),
      });
    }
    // The rest of what the home screen asks for, in the SHAPES it expects.
    // A single catch-all returning one object shape crashed the page outright
    // (`l.filter is not a function`) and the picker never rendered, which
    // presents as a missing element rather than as the fixture being wrong.
    const empty = {
      // /api/reports is a bare ARRAY on this endpoint, not a paged envelope,
      // which the default below already covers. Listed here only as a reminder
      // that guessing an envelope crashed the page once.
      "/api/jobs": [],
      "/api/reports/owners": { owners: [], has_unowned: false },
      "/api/reports/stats": {
        total_reports: 0,
        not_ready_count: 0,
        partially_ready_count: 0,
        complete_count: 0,
        total_findings: 0,
      },
    };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(empty[url.pathname] ?? []),
    });
  });

  await dupPage.goto(base, { waitUntil: "networkidle" });
  const picker = dupPage.locator("#project-picker");
  await picker.waitFor({ state: "visible", timeout: 15000 });
  await picker.click();

  const options = dupPage.getByRole("option");
  await options.first().waitFor({ state: "visible", timeout: 10000 });
  const optionTexts = await options.allInnerTexts();
  await dupPage.screenshot({ path: `${OUT}/19-duplicate-names.png` });

  const colliding = optionTexts.filter((t) => /Perry's/.test(t));
  check(
    "two jobsites with the same name do not read the same",
    colliding.length === 2 && colliding[0] !== colliding[1],
    `(${JSON.stringify(colliding)})`,
  );

  // The detail is conditional, and this is what proves it rather than assuming
  // it: a uniquely named jobsite must stay a single plain line.
  const unique = optionTexts.find((t) => /Katy Mills/.test(t)) ?? "";
  check(
    "a uniquely named jobsite is left plain",
    !/Added /.test(unique),
    `(${JSON.stringify(unique)})`,
  );

  // The rows grew a second line. On a 390px screen that is exactly where a
  // touch target or the column width gets broken, which jsdom cannot see.
  const optionBoxes = await Promise.all(
    (await options.all()).map((o) => o.boundingBox()),
  );
  check(
    "the taller rows still clear the touch floor and fit the column",
    optionBoxes.length === 3 &&
      optionBoxes.every(
        (b) =>
          b &&
          b.height >= MIN_TOUCH_TARGET_PX - SUBPIXEL_TOLERANCE_PX &&
          b.x >= 0 &&
          b.x + b.width <= VIEWPORT.width,
      ),
    // x AND the right edge, not just the size. This check failed twice in
    // fifteen local runs printing only `286x56, 286x56, 286x44`, three boxes
    // that all clear the 44px floor, so the detail described everything except
    // the half that failed: the horizontal position. A failure message that
    // omits the failing term sends the reader to the wrong place, which is the
    // same defect card 86bbezkmf is about, in a different check.
    `(${optionBoxes
      .map((b) =>
        b
          ? `${b.width.toFixed(2)}x${b.height.toFixed(2)} at x=${b.x.toFixed(2)}..${(b.x + b.width).toFixed(2)}`
          : "none",
      )
      .join(", ")}; viewport ${VIEWPORT.width})`,
  );

  check(
    "no horizontal overflow with the longer rows",
    !(await dupPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // THE DETAIL HAS TO BE READABLE, and this passes by 0.08. Measured here:
  // rgb(102,102,102) on rgb(227,230,232) is 4.580 against the 4.50 floor, at
  // 12px, on a phone that gets used outdoors. That margin is too thin to leave
  // to chance, and the colour is a shared token, so this line is a canary for
  // every muted caption in the product rather than only for this one.
  //
  // The background is walked UP from the text rather than read off it: the
  // element itself is transparent, and reading a transparent background as a
  // colour is how a contrast check reports a comfortable number about nothing.
  const detailContrast = await dupPage.evaluate(() => {
    const relLum = ([r, g, b]) => {
      const f = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const parse = (v) => v.match(/\d+/g).slice(0, 3).map(Number);
    const option = [...document.querySelectorAll('[role="option"]')].find((o) =>
      /Added /.test(o.textContent ?? ""),
    );
    if (!option) return null;
    const detail = [...option.querySelectorAll("span")].find((sp) =>
      /^Added /.test(sp.textContent ?? ""),
    );
    if (!detail) return null;
    let node = detail;
    let bg = null;
    while (node && node !== document.documentElement) {
      const c = getComputedStyle(node).backgroundColor;
      if (c && !/rgba\(0, 0, 0, 0\)/.test(c)) {
        bg = c;
        break;
      }
      node = node.parentElement;
    }
    if (!bg) return null;
    const [hi, lo] = [
      relLum(parse(getComputedStyle(detail).color)),
      relLum(parse(bg)),
    ].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
  check(
    "the disambiguating detail is readable",
    detailContrast !== null && detailContrast >= LABEL_FLOOR,
    detailContrast === null
      ? "(nothing to measure)"
      : `contrast ${detailContrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
  );

  // THE CHOICE HAS TO STAY CHECKABLE AFTER THE DROPDOWN CLOSES. Selecting one
  // of the pair closes the popover, and the form that sits in front of Generate
  // is the last moment a PM can catch a wrong jobsite. Measured with a LONG
  // name on purpose: the detail and the name used to share one truncation, so
  // the part saying WHICH one it is was the part that got cut off.
  await options.first().click();
  const trigger = dupPage.locator("#project-picker");
  await trigger.waitFor({ state: "visible", timeout: 10000 });
  const triggerText = (await trigger.innerText()).replace(/\s+/g, " ");
  const triggerBox = await trigger.boundingBox();
  check(
    "the chosen jobsite still says which one it is",
    /Added /.test(triggerText),
    `(${JSON.stringify(triggerText)})`,
  );
  check(
    "the trigger still fits the column and clears the touch floor",
    Boolean(
      triggerBox &&
      triggerBox.height >= MIN_TOUCH_TARGET_PX &&
      triggerBox.x >= 0 &&
      triggerBox.x + triggerBox.width <= VIEWPORT.width,
    ),
    triggerBox
      ? `(${triggerBox.width.toFixed(0)}x${triggerBox.height.toFixed(0)})`
      : "(no trigger)",
  );

  await dupPage.close();
}

await page.getByRole("button", { name: /edit finding 1/i }).click();
await page.waitForTimeout(200);
await page.getByLabel(/^location$/i).fill("West bay");
await page.getByRole("button", { name: /save finding/i }).click();
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/08-finding-saved.png` });

check(
  "a finding edit is addressed by its row id, not its position",
  patchRequests.some(
    (r) =>
      // 91 is the row id, 1 is display_order. Sending /findings/1 would edit
      // whatever finding happened to sit in that slot.
      r.path === "/api/reports/12/findings/91" &&
      r.body.location === "West bay" &&
      // The concurrency token rides along on every edit; without it the server
      // would refuse the write.
      typeof r.body.expected_revision === "number",
  ),
  `(paths ${JSON.stringify(patchRequests.map((r) => r.path))})`,
);

check(
  "no horizontal overflow on the detail page either",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

// -----------------------------------------------------------------------
// A refresh that fails with the report already open (card 86bbeuwkm).
//
// The app refetches this query when the tab regains focus, which on a jobsite
// with two bars is exactly when the request fails. It used to replace the whole
// page, editors and all, with "could not be found" while a perfectly good
// report sat in the cache.
//
// Driven through a REAL visibility change rather than by reaching into the
// query client, because the trigger is half the bug: a test that calls refetch
// itself proves the notice renders and says nothing about whether the app ever
// refetches on its own. The vitest file next to this one covers the render;
// this covers the path a PM walks by putting their phone in their pocket.
// -----------------------------------------------------------------------

failReportGet = true;
openDeliberateWindow(500);
await page.evaluate(() => {
  // A real hidden -> visible TRANSITION, not one event.
  //
  // React Query's focus manager only reacts to a change of state: firing
  // `visibilitychange` while the page is already visible sets focused to a
  // value it already held, notifies nobody, and refetches nothing. The first
  // version of this check did exactly that and reported the feature missing.
  // The property has to be overridden because a headless page is always
  // visible and there is no other way to make it say otherwise.
  const show = (state) => {
    Object.defineProperty(document, "visibilityState", {
      value: state,
      configurable: true,
    });
    // bubbles: true, and dispatched on WINDOW as well.
    //
    // React Query's focus manager registers its listener on `window`, not on
    // `document`. A `new Event("visibilitychange")` does not bubble by
    // default, so dispatching it on the document the obvious way never reaches
    // that listener. Measured: the app made exactly ONE request for the report
    // across the whole flip, and this check reported the feature missing.
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    window.dispatchEvent(new Event("visibilitychange"));
  };
  show("hidden");
  show("visible");
});
const staleNotice = page.getByRole("status").filter({
  hasText: /could not refresh this report/i,
});
let sawStaleNotice = true;
// The size of this number is the point rather than padding. A transport failure
// is retried three times with exponential backoff (lib/query-retry.ts), so the
// notice is not supposed to appear until roughly 1 + 2 + 4 seconds of trying
// have gone by. Measured at about 7s. Waiting only 8s made this check a race
// that reported the feature missing.
//
// A named constant because the failure message has to quote it. It was written
// out twice and the two drifted immediately: a red run reported "within 8s"
// while actually waiting 20, pointing an operator at a diagnosis this comment
// had already rejected.
const STALE_NOTICE_TIMEOUT_MS = 20000;
await staleNotice
  .waitFor({ state: "visible", timeout: STALE_NOTICE_TIMEOUT_MS })
  .catch(() => {
    sawStaleNotice = false;
  });
await page.screenshot({ path: `${OUT}/08b-stale-refresh.png` });

check(
  "a failed refresh is reported rather than swallowed",
  sawStaleNotice,
  sawStaleNotice
    ? ""
    : `(no notice appeared within ${STALE_NOTICE_TIMEOUT_MS / 1000}s of a visibility change)`,
);

if (sawStaleNotice) {
  check(
    "and the report is still on screen underneath it",
    // Asserted on a FINDING, not on "an h1 exists". error-panel.tsx renders its
    // own h1 on purpose, because it stands in for the whole page, so a
    // heading-level assertion is true in both the fixed and the broken state.
    // The vitest sibling rejects the same shortcut in as many words. Raised by
    // the testing specialist.
    await page
      .getByText(/slab edge undercut/i)
      .first()
      .isVisible()
      .catch(() => false),
  );
  check(
    "the dead-report error box is NOT what replaced it",
    !(await page
      .getByText(/could not be found or an error occurred/i)
      .isVisible()
      .catch(() => false)),
  );

  const noticeBox = await staleNotice.boundingBox();
  check(
    "the notice is inside the viewport rather than off the side",
    Boolean(
      noticeBox &&
      noticeBox.x >= 0 &&
      noticeBox.x + noticeBox.width <= VIEWPORT.width,
    ),
    noticeBox
      ? `(${noticeBox.width.toFixed(0)}x${noticeBox.height.toFixed(0)} at x=${noticeBox.x.toFixed(0)})`
      : "(not found)",
  );

  // BY ITS OWN HANDLE, not by name. `^retry$` matches page-wide, and the
  // Dropbox folder link's failure arm puts a second Retry on this very page, so
  // the name lookup threw a strict-mode violation and the catch below reported
  // "not found" for a control sitting on screen. The Retry-label contrast check
  // further DOWN this section already reads the same attribute; these two were
  // the outliers. The durable argument for the attribute is not the second Retry
  // though: this control's own label becomes "Retrying…" while it is working, so
  // a name lookup loses it exactly when the section is watching it.
  const retryBox = await page
    .locator("[data-stale-refresh-retry]")
    .boundingBox()
    .catch(() => null);
  check(
    "its Retry is a real touch target",
    Boolean(retryBox && retryBox.height >= MIN_TOUCH_TARGET_PX),
    retryBox
      ? `(${retryBox.width.toFixed(0)}x${retryBox.height.toFixed(0)})`
      : "(not found)",
  );

  await staleNotice.scrollIntoViewIfNeeded().catch(() => {});
  const noticeRatio = await paintedTextContrast(
    page,
    "[data-stale-refresh-notice]",
  ).catch(() => null);
  check(
    "the notice is legible against its own panel",
    noticeRatio !== null && noticeRatio >= LABEL_FLOOR,
    noticeRatio === null ? "(not measured)" : `(${noticeRatio.toFixed(3)})`,
  );

  // The BUTTON's own label, measured separately, because the scan above reads
  // the first line of the panel and never reaches it. This is the check that
  // was missing when card 86bbetba6 shipped a way-back button whose label sat
  // on the tinted panel at 4.00 against a 4.50 floor: a panel can measure
  // perfectly while the one control inside it does not.
  const retryRatio = await paintedTextContrast(
    page,
    "[data-stale-refresh-retry]",
  ).catch(() => null);
  check(
    "and so is the Retry label sitting inside it",
    retryRatio !== null && retryRatio >= LABEL_FLOOR,
    retryRatio === null ? "(not measured)" : `(${retryRatio.toFixed(3)})`,
  );

  check(
    "no horizontal overflow while the notice is showing",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // And it clears. A notice that outlives the failure is a permanent warning
  // about data that is now fresh, which is its own defect.
  failReportGet = false;
  await page
    .locator("[data-stale-refresh-retry]")
    .click()
    .catch(() => {});
  let noticeCleared = true;
  await staleNotice.waitFor({ state: "hidden", timeout: 8000 }).catch(() => {
    noticeCleared = false;
  });
  check("Retry clears it once the request succeeds", noticeCleared);
}
failReportGet = false;
await closeDeliberateWindow();

// -----------------------------------------------------------------------
// Removing a finding, and filtering the list (cards 86bb8wx7f, 86bb8wx19).
//
// Everything here is a claim jsdom can state and cannot check. `min-h-11` in a
// class name is not a measurement. Neither is "hard to hit by accident", which
// is the acceptance criterion behind the two step confirmation and is really a
// statement about how far apart two boxes are on a 390px screen. The contrast
// check is here for the same reason: the busy state exists to explain why the
// control stopped responding, and an earlier version of it rendered at roughly
// 1.98:1, which is legible in a component test and invisible in daylight.
// -----------------------------------------------------------------------

/**
 * WCAG relative luminance, then the contrast ratio between two sRGB colours.
 *
 * A `function` declaration rather than a `const` arrow, so it hoists. This file
 * is one long top-to-bottom script and the checks are ordered by the journey a
 * PM walks, not by what each one needs; two sections that measure contrast now
 * sit ABOVE this line. As a `const` they would have thrown a temporal dead zone
 * ReferenceError at run time, which in a gate that is not in CI means a check
 * that silently never ran.
 */
async function contrastRatio(fgSelector, bgSelector) {
  return page.evaluate(
    ([fgSel, bgSel]) => {
      const parse = (value) =>
        (value.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => {
        const f = (c) => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const fgEl = document.querySelector(fgSel);
      const bgEl = document.querySelector(bgSel);
      if (!fgEl || !bgEl) return null;
      const fg = lum(parse(getComputedStyle(fgEl).color));
      // Walk up for the first non-transparent background, because the button
      // itself usually has none and the ratio that matters is against whatever
      // is actually painted behind it.
      let node = bgEl;
      let bgColor = "rgba(0, 0, 0, 0)";
      while (node) {
        const c = getComputedStyle(node).backgroundColor;
        if (c && !/rgba\(0, 0, 0, 0\)|transparent/.test(c)) {
          bgColor = c;
          break;
        }
        node = node.parentElement;
      }
      const bg = lum(parse(bgColor));
      const [hi, lo] = fg > bg ? [fg, bg] : [bg, fg];
      return (hi + 0.05) / (lo + 0.05);
    },
    [fgSelector, bgSelector],
  );
}

const filterGroup = page.getByRole("group", {
  name: /filter findings by readiness/i,
});
check(
  "the readiness filter is on the page and grouped for a screen reader",
  await filterGroup.isVisible(),
);

for (const label of ["All", "Not Ready", "Partially Ready", "Complete"]) {
  const box = await filterGroup
    .getByRole("button", { name: new RegExp(`^${label}$`) })
    .boundingBox();
  const ok =
    box &&
    box.height >= MIN_TOUCH_TARGET_PX &&
    box.x >= 0 &&
    box.x + box.width <= VIEWPORT.width;
  check(
    `filter "${label}" >= ${MIN_TOUCH_TARGET_PX}px and inside the viewport`,
    Boolean(ok),
    box
      ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
      : "(not found)",
  );
}

// Four buttons in a wrapping row must not push the page sideways.
check(
  "the filter row does not introduce horizontal overflow",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

const deleteButton = page
  .getByRole("button", { name: /^delete finding \d+, /i })
  .first();
const deleteBox = await deleteButton.boundingBox();
check(
  "the Delete control is a real touch target",
  Boolean(
    deleteBox &&
    deleteBox.height >= MIN_TOUCH_TARGET_PX &&
    deleteBox.x >= 0 &&
    deleteBox.x + deleteBox.width <= VIEWPORT.width,
  ),
  deleteBox
    ? `(${deleteBox.width.toFixed(0)}x${deleteBox.height.toFixed(0)} at x=${deleteBox.x.toFixed(0)})`
    : "(not found)",
);

// The mis-tap acceptance criterion, measured. Edit is the control a PM taps
// constantly and Delete is the one that cannot be undone, so what matters is
// the gap between them, not that each is 44px on its own.
const editBox = await page
  .getByRole("button", { name: /^edit finding \d+, /i })
  .first()
  .boundingBox();
const gap =
  editBox && deleteBox ? deleteBox.x - (editBox.x + editBox.width) : null;
check(
  "Delete is not adjacent to Edit, so a mis-tap needs real travel",
  Boolean(gap !== null && gap >= MIN_TOUCH_TARGET_PX),
  gap === null ? "(not measured)" : `(${gap.toFixed(0)}px apart)`,
);

const restingContrast = await contrastRatio(
  '[aria-label^="Delete finding"]',
  '[aria-label^="Delete finding"]',
);
check(
  "the Delete label meets 4.5:1 against what is painted behind it",
  Boolean(restingContrast && restingContrast >= 4.5),
  restingContrast ? `(${restingContrast.toFixed(2)}:1)` : "(not measured)",
);

// Prime the confirmation, measure it, and cancel. Deliberately NOT confirmed:
// this gate runs against a report, and the point here is the geometry of the
// two step control rather than the write behind it, which the suite covers.
await deleteButton.click();
await page.waitForTimeout(200);
await page.screenshot({ path: `${OUT}/11-delete-confirm.png` });

for (const [label, locator] of [
  ["confirmation Cancel", page.getByRole("button", { name: /^cancel$/i })],
  [
    "confirmation Delete finding",
    page.getByRole("button", { name: /^delete finding$/i }),
  ],
]) {
  const box = await locator.boundingBox();
  const ok =
    box &&
    box.height >= MIN_TOUCH_TARGET_PX &&
    box.x >= 0 &&
    box.x + box.width <= VIEWPORT.width;
  check(
    `${label} >= ${MIN_TOUCH_TARGET_PX}px and fully inside the viewport`,
    Boolean(ok),
    box
      ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
      : "(not found)",
  );
}

// The card is overflow-hidden, so a confirmation row that is too wide is
// CLIPPED rather than scrolled: silent, and only visible in a real browser.
check(
  "the primed confirmation does not push the page sideways",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

check(
  "the confirmation names the finding it is about to remove",
  await page
    .getByText(/delete finding #\d+, .+\? this cannot be undone\./i)
    .isVisible(),
);

await page.getByRole("button", { name: /^cancel$/i }).click();
await page.waitForTimeout(200);
check(
  "cancelling returns focus to the Delete button rather than the document",
  await page.evaluate(() => {
    const active = document.activeElement;
    return Boolean(
      active &&
      active !== document.body &&
      (active.getAttribute("aria-label") || "").startsWith("Delete finding"),
    );
  }),
);

// -----------------------------------------------------------------------
// Adding a finding by hand (card 86bb0vk99).
//
// jsdom proves the form renders and sends the right multipart body. It cannot
// prove any of what follows: that six inputs and three buttons stacked in a
// 390px column are each still tappable, that the photo row does not push the
// layout sideways once a filename is in it, or that a finding with no
// timestamp does not leave an empty clock badge on the page.
// -----------------------------------------------------------------------

const addFinding = page.getByRole("button", { name: /^add finding$/i }).first();
const addBox = await addFinding.boundingBox();
check(
  '"add finding" is a real touch target',
  Boolean(
    addBox &&
    addBox.height >= MIN_TOUCH_TARGET_PX &&
    addBox.x >= 0 &&
    addBox.x + addBox.width <= VIEWPORT.width,
  ),
  addBox
    ? `(${addBox.width.toFixed(0)}x${addBox.height.toFixed(0)} at x=${addBox.x.toFixed(0)})`
    : "(not found)",
);

await addFinding.click();
await page.getByLabel(/^title$/i).waitFor({ state: "visible", timeout: 5000 });
await page.screenshot({ path: `${OUT}/09-add-finding-open.png` });

for (const [label, matcher] of [
  ["new finding title", /^title$/i],
  ["new finding location", /^location$/i],
  ["new finding trade", /^trade/i],
  ["new finding photo", /^photo/i],
]) {
  const box = await page.getByLabel(matcher).first().boundingBox();
  const ok =
    box &&
    box.height >= MIN_TOUCH_TARGET_PX &&
    box.x >= 0 &&
    box.x + box.width <= VIEWPORT.width;
  check(
    `${label} >= ${MIN_TOUCH_TARGET_PX}px and inside the viewport`,
    Boolean(ok),
    box
      ? `(${box.width.toFixed(0)}x${box.height.toFixed(0)} at x=${box.x.toFixed(0)})`
      : "(not found)",
  );
}

// The disabled Save states its reason ON SCREEN, not in a title attribute.
check(
  "an empty new finding disables Add and says why, on screen",
  await page.getByText(/title cannot be empty/i).isVisible(),
);

// A real file picked through the real file input, so the photo row is laid out
// with an actual object URL and an actual filename behind it.
await page.getByLabel(/^photo/i).setInputFiles({
  name: "east-stair-handrail-missing.jpg",
  mimeType: "image/jpeg",
  buffer: Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex"),
});
await page.getByText(/east-stair-handrail-missing\.jpg/).waitFor({
  state: "visible",
  timeout: 5000,
});
await page.screenshot({ path: `${OUT}/10-add-finding-photo.png` });

check(
  "a long filename in the photo row does not push the page sideways",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

const removeBox = await page
  .getByRole("button", { name: /remove photo/i })
  .boundingBox();
check(
  '"remove photo" is a real touch target',
  Boolean(
    removeBox &&
    removeBox.height >= MIN_TOUCH_TARGET_PX &&
    removeBox.width >= MIN_TOUCH_TARGET_PX,
  ),
  removeBox
    ? `(${removeBox.width.toFixed(0)}x${removeBox.height.toFixed(0)})`
    : "(not found)",
);

await page.getByLabel(/^title$/i).fill("Missing handrail");
await page.getByLabel(/^location$/i).fill("Mezzanine stair");
await page.getByLabel(/deficiency/i).fill("No handrail on the east stair.");

// -----------------------------------------------------------------------
// The photo the server refuses (card 86bb9ap6n).
//
// The acceptance criterion is "on a 390px screen the PM ends up looking at the
// photo control after a rejection", and that is a sentence about geometry.
// jsdom can prove focus moved; only a browser can prove the thing that gained
// focus is somewhere a person can see. The message renders below all six
// fields and the photo control is the first one, so before this fix the reason
// and the remedy were a screen apart with nothing joining them.
// -----------------------------------------------------------------------

rejectNextPhoto = true;
openDeliberateWindow(400);
await page
  .getByRole("button", { name: /^add finding$/i })
  .last()
  .click();
await page
  .getByText(/did not decode/i)
  .waitFor({ state: "visible", timeout: 5000 });
rejectNextPhoto = false;
await closeDeliberateWindow();
await page.screenshot({ path: `${OUT}/10b-photo-refused.png` });

check(
  "a refused photo puts focus on the control that fixes it",
  await page.evaluate(() => {
    const active = document.activeElement;
    return Boolean(
      active && /remove photo/i.test(active.getAttribute("aria-label") ?? ""),
    );
  }),
  await page.evaluate(() => {
    const a = document.activeElement;
    return `(focus on ${a?.tagName.toLowerCase()}:${a?.getAttribute("aria-label") ?? a?.textContent?.trim().slice(0, 30) ?? ""})`;
  }),
);

// The measurement the criterion is actually about. Focus alone does not prove
// it: an element can hold focus while sitting off the bottom of the screen if
// nothing scrolled, and on a phone that is the whole failure.
const refusedPhotoBox = await page
  .getByRole("button", { name: /remove photo/i })
  .boundingBox();
check(
  "and that control is on screen, not somewhere below the fold",
  Boolean(
    refusedPhotoBox &&
    refusedPhotoBox.y >= 0 &&
    refusedPhotoBox.y + refusedPhotoBox.height <= VIEWPORT.height,
  ),
  refusedPhotoBox
    ? `(y=${refusedPhotoBox.y.toFixed(0)}..${(refusedPhotoBox.y + refusedPhotoBox.height).toFixed(0)} of ${VIEWPORT.height})`
    : "(not found)",
);

// The reason has to be readable, not merely present. This box moved from amber
// to the destructive palette in this card, and a palette change is exactly the
// kind of edit that crosses a contrast floor without anyone noticing: the
// component test can only assert which class name is on it.
{
  // Scrolled into view first. Focus moved to the photo control ABOVE this
  // panel, so the panel itself can sit below the fold, and a screenshot clip
  // outside the viewport throws rather than returning a pixel. That is how
  // this check first reported "not measured" while the panel was rendering
  // perfectly well. The "is it on screen" question is about the photo control
  // and is asserted separately above.
  await page
    .locator("[data-refused-photo-message]")
    .scrollIntoViewIfNeeded()
    .catch(() => {});
  const ratio = await paintedTextContrast(
    page,
    "[data-refused-photo-message]",
  ).catch(() => null);
  check(
    "the refusal is legible against its own panel",
    ratio !== null && ratio >= LABEL_FLOOR,
    ratio === null ? "(not measured)" : `(${ratio.toFixed(3)})`,
  );
}

check(
  "no horizontal overflow while the refusal is showing",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

await page
  .getByRole("button", { name: /^add finding$/i })
  .last()
  .click();
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/11-finding-added.png` });

check(
  "the new finding reaches the API as multipart, photo included",
  createRequests.some(
    (r) =>
      r.hasPhoto &&
      r.title === "Missing handrail" &&
      // The revision the PM was looking at. Without it the server's conflict
      // guard either never fires or always does.
      /^\d+$/.test(r.expectedRevision),
  ),
  `(${JSON.stringify(createRequests)})`,
);

// The one thing no jsdom test can settle: what a person actually sees on the
// page for a finding that has no timestamp. Rendering {null} in JSX is legal
// TypeScript and renders nothing, so the badge came out as a black box with a
// clock icon and an empty space after it.
check(
  "the added finding is on the page",
  await page
    .getByText(/missing handrail/i)
    .first()
    .isVisible(),
);
check(
  "a finding with no timestamp shows no empty clock badge",
  await page
    .evaluate(() => {
      // Written against the DOM as it actually is, after two earlier versions
      // of this check passed while being wrong. The first swept the whole
      // document and matched an unrelated section icon. The second scoped to a
      // wrapper holding the OTHER finding's card and cheerfully measured
      // "00:42". The third looked for an icon whose parent had no text, which
      // never matches here because the parent also holds "No Image Available".
      //
      // What the page really renders for a finding with no screenshot is one
      // placeholder div. With a timestamp it holds a clock, the time, and the
      // "No Image Available" label. Without one it must hold the label ALONE:
      // a clock icon means "here is a moment in the video", so on a finding
      // that has no such moment it is a false claim, and an empty <span> where
      // the time should be is a gap a person can see.
      const heading = Array.from(document.querySelectorAll("h3")).find((h) =>
        /missing handrail/i.test(h.textContent ?? ""),
      );
      if (!heading)
        return { ok: false, why: "no heading for the manual finding" };

      let card = heading;
      while (card.parentElement) {
        const text = card.textContent ?? "";
        if (
          /no image available/i.test(text) &&
          !/slab edge undercut/i.test(text)
        )
          break;
        card = card.parentElement;
      }
      if (/slab edge undercut/i.test(card.textContent ?? "")) {
        return { ok: false, why: "scoped to the wrong card" };
      }

      const placeholder = Array.from(card.querySelectorAll("div")).find(
        (d) =>
          /no image available/i.test(d.textContent ?? "") &&
          d.querySelectorAll("div").length === 0,
      );
      if (!placeholder) return { ok: false, why: "no placeholder found" };

      const children = Array.from(placeholder.children);
      return {
        ok:
          children.length === 1 &&
          children[0].tagName.toLowerCase() === "span" &&
          /no image available/i.test(children[0].textContent ?? ""),
        why: "",
        children: children.map(
          (c) =>
            `${c.tagName.toLowerCase()}:${(c.textContent ?? "").trim() || "(empty)"}`,
        ),
      };
    })
    .then((r) => {
      globalThis.__clockDetail = r;
      return r.ok;
    }),
  JSON.stringify(globalThis.__clockDetail ?? {}),
);

check(
  "no horizontal overflow after the finding is added",
  !(await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  )),
);

// -------------------------------------------------------- the frame picker
console.log("\n-- the frame picker --");
// THE ONE SURFACE IN THIS PRODUCT WHOSE MISTAP IS EXPENSIVE. Choosing a frame
// replaces the picture in a document the general contractor already has, so the
// rail's geometry is not cosmetic: a tile a thumb can miss is a wrong picture
// delivered to a client.
//
// jsdom can prove the rail renders three tiles and can prove nothing about
// whether any of them is 44px, whether two of them are far enough apart to tell
// with a thumb, or whether the control that commits the change is reachable
// without re-gripping the phone. That is this section.
{
  const trigger = page.getByRole("button", { name: /show 3 other frames/i });
  const triggerBox = await trigger.boundingBox();
  check(
    "the control that opens the strip is a full target",
    triggerBox !== null && triggerBox.height >= MIN_TOUCH_TARGET_PX,
    triggerBox ? `(${Math.round(triggerBox.height)}px)` : "(not found)",
  );

  await trigger.click();
  await page.getByRole("radiogroup").waitFor({ state: "visible" });

  const tiles = await page.getByRole("radio").all();
  check(
    "the strip drew every frame the server offered",
    tiles.length === 3,
    `(${tiles.length})`,
  );

  // GUARDED, because `boundingBox()` answers null for a node that is not
  // rendered, and a null here would throw a TypeError out of the gate: the run
  // would die rather than report, which reads as a broken script rather than as
  // a missing control.
  const boxes = (await Promise.all(tiles.map((t) => t.boundingBox()))).filter(
    (b) => b !== null,
  );
  const measured = boxes.length === tiles.length && boxes.length >= 2;
  check(
    "every frame in the rail was actually laid out",
    measured,
    `(${boxes.length} of ${tiles.length} measurable)`,
  );
  const smallest = measured
    ? Math.min(...boxes.map((b) => Math.min(b.width, b.height)))
    : null;
  check(
    "every frame in the rail is a full target",
    smallest !== null && smallest >= MIN_TOUCH_TARGET_PX,
    smallest === null
      ? "(not measured)"
      : `(smallest side ${Math.round(smallest)}px)`,
  );

  // PITCH ON THE HORIZONTAL AXIS. The repo's documented separation rule was
  // written for dropdown ROWS and works by targeting a row that follows a row,
  // on the vertical axis. Nothing said it transferred, so it is measured rather
  // than assumed.
  const gap = measured ? boxes[1].x - (boxes[0].x + boxes[0].width) : null;
  check(
    "adjacent frames are separated, so a thumb cannot hit both",
    gap !== null && gap >= 8,
    gap === null ? "(not measured)" : `(${Math.round(gap)}px between them)`,
  );

  // The preview is the instrument the decision is made from. A rail-sized
  // picture cannot answer "is the crack visible", which is the whole question.
  //
  // GUARDED, for the reason the tile measurement above already gives: indexing
  // into a rail that did not render throws a TypeError out of the gate, and a
  // run that dies reads as a broken script rather than as a missing control.
  // This section wrote that rule and then broke it fifteen lines later.
  if (!measured) {
    check("the rail rendered enough tiles to measure the preview", false);
  } else {
    await tiles[2].click();
    const preview = page.getByAltText(/frame at/i);
    const previewBox = await preview.boundingBox();
    check(
      "the selected frame is previewed far larger than its tile",
      previewBox !== null && previewBox.height >= 3 * MIN_TOUCH_TARGET_PX,
      previewBox ? `(${Math.round(previewBox.height)}px tall)` : "(no preview)",
    );

    const compare = page.getByRole("button", {
      name: /compare with the picture/i,
    });
    const compareBox = await compare.boundingBox();
    check(
      "the comparison toggle is a full target",
      compareBox !== null && compareBox.height >= MIN_TOUCH_TARGET_PX,
      compareBox ? `(${Math.round(compareBox.height)}px)` : "(not found)",
    );

    // A/B IN THE SAME RECTANGLE, measured. Side by side at 390px would give each
    // image under 190px and defeat the comparison; the assertion is that the
    // second image occupies the box the first one did.
    await compare.click();
    const currentBox = await page
      .getByAltText(/picture this finding shows now/i)
      .boundingBox();
    check(
      "comparing swaps the image in place rather than shrinking it",
      currentBox !== null &&
        previewBox !== null &&
        Math.abs(currentBox.width - previewBox.width) <= 2 &&
        Math.abs(currentBox.y - previewBox.y) <= 2,
      currentBox
        ? `(${Math.round(currentBox.width)}x${Math.round(currentBox.height)} at y=${Math.round(currentBox.y)})`
        : "(nothing to compare)",
    );
    await compare.click();

    const commit = page.getByRole("button", { name: /use this frame/i });
    const commitBox = await commit.boundingBox();
    check(
      "the control that commits the change is a full target",
      commitBox !== null && commitBox.height >= MIN_TOUCH_TARGET_PX,
      commitBox ? `(${Math.round(commitBox.height)}px)` : "(not found)",
    );

    // TWO TAPS, and the second one is a DIFFERENT control by label. A single tap
    // that replaced a delivered picture would be the defect; this asserts the
    // first tap only arms it.
    await commit.click();
    check(
      "one tap arms the change rather than making it",
      await page
        .getByRole("button", { name: /tap again to replace/i })
        .isVisible(),
    );

    check(
      "the consequence is stated before it can be committed",
      await page.getByText(/PDF the contractor receives/i).isVisible(),
    );

    // THE RESTORE CONTROL, which only a `chosen` finding renders. Its armed label
    // is the longest string on any control here, so it is the one most likely to
    // wrap through the floor.
    {
      const restore = page.getByRole("button", {
        name: /put the original picture back/i,
      });
      // COUNTED BEFORE IT IS MEASURED. `boundingBox()` on a locator that
      // matches nothing WAITS and then throws, so asking for the box first
      // turns a missing control into a dead gate rather than a red check. Same
      // rule as the tile measurement above, and this section broke it twice.
      // Diagnostic first: if the finding itself is not on the page, the missing
      // control is a fixture problem rather than a product one, and the two
      // read identically from a count of zero.
      const chosenFindingOnPage = await page.getByText("Hood trim gap").count();
      check(
        "the already-replaced finding is rendered at all",
        chosenFindingOnPage === 1,
        `(${chosenFindingOnPage} found)`,
      );
      const restoreCount = await restore.count();
      check(
        "the restore control is on a finding that was already replaced",
        restoreCount === 1,
        `(${restoreCount} found)`,
      );

      if (restoreCount === 1) {
        const restoreBox = await restore.boundingBox();
        check(
          "the restore control is a full target",
          restoreBox !== null && restoreBox.height >= MIN_TOUCH_TARGET_PX,
          restoreBox
            ? `(${Math.round(restoreBox.height)}px)`
            : "(not measured)",
        );

        await restore.click();
        const armed = page.getByRole("button", {
          name: /tap again to put the original back/i,
        });
        const armedBox =
          (await armed.count()) === 1 ? await armed.boundingBox() : null;
        check(
          "and it stays a full target once armed, with its longest label",
          armedBox !== null && armedBox.height >= MIN_TOUCH_TARGET_PX,
          armedBox ? `(${Math.round(armedBox.height)}px)` : "(not measured)",
        );
      }
    }

    check(
      "no horizontal overflow with the strip open",
      !(await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      )),
    );
  }
}

// WAIT FOR THE WEBFONTS BEFORE ANY PIXEL IS READ.
//
// `src/index.css` imports Chivo and IBM Plex Mono from Google Fonts, so this
// gate renders a page whose text face depends on a third-party network fetch.
// Until that lands, every string on screen is painted in the fallback, with
// different weight and metrics, and every contrast number below is measured
// against a face no PM will ever see. Measured: a run where
// `fonts.gstatic.com` answered 404 failed both press-contrast checks and
// nothing else explained why.
//
// `document.fonts.ready` covers the SLOW case, which is the common one. The
// failed case is covered by the asset assertion below, which says plainly that
// the numbers after it are not a product verdict. Neither makes the gate
// independent of the network; that is worth its own card rather than a
// half-measure here.
await page.evaluate(() => document.fonts.ready);

check(
  "no console errors",
  errors.length === 0,
  errors.length ? JSON.stringify(errors) : "",
);

// Asserted BEFORE the pixel sections below, deliberately. If this one fails,
// every contrast number that follows was measured against a page that is
// missing something, and the honest reading of those failures is "not
// measured" rather than "the product is wrong".
check(
  "every asset the page asked for actually arrived",
  assetFailures.length === 0,
  assetFailures.length
    ? `${JSON.stringify(assetFailures)} — any contrast failure below this line was measured on an incomplete page, so read it as an instrument fault first`
    : "",
);

// -----------------------------------------------------------------------
// Interaction feedback: hover and press, measured in pixels
// -----------------------------------------------------------------------
//
// `src/components/interaction-feedback.test.ts` asserts the stylesheet still
// SAYS the right thing, and runs in CI. It cannot assert that anything is
// visible: jsdom has no layout and no cascade. This section is the other half.
//
// It reads real pixels rather than computed styles on purpose. The rejected
// first design for this card was a black overlay at 8%, which on the near-black
// primary button computes rgb(23,23,23) -> rgb(21,21,21). A computed-style
// assertion would have called that a pass; it is a two-step change in 255 and
// nobody can see it. So the assertion is a contrast ratio between states.
//
// Two contexts, and the pairing is the point. Asserting only "hover does
// nothing on a phone" passes identically if the utility was never written, was
// written wrong, or was deleted: it is a negative with no live recorder. The
// desktop context asserts the tint IS there, which is what makes the mobile
// assertion mean something.
console.log("\n-- interaction feedback (hover / press) --");

// The theme's own numbers, restated here so a drift in either place shows up as
// a failure rather than as two files quietly agreeing on the wrong thing.
const PRESS_FLOOR = 1.2;
// Deliberately lower than the press floor. Hover is a pointer-device hint and
// does not exist on a phone, which is the device this product is used on. It is
// still a real number rather than "greater than 1", so a tint that rounds to
// nothing fails instead of passing on a technicality.
const HOVER_FLOOR = 1.08;

// A harness page rather than the app itself. Two of the six variants are not
// reachable by driving the UI: `secondary` has no call site at all and
// `default` only implicit ones, so "walk the app and tap things" cannot cover
// the table. The harness loads the BUILT stylesheet, so it is testing what
// ships, not a hand-written copy of it.
const cssHref = await page.evaluate(() =>
  [...document.querySelectorAll('link[rel="stylesheet"]')]
    .map((l) => l.getAttribute("href"))
    .find((h) => h && h.endsWith(".css")),
);
// Guarded, not just described. `.find` returns undefined when the page ships no
// stylesheet link (inlined CSS, a different extension, a TARGET_BASE build that
// does it another way), and `new URL(undefined, base)` cheerfully resolves the
// literal string "undefined" into a 404. The harness then renders unstyled and
// every contrast below reads 1.000, which is indistinguishable from the feature
// being broken. Stopping here is the only outcome that tells the truth.
if (!cssHref) {
  throw new Error(
    "could not find a stylesheet link on the page, so the interaction " +
      "harness would render unstyled and report every state as unchanged.",
  );
}

// THE HARNESS GETS THE STYLESHEET INLINE, NOT THROUGH A LINK, and that is the
// second half of making this check font-deterministic.
//
// Measured: with the link, the harness stylesheet request never reached the route
// at all. Thirteen requests were intercepted and rewritten on this page, none of
// them from the harness document, and the harness ended up with the ORIGINAL
// stylesheet, `@import` and all, from the browser's own cache. It then asked
// Google for the typeface, was refused by the origin guard, and painted
// Liberation Sans while every counter still read clean.
//
// Inlining removes the request, so there is nothing to cache and nothing to
// intercept. It keeps the property the link was there for, because these are the
// SHIPPED bytes rather than a hand-written copy: the same prepared body the route
// serves to the app pages.
//
// The font urls have to be ABSOLUTE here. Inside a `<style>` on an `about:blank`
// document a root-relative `url(/...)` resolves against nothing.
const harnessCss = await prepareStylesheet(new URL(cssHref, base).href, {
  mount: `${base}${FONT_MOUNT}`,
});
// `.rewritten`, not merely truthy. `prepareStylesheet` returns a pass-through
// when the body it read carries no font import, and a 200 that is not the
// stylesheet is exactly that: under TARGET_BASE a single-page-app fallback
// answers 200 with index.html for a missing asset, so `harnessStyle` would be
// `<style>` wrapped around HTML, both harnesses would render unstyled, and every
// press and hover contrast would read 1.000 as a false PRODUCT failure. The
// counters cannot see it, because the harnesses take their stylesheet inline and
// never touch the route.
if (!harnessCss || !harnessCss.rewritten) {
  throw new Error(
    "could not prepare the built stylesheet for the interaction harness" +
      (harnessCss
        ? ": the response carried no font import, so it is not the app stylesheet."
        : ": nothing readable at that url.") +
      " The harness would render unstyled and report every state as unchanged.",
  );
}
const harnessStyle = `<style>${harnessCss.body}</style>`;

// BUTTON-HARNESS-START
// The drift guard in `src/components/interaction-feedback.test.ts` slices the
// file between these two markers and matches only inside. It used to match the
// whole file, which was silently disarmed the moment a second harness elsewhere
// happened to contain the same tokens: a `min-h-11` written for the select
// separation harness satisfied a claim about the button harness, and deleting
// the real ones stayed green. Keep the markers.
const VARIANT_CLASSES = {
  default: "bg-primary text-primary-foreground border border-primary-border",
  destructive:
    "bg-destructive text-destructive-foreground shadow-sm border border-destructive-border",
  outline:
    "border [border-color:var(--button-outline)] shadow-xs active:shadow-none",
  secondary:
    "border bg-secondary text-secondary-foreground border border-secondary-border",
  ghost: "border border-transparent",
  link: "text-primary underline-offset-4 hover:underline [--elevate-1:0] [--elevate-2:0]",
};

// Absolute, not the relative href the app uses. `setContent` leaves the page on
// about:blank, so a relative stylesheet resolves against nothing and the page
// renders unstyled. That failure is quiet in the worst way: every contrast reads
// 1.000, which looks exactly like "the feature is broken" rather than "the test
// harness never loaded any CSS".
const harness = `<!doctype html><html><head>
${harnessStyle}</head>
<body style="margin:0;background:hsl(210 10% 96%)">
<div style="padding:16px;display:flex;flex-direction:column;gap:12px;align-items:flex-start">
${Object.entries(VARIANT_CLASSES)
  .map(
    ([name, cls]) =>
      // Kept token for token in step with button.tsx's cva base. The test at
      // src/components/interaction-feedback.test.ts asserts every one of these
      // against buttonVariants(), because a harness that drifts measures a
      // button that no longer exists and reports a pass for it. It had already
      // lost `touch-manipulation` once, and the guard is what found it.
      `<button id="v-${name}" class="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 hover-elevate active-elevate-2 ${cls} min-h-11 min-w-11 px-4 py-2">Generate Report</button>`,
  )
  .join("\n")}
<button id="v-disabled" disabled class="inline-flex items-center justify-center rounded-md text-sm font-medium disabled:pointer-events-none disabled:opacity-50 hover-elevate active-elevate-2 bg-primary text-primary-foreground border border-primary-border min-h-11 min-w-11 px-4 py-2">Disabled</button>
<button id="v-aria" aria-disabled="true" class="inline-flex items-center justify-center rounded-md text-sm font-medium disabled:pointer-events-none disabled:opacity-50 hover-elevate active-elevate-2 bg-primary text-primary-foreground border border-primary-border min-h-11 min-w-11 px-4 py-2">Busy</button>
</div></body></html>`;
// BUTTON-HARNESS-END

/**
 * One pixel out of a real screenshot, at a fractional position INSIDE an
 * element. Locates the element, refuses to sample one too small to mean
 * anything, and hands the point to `pixelAtPoint`. The decoding itself lives in
 * `decodePixel`, which carries the reasoning for it.
 */
/**
 * Contrast between text and the ground it is ACTUALLY painted on.
 *
 * `contrastRatio` above reads computed styles, and that is wrong the moment a
 * background is semi-transparent. Tailwind's `bg-destructive/10` computes to an
 * rgba with alpha 0.1; the walk-up there treats any non-zero alpha as opaque
 * and parses only the first three numbers, so it measures against pure
 * destructive red, a colour that is nowhere on the screen. Measured on the
 * refusal panel it reported 3.238, then 1.079 for the same visibly-unchanged
 * panel, because the number was never about what a person sees.
 *
 * This samples the rendered pixels instead: one from a part of the panel with
 * no text on it for the ground, and then a scan across a line of text keeping
 * whichever pixel is furthest from that ground, which is the darkest part of a
 * glyph. Antialiasing means the true text colour appears only at a glyph's
 * core, so a fixed sample point lands on a blend and understates the contrast.
 *
 * The same technique the interaction-feedback section uses, and for the same
 * stated reason: a computed style is a claim, a pixel is a measurement.
 */
async function paintedTextContrast(target, selector) {
  const box = await target.locator(selector).boundingBox();
  if (!box || box.width < 16 || box.height < 16) {
    if (process.env.FONT_DEBUG)
      console.error(`[ptc] ${selector} NO BOX ${JSON.stringify(box)}`);
    return null;
  }

  const relLum = ([r, g, b]) => {
    const f = (c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratioOf = (a, b) => {
    const [hi, lo] =
      relLum(a) > relLum(b) ? [relLum(a), relLum(b)] : [relLum(b), relLum(a)];
    return (hi + 0.05) / (lo + 0.05);
  };

  // The ground: 2px inside the top-left corner, which is padding on every panel
  // in this app and so is the panel's own fill with nothing drawn over it.
  const ground = await pixelAtPoint(target, box.x + 2, box.y + 2);

  // A GRID, not one line. The first version scanned a single row near the top
  // and reported a flat 1.000 for a centre-aligned panel with 32px of padding,
  // because every sample landed on empty ground. That is a false FAIL dressed
  // as a measurement, and it is exactly the shape of instrument error this file
  // has been burned by before: the number looked real, so it nearly got acted
  // on as a product defect.
  //
  // 9 columns x 5 rows is 45 samples, the same order of cost as the single row
  // it replaces, and it covers a centred heading, a left-aligned paragraph and
  // a label inside a flex row.
  let furthest = ground;
  let best = 0;
  for (let row = 0; row < 5; row++) {
    const y = box.y + box.height * (0.15 + (0.7 * row) / 4);
    for (let col = 0; col < 9; col++) {
      const x = box.x + box.width * (0.06 + (0.88 * col) / 8);
      const sample = await pixelAtPoint(target, x, y);
      const distance = Math.abs(relLum(sample) - relLum(ground));
      if (distance > best) {
        best = distance;
        furthest = sample;
      }
    }
  }

  // NULL, NOT 1.000, when nothing was found. A ratio of exactly 1 means every
  // sample matched the ground, which is "the scan missed the text", not "the
  // text is invisible". Returning it as a number makes a broken probe
  // indistinguishable from a real contrast failure. The caller reports "not
  // measured", which is a demand to fix the probe rather than the panel.
  if (best < 0.0005) {
    if (process.env.FONT_DEBUG) {
      console.error(
        `[ptc] ${selector} UNIFORM best=${best} box=${JSON.stringify(box)} ground=${JSON.stringify(ground)}`,
      );
    }
    return null;
  }

  // AFTER the sampling, never before it. Recorded here rather than at each call
  // site so every glyph measurement in this file is covered, and one added later
  // is covered without anybody remembering to.
  //
  // The ordering is not taste. With this call ahead of the grid, four panel
  // measurements came back "not measured", which means every sample matched the
  // ground: enabling the DOM and CSS agents on a fresh session immediately
  // before sampling perturbs what gets sampled. That is the probe reporting a
  // product defect that does not exist, which is the exact failure mode the
  // "null rather than 1.000" rule above exists to prevent.
  recordPaintedFace("app", selector, await platformFontsFor(target, selector));

  return ratioOf(ground, furthest);
}

async function pixelAt(target, selector, xFrac, yFrac) {
  const box = await target.locator(selector).boundingBox();
  // A zero-size or clipped element yields the identical pixel for every forced
  // state, and every `ratio(...) === 1` negative below then passes for entirely
  // the wrong reason. Three elements here (link, disabled, aria) are asserted
  // ONLY negatively, so without this nothing in the run proves they rendered at
  // all. Same dead-recorder shape the desktop context exists to close.
  if (!box || box.width < 8 || box.height < 8) {
    throw new Error(
      `${selector} measured ${JSON.stringify(box)}; too small to sample, so ` +
        "any 'nothing changed' result from it would be meaningless.",
    );
  }
  return pixelAtPoint(
    target,
    box.x + box.width * xFrac,
    box.y + box.height * yFrac,
  );
}

/**
 * One pixel at absolute viewport coordinates, for samples that fall OUTSIDE any
 * element's own box. A focus ring is the case that needs it: `ring-offset-2`
 * paints it two pixels beyond the border box, so every fractional position
 * inside the control misses it entirely and reads the control's own fill.
 *
 * No size guard here, unlike `pixelAt`. There is no element to be zero-sized:
 * the caller has already located one and computed a point relative to it.
 */
async function pixelAtPoint(target, x, y) {
  const png = await target.screenshot({
    // `scale: "css"` matters. The mobile context runs at deviceScaleFactor 2, so
    // without it a 1 CSS pixel clip comes back as a 2x2 image and this stops
    // being the single-pixel case the decoder below is written for.
    scale: "css",
    // NOT rounded. `pixelAt` passed these floats straight through before the
    // extraction, and rounding here would move every interaction-feedback
    // sample by up to half a pixel for no reason anybody asked for. A silent
    // half-pixel shift in a contrast measurement reads as a styling regression.
    clip: { x, y, width: 1, height: 1 },
  });
  return decodePixel(png);
}

/**
 * The 1x1 PNG decoder itself, shared by both samplers, written with node
 * builtins.
 *
 * No image library: a 1x1 PNG is one IDAT chunk holding one filter byte and one
 * pixel, so zlib is the whole decoder. The alternative was reaching into
 * `@workspace/api-server`'s `sharp`, which resolves today but couples a
 * frontend script to another package's private dependency for one number. Same
 * reasoning as reading a PDF's page count without a PDF parser elsewhere in
 * this repo.
 */
function decodePixel(png) {
  let at = 8;
  const chunks = [];
  let header = null;
  while (at < png.length) {
    const len = png.readUInt32BE(at);
    const type = png.toString("ascii", at + 4, at + 8);
    if (type === "IHDR") {
      header = {
        width: png.readUInt32BE(at + 8),
        height: png.readUInt32BE(at + 12),
        bitDepth: png[at + 16],
        colourType: png[at + 17],
        interlace: png[at + 20],
      };
    }
    if (type === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + len));
    if (type === "IEND") break;
    at += 12 + len;
  }
  // Checked rather than assumed. This decoder is 8 lines because it only has to
  // handle one shape; if Chromium ever hands back a different one, the right
  // outcome is a loud stop, not three plausible numbers read out of the wrong
  // offsets. A silently wrong pixel here would move a contrast ratio and the
  // failure would look like a styling regression.
  if (
    !header ||
    header.width !== 1 ||
    header.height !== 1 ||
    header.bitDepth !== 8 ||
    header.interlace !== 0 ||
    ![2, 6].includes(header.colourType)
  ) {
    throw new Error(
      `unexpected PNG shape from the screenshot: ${JSON.stringify(header)}. ` +
        "The one-pixel decoder in this file handles 8-bit RGB/RGBA only.",
    );
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks));
  // Byte 0 is the scanline's filter type. With one pixel there is no left or
  // upper neighbour, so every filter reduces to the identity and the byte is
  // skipped rather than applied. R, G and B are the first three channels under
  // both colour type 2 and colour type 6.
  return [raw[1], raw[2], raw[3]];
}

/** Fill colour, sampled off the label; and the label's own darkest pixel. */
async function readButton(target, cdp, root, id, pseudos) {
  const selector = `#v-${id}`;
  const { nodeId } = await cdp.send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector,
  });
  await cdp.send("CSS.forcePseudoState", {
    nodeId,
    forcedPseudoClasses: pseudos,
  });
  // The fill is sampled in the LEFT PADDING at mid height, not above the text.
  // `px-4` is 16px of padding on a button around 150px wide, so 6% across is
  // clear of the glyphs; and mid height is the furthest point from the 1px
  // border and its antialiased edge. Sampling near the top edge instead cost
  // `destructive` 0.15 of measured contrast and would have set the floor from
  // an artifact.
  try {
    const fill = await pixelAt(target, selector, 0.06, 0.5);
    const label = await pixelAt(target, selector, 0.5, 0.5);
    // The `label` pixel above IS a glyph sample, so the face that painted it is
    // recorded here too. The session and the nodeId are already in hand, so this
    // costs one protocol call rather than a new session.
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    recordPaintedFace("harness", `${targetLabel(target)} ${selector}`, fonts);
    return { fill, label };
  } finally {
    // In a `finally`, matching `measurePressedWayBack`. Without it a throw in any
    // of the four awaits above leaves the control stuck in hover and active for
    // the rest of the run, and every later measurement of it is wrong. That
    // pattern was already established elsewhere in this file after a review bot
    // raised it; this path is where it was missing.
    await cdp
      .send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] })
      .catch(() => {});
  }
}

/**
 * Which of the two harness contexts a measurement came from, for the failure
 * detail. Not async: an await inside a forced pseudo state is an extra window in
 * which a throw would leave the control stuck.
 */
function targetLabel(target) {
  return target.viewportSize()?.width === VIEWPORT.width ? "mobile" : "desktop";
}

async function measureAll(target, label) {
  const cdp = await target.context().newCDPSession(target);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const out = {};
  for (const id of [...Object.keys(VARIANT_CLASSES), "disabled", "aria"]) {
    out[id] = {
      rest: await readButton(target, cdp, root, id, []),
      hover: await readButton(target, cdp, root, id, ["hover"]),
      // Forced TOGETHER, because a mouse press is both at once. Forcing
      // :active alone measures a state no pointer user is ever in, and it is
      // the state where the two utilities disagree.
      press: await readButton(target, cdp, root, id, ["hover", "active"]),
    };
  }
  await cdp.detach();
  console.log(`  [${label}]`);
  return out;
}

await page.setContent(harness, { waitUntil: "networkidle" });
// See the note on the desktop harness: with the stylesheet fulfilled from memory
// and no font request going out, `networkidle` resolves before layout has
// necessarily settled.
await page.evaluate(() => document.fonts.ready);
const onPhone = await measureAll(page, "touch, hover: none");

const tinted = Object.keys(VARIANT_CLASSES).filter((v) => v !== "link");

for (const v of tinted) {
  const m = onPhone[v];
  check(
    `press is visible on ${v}`,
    ratio(m.rest.fill, m.press.fill) >= PRESS_FLOOR,
    `contrast ${ratio(m.rest.fill, m.press.fill).toFixed(3)} (floor ${PRESS_FLOOR})`,
  );
  check(
    `label stays readable while ${v} is pressed`,
    ratio(m.press.fill, m.press.label) >= LABEL_FLOOR,
    `contrast ${ratio(m.press.fill, m.press.label).toFixed(3)} (floor ${LABEL_FLOOR})`,
  );
  check(
    `hover does nothing on ${v} on a touch screen`,
    ratio(m.rest.fill, m.hover.fill) === 1,
    `contrast ${ratio(m.rest.fill, m.hover.fill).toFixed(3)}`,
  );
}

check(
  "the link variant keeps its background",
  ratio(onPhone.link.rest.fill, onPhone.link.press.fill) === 1,
);
for (const id of ["disabled", "aria"]) {
  check(
    `a ${id === "aria" ? "busy (aria-disabled)" : "disabled"} button does not respond to a press`,
    ratio(onPhone[id].rest.fill, onPhone[id].press.fill) === 1,
  );
}

// The positive half. Without it every "does nothing" above is satisfied by a
// stylesheet with the utilities deleted.
const desktopCtx = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  serviceWorkers: "block",
});
// The second context, and the reason `installFontSnapshot` takes a context at
// all. Without this line the desktop half fetches the unrewritten stylesheet
// from Google on every run, the "nothing left the origin" claim is false, and
// the flake is not removed but relocated to the half nobody measures: every
// assertion below reads a FILL or a HEIGHT, both of which are font-independent,
// so a desktop context with no typeface measures green.
await installFontSnapshot(desktopCtx, "desktop");
const desktop = await desktopCtx.newPage();
await desktop.setContent(harness, { waitUntil: "networkidle" });
// `networkidle` changes meaning once the stylesheet is fulfilled from memory and
// no font request goes out: it resolves earlier, and layout can still be
// settling when the first box is measured. `document.fonts.ready` is a different
// instrument and a legitimate one, unlike `document.fonts.check`, which was
// measured returning true with the typeface entirely absent.
await desktop.evaluate(() => document.fonts.ready);
const onDesktop = await measureAll(desktop, "pointer, hover: hover");

for (const v of tinted) {
  const m = onDesktop[v];
  check(
    `hover is visible on ${v} on a pointer device`,
    ratio(m.rest.fill, m.hover.fill) >= HOVER_FLOOR,
    `contrast ${ratio(m.rest.fill, m.hover.fill).toFixed(3)} (floor ${HOVER_FLOOR})`,
  );
  // If this ever fails, the cause is almost certainly the emission order: both
  // utilities write the same property at the same specificity and Tailwind
  // sorts them alphabetically, so hover is emitted last and wins a press unless
  // it carries :not(:active).
  check(
    `a press is stronger than a hover on ${v}`,
    ratio(m.rest.fill, m.press.fill) > ratio(m.rest.fill, m.hover.fill),
    `press ${ratio(m.rest.fill, m.press.fill).toFixed(3)} vs hover ${ratio(m.rest.fill, m.hover.fill).toFixed(3)}`,
  );
}

// The box-model half of the card, measured rather than asserted as a class
// string. The vitest side can only check that `destructive` carries a `border`
// token; this is the check that the 36px-next-to-38px it was added to fix is
// actually gone.
const heights = Object.fromEntries(
  await Promise.all(
    ["destructive", "outline", "secondary", "default"].map(async (v) => [
      v,
      (await desktop.locator(`#v-${v}`).boundingBox()).height,
    ]),
  ),
);
check(
  "every filled and outlined variant shares one height",
  new Set(Object.values(heights)).size === 1,
  JSON.stringify(heights),
);

check(
  "the primary button no longer wears the accidental near-white rim",
  await desktop
    .evaluate(
      () =>
        getComputedStyle(document.querySelector("#v-default")).borderTopColor,
    )
    .then((c) => c === "rgba(0, 0, 0, 0)"),
);

await desktopCtx.close();

// -----------------------------------------------------------------------
// Dropdown row separation, including the grouped shape the product never uses
// -----------------------------------------------------------------------
//
// Same reasoning as the interaction harness above: a state the app cannot be
// driven into still ships as part of an exported primitive. Every select in
// this product is ungrouped, so driving the UI proves nothing about
// `SelectGroup`, and the first version of the separation rule was
// a direct-child sibling rule, which spaces the viewport's DIRECT children. In a grouped
// select that is the group wrapper, so the rows inside it stay touching and the
// label gets the margin instead: exactly backwards, and green on every screen
// the gate can reach.
//
// The markup below is the DOM Radix emits, against the BUILT stylesheet, so it
// measures what ships rather than a hand-written copy of the rule.
console.log("\n-- dropdown row separation --");

const sepHarness = `<!doctype html><html><head>
${harnessStyle}</head>
<body style="margin:0">
<div id="flat" data-radix-select-viewport class="p-2 [&_[role=option]+[role=option]]:mt-2">
  <div role="option" class="min-h-11 flex items-center">Ready</div>
  <div role="option" class="min-h-11 flex items-center">Blocked</div>
</div>
<div id="grouped" data-radix-select-viewport class="p-2 [&_[role=option]+[role=option]]:mt-2">
  <div role="group">
    <div class="px-2 py-1.5 text-sm font-semibold">Recent</div>
    <div role="option" class="min-h-11 flex items-center">North Yard</div>
    <div role="option" class="min-h-11 flex items-center">South Yard</div>
  </div>
</div>
</body></html>`;

await page.setContent(sepHarness);
// The other two harnesses wait, and so does this one. Its numbers happen not to
// be face-sensitive today, because the height is floored by a minimum and the
// pitch comes from a margin, but relying on that is relying on luck.
await page.evaluate(() => document.fonts.ready);
for (const shape of ["flat", "grouped"]) {
  const boxes = await page
    .locator(`#${shape} [role="option"]`)
    .all()
    .then((rows) => Promise.all(rows.map((r) => r.boundingBox())));
  const gap = boxes[1].y - (boxes[0].y + boxes[0].height);
  check(
    `${shape} rows are separated`,
    gap >= MIN_ROW_GAP_PX,
    `(${gap.toFixed(0)}px between them)`,
  );
  check(
    `${shape} rows are still full targets`,
    boxes.every((b) => b.height >= MIN_TOUCH_TARGET_PX),
    `(${boxes.map((b) => b.height.toFixed(0)).join(", ")})`,
  );
}
// The label is not a target and must not collect the row margin.
const labelTop = await page.evaluate(
  () =>
    getComputedStyle(document.querySelector("#grouped [role=group] > div"))
      .marginTop,
);
check(
  "the group label does not collect the row margin",
  labelTop === "0px",
  `(margin-top: ${labelTop})`,
);

// ---------------------------------------------------------------------------
// The How To guide, reached the way a project manager reaches it: from the
// header, on a phone, signed in. The unit test proves the labels it quotes
// exist; this proves the page is reachable and readable at 390px, which no
// unit test can, because nothing in the package mounts the router or lays
// anything out.
console.log("\n-- the how to guide --");
// LABELLED so the tap check below can bail out of the rest: this is a bare
// block at module top level, where `return` is a syntax error.
guideChecks: {
  await page.goto(`${base}/`, { waitUntil: "networkidle" });
  const guideLink = page.getByRole("link", { name: /how to use this app/i });
  const guideBox = await guideLink.boundingBox().catch(() => null);
  check(
    "the header offers the guide at the touch floor, inside the viewport",
    Boolean(
      guideBox &&
      guideBox.height >= MIN_TOUCH_TARGET_PX &&
      guideBox.width >= MIN_TOUCH_TARGET_PX &&
      guideBox.x >= 0 &&
      guideBox.x + guideBox.width <= VIEWPORT.width,
    ),
    guideBox
      ? `(${guideBox.width.toFixed(0)}x${guideBox.height.toFixed(0)} at x=${guideBox.x.toFixed(0)})`
      : "(no link in the header)",
  );

  // A real tap, not a goto: the assertion is that the header control takes a
  // thumb to the page, and a goto would pass with the link pointing anywhere.
  let arrived = false;
  if (guideBox) {
    await guideLink.tap();
    arrived = await page
      .getByRole("heading", { level: 1, name: /how to/i })
      .waitFor({ state: "visible", timeout: 15000 })
      .then(() => true)
      .catch(() => false);
  }
  check(
    "tapping it opens the guide",
    arrived && new URL(page.url()).pathname === "/how-to",
    `(landed on ${new URL(page.url()).pathname})`,
  );
  // 25, not 19: the duplicate-names page already files 19.
  await page.screenshot({ path: `${OUT}/25-how-to.png`, fullPage: true });

  // NOTHING BELOW MEANS ANYTHING IF THE TAP DID NOT LAND. Without this the
  // dashboard gets measured and filed as the guide, and every check passes
  // about the wrong page, which is worse than a red run.
  if (!arrived) {
    check(
      "the guide was reached, so the checks below measure it",
      false,
      "(still on the dashboard; the checks below are skipped)",
    );
    break guideChecks;
  }

  check(
    "no horizontal overflow on the guide",
    !(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )),
  );

  // Every section link is a target and lands on a section, measured in the
  // real layout rather than by id lookup alone: a `scroll-mt` that stops
  // covering the sticky header would leave the heading hidden under it.
  const jumps = await page.locator('nav[aria-label="Sections"] a').all();
  const jumpBoxes = await Promise.all(jumps.map((j) => j.boundingBox()));
  // The COUNT is the unit test's job, in the one file CI runs. Here the
  // question is whether each link a thumb can see is a target, so a count
  // pinned in a fourth place would only go stale.
  check(
    `every section link is at the touch floor (${jumps.length} links)`,
    jumps.length > 0 &&
      jumpBoxes.every((b) => b && b.height >= MIN_TOUCH_TARGET_PX),
    `(${jumpBoxes.map((b) => (b ? b.height.toFixed(0) : "none")).join(", ")})`,
  );
  // BOUNDED IN BOTH DIRECTIONS, because one bound alone passes on a tap that
  // did nothing: a jump that never navigated leaves a later heading far below
  // the fold, which is not "under the header" and was the only rejected
  // outcome. And a missing header box is a failure rather than a zero, since
  // `headerBottom = 0` makes every comparison against it vacuously true.
  const misplaced = [];
  for (const jump of jumps) {
    await jump.tap();
    const headerBox = await page.locator("header").boundingBox();
    const id = (await jump.getAttribute("href"))?.slice(1) ?? "";
    const headingBox = await page.locator(`#${id}-heading`).boundingBox();
    if (!headerBox || !headingBox) {
      misplaced.push(`${id}: no box`);
      continue;
    }
    const headerBottom = headerBox.y + headerBox.height;
    if (headingBox.y < headerBottom) misplaced.push(`${id}: under the header`);
    else if (headingBox.y >= VIEWPORT.height)
      misplaced.push(`${id}: below the fold, so the jump did nothing`);
  }
  check(
    "every jump lands its heading in view, below the sticky header",
    jumps.length > 0 && misplaced.length === 0,
    misplaced.length ? `(${misplaced.join("; ")})` : `(${jumps.length} jumps)`,
  );

  // THREE CONSTRAINTS ON WHAT MAY BE MEASURED HERE, each learned from a
  // failing run on this page, and all three are about the instrument rather
  // than the design. Any target that breaks one produces a number nobody
  // should act on, so they are written down.
  //
  // 1. IT MUST PAINT ITS OWN TEXT. The section index nav reported 1.015 with
  //    the face probe resolving no font at all: a nav keeps its text in
  //    descendant links, so the grid sampled the gaps between rows. A ratio
  //    near 1 beside a face probe that resolved nothing is what a container
  //    looks like, and it is not a claim about legibility.
  // 2. ITS BOX MUST BE INSIDE THE VIEWPORT. The sampler clips 1px screenshots
  //    at viewport coordinates, so an off-screen box throws and the caller
  //    reports "not measured". That killed both the full-height container,
  //    measured while the jumps above had left the page at the last section,
  //    and the first bullet of the narration section, which sits below the
  //    fold even at the top of the page.
  // 3. ITS TOP-LEFT CORNER MUST BE GROUND. The ground sample is two pixels in,
  //    so a node whose glyphs start in that corner compares text with text.
  // 4. THE SELECTOR MUST MATCH EXACTLY ONE NODE. `a:first-of-type` reads as
  //    "the first link" and matches all nine, because each one is the only
  //    link inside its own list item, so `boundingBox()` raised a strict-mode
  //    violation. That is worth its own constraint because of how it presents:
  //    the throw happens before any sampling, so with FONT_DEBUG on there is
  //    no NO BOX line and no UNIFORM line, just "not measured". An absent
  //    debug line is the signature of a throw, and it is the one shape that
  //    says nothing at all about the page.
  //
  // The first section-index link satisfies all four: an anchor holding its own
  // text, above the fold once the page is back at the top, glyphs centred in a
  // 44px row so the corner is page fill, and addressed through its list item
  // so the selector is singular.
  await page.evaluate(() => window.scrollTo(0, 0));
  const guideContrast = await paintedTextContrast(
    page,
    'nav[aria-label="Sections"] li:first-child a',
  ).catch(() => null);
  // NAMED FOR WHAT IT MEASURES, which is the section index and not the body
  // copy below it. The four constraints above rule the body out: its bullets
  // sit below the fold. And `furthest` keeps the sample most distant from the
  // ground, so a muted token sharing the box with a foreground one could not
  // trip this even if it were in range. What it does prove is that the page
  // paints real glyphs in a real typeface at a real contrast, which is the
  // failure a stylesheet regression produces.
  check(
    "the guide's section index is legible",
    guideContrast !== null && guideContrast >= LABEL_FLOOR,
    guideContrast === null
      ? "(not measured)"
      : `contrast ${guideContrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
  );
}

// ---------------------------------------------------------------------------
// The upload states, on the one page that can render them.
//
// WHY A SEPARATE PAGE RATHER THAN THE REAL SCREEN. This gate stubs the API by
// intercepting routes, and an intercepted route produces NO `xhr.upload`
// progress events. Measured before this section was written: an 8MB POST
// through a fulfilled route fired ZERO progress events, against one on a real
// connection to a local server. So driving the real upload here would leave the
// progress bar unrendered, and a check that waited for it would report a clean
// pass over a state that never existed. That is the "a skipped gate reads as a
// pass" failure this repository has recorded twice.
//
// So the behaviour (which state follows which) is owned by the component tests,
// where bytes can be emitted deliberately, and this section owns only what a
// real browser can answer: painted contrast, computed text size, touch targets,
// and layout at the narrowest phone still in use.
console.log("\n-- the upload states, at /lab/upload --");
{
  await page.setViewportSize(VIEWPORT);
  await page.goto(`${base}/lab/upload`, { waitUntil: "networkidle" });
  const reached = await page
    .getByRole("heading", { level: 1, name: /upload states/i })
    .waitFor({ state: "visible", timeout: 15000 })
    .then(() => true)
    .catch(() => false);

  // NOTHING BELOW MEANS ANYTHING IF THE PAGE DID NOT LOAD, and a lazy route
  // that fails to load leaves a spinner that every locator below would simply
  // not find, reporting "not measured" rather than a failure.
  check(
    "the upload states page loaded, so the checks below measure it",
    reached,
    reached ? "" : `(still on ${new URL(page.url()).pathname})`,
  );

  if (reached) {
    await page.screenshot({
      path: `${OUT}/26-upload-states.png`,
      fullPage: true,
    });

    // 1. The bar is visible against its own track. An 8px translucent bar on an
    //    off-white card is close to invisible outdoors, and an empty bar nobody
    //    can see reads as no bar rather than as 0%.
    const barBox = await page
      .locator('[data-lab="progress"] [role="progressbar"]')
      .boundingBox()
      .catch(() => null);
    check(
      "the progress bar is thick enough to see on a phone",
      Boolean(barBox && barBox.height >= 12),
      barBox ? `(${barBox.height.toFixed(0)}px tall)` : "(no bar)",
    );

    // 2. It carries its value, which is the half a screen reader uses. The
    //    vendored component consumed `value` for its transform and never
    //    forwarded it, so this rendered as indeterminate with no value at all:
    //    right to the eye, silent to everything else.
    const valueNow = await page
      .locator('[data-lab="progress"] [role="progressbar"]')
      .getAttribute("aria-valuenow")
      .catch(() => null);
    check(
      "the progress bar exposes its value",
      valueNow !== null && Number(valueNow) > 0,
      `(aria-valuenow ${valueNow ?? "absent"})`,
    );

    // 3. The status line is readable in daylight. The line it replaced was
    //    12px, muted and pulsing, which made the most important status on the
    //    screen the least readable thing on it.
    const statusSize = await page
      .locator('[data-lab="progress"] p')
      .first()
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
      .catch(() => null);
    check(
      "the upload status text is at least 16px",
      statusSize !== null && statusSize >= 16,
      statusSize === null ? "(not measured)" : `(${statusSize.toFixed(1)}px)`,
    );

    const statusAnimation = await page
      .locator('[data-lab="progress"] p')
      .first()
      .evaluate((el) => getComputedStyle(el).animationName)
      .catch(() => null);
    check(
      // `=== "none"` only. Accepting null as well meant a selector that matched
      // nothing scored a pass, which is this repository's signature gate defect
      // written into a check added to prevent it.
      "the upload status text does not pulse",
      statusAnimation === "none",
      `(animation ${statusAnimation ?? "not measured"})`,
    );

    // 4. Stop upload is a real thumb target and does not sit against a
    //    neighbour.
    const stopBox = await page
      .locator('[data-lab="progress"] button', { hasText: /stop upload/i })
      .first()
      .boundingBox()
      .catch(() => null);
    check(
      "Stop upload meets the touch floor",
      Boolean(
        stopBox &&
        stopBox.height >= MIN_TOUCH_TARGET_PX &&
        stopBox.x >= 0 &&
        stopBox.x + stopBox.width <= VIEWPORT.width,
      ),
      stopBox
        ? `(${stopBox.width.toFixed(0)}x${stopBox.height.toFixed(0)} at x=${stopBox.x.toFixed(0)})`
        : "(no stop control)",
    );

    // 5. The recovery sentence in the failure panel, measured the same way the
    //    size refusal's already is. This is the sentence a PM acts on.
    const failureContrast = await paintedTextContrast(
      page,
      '[data-lab="failure-incomplete"] [role="alert"] p:nth-of-type(2)',
    ).catch(() => null);
    check(
      "the failure panel's recovery sentence is legible",
      failureContrast !== null && failureContrast >= LABEL_FLOOR,
      failureContrast === null
        ? "(not measured)"
        : `contrast ${failureContrast.toFixed(3)} (floor ${LABEL_FLOOR})`,
    );

    // 6. The branch that can put a second report in the contractor's Dropbox
    //    must actually say so on the page, not only in a test.
    const uncertain = page.locator('[data-lab="failure-receipt-unknown"]');
    const uncertainText = await uncertain.innerText().catch(() => "");
    check(
      // The LIST NAME is part of the assertion. Without it this check passed
      // while the panel pointed at the finished-reports list, which is empty
      // for a job that is still queued, so the sentence invited exactly the
      // resend it exists to prevent.
      //
      // WHAT THE PANEL PROMISES MOVED, AND SO DID THIS. The server now refuses
      // to queue a second report for a key it has already accepted, so the old
      // wording ("check Uploads BEFORE sending it again, or the contractor gets
      // TWO REPORTS") became false in the direction that keeps a project
      // manager from pressing the one control that helps. Those two terms are
      // gone and the guarantee is pinned in their place.
      //
      // NAMING THE LIST SURVIVED THE REWRITE, and it had to: it is the whole of
      // the fix one commit before this card, and the fence does not make it
      // redundant. A retry or a dismiss frees the key, and a second tab holds
      // none, so looking at Uploads is still how somebody sees whether their
      // walkthrough is already building.
      "the receipt-uncertain panel states the guarantee and names Uploads",
      /will not create a second report/i.test(uncertainText) &&
        /same jobsite/i.test(uncertainText) &&
        /check uploads/i.test(uncertainText) &&
        !/recent inspections/i.test(uncertainText),
      uncertainText ? "" : "(panel not rendered)",
    );

    // 6b. The one sentence a project manager reads after pressing a control
    //     that could not do what it said. Stop disappears at that moment, so
    //     this line is the entire explanation for why the screen stopped
    //     offering it, and it has to promise the upload still finishes or the
    //     PM is looking at a frozen page.
    const refused = page.locator('[data-lab="stop-refused"]');
    const refusedText = await refused.innerText().catch(() => "");
    check(
      "the refused-Stop sentence says the video went and that it finishes alone",
      /too late to stop/i.test(refusedText) &&
        /whole video was sent/i.test(refusedText) &&
        /finishes on its own/i.test(refusedText) &&
        // NEVER "the server has it": the answer has not arrived and can still
        // be a refusal. That distinction is the reason for this wording.
        !/received|building/i.test(refusedText),
      refusedText ? "" : "(section not rendered)",
    );
    // THE COPY, NOT THE CONTRAST, and the omission is deliberate. This section
    // sits at the bottom under the ordering rule the lab page states, and the
    // contrast probe clips a single pixel at page coordinates, so it cannot
    // reach a target below the fold. `innerText` can. The typography is the
    // same `text-base font-semibold` the failure sentence above is measured on.

    // 7. Nothing overflows at the narrowest phone still in use. One viewport is
    //    not a responsive strategy, and 320px is where a long filename and a
    //    full-width control start fighting.
    await page.setViewportSize({ width: 320, height: 720 });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    check(
      "nothing overflows horizontally at 320px",
      overflow <= 1,
      `(${overflow}px past the viewport)`,
    );

    const narrowStop = await page
      .locator('[data-lab="progress"] button', { hasText: /stop upload/i })
      .first()
      .boundingBox()
      .catch(() => null);
    check(
      "Stop upload still fits and still meets the floor at 320px",
      Boolean(
        narrowStop &&
        narrowStop.height >= MIN_TOUCH_TARGET_PX &&
        narrowStop.x >= 0 &&
        narrowStop.x + narrowStop.width <= 320,
      ),
      narrowStop
        ? `(${narrowStop.width.toFixed(0)}x${narrowStop.height.toFixed(0)} at x=${narrowStop.x.toFixed(0)})`
        : "(no stop control)",
    );
    await page.screenshot({
      path: `${OUT}/27-upload-states-320.png`,
      fullPage: true,
    });
    await page.setViewportSize(VIEWPORT);
  }
}

// ---------------------------------------------------------------------------
// The typeface snapshot, asserted. Each check below exists because the others
// cannot carry it.
console.log("\n-- the typeface the floors were measured against --");

// 0. A LIVE CONTROL FOR THE OFF-ORIGIN RECORDER, deliberately first.
//
// Everything below reports that nothing left the origin, and in a healthy run
// that is an ABSENCE: no page asks for anything off-origin, so the assertion
// reads identically whether the recorder works, was never attached, or was
// attached to a page that does not exist. This file already applies that
// argument to the painted-face check and to the stylesheet counters, and left
// this one resting on an inference: that `installFontSnapshot` is awaited before
// `newPage()` in both contexts. Nothing guarded that ordering.
//
// So one off-origin request is made ON PURPOSE and the recorder is required to
// have seen it. The request never leaves: the route aborts it, which is the
// other half being proven at the same time. The record is then removed, so the
// assertions below still measure only what the app did.
{
  const control = "https://off-origin-control.invalid/probe.woff2";
  const stats = fontRouting.get("mobile");
  const before = stats.offOrigin.length;
  // The REASON it failed, not merely that it failed. A host that does not
  // resolve fails on its own, so "the fetch threw" would pass with the abort
  // deleted. `ERR_BLOCKED_BY_CLIENT` is what the route's own abort produces and
  // nothing else here does, which is what makes this prove the abort too.
  //
  // AWAITED, not inferred from the in-page fetch settling. `page.evaluate`
  // resolves when the fetch rejects inside the page, and nothing guarantees the
  // `requestfailed` event has reached this process by then, so reading the
  // variable one statement later drops a late event and fails the control
  // intermittently. The listener is removed in a `finally` so a timeout does not
  // leave it attached for the rest of the run.
  let controlFailure = null;
  let resolveFailure;
  const failureSeen = new Promise((r) => {
    resolveFailure = r;
  });
  const noteControl = (req) => {
    if (req.url() !== control) return;
    controlFailure = req.failure()?.errorText ?? "";
    resolveFailure();
  };
  let failureTimeout;
  page.on("requestfailed", noteControl);
  try {
    await page
      .evaluate((u) => fetch(u).catch(() => null), control)
      .catch(() => null);
    await Promise.race([
      failureSeen,
      new Promise((r) => {
        failureTimeout = setTimeout(r, 10_000);
      }),
    ]);
  } finally {
    // Cleared whichever side of the race won: a pending timer holds the event
    // loop open, and this gate's exit code is the whole point of it.
    clearTimeout(failureTimeout);
    page.off("requestfailed", noteControl);
  }

  const seenIt = stats.offOrigin.some((r) => r.startsWith(control));
  check(
    "a deliberate off-origin request is recorded, and blocked by this gate",
    stats.offOrigin.length === before + 1 &&
      seenIt &&
      (controlFailure ?? "").includes("ERR_BLOCKED_BY_CLIENT"),
    `recorded ${stats.offOrigin.length - before} of 1, failure was ${controlFailure ?? "(none seen)"}`,
  );
  // Removed by identity, not by truncating to `before`: truncation would also
  // discard a real off-origin request that arrived while this one was in flight.
  const at = stats.offOrigin.findIndex((r) => r.startsWith(control));
  if (at !== -1) stats.offOrigin.splice(at, 1);
}

// 1. A LIVE NEGATIVE CONTROL. Injected by script rather than into the harness
// markup, so it stays outside the BUTTON-HARNESS markers that
// interaction-feedback.test.ts slices between; that guard has already been
// disarmed once by a second harness appearing inside its range.
//
// Without this, a CDP call that begins returning a stale or empty result reads
// as a pass on every node, and the assertion above becomes agreeable rather than
// live. It is the same reason the hover section runs a desktop context: a
// negative with no live recorder measures nothing.
// On the mobile page, not the desktop one: `desktopCtx` is closed by code that
// already existed, well before this section runs.
await page.evaluate(() => {
  const el = document.createElement("p");
  el.id = "font-negative-control";
  el.style.fontFamily = '"No Such Family Anywhere", monospace';
  el.textContent = "control";
  document.body.appendChild(el);
});
// Laid out before it is asked about. `CSS.getPlatformFontsForNode` reports the
// faces that PAINTED a node, so a node appended and queried in the same tick can
// answer with an empty list, which this check reads as "the probe could not
// resolve it" and fails. Observed once during a mutation run. Reading a bounding
// box forces layout, which is what makes the answer deterministic.
await page.locator("#font-negative-control").boundingBox();
const controlFonts = await platformFontsFor(page, "#font-negative-control");
const controlVerdict = paintedFaceVerdict(
  controlFonts ?? [],
  familiesIn(fontSnapshot.importUrl),
);
check(
  "the painted-face check can still tell a fallback apart from the real thing",
  controlVerdict.measured === true && controlVerdict.ok === false,
  `control reported ${JSON.stringify(controlFonts)}`,
);

// 2. EVERY glyph sampled this run was painted in the app's own typeface.
//
// `.some(isCustomFont)` is the tempting form and it passes the case that
// matters. Probed across three states: a complete face reports ONE custom
// record, no face reports ONE fallback record, and an INCOMPLETE face reports
// TWO, one custom for the glyphs it holds and one fallback for the rest. A
// partial snapshot is exactly the third, so the requirement is that every record
// on the node is custom and in an expected family.
const wrongFace = paintedFaces.filter((f) => f.measured && !f.ok);
const unmeasured = paintedFaces.filter((f) => !f.measured);
check(
  `every glyph sampled was painted in the app's own typeface (${paintedFaces.length} nodes)`,
  paintedFaces.length > 0 && wrongFace.length === 0,
  wrongFace.map((f) => `${f.where}: ${f.why}`).join(" | "),
);
// A probe that could not resolve its node is NOT a wrong typeface, and reporting
// it as one would be this file's own "null rather than 1.000" rule broken. It is
// still a failure, because a check that measured nothing proves nothing.
check(
  "every painted-face probe resolved the node it was asked about",
  unmeasured.length === 0,
  unmeasured.map((f) => `${f.where}: ${f.why}`).join(" | "),
);

// PER-SURFACE FLOORS, because a single total cannot carry this.
//
// Roughly nine tenths of the records come from the two synthetic harnesses, whose
// stylesheet is inlined and never travels the route at all. Only SIX come from
// real app pages: four `paintedTextContrast` call sites and two
// `measurePressedWayBack` calls. Each of those returns early on a small box or a
// uniform sample, which this file treats as a legitimate "not measured", so they
// could silently stop recording while a global `> 0` stayed green on harness
// nodes alone.
//
// The app floor is the number a full run produces, not a fraction of it. A floor
// of four would let both not-found probes disappear and still pass, which is the
// same `>= 1` weakness one size up.
const bySurface = (name) =>
  paintedFaces.filter((f) => f.surface === name).length;
const APP_PAGE_FLOOR = 10;
const HARNESS_FLOOR = 30;
check(
  `glyphs were sampled on both surfaces (app ${bySurface("app")}, harness ${bySurface("harness")})`,
  bySurface("app") >= APP_PAGE_FLOOR && bySurface("harness") >= HARNESS_FLOOR,
  `floors are app >= ${APP_PAGE_FLOOR}, harness >= ${HARNESS_FLOOR}; a drop means a call site stopped recording`,
);

// 3. Both recorders agree, per context.
//
// `seen` is counted from each page's own `response` event and `rewritten` from
// inside the route handler, so they are independent. A page load that bypassed
// the route produces a seen stylesheet with no matching rewrite. An exact
// equality rather than `>= 1`, because `>= 1` passes when eight of nine loads
// silently missed.
for (const stats of fontRouting.values()) {
  // Closed by default: anything off-origin fails unless its host was named in
  // MOBILE_GATE_ALLOWED_OFF_ORIGIN. Nothing leaves the origin either way.
  check(
    `no request left the target origin (${stats.label})`,
    stats.offOrigin.length === 0,
    stats.offOrigin.join(", "),
  );
  if (stats.offOriginOther.length) {
    console.log(
      `  note (${stats.label}): ${stats.offOriginOther.length} off-origin request(s) to an explicitly allowed host were blocked, not failed: ` +
        stats.offOriginOther.join(", "),
    );
  }
  // WHAT THIS DOES AND DOES NOT ENFORCE, stated precisely, because an earlier
  // version of this comment claimed more.
  //
  // `seen` is counted from each page's own response event and `rewritten` and
  // `passedThrough` from inside the route handler, so the two sides are
  // independent recorders: a stylesheet load that bypassed the route entirely
  // shows up as a seen response with no matching route call. It does NOT catch a
  // load served from the browser's memory cache, which fires no response event
  // and no route call and so increments neither. That is not a hole this
  // arithmetic can close, and it is why the painted-face check above exists.
  //
  // `rewritten + passedThrough`, not `rewritten` alone: `seen` counts every
  // same-origin stylesheet, and a build that emits a second chunk without the
  // font import is legitimately passed through. Comparing `rewritten` to `seen`
  // would report that as a broken mechanism.
  //
  // NOT `rewritten > 0`: both harnesses take their stylesheet inline now, so a
  // context that only renders a harness legitimately loads none. What stops a
  // vacuous pass is `facesServed`, because a context that painted nothing from
  // the snapshot served no face whatever its stylesheet count.
  check(
    `every stylesheet the ${stats.label} context loaded was served from the snapshot`,
    stats.rewritten + stats.passedThrough === stats.seen &&
      stats.unprepared.length === 0 &&
      stats.facesServed > 0,
    `rewrote ${stats.rewritten}, passed through ${stats.passedThrough}, browser saw ${stats.seen}, faces served ${stats.facesServed}` +
      (stats.unprepared.length
        ? `, COULD NOT PREPARE ${stats.unprepared.join(", ")}`
        : ""),
  );
}

// 4. The asset assertion, re-run and widened. The original is evaluated once,
// hundreds of lines above, and BOTH harnesses load after it, so anything failing
// during the harness phase went onto an array nobody read again. It also listens
// on one page out of eight. This one covers every page in both contexts and runs
// after everything has loaded.
check(
  `every asset every page asked for arrived (${crossPageAssetFailures.length + assetFailures.length} failures)`,
  crossPageAssetFailures.length === 0 && assetFailures.length === 0,
  [...new Set([...assetFailures, ...crossPageAssetFailures])].join(", "),
);

await ctx.close();
await browser.close();
server.close();

const failed = results.filter((r) => !r.ok);
console.log(
  `\n=== ${results.length - failed.length}/${results.length} passed ===`,
);
console.log("screenshots in", OUT);
process.exit(failed.length === 0 ? 0 : 1);
