// How the browser checks in this directory find a playwright and a chromium,
// extracted so `mobile-gate.mjs` and `capture-font-snapshot.mjs` cannot drift
// apart. They must not: the gate refuses a font snapshot captured with a
// different User-Agent than it sends, and the User-Agent depends on HOW the
// browser is launched, so two copies of this that disagree make the gate refuse
// its own snapshot for ever.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

/**
 * Find a playwright install without adding one to this repo.
 *
 * The path is resolved rather than hardcoded because it moves: an earlier note
 * pinned chromium-1148 and by the next card that build had been replaced by
 * chromium-1228, with the inner directory renamed from chrome-linux to
 * chrome-linux64 as well.
 */
export function resolvePlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PACKAGE_ROOT
      ? path.join(process.env.PLAYWRIGHT_PACKAGE_ROOT, "package.json")
      : null,
    path.join(process.cwd(), "package.json"),
    path.join(import.meta.dirname, "..", "package.json"),
  ].filter(Boolean);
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
export function resolveChromium(pw) {
  try {
    const exe = pw.chromium.executablePath();
    if (exe && fs.existsSync(exe)) return exe;
  } catch {
    // Skipping loudly is the correct outcome.
  }
  // There used to be a fallback here that scanned ~/.cache/ms-playwright and
  // took the first chromium build it found. It was removed because it defeats
  // the reason executablePath() is used at all: this machine holds several
  // builds, the newest belongs to a different playwright version, and launching
  // a mismatched one exits with SIGSEGV. A fallback that reintroduces the exact
  // failure the primary path exists to avoid is worse than no fallback, because
  // the segfault reads as a broken script rather than a missing install.
  return null;
}

/**
 * The launch options every browser check here must share.
 *
 * PASSING `executablePath` CHANGES THE USER-AGENT, on the same binary. Measured:
 *
 *   launch({})                     ->  HeadlessChrome/151.0.7922.34
 *   launch({ executablePath })     ->  HeadlessChrome/151.0.0.0
 *
 * `browser.version()` reports 151.0.7922.34 in both cases. Playwright applies a
 * User-Agent override when it recognises a build from its own registry and lets
 * the browser's own reduced string through when it is handed a path instead.
 *
 * That matters far more than it looks, because `fonts.googleapis.com` negotiates
 * on the User-Agent behind a byte-identical url: measured, a browser UA gets 18
 * woff2 files and a bare fetch gets 9 TTF files. Two scripts here launching two
 * different ways would capture and then measure two different font programmes,
 * and the only symptom would be a gate refusing a snapshot that looks correct.
 * So both go through this one function.
 */
export function launchOptions(pw) {
  const executablePath = resolveChromium(pw);
  return executablePath ? { executablePath } : null;
}
