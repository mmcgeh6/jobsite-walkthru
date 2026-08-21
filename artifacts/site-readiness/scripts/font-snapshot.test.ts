// The offline typeface snapshot, checked here rather than only by whoever runs
// the browser gate by hand. Same reason `serve-dist.test.ts` exists next door:
// logic left inline in a manual gate has exactly one reader.
//
// EVERY VALIDATION GETS ITS OWN TEST, and every throw gets its `kind` pinned. A
// single shared "an invalid snapshot throws" case passes when three of the four
// validations are deleted, and a mutation battery against an earlier version of
// this file found exactly that: the stylesheet-hash check, the required-keys
// loop, the faces guard and the root-is-a-directory check could all be deleted
// with every test still green, and flipping two `invalid` throws to `missing`
// (which is the difference between exit 1 and exit 2) was invisible too.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FACE_ORIGIN,
  FONT_MOUNT,
  FontSnapshotError,
  SNAPSHOT_ENV,
  assertCapturedWith,
  canonicalise,
  digestedContent,
  faceUrlsIn,
  familiesIn,
  findImportStatement,
  loadSnapshot,
  localName,
  manifestDigest,
  paintedFaceVerdict,
  readImportUrl,
  rewriteStylesheet,
  sha256,
} from "./font-snapshot.mjs";

const IMPORT_URL =
  "https://fonts.googleapis.com/css2?family=Chivo:wght@400;500;600;700;800;900&family=IBM+Plex+Mono:wght@400;500;600&display=swap";

const FACE_A = `${FACE_ORIGIN}/s/chivo/v21/aaaaaaa.woff2`;
const FACE_B = `${FACE_ORIGIN}/s/ibmplexmono/v20/bbbbbbb.woff2`;

const CAPTURED = [
  `/* latin */`,
  `@font-face{font-family:'Chivo';font-weight:400;src:url(${FACE_A}) format('woff2');unicode-range:U+0000-00FF}`,
  `@font-face{font-family:'Chivo';font-weight:500;src:url(${FACE_A}) format('woff2');unicode-range:U+0100-024F}`,
  `@font-face{font-family:'IBM Plex Mono';font-weight:400;src:url(${FACE_B}) format('woff2')}`,
].join("\n");

const UA = "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/151.0.0.0";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Manifest = Record<string, unknown>;

/** A snapshot on disk, valid unless a mutation is asked for. */
function writeSnapshot(
  mutate: (m: Manifest) => void = () => {},
  { withhold }: { withhold?: string } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "font-snapshot-test-"));
  dirs.push(root);

  const faces = [FACE_A, FACE_B].map((url, i) => {
    const bytes = Buffer.from(`face-${i}-bytes`);
    const file = localName(url);
    if (withhold !== file) fs.writeFileSync(path.join(root, file), bytes);
    return { url, file, sha256: sha256(bytes), bytes: bytes.length };
  });

  fs.writeFileSync(path.join(root, "stylesheet.css"), CAPTURED);
  // WRITTEN, not merely named. The earlier fixture listed a licence file it never
  // created, so the "valid snapshot" case was quietly invalid and the absence of
  // any licence validation could not be seen from here.
  const licenceText = "OFL 1.1 text";
  fs.writeFileSync(path.join(root, "OFL-Chivo.txt"), licenceText);
  const manifest: Manifest = {
    importUrl: IMPORT_URL,
    stylesheet: {
      file: "stylesheet.css",
      sha256: sha256(Buffer.from(CAPTURED, "utf8")),
    },
    faces,
    licences: [
      {
        family: "Chivo",
        file: "OFL-Chivo.txt",
        source: "https://x/OFL.txt",
        sha256: sha256(Buffer.from(licenceText, "utf8")),
      },
    ],
    capturedWith: { userAgent: UA, chromiumVersion: "151.0.7922.34" },
    capturedAt: "2026-08-21T00:00:00.000Z",
  };
  mutate(manifest);
  fs.writeFileSync(
    path.join(root, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
  return {
    root,
    manifest,
    trusted: { manifestSha256: manifestDigest(manifest) },
  };
}

function thrown(fn: () => unknown): FontSnapshotError {
  try {
    fn();
  } catch (e) {
    return e as FontSnapshotError;
  }
  throw new Error("expected a throw and got none");
}

/** Every rejection here must be `invalid`: a present-and-wrong snapshot is a failure, not a skip. */
function expectInvalid(fn: () => unknown, fragment: string) {
  const e = thrown(fn);
  expect(e).toBeInstanceOf(FontSnapshotError);
  expect(e.kind).toBe("invalid");
  expect(e.message).toContain(fragment);
  return e;
}

describe("reading the font request out of a stylesheet", () => {
  // THE SEMICOLON IS THE WHOLE TEST. A Google Fonts url separates weights with
  // semicolons and an `@import` statement also ends in one, so a terminator set
  // that includes `;` truncates `wght@400;500;600` down to `wght@400`. That is
  // still a VALID request for a different font programme, so nothing downstream
  // notices: the first version of this shipped a snapshot of one weight instead
  // of nine.
  it("keeps the semicolons that separate weights", () => {
    expect(readImportUrl(`@import url("${IMPORT_URL}");body{color:red}`)).toBe(
      IMPORT_URL,
    );
    expect(readImportUrl(`@import"${IMPORT_URL}";@layer components;`)).toBe(
      IMPORT_URL,
    );
  });

  it("reads the minified spelling Vite actually emits", () => {
    expect(readImportUrl(`@import"${IMPORT_URL}";`)).toBe(
      readImportUrl(`@import url("${IMPORT_URL}");`),
    );
  });

  it("reads an unquoted url(), where the closing paren terminates", () => {
    expect(readImportUrl(`@import url(${IMPORT_URL});`)).toBe(IMPORT_URL);
  });

  it("answers null when there is no font import", () => {
    expect(readImportUrl("@layer components;body{color:red}")).toBeNull();
  });

  it("spans the whole statement, measured from the END of the url", () => {
    const css = `@import"${IMPORT_URL}";body{color:red}`;
    const found = findImportStatement(css, IMPORT_URL)!;
    expect(css.slice(found.start, found.end)).toBe(`@import"${IMPORT_URL}";`);
    expect(css.slice(found.end)).toBe("body{color:red}");
  });

  // A SURVIVING MUTANT until this existed: every fixture had exactly one
  // `@import`, so `lastIndexOf` could be relaxed to `indexOf` with all tests
  // green. `src/index.css` carries three imports.
  it("picks the import that carries the url, not the first import in the file", () => {
    const css = `@import"https://example.test/other.css";@import"${IMPORT_URL}";body{color:red}`;
    const found = findImportStatement(css, IMPORT_URL)!;
    expect(css.slice(found.start, found.end)).toBe(`@import"${IMPORT_URL}";`);
    expect(css.slice(0, found.start)).toBe(
      `@import"https://example.test/other.css";`,
    );
  });
});

describe("the family list", () => {
  // Three copies of this used to exist: a constant in the gate, the licence map
  // in the capture, and index.css itself.
  it("comes from the request the app actually makes", () => {
    expect(familiesIn(IMPORT_URL)).toEqual(["Chivo", "IBM Plex Mono"]);
  });
});

describe("finding the faces a stylesheet declares", () => {
  it("returns every occurrence, so a duplicate is visible to the caller", () => {
    expect(faceUrlsIn(CAPTURED)).toEqual([FACE_A, FACE_A, FACE_B]);
  });

  it("returns nothing for a stylesheet with no faces", () => {
    expect(faceUrlsIn("body{color:red}")).toEqual([]);
  });
});

describe("rewriting the app stylesheet", () => {
  const rewrite = (css: string, mount?: string) =>
    rewriteStylesheet(css, {
      importUrl: IMPORT_URL,
      stylesheet: CAPTURED,
      faceUrls: [FACE_A, FACE_B],
      ...(mount ? { mount } : {}),
    });

  it("replaces the import with the captured faces, pointing at this origin", () => {
    const out = rewrite(`@import"${IMPORT_URL}";body{color:red}`);
    expect(out).not.toContain("fonts.googleapis.com");
    expect(out).not.toContain("fonts.gstatic.com");
    // The exact count is pinned. `toContain` would pass on one face out of three.
    expect(out.match(/@font-face/g)).toHaveLength(3);
    expect(out).toContain(`url(${FONT_MOUNT}/${localName(FACE_A)})`);
    expect(out).toContain(`url(${FONT_MOUNT}/${localName(FACE_B)})`);
    expect(out).toContain("body{color:red}");
  });

  // A SURVIVING MUTANT until this existed: every fixture put the import at
  // offset 0, so a version that dropped everything before it passed every test
  // while silently deleting real rules.
  it("keeps what came BEFORE the import, byte for byte", () => {
    const out = rewrite(
      `:root{--a:1}@media print{a{color:red}}@import"${IMPORT_URL}";b{x:1}`,
    );
    expect(out.startsWith(":root{--a:1}@media print{a{color:red}}")).toBe(true);
    expect(out).toContain("b{x:1}");
  });

  // THE LOAD-BEARING TEST. A `replace()` that matches nothing returns the string
  // unchanged, the run proceeds over the network with the flake intact, and
  // nothing says so.
  it("THROWS when the expected import is absent, rather than passing the css through", () => {
    expectInvalid(
      () => rewrite("@layer components;body{color:red}"),
      "does not contain the font import",
    );
  });

  it("THROWS when the captured stylesheet does not name a face it was handed", () => {
    expectInvalid(
      () =>
        rewriteStylesheet(`@import"${IMPORT_URL}";`, {
          importUrl: IMPORT_URL,
          stylesheet: CAPTURED,
          faceUrls: [FACE_A, `${FACE_ORIGIN}/s/never/seen.woff2`],
        }),
      "does not reference",
    );
  });

  it("rewrites EVERY occurrence, not the first", () => {
    const out = rewrite(`@import"${IMPORT_URL}";`);
    expect(out.match(new RegExp(localName(FACE_A), "g"))).toHaveLength(2);
  });

  // The LAST line of defence, and it survived a mutation battery until this
  // existed: the loop only proves every face it was HANDED got replaced. A
  // captured stylesheet naming a face the manifest never listed sails through.
  it("THROWS when the captured stylesheet names a face nobody replaced", () => {
    expectInvalid(
      () =>
        rewriteStylesheet(`@import"${IMPORT_URL}";`, {
          importUrl: IMPORT_URL,
          stylesheet: `${CAPTURED}\n@font-face{font-family:'Ghost';src:url(${FACE_ORIGIN}/s/ghost/z.woff2)}`,
          faceUrls: [FACE_A, FACE_B],
        }),
      "still names fonts.gstatic.com",
    );
  });

  it("takes an absolute mount, which the inline harness needs", () => {
    // Inside a `<style>` on an about:blank document a root-relative url()
    // resolves against nothing, so the harness passes an absolute mount.
    const out = rewrite(
      `@import"${IMPORT_URL}";`,
      "http://127.0.0.1:1234/__x__",
    );
    expect(out).toContain(
      `url(http://127.0.0.1:1234/__x__/${localName(FACE_A)})`,
    );
  });
});

describe("loading a snapshot from disk", () => {
  it("accepts a snapshot that is internally consistent and matches its digest", () => {
    const { root, trusted } = writeSnapshot();
    const snap = loadSnapshot({ root, trusted });
    expect(snap.faces.size).toBe(2);
    expect(snap.importUrl).toBe(IMPORT_URL);
  });

  // `missing` and `invalid` map to DIFFERENT exit codes, and conflating them is
  // the defect this gate's exit codes exist to prevent: ten skipped runs were
  // read as ten passes on the card whose criterion was "ten runs pass".
  it("reports an absent root as MISSING, which is a skip", () => {
    expect(thrown(() => loadSnapshot({ root: undefined })).kind).toBe(
      "missing",
    );
    expect(
      thrown(() => loadSnapshot({ root: "/no/such/dir/anywhere" })).kind,
    ).toBe("missing");
    expect(thrown(() => loadSnapshot({ root: undefined })).message).toContain(
      SNAPSHOT_ENV,
    );
  });

  it("reports a root with no manifest as MISSING", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "font-snapshot-empty-"));
    dirs.push(root);
    expect(thrown(() => loadSnapshot({ root })).kind).toBe("missing");
  });

  // A FILE where a directory belongs is somebody's mistake, not an unconfigured
  // machine, so it is `invalid`. This branch survived a mutation battery.
  it("reports a root that is a FILE as invalid, not a skip", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "font-snapshot-file-"));
    dirs.push(dir);
    const asFile = path.join(dir, "not-a-dir");
    fs.writeFileSync(asFile, "x");
    expectInvalid(() => loadSnapshot({ root: asFile }), "not a directory");
  });

  // THE TRUST ANCHOR IS REQUIRED. An earlier version skipped the comparison when
  // the committed file was absent, so deleting one tracked file left a self
  // certified snapshot exiting 0 with every other validation passing.
  it("REFUSES to run with no committed digest at all", () => {
    const { root } = writeSnapshot();
    expectInvalid(() => loadSnapshot({ root }), "font-snapshot.trusted.json");
    expectInvalid(
      () => loadSnapshot({ root, trusted: {} }),
      "font-snapshot.trusted.json",
    );
    expectInvalid(
      () => loadSnapshot({ root, trusted: { manifestSha256: 42 as never } }),
      "font-snapshot.trusted.json",
    );
  });

  it("refuses a committed digest that is not a sha256", () => {
    const { root } = writeSnapshot();
    expectInvalid(
      () => loadSnapshot({ root, trusted: { manifestSha256: "nope" } }),
      "not a sha256",
    );
  });

  it("reports a manifest that does not match the COMMITTED digest as invalid", () => {
    const { root } = writeSnapshot();
    expectInvalid(
      () => loadSnapshot({ root, trusted: { manifestSha256: "0".repeat(64) } }),
      "font-snapshot.trusted.json",
    );
  });

  // Four separate cases, one per required key. A shared "invalid manifest" test
  // passes when three of the four checks are deleted, and the whole loop
  // survived a mutation battery until these existed.
  for (const key of ["importUrl", "faces", "stylesheet", "capturedWith"]) {
    it(`reports a manifest with no "${key}" as invalid`, () => {
      const { root, manifest } = writeSnapshot((m) => {
        delete m[key];
      });
      expectInvalid(
        () =>
          loadSnapshot({
            root,
            trusted: { manifestSha256: manifestDigest(manifest) },
          }),
        `has no "${key}"`,
      );
    });
  }

  it("reports a faces list that is empty as invalid", () => {
    const { root, manifest } = writeSnapshot((m) => {
      m.faces = [];
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "lists no faces",
    );
  });

  it("reports a faces value that is not an array as invalid", () => {
    const { root, manifest } = writeSnapshot((m) => {
      m.faces = { nope: true };
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "lists no faces",
    );
  });

  it("reports a stylesheet entry that is not an object as invalid", () => {
    const { root, manifest } = writeSnapshot((m) => {
      m.stylesheet = "stylesheet.css";
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      '"stylesheet" is not an object',
    );
  });

  it("reports a missing stylesheet file as invalid", () => {
    const { root, trusted } = writeSnapshot();
    fs.rmSync(path.join(root, "stylesheet.css"));
    expectInvalid(
      () => loadSnapshot({ root, trusted }),
      "stylesheet that is not there",
    );
  });

  // A SURVIVING MUTANT until this existed. Nothing tampered with the captured
  // stylesheet, and it is the only thing binding the committed digest to the
  // stylesheet BYTES: the manifest digest covers the sha256 STRING inside the
  // manifest, and nothing re-derives it from the file.
  it("reports a TAMPERED stylesheet as invalid, with the manifest left intact", () => {
    const { root, trusted } = writeSnapshot();
    fs.writeFileSync(
      path.join(root, "stylesheet.css"),
      CAPTURED.replace("font-weight:400", "font-weight:900"),
    );
    expectInvalid(
      () => loadSnapshot({ root, trusted }),
      "does not match its recorded hash",
    );
  });

  it("reports a face whose bytes do not match its recorded hash as invalid", () => {
    const { root, trusted, manifest } = writeSnapshot();
    const face = (manifest.faces as { file: string }[])[0];
    fs.writeFileSync(path.join(root, face.file), "tampered");
    expectInvalid(
      () => loadSnapshot({ root, trusted }),
      "does not match its recorded hash",
    );
  });

  it("reports a face the manifest names but the directory lacks as invalid", () => {
    const { root, trusted } = writeSnapshot(() => {}, {
      withhold: localName(FACE_B),
    });
    expectInvalid(() => loadSnapshot({ root, trusted }), "not there");
  });

  // A curated snapshot is the defect coming back wearing a fixture.
  it("reports a stylesheet that references more faces than the snapshot holds", () => {
    const { root, manifest } = writeSnapshot((m) => {
      (m.faces as unknown[]).pop();
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "does not hold",
    );
  });

  it("reports a manifest listing faces the stylesheet never references", () => {
    const extra = `${FACE_ORIGIN}/s/extra/never-referenced.woff2`;
    const { root, manifest } = writeSnapshot((m) => {
      (
        m.faces as {
          url: string;
          file: string;
          sha256: string;
          bytes: number;
        }[]
      ).push({
        url: extra,
        file: localName(extra),
        sha256: sha256(Buffer.from("extra")),
        bytes: 5,
      });
    });
    fs.writeFileSync(path.join(root, localName(extra)), "extra");
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "distinct faces but the manifest lists",
    );
  });

  // The urls come out of a third-party response and later decide what the gate
  // serves into the page under test, so the origin is required rather than
  // assumed. Origin equality, not a prefix: the spoof below passes a startsWith.
  it("refuses a face from a host that merely looks like the font host", () => {
    const spoof = "https://fonts.gstatic.com.evil.test/s/x.woff2";
    const { root, manifest } = writeSnapshot((m) => {
      (m.faces as { url: string }[])[0].url = spoof;
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "unexpected origin",
    );
  });

  // `path.join(root, value)` is not confinement.
  it("refuses a manifest that names a file outside the snapshot directory", () => {
    const { root, manifest } = writeSnapshot((m) => {
      (m.stylesheet as { file: string }).file = "../escaped.css";
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "outside the snapshot directory",
    );
  });

  it("refuses a manifest whose file entry is not a string", () => {
    const { root, manifest } = writeSnapshot((m) => {
      (m.faces as { file: unknown }[])[0].file = { nope: true };
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "not a string",
    );
  });

  // OFL 1.1 requires the licence to travel with the binaries, and this arrangement
  // says so in three places. Until these two cases existed, nothing enforced it:
  // the manifest entry went into the digest and no file was ever read.
  it("refuses a snapshot with no licence texts", () => {
    const { root, manifest } = writeSnapshot((m) => {
      m.licences = [];
    });
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest(manifest) },
        }),
      "lists no licences",
    );
  });

  it("refuses a licence file that is absent, and one that was tampered", () => {
    const { root, trusted } = writeSnapshot();
    fs.rmSync(path.join(root, "OFL-Chivo.txt"));
    expectInvalid(
      () => loadSnapshot({ root, trusted }),
      "licence that is not there",
    );

    const again = writeSnapshot();
    fs.writeFileSync(path.join(again.root, "OFL-Chivo.txt"), "not the licence");
    expectInvalid(
      () => loadSnapshot({ root: again.root, trusted: again.trusted }),
      "does not match its recorded hash",
    );
  });

  it("reports a corrupt manifest as invalid rather than crashing", () => {
    const { root, trusted } = writeSnapshot();
    fs.writeFileSync(path.join(root, "manifest.json"), "{not json");
    expectInvalid(() => loadSnapshot({ root, trusted }), "not readable JSON");
  });

  it("reports a manifest that is an array rather than an object", () => {
    const { root } = writeSnapshot();
    fs.writeFileSync(path.join(root, "manifest.json"), "[]");
    expectInvalid(
      () =>
        loadSnapshot({
          root,
          trusted: { manifestSha256: manifestDigest([] as never) },
        }),
      "not an object",
    );
  });
});

describe("the comparison that needs something loadSnapshot does not have", () => {
  // Comparing the url CANNOT catch this: the response is User-Agent negotiated
  // behind a byte-identical url. Measured on the real endpoint, same request: a
  // browser UA gets 18 woff2 files at 215.6 KB, a bare fetch with no override
  // gets 9 TTF files at 844.9 KB with no subsetting. A different font programme,
  // not a smaller one.
  it("refuses a snapshot captured with a different User-Agent", () => {
    const { manifest } = writeSnapshot();
    expectInvalid(
      () => assertCapturedWith(manifest, "something else"),
      "User-Agent",
    );
  });

  it("accepts the User-Agent it was captured with", () => {
    const { manifest } = writeSnapshot();
    expect(() => assertCapturedWith(manifest, UA)).not.toThrow();
  });

  // The parameter used to be optional, and nothing passed it. An absent
  // User-Agent must be a refusal rather than a skip.
  //
  // THE MANIFEST HERE RECORDS NONE EITHER, and that is the whole test. Against a
  // manifest that DOES record one, an absent argument is refused by the equality
  // check on its own, so the case measures green with the guard deleted. Both
  // sides absent is the case only the guard covers: `undefined !== undefined` is
  // false, so the two agree with each other and nothing is compared.
  it("refuses an absent User-Agent rather than skipping the comparison", () => {
    const { manifest } = writeSnapshot();
    delete (manifest.capturedWith as { userAgent?: string }).userAgent;
    expectInvalid(() => assertCapturedWith(manifest, undefined), "User-Agent");
    expectInvalid(() => assertCapturedWith(manifest, ""), "User-Agent");
    // And the ordinary case still refuses, with a manifest that does record one.
    const { manifest: recorded } = writeSnapshot();
    expectInvalid(() => assertCapturedWith(recorded, undefined), "User-Agent");
  });
});

describe("the committed digest", () => {
  it("is stable against key order and whitespace", () => {
    const a = { b: 1, a: [{ y: 2, x: 3 }] };
    const b = { a: [{ x: 3, y: 2 }], b: 1 };
    expect(canonicalise(a)).toEqual(canonicalise(b));
    expect(canonicalise(a).toString()).toBe('{"a":[{"x":3,"y":2}],"b":1}');
  });

  // THE DEFECT THIS CAUGHT. `capturedAt` used to be inside the hashed object, so
  // the digest pinned a capture INSTANT rather than a set of bytes: a re-capture
  // of byte-identical fonts produced a new digest, the capture's "nothing to
  // commit" branch was unreachable, and a fresh checkout was told its own
  // snapshot was wrong.
  it("ignores when the snapshot was captured, and with which chromium build", () => {
    const { manifest } = writeSnapshot();
    const before = manifestDigest(manifest);
    manifest.capturedAt = "2030-01-01T00:00:00.000Z";
    (manifest.capturedWith as { chromiumVersion: string }).chromiumVersion =
      "999.0.0.0";
    expect(manifestDigest(manifest)).toBe(before);
    expect(digestedContent(manifest)).not.toHaveProperty("capturedAt");
  });

  it("changes when the User-Agent it was captured with changes", () => {
    const { manifest } = writeSnapshot();
    const before = manifestDigest(manifest);
    (manifest.capturedWith as { userAgent: string }).userAgent = "other";
    expect(manifestDigest(manifest)).not.toBe(before);
  });

  // The per-file hash check catches a TAMPERED licence file, because the
  // recorded hash then disagrees with the bytes. It cannot catch a substituted
  // licence whose recorded hash was updated to match. Only the committed digest
  // can, and only while `licences` is inside it.
  it("changes when a licence hash changes", () => {
    const { manifest } = writeSnapshot();
    const before = manifestDigest(manifest);
    (manifest.licences as { sha256: string }[])[0].sha256 = "0".repeat(64);
    expect(manifestDigest(manifest)).not.toBe(before);
  });

  it("changes when a licence is dropped", () => {
    const { manifest } = writeSnapshot();
    const before = manifestDigest(manifest);
    (manifest.licences as unknown[]).pop();
    expect(manifestDigest(manifest)).not.toBe(before);
  });

  it("changes when a face hash changes", () => {
    const { manifest } = writeSnapshot();
    const before = manifestDigest(manifest);
    (manifest.faces as { sha256: string }[])[0].sha256 = "0".repeat(64);
    expect(manifestDigest(manifest)).not.toBe(before);
  });

  // PINNED AS A LITERAL, so at least one assertion about the digest does not
  // route through the function under test. The previous version compared the
  // subject against itself, and a `deadbeef` value in the committed file left
  // every test green.
  it("is a value, not a shape: a fixed manifest hashes to a fixed digest", () => {
    const fixed = {
      importUrl: "https://fonts.googleapis.com/css2?family=X",
      stylesheet: { file: "stylesheet.css", sha256: "a".repeat(64) },
      faces: [
        {
          url: `${FACE_ORIGIN}/x.woff2`,
          file: "x",
          sha256: "b".repeat(64),
          bytes: 1,
        },
      ],
      licences: [],
      capturedWith: { userAgent: "UA" },
      capturedAt: "ignored",
    };
    expect(manifestDigest(fixed)).toBe(
      "4b095c77476913fd86583aae8211e4286bdee24a2abf5608fa1b5c086d3c9e2a",
    );
  });

  it("the committed file is a well-formed sha256", () => {
    // Named for what it checks. It cannot check more: the snapshot it pins lives
    // outside this repository by design, so nothing here can re-derive it.
    const trusted = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, "font-snapshot.trusted.json"),
        "utf8",
      ),
    );
    expect(trusted.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("judging which typeface actually painted a node", () => {
  const families = ["Chivo", "IBM Plex Mono"];
  const chivo = {
    familyName: "Chivo Medium",
    isCustomFont: true,
    glyphCount: 15,
  };
  const fallback = {
    familyName: "DejaVu Sans",
    isCustomFont: false,
    glyphCount: 15,
  };

  it("accepts one custom record in an expected family", () => {
    expect(paintedFaceVerdict([chivo], families)).toMatchObject({
      measured: true,
      ok: true,
    });
  });

  it("rejects a fallback-only painting", () => {
    expect(paintedFaceVerdict([fallback], families)).toMatchObject({
      measured: true,
      ok: false,
    });
  });

  // THE CASE `.some()` GETS WRONG, and the one a partial snapshot produces.
  it("rejects a MIXED painting, where some glyphs fell back", () => {
    const mixed = [
      { familyName: "Chivo Medium", isCustomFont: true, glyphCount: 1 },
      { familyName: "DejaVu Sans", isCustomFont: false, glyphCount: 9 },
    ];
    expect(mixed.some((f) => f.isCustomFont)).toBe(true); // the tempting check
    expect(paintedFaceVerdict(mixed, families).ok).toBe(false); // the correct one
  });

  it("rejects a custom face from an unexpected family", () => {
    expect(
      paintedFaceVerdict(
        [{ familyName: "Comic Sans MS", isCustomFont: true, glyphCount: 15 }],
        families,
      ).ok,
    ).toBe(false);
  });

  // A SURVIVING MUTANT until this existed: `startsWith` could be relaxed to
  // `includes` with every fixture still green, because none of them contained an
  // expected name without starting with it.
  it("rejects a family that merely CONTAINS an expected name", () => {
    expect(
      paintedFaceVerdict(
        [{ familyName: "Not Chivo Fake", isCustomFont: true, glyphCount: 9 }],
        families,
      ).ok,
    ).toBe(false);
    expect(
      paintedFaceVerdict(
        [{ familyName: "ChivoReplacement", isCustomFont: true, glyphCount: 9 }],
        families,
      ).ok,
    ).toBe(false);
  });

  it("accepts a style suffix, which is how a variable face reports itself", () => {
    expect(
      paintedFaceVerdict(
        [{ familyName: "Chivo", isCustomFont: true, glyphCount: 3 }],
        families,
      ).ok,
    ).toBe(true);
    expect(paintedFaceVerdict([chivo], families).ok).toBe(true);
  });

  // The protocol defines glyphCount as the number of glyphs RENDERED with that
  // face, so zero means the face was resolved and used for nothing.
  it("rejects a record that painted no glyphs", () => {
    expect(
      paintedFaceVerdict(
        [{ familyName: "Chivo Medium", isCustomFont: true, glyphCount: 0 }],
        families,
      ).ok,
    ).toBe(false);
  });

  // A probe that could not resolve its node is NOT a wrong typeface. Reporting
  // an instrument failure as a product failure is the mistake the gate's own
  // "null rather than 1.000" rule exists to prevent.
  it("separates an unresolved probe from a wrong face", () => {
    expect(paintedFaceVerdict(null, families)).toMatchObject({
      measured: false,
      ok: false,
    });
    expect(paintedFaceVerdict(undefined as never, families)).toMatchObject({
      measured: false,
    });
    expect(paintedFaceVerdict([], families)).toMatchObject({
      measured: false,
      ok: false,
    });
    // and a real fallback IS measured, so the two cannot be conflated
    expect(paintedFaceVerdict([fallback], families).measured).toBe(true);
  });

  it("names what it saw, so a failure is readable without a re-run", () => {
    expect(paintedFaceVerdict([fallback], families).why).toContain(
      "DejaVu Sans (fallback)",
    );
  });
});

describe("local face names", () => {
  it("are collision-free across urls that share a basename", () => {
    const a = `${FACE_ORIGIN}/s/chivo/v21/same.woff2`;
    const b = `${FACE_ORIGIN}/s/ibmplexmono/v20/same.woff2`;
    expect(localName(a)).not.toBe(localName(b));
    expect(localName(a)).toBe(localName(a));
  });

  // A SURVIVING MUTANT until this existed: the basename could be dropped for a
  // constant and both the shape check and the collision check still passed.
  it("keeps the source basename, so a human can tell the files apart", () => {
    expect(localName(`${FACE_ORIGIN}/s/chivo/v21/va9I4kzIxd1.woff2`)).toContain(
      "-va9I4kzIxd1.woff2",
    );
  });

  it("hold nothing a filesystem would object to", () => {
    expect(localName("https://x/y/../a b?c=1.woff2")).toMatch(
      /^[0-9a-f]{12}-[A-Za-z0-9._-]+$/,
    );
  });

  it("agree with the digest helper on the same bytes", () => {
    expect(sha256(Buffer.from("abc"))).toBe(
      crypto.createHash("sha256").update("abc").digest("hex"),
    );
  });
});
