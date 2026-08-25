// The static file server behind the mobile gate, extracted so its confinement
// can be asserted by vitest rather than only by whoever runs the gate by hand.
//
// It serves a built front end to the browser the gate drives: loopback only, a
// random port, alive for the seconds the check runs, never deployed. That is
// why the traversal it used to allow was low severity, and not why it is fixed.
// It is fixed because the file is committed and people copy its patterns.
//
// WHY THIS LIVES HERE rather than in the repo root `scripts/`: co-location with
// `mobile-gate.mjs`, which is its only caller. It is NOT because the root
// directory ships to production and this one does not. Both ship: the API
// Dockerfile is single stage with `COPY . .`, and `.dockerignore` excludes only
// node_modules, dist, .git, .github, plans, docs, env files and two credential
// files. Nothing invokes this server in production, but it is in the image.
import fs from "node:fs";
import path from "node:path";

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

/**
 * Resolve a request path to a file inside `dist`, clamping anything that
 * escapes to the app shell.
 *
 * Returns `{ file, clamped }`. `clamped` exists because every rejection ends at
 * the same bytes, so a byte comparison alone cannot tell WHICH rule fired, and
 * three of the four rules below would otherwise have no test that distinguishes
 * them.
 */
/**
 * @param {string} dist
 * @param {string} pathname
 * @returns {{ file: string, clamped: boolean }}
 */
export function resolveFile(dist, pathname) {
  // decodeURIComponent throws URIError on a malformed percent sequence, and in
  // the caller that was an UNCAUGHT throw: `GET /%` killed the gate process
  // mid-run, with no summary printed. Measured, not theorised.
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { file: path.join(dist, "index.html"), clamped: true };
  }

  const candidate = path.join(dist, decoded);
  const rel = path.relative(dist, candidate);

  // NOT `candidate.startsWith(dist)`. That accepts a SIBLING directory whose
  // name merely begins with the same characters, so a `dist-evil/secret.txt`
  // next to `dist/` is served. Measured: with startsWith the sibling case
  // returns the sibling's bytes.
  //
  // NOT a bare `rel.startsWith("..")` either. That also clamps a legitimate
  // file inside dist whose NAME starts with two dots, which vite can emit.
  // The separator in the third test is what distinguishes the two.
  const escaped =
    rel === "" ||
    rel === ".." ||
    rel.startsWith(".." + path.sep) ||
    path.isAbsolute(rel);

  if (escaped) return { file: path.join(dist, "index.html"), clamped: true };

  // SPA fallback: every unknown path is the app shell. Unchanged behaviour,
  // and the reason the clamp above is a fall-through rather than a refusal:
  // there is no new status code and no new branch for a caller to handle.
  if (!fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
    return { file: path.join(dist, "index.html"), clamped: false };
  }

  // The check above is LEXICAL: it compares strings and never touches the
  // filesystem, so any symlink on the path escapes it and then gets followed by
  // the read. So the containment decision is made a SECOND time, on the paths
  // the filesystem actually resolves to.
  //
  // An earlier version of this used lstat on `candidate` alone. That covers a
  // symlinked FILE and misses a symlinked DIRECTORY, which is the same escape
  // one level up. Measured against this module: with `dist/assets` linked to a
  // sibling directory, `/assets/creds.env` resolved outside the build folder
  // and reported `clamped: false`. Two independent reviewers found it; the leaf
  // check looked complete and was not.
  //
  // BOTH sides are realpath'd, and that is the load-bearing part. Resolving the
  // candidate while comparing against a lexical `dist` makes every request
  // mismatch on any machine where a parent directory is a link: the whole build
  // falls through to the shell, the bundle ships as text/html, and the gate
  // fails around a hundred assertions with no obvious cause.
  //
  // This also closes the window between the check and the read, because the
  // resolved path is what gets streamed.
  let realFile;
  let realDist;
  try {
    realFile = fs.realpathSync(candidate);
    realDist = fs.realpathSync(dist);
  } catch {
    return { file: path.join(dist, "index.html"), clamped: true };
  }
  const realRel = path.relative(realDist, realFile);
  if (
    realRel === "" ||
    realRel === ".." ||
    realRel.startsWith(".." + path.sep) ||
    path.isAbsolute(realRel)
  ) {
    return { file: path.join(dist, "index.html"), clamped: true };
  }
  return { file: realFile, clamped: false };
}

/** The gate's request handler. `dist` is passed in; this module derives nothing. */
/**
 * ANNOTATED FOR ITS TYPESCRIPT CALLERS. This module reaches the typecheck
 * program through `allowJs`, and with `checkJs` off an unannotated parameter
 * is inferred `any`, so `noImplicitAny` does not fire at the call site either:
 * probed, `createHandler({ root: 1, nope: true })` reported no error at all.
 * The sibling `font-snapshot.mjs` carries the same kind of annotation for the
 * same reason, and nothing compares either one to its own body.
 *
 * @param {string} dist
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void}
 */
export function createHandler(dist) {
  return (req, res) => {
    const url = new URL(req.url, "http://x");
    const { file } = resolveFile(dist, url.pathname);
    // Content type is computed from the RESOLVED file, so a clamped request for
    // `/foo.js` correctly answers text/html rather than serving the shell
    // labelled as JavaScript, which is how an app boots as plain text.
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    });
    const stream = fs.createReadStream(file);
    // The header is already written, so there is no status left to answer an
    // unreadable file with. Destroy the response rather than let an unhandled
    // stream error take the process down, which is the same failure the
    // malformed-percent throw used to cause one layer up.
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };
}
