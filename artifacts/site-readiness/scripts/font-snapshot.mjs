// The offline typeface snapshot behind the mobile gate, extracted so vitest can
// import it rather than leaving the only check a person running the gate by hand.
// Same reason `serve-dist.mjs` lives next door.
//
// WHY THIS EXISTS. `src/index.css` line 1 imports Chivo and IBM Plex Mono from a
// third party, Vite keeps that import verbatim in the built stylesheet, and every
// pixel assertion in the gate reads PAINTED glyphs. So the numbers depended on
// somebody else's font server. The flake measurement is recorded once, next to
// the asset collector in `mobile-gate.mjs`, and is not restated here: two copies
// of one count is how they end up disagreeing.
//
// WHY NOT SIMPLY BLOCK THE REQUEST, which is the obvious fix and is wrong here.
// This gate asserts ABSOLUTE FLOORS (a pressed label must clear 4.5 against its
// own fill), not a golden image. A pixel-diff suite can absorb a substituted face
// by re-baselining; a floor cannot, because its claim is "legible to a person".
// Measured, same build, request aborted: `destructive` fell 4.954 to 3.155 and
// `secondary` 10.564 to 4.327, both through the 4.5 floor, while all ten press
// and hover tint numbers were byte identical because those sample the button FILL
// rather than the glyph. Blocking would need two readability floors lowered to
// accommodate a typeface nobody is served.
//
// WHY THE FACES ARE NOT COMMITTED. The set is 18 files and 215.6 KB, both
// families are OFL 1.1 so the licence text has to travel with them, and this
// repository is a deliverable. The one argument for committing would be "then the
// gate runs on a fresh clone", and that is already false: it cannot run without a
// machine-resolved playwright either. So the snapshot is resolved from
// MOBILE_GATE_FONT_ROOT, exactly like PLAYWRIGHT_PACKAGE_ROOT and PGLITE_PATH.
//
// WHY THE WHOLE SET AND NOT THE 2 THAT ARE ACTUALLY FETCHED. A browser downloads
// a face only when rendered text matches it, so the app's landing page fetches 2
// of the 18. Which weights the gate's assertions exercise across all of its pages
// has never been measured, and a curated snapshot goes stale toward the FALLBACK,
// which is the defect this exists to remove. Since the snapshot has no repository
// weight, covering the whole request costs nothing.
//
// WHY A DIGEST IS PINNED IN THE REPO, and what it does NOT prove. Hashes stored
// inside the snapshot only prove the snapshot agrees with itself: whoever
// refreshes it replaces the files and the hashes together.
// `font-snapshot.trusted.json` is committed, names the digest of the manifest's
// CONTENT, and is a few hundred bytes of text rather than a third-party binary,
// so it carries no licence obligation. It pins reproducibility, NOT authenticity:
// it says "this is the snapshot this commit was verified against", and says
// nothing about whether that snapshot was a faithful copy of what the url served.
//
// WHY NO EXPIRY. An earlier design carried a maximum snapshot age. It measures
// the clock rather than any property of the bytes: its failure mode is a red gate
// on a calendar date, for a manual check nobody runs on a schedule, which trains
// people to bump the number, and a guard people are trained to bump is gone.
//
// Be precise about what replaced it, because an earlier version of this comment
// overclaimed. NOTHING here establishes that the snapshot still matches what the
// url serves TODAY. These urls carry no version and the files are recut in place,
// so a stale snapshot measures the previously captured face and every assertion
// stays green. Closing that would mean contacting the font host during the run,
// which is the thing this exists to stop. What exists instead is
// `capture-font-snapshot.mjs`, which reports a per-face diff against the current
// snapshot when you ask it to, so the question is answerable on demand rather
// than guessed at on a schedule.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SNAPSHOT_ENV = "MOBILE_GATE_FONT_ROOT";

/** Where the rewritten stylesheet points its faces. Same origin as the app. */
export const FONT_MOUNT = "/__gate-font-snapshot__";

/** The two hosts a face request must never reach. */
export const THIRD_PARTY_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];

/** The only origin a captured face may come from. */
export const FACE_ORIGIN = "https://fonts.gstatic.com";

/**
 * `kind` is the whole point of this error type, because the two kinds mean
 * opposite things to a reader of the run and must not share an exit code.
 *
 * `missing`  -> nothing was checked, exit 2, same as an absent playwright.
 * `invalid`  -> a snapshot IS present and is wrong, which is a FAILURE, exit 1.
 *
 * Giving a stale snapshot the skip code would re-create exactly the confusion
 * that made this gate exit 2 in the first place: ten skipped runs read as ten
 * passes, on the card whose acceptance criterion was "ten runs pass".
 *
 * `missing` is reserved for a machine that was never set up. Everything past the
 * point where a snapshot directory exists is `invalid`, because at that point
 * somebody DID set this up and got it wrong. `font-snapshot.test.ts` pins the
 * kind on every throw, after a mutation battery showed that flipping `invalid`
 * to `missing` on two of them left all tests green.
 */
export class FontSnapshotError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = "FontSnapshotError";
    this.kind = kind;
  }
}

const missing = (m) => new FontSnapshotError(m, "missing");
const invalid = (m) => new FontSnapshotError(m, "invalid");

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Every face url a captured stylesheet declares, in order, duplicates included.
 *
 * Exported and shared, because the capture writes the manifest from this and the
 * gate validates the manifest against it. Two copies of the pattern would not
 * degrade gracefully: `loadSnapshot` compares the counts, so any divergence
 * invalidates every snapshot with a mismatch that names neither copy.
 */
export function faceUrlsIn(css) {
  return [...css.matchAll(/url\((https:\/\/[^)]+)\)/g)].map((m) => m[1]);
}

/**
 * The manifest fields the digest covers.
 *
 * `capturedAt` and `chromiumVersion` are DELIBERATELY excluded, and leaving them
 * in was a real defect rather than an oversight. Hashing a wall-clock timestamp
 * makes the digest pin a capture INSTANT instead of a set of bytes, with three
 * consequences: a re-capture of byte-identical fonts produces a new digest, so a
 * committed file churns for nothing; the capture's own "already names this
 * digest, nothing to commit" branch becomes unreachable; and anybody following
 * the setup instructions on a fresh checkout captures their own snapshot and is
 * told it is "present and wrong". Both fields stay in the manifest for a human.
 */
export function digestedContent(manifest) {
  return {
    importUrl: manifest.importUrl,
    stylesheet: manifest.stylesheet,
    faces: manifest.faces,
    licences: manifest.licences,
    capturedWith: { userAgent: manifest.capturedWith?.userAgent },
  };
}

/**
 * Canonical bytes, so the committed digest is stable against key order and
 * whitespace. Hashing the file as written would make the digest depend on how the
 * capture script happened to serialise it.
 */
export function canonicalise(value) {
  const order = (v) => {
    if (Array.isArray(v)) return v.map(order);
    if (v && typeof v === "object") {
      return Object.keys(v)
        .sort()
        .reduce((acc, k) => {
          acc[k] = order(v[k]);
          return acc;
        }, {});
    }
    return v;
  };
  return Buffer.from(JSON.stringify(order(value)), "utf8");
}

export function manifestDigest(manifest) {
  return sha256(canonicalise(digestedContent(manifest)));
}

/**
 * A path named inside the manifest, resolved and confined to the snapshot root.
 *
 * `path.join(root, value)` alone is not confinement: a `..` entry reads outside
 * the root. The digest makes a hostile manifest hard to produce, but the digest
 * is one check and this is the one that states the invariant, so it does not
 * depend on the other being present.
 */
function confinedPath(root, value, what) {
  if (typeof value !== "string" || value === "") {
    throw invalid(
      `manifest names a ${what} that is not a string: ${JSON.stringify(value)}`,
    );
  }
  const resolved = path.resolve(root, value);
  const rel = path.relative(root, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw invalid(
      `manifest names a ${what} outside the snapshot directory: ${value}`,
    );
  }
  return resolved;
}

/** Read a file the manifest names, reporting a filesystem refusal as `invalid`. */
function readNamed(p, what) {
  try {
    return fs.readFileSync(p);
  } catch (e) {
    throw invalid(
      `cannot read the ${what} the manifest names (${path.basename(p)}): ${e.code ?? e.message}`,
    );
  }
}

/**
 * The one comparison that cannot be made before the browser exists, kept here so
 * it has ONE home and ONE message. An earlier version validated the User-Agent
 * inside `loadSnapshot`, which runs before launch, so the gate re-implemented it
 * inline and the tested copy was the one that never ran.
 *
 * WHY IT MATTERS MORE THAN IT LOOKS: the stylesheet host negotiates on the
 * User-Agent behind a byte-identical url. Measured on the real endpoint, same
 * request: a browser UA gets 18 woff2 files split by unicode-range at 215.6 KB, a
 * bare fetch with no override gets 9 TTF files with no subsetting at 844.9 KB.
 * That is a different font programme, not a smaller one, and comparing the url
 * cannot see it.
 */
export function assertCapturedWith(manifest, userAgent) {
  // Refused rather than skipped. Both sides of this comparison can be absent,
  // and `undefined !== undefined` is false, so a manifest with no recorded
  // User-Agent and a caller with nothing to compare would agree with each other
  // and pass. This is the one check the whole arrangement rests on.
  if (typeof userAgent !== "string" || userAgent === "") {
    throw invalid(
      `no User-Agent to compare the snapshot against, so the check that it was\n` +
        `  captured from this browser cannot be made.`,
    );
  }
  const captured = manifest.capturedWith?.userAgent;
  if (captured !== userAgent) {
    throw invalid(
      `the snapshot was captured with a different User-Agent than this browser sends.\n` +
        `  browser  ${userAgent}\n` +
        `  snapshot ${captured ?? "(none recorded)"}\n` +
        `  The stylesheet is UA negotiated, so this is a snapshot of different files\n` +
        `  behind an identical url. Re-capture with capture-font-snapshot.mjs.`,
    );
  }
}

/**
 * Read and fully validate a snapshot directory.
 *
 * Every failure below is a SEPARATE throw with its own message, deliberately.
 * One shared "snapshot invalid" check passes when three of the four validations
 * are deleted, which is the shape of defect this repository has shipped before,
 * and a mutation battery confirmed several of these throws were untested until
 * `font-snapshot.test.ts` gained one case each.
 *
 * `trusted` is REQUIRED, not optional. An earlier version took it when present
 * and skipped the comparison when absent, so deleting one tracked file disarmed
 * the only external check while every other validation still passed: a self
 * certified snapshot exited 0. That is the repository's own "a guard must
 * require, not search" written as a bug.
 *
 * It takes NO optional validations. It used to take an expected import url and
 * an expected User-Agent and run each one only when the caller passed a truthy
 * value, which is the same defect one level up: nothing passed either, so both
 * comparisons were dead while reading as though the contract were enforced
 * here. The User-Agent comparison cannot live here anyway, because it needs a
 * browser this runs before, so it is `assertCapturedWith` and the caller makes
 * it after launch. The import url is compared by `rewriteStylesheet`, against
 * the stylesheet the app actually serves rather than against a string a caller
 * chose, which is the stronger of the two.
 */
/**
 * BOTH PROPERTIES ARE OPTIONAL, and that is the signature rather than an
 * oversight. The first two things this function does are refuse a call with no
 * `root` and refuse one with no committed digest, and each refusal carries its
 * own exit code. A signature requiring them would describe a function whose
 * refusals cannot be called, which is exactly the shape the tests below it
 * exercise.
 *
 * NOTHING COMPARES THIS TO THE BODY. `checkJs` is off for this package, so
 * TypeScript takes the annotation as authoritative for every typechecked
 * caller and never verifies it against the implementation. A wrong annotation
 * surfaces indirectly, as errors in the callers; the direction that stays
 * silent is the body changing shape while this is left alone. Edit it with the
 * signature.
 *
 * @param {{ root?: string, trusted?: { manifestSha256?: unknown } }} options
 */
export function loadSnapshot({ root, trusted }) {
  if (!root) {
    throw missing(
      `no ${SNAPSHOT_ENV} set, so the typeface the floors are measured against is whatever the network returns.`,
    );
  }
  if (!fs.existsSync(root)) {
    throw missing(`${SNAPSHOT_ENV} does not exist: ${root}`);
  }
  if (!fs.statSync(root).isDirectory()) {
    throw invalid(`${SNAPSHOT_ENV} is not a directory: ${root}`);
  }
  const manifestPath = path.join(root, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw missing(`no manifest.json in ${root}`);
  }

  // Required, and its absence is `invalid` rather than `missing`: this is a
  // tracked file, so on a working checkout it is never absent.
  if (!trusted || typeof trusted.manifestSha256 !== "string") {
    throw invalid(
      `no committed digest to check the snapshot against. font-snapshot.trusted.json\n` +
        `  is a tracked file and must hold a "manifestSha256" string; without it a snapshot\n` +
        `  only proves that it agrees with itself.`,
    );
  }
  if (!/^[0-9a-f]{64}$/.test(trusted.manifestSha256)) {
    throw invalid(
      `the committed digest is not a sha256: ${JSON.stringify(trusted.manifestSha256)}`,
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (e) {
    throw invalid(`manifest.json is not readable JSON: ${e.message}`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw invalid(`manifest.json is not an object`);
  }

  // The committed digest, checked BEFORE anything inside the manifest is
  // trusted. Without this the manifest is self-certifying.
  const actual = manifestDigest(manifest);
  if (actual !== trusted.manifestSha256) {
    throw invalid(
      `the snapshot manifest does not match the digest committed in font-snapshot.trusted.json.\n` +
        `  committed ${trusted.manifestSha256}\n` +
        `  snapshot  ${actual}\n` +
        `  Either this snapshot was not the one this commit was verified against, or it was\n` +
        `  refreshed without updating the committed digest.`,
    );
  }

  for (const key of ["importUrl", "faces", "stylesheet", "capturedWith"]) {
    if (manifest[key] === undefined) {
      throw invalid(`manifest.json has no "${key}"`);
    }
  }
  if (typeof manifest.importUrl !== "string") {
    throw invalid(`manifest.json "importUrl" is not a string`);
  }
  if (!manifest.stylesheet || typeof manifest.stylesheet !== "object") {
    throw invalid(`manifest.json "stylesheet" is not an object`);
  }
  if (!Array.isArray(manifest.faces) || manifest.faces.length === 0) {
    throw invalid(`manifest.json lists no faces`);
  }
  for (const face of manifest.faces) {
    if (!face || typeof face !== "object") {
      throw invalid(`manifest.json has a face entry that is not an object`);
    }
    if (typeof face.url !== "string") {
      throw invalid(`manifest.json has a face entry with no url`);
    }
    // The urls come from a third-party stylesheet response at capture time, and
    // they later decide what the gate serves into the page under test. Origin
    // equality rather than a prefix test: `https://fonts.gstatic.com.evil/x`
    // passes a `startsWith`.
    let origin;
    try {
      origin = new URL(face.url).origin;
    } catch {
      throw invalid(
        `manifest.json has a face url that is not a url: ${face.url}`,
      );
    }
    if (origin !== FACE_ORIGIN) {
      throw invalid(
        `manifest.json names a face from an unexpected origin: ${face.url}`,
      );
    }
  }

  const stylesheetPath = confinedPath(
    root,
    manifest.stylesheet.file,
    "stylesheet",
  );
  if (!fs.existsSync(stylesheetPath)) {
    throw invalid(
      `manifest names a stylesheet that is not there: ${manifest.stylesheet.file}`,
    );
  }
  const stylesheet = readNamed(stylesheetPath, "stylesheet").toString("utf8");
  if (sha256(Buffer.from(stylesheet, "utf8")) !== manifest.stylesheet.sha256) {
    throw invalid(`the captured stylesheet does not match its recorded hash`);
  }

  // THE LICENCE TEXTS, validated rather than merely digested.
  //
  // OFL 1.1 requires the licence to travel with the binaries, and this file says
  // so in three places, but nothing checked it: the manifest's `licences` entry
  // went into the digest and no file was ever read, so a snapshot with the faces
  // and no licence text passed. A claim nothing enforces is worse than no claim.
  if (!Array.isArray(manifest.licences) || manifest.licences.length === 0) {
    throw invalid(
      `manifest.json lists no licences, and the faces may not be redistributed without them`,
    );
  }
  for (const licence of manifest.licences) {
    if (!licence || typeof licence !== "object") {
      throw invalid(`manifest.json has a licence entry that is not an object`);
    }
    const lp = confinedPath(root, licence.file, "licence");
    if (!fs.existsSync(lp)) {
      throw invalid(
        `manifest names a licence that is not there: ${licence.file}`,
      );
    }
    if (sha256(readNamed(lp, "licence")) !== licence.sha256) {
      throw invalid(`licence ${licence.file} does not match its recorded hash`);
    }
  }

  const faces = new Map();
  for (const face of manifest.faces) {
    const p = confinedPath(root, face.file, "face");
    if (!fs.existsSync(p)) {
      throw invalid(`manifest names a face that is not there: ${face.file}`);
    }
    const bytes = readNamed(p, "face");
    if (sha256(bytes) !== face.sha256) {
      throw invalid(`face ${face.file} does not match its recorded hash`);
    }
    faces.set(face.url, { ...face, bytes });
  }

  // Every url() in the captured stylesheet must map to exactly one face on disk.
  // Without this, a stylesheet naming 18 faces beside a directory holding 2
  // validates cleanly and then paints 16 of them from the fallback.
  //
  // DISTINCT urls, not occurrences. One file can be declared in several
  // `unicode-range` blocks: measured on the real response, 33 blocks resolve to
  // 18 files, so counting occurrences reports a mismatch on a good snapshot.
  const urls = new Set(faceUrlsIn(stylesheet));
  const unmapped = [...urls].filter((u) => !faces.has(u));
  if (unmapped.length) {
    throw invalid(
      `the captured stylesheet references ${unmapped.length} face(s) the snapshot does not hold, ` +
        `starting with ${unmapped[0]}`,
    );
  }
  // The other direction: a manifest listing faces the stylesheet never asks for
  // means the snapshot and the stylesheet describe different font programmes.
  if (urls.size !== manifest.faces.length) {
    throw invalid(
      `the captured stylesheet references ${urls.size} distinct faces but the manifest lists ${manifest.faces.length}`,
    );
  }

  return { root, manifest, stylesheet, faces, importUrl: manifest.importUrl };
}

/**
 * Locate the whole `@import ...;` statement that carries `url`, in either legal
 * spelling. The source writes `@import url("https://...");` and the minified
 * build writes `@import"https://...";`, so an exact string match against either
 * one silently matches nothing against the other.
 */
export function findImportStatement(css, url) {
  const at = css.indexOf(url);
  if (at === -1) return null;
  // The NEAREST `@import` before the url, so an earlier unrelated one is not the
  // statement that gets replaced. `src/index.css` carries three imports and only
  // one of them is the font request. A mutation battery caught this: every
  // fixture used to have exactly one import, so `indexOf` passed every test.
  const start = css.lastIndexOf("@import", at);
  if (start === -1) return null;
  // From the END of the url, not from its start. A Google Fonts url contains
  // SEMICOLONS, because that is how it separates weights
  // (`family=Chivo:wght@400;500;600`). Searching from `at` lands inside the url
  // and truncates the statement mid-string. This was not hypothetical: the first
  // version of this file did exactly that and captured a snapshot of one weight
  // instead of nine, silently, because a stylesheet for Chivo 400 is perfectly
  // valid CSS.
  const end = css.indexOf(";", at + url.length);
  if (end === -1) return null;
  return { start, end: end + 1 };
}

/**
 * Rewrite the app's own stylesheet so the faces come from this origin.
 *
 * THROWS when the expected import is absent, and that is the load-bearing half.
 * A `replace()` that matches nothing returns the string unchanged and the run
 * proceeds over the network with the flake intact and nothing saying so. Both
 * directions are asserted: the import must have been there, and the result must
 * name neither third-party host.
 */
export function rewriteStylesheet(
  css,
  { importUrl, stylesheet, faceUrls, mount = FONT_MOUNT },
) {
  const found = findImportStatement(css, importUrl);
  if (!found) {
    throw invalid(
      `the stylesheet does not contain the font import this snapshot was captured for.\n` +
        `  expected ${importUrl}\n` +
        `  Either the app changed its font request, or this response is not the app stylesheet.`,
    );
  }

  let offline = stylesheet;
  for (const url of faceUrls) {
    // Every occurrence, and the count is checked: a face declared in two
    // unicode-range blocks appears twice and a first-match rewrite leaves the
    // second pointing at the third party.
    const before = offline;
    offline = offline.split(url).join(`${mount}/${localName(url)}`);
    if (offline === before) {
      throw invalid(`captured stylesheet does not reference ${url}`);
    }
  }

  // The prefix is preserved deliberately: the font import is not guaranteed to
  // be the first thing in the file, and dropping what came before it would
  // silently delete real rules. A mutation battery caught that too, because
  // every fixture used to put the import at offset 0.
  const result =
    css.slice(0, found.start) + offline + "\n" + css.slice(found.end);

  for (const host of THIRD_PARTY_HOSTS) {
    if (result.includes(host)) {
      throw invalid(
        `the rewritten stylesheet still names ${host}, so a face would still be fetched over the network`,
      );
    }
  }
  return result;
}

/**
 * A stable, collision-free local name for a captured face url.
 *
 * The digest prefix is what makes it collision-free: basenames repeat across
 * families. The sanitised basename is kept so a human can tell the files apart,
 * and it is not decoration: a name reduced to the digest alone satisfies a shape
 * check, which is why the test pins the basename specifically.
 */
export function localName(url) {
  const base = url
    .split("/")
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, "_");
  return `${sha256(Buffer.from(url, "utf8")).slice(0, 12)}-${base}`;
}

/**
 * Read the font import url out of a built stylesheet, so the gate compares the
 * snapshot against what the app actually asks for rather than against a constant
 * somebody has to remember to update.
 */
export function readImportUrl(css) {
  // The url is QUOTED in both spellings this project produces: the source writes
  // `@import url("https://...");` and Vite's minifier writes `@import"https://...";`
  // So the closing quote is the terminator, and it has to be, because the url
  // contains semicolons between weights and the `@import` statement also ends in
  // one. Excluding `;` from the character class truncates
  // `family=Chivo:wght@400;500;...` to `family=Chivo:wght@400`, which is still a
  // valid request for a DIFFERENT font programme, so nothing downstream notices.
  const quoted = css.match(
    /@import\s*(?:url\(\s*)?(["'])(https:\/\/fonts\.googleapis\.com\/[^"']+)\1/,
  );
  if (quoted) return quoted[2];
  // Unquoted `url(...)` is legal CSS too. Here `)` terminates, and a semicolon
  // inside the parentheses is part of the url.
  const bare = css.match(
    /@import\s*url\(\s*(https:\/\/fonts\.googleapis\.com\/[^)\s]+)\s*\)/,
  );
  return bare ? bare[1] : null;
}

/**
 * The families a node may legitimately be painted in, read from the request the
 * app actually makes rather than from a list somebody has to keep in step.
 *
 * Three copies of this list used to exist: a constant in the gate, the licence
 * map in the capture, and `index.css` itself. Renaming a family left the gate
 * rejecting every node painted in the new one, and the failure named no list.
 */
export function familiesIn(importUrl) {
  return new URL(importUrl).searchParams
    .getAll("family")
    .map((f) => f.split(":")[0].replace(/\+/g, " "));
}

/**
 * Which typeface actually painted a node, judged from Chromium's platform-font
 * report.
 *
 * `.some(isCustomFont)` is the tempting form and it is wrong. Measured across
 * three states with CDP `CSS.getPlatformFontsForNode`:
 *
 *   complete face   -> ONE record, isCustomFont true, family "Chivo Medium"
 *   no face at all  -> ONE record, isCustomFont false, family "DejaVu Sans"
 *   INCOMPLETE face -> TWO records, one custom for the glyphs it holds and one
 *                      fallback for the rest
 *
 * The third state is what a partial snapshot produces, and `.some` calls it a
 * pass. So the requirement is that every record is custom, in an expected
 * family, and actually painted glyphs.
 *
 * WHAT THIS DELIBERATELY DOES NOT CHECK, stated so nobody reads more into it.
 * It does not check that a node uses the RIGHT one of the app's families: a
 * regression applying the mono face to every button would pass. Teaching it the
 * expected family per node means a mapping over roughly fifty nodes that drifts
 * with the markup, which is worth its own card rather than a guess here. And it
 * cannot see a snapshot that dropped a WEIGHT, because Chivo arrives as one
 * variable file and a 400 node and a 700 node both report "Chivo Medium". The
 * committed manifest digest is what covers a changed face set. Nothing in this
 * function does, and an earlier version of this comment wrongly credited a
 * face-count validation that does not exist.
 */
export function paintedFaceVerdict(fonts, families) {
  // `null` means the probe could not resolve the node, which is NOT the same as
  // "painted in the wrong face". Reporting an instrument failure as a product
  // failure is the mistake this file's own "null rather than 1.000" rule exists
  // to prevent, so it gets its own outcome.
  if (fonts === null || fonts === undefined) {
    return {
      measured: false,
      ok: false,
      why: "the probe could not resolve the node",
    };
  }
  if (!Array.isArray(fonts) || fonts.length === 0) {
    return {
      measured: false,
      ok: false,
      why: "no platform font reported for the node",
    };
  }
  // Equality or a space-separated style suffix ("Chivo Medium"), never a bare
  // prefix or `includes`: both accept an unrelated family whose name merely
  // contains an expected one, and a mutation battery showed the old fixture set
  // could not tell the difference.
  const matches = (name) =>
    families.some((fam) => name === fam || name.startsWith(`${fam} `));
  const bad = fonts.filter(
    (f) =>
      !f.isCustomFont || !matches(f.familyName ?? "") || !(f.glyphCount > 0),
  );
  const describe = () =>
    fonts
      .map(
        (f) =>
          `${f.familyName}${f.isCustomFont ? "" : " (fallback)"} x${f.glyphCount}`,
      )
      .join(", ");
  return { measured: true, ok: bad.length === 0, why: describe() };
}
