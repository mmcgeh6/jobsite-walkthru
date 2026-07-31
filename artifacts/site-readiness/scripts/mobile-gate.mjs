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
// playwright that is already on the machine (the gstack install ships one) and
// skips with a clear message when there is none.
//
// USAGE:
//   PORT=5000 BASE_PATH=/ pnpm --filter @workspace/site-readiness run build
//   node artifacts/site-readiness/scripts/mobile-gate.mjs
//   TARGET_BASE=https://tme-site-visit-web.onrender.com node .../mobile-gate.mjs
//
// The TARGET_BASE form points the same assertions at the DEPLOYED bundle, which
// is how production was verified without needing the QA account's password.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const VIEWPORT = { width: 390, height: 844 };
const MIN_TOUCH_TARGET_PX = 44;

const DIST = path.resolve(import.meta.dirname, "..", "dist", "public");
const OUT = process.env.OUT_DIR ?? path.join(os.tmpdir(), "tme-mobile-gate");

/**
 * Find a playwright install without adding one to this repo.
 *
 * The path is resolved rather than hardcoded because it moves: an earlier note
 * pinned chromium-1148 and by the next card that build had been replaced by
 * chromium-1228, with the inner directory renamed from chrome-linux to
 * chrome-linux64 as well.
 */
function resolvePlaywright() {
  const candidates = [
    path.join(os.homedir(), ".claude/skills/gstack/package.json"),
    path.join(process.cwd(), "package.json"),
  ];
  for (const from of candidates) {
    try {
      return createRequire(from)("playwright");
    } catch {
      // Try the next one.
    }
  }
  return null;
}

/**
 * Ask playwright which browser build IT expects, rather than guessing.
 *
 * The first version of this globbed ~/.cache/ms-playwright and took the highest
 * build number. That is wrong: this machine holds several builds, and the
 * newest one belongs to a different playwright version. Launching it segfaults
 * immediately (`process did exit: signal=SIGSEGV`), which reads like a broken
 * script rather than a mismatched pair. The module and the browser have to come
 * from the same install, and executablePath() is what states that pairing.
 */
function resolveChromium(pw) {
  try {
    const exe = pw.chromium.executablePath();
    if (exe && fs.existsSync(exe)) return exe;
  } catch {
    // Fall through to the manual scan below.
  }
  const root = path.join(os.homedir(), ".cache/ms-playwright");
  if (!fs.existsSync(root)) return null;
  for (const build of fs
    .readdirSync(root)
    .filter((n) => n.startsWith("chromium-"))) {
    for (const dir of ["chrome-linux64", "chrome-linux"]) {
      const exe = path.join(root, build, dir, "chrome");
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

const playwright = resolvePlaywright();
const executablePath = playwright ? resolveChromium(playwright) : null;
if (!playwright || !executablePath) {
  console.log(
    "SKIPPED: no playwright/chromium on this machine.\n" +
      "  This is a manual gate, not a CI check. Install playwright somewhere\n" +
      "  reachable (the gstack skills install ships one) and re-run.",
  );
  process.exit(0);
}
if (!fs.existsSync(DIST) && !process.env.TARGET_BASE) {
  console.log(
    `SKIPPED: ${DIST} does not exist.\n` +
      "  Build first: PORT=5000 BASE_PATH=/ pnpm --filter @workspace/site-readiness run build",
  );
  process.exit(0);
}

fs.mkdirSync(OUT, { recursive: true });

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let file = path.join(DIST, decodeURIComponent(url.pathname));
  // SPA fallback: every unknown path is the app shell.
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(DIST, "index.html");
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
  });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base =
  process.env.TARGET_BASE ?? `http://127.0.0.1:${server.address().port}`;
console.log("target:", base);

const REPORTS = [
  {
    id: 12,
    project_id: 1,
    project_name: "Perry's - Cypress Wood",
    overall_status: "PARTIALLY READY",
    findings_count: 4,
    created_at: "2026-07-14T09:30:00Z",
    pdf_url: null,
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
    pdf_url: null,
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
    pdf_url: null,
    created_by: 3,
    created_by_name: "Dana Cruz",
  },
];

const browser = await playwright.chromium.launch({ executablePath });
const ctx = await browser.newContext({
  viewport: VIEWPORT,
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
});
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(String(e)));

const listRequests = [];
await page.route("**/api/**", (route) => {
  const url = new URL(route.request().url());
  const json = (body) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });

  switch (url.pathname) {
    case "/api/auth/me":
      return json({
        user: { id: 3, email: "qa@example.test", name: "Dana Cruz" },
      });
    case "/api/projects":
      return json([
        { id: 1, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
        {
          id: 2,
          name: "Willow Creek Bldg 3 - North Elevation Phase Two",
          created_at: "2026-07-02",
        },
        { id: 3, name: "136 30th Street", created_at: "2026-07-03" },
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
check(
  "the owner dropdown still offers every owner after one is selected",
  optionsAfter.length === optionsBefore.length,
  `(${optionsBefore.length} -> ${optionsAfter.length})`,
);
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
check(
  "no console errors",
  errors.length === 0,
  errors.length ? JSON.stringify(errors) : "",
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
