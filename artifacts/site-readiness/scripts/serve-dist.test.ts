import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error -- a plain .mjs sibling with no types; this file is not
// typechecked either (tsconfig includes only src/** and excludes *.test.ts),
// so the import is checked by the test run rather than by tsc.
import { createHandler, resolveFile } from "./serve-dist.mjs";

// The file server behind the mobile gate used to join a request path onto the
// build directory with no confinement, so a crafted request read files outside
// it. This file is the only thing that can catch that: the gate is manual, and
// nothing in CI runs it.
//
// THE TRAP THIS FILE EXISTS TO AVOID, measured rather than reasoned:
//
//   request                            unguarded    guarded
//   /../secret.txt                     SHELL        SHELL     <- inert!
//   /%2e%2e/secret.txt                 SHELL        SHELL     <- inert!
//   /..%2fsecret.txt                   SECRET       SHELL
//   /..%2fdist-evil%2fsecret.txt       SIBLING      SHELL
//
// `new URL(req.url, "http://x")` is ITSELF a normalizer: it removes `..`
// segments before decodeURIComponent ever runs, and the WHATWG parser treats
// `%2e` as a dot for that purpose. So the readable spelling of a traversal,
// which is what anyone writes first, passes against completely unguarded code.
// Only an ENCODED separator survives to reach the handler.
//
// The `%2F` in the two live cases below is therefore load-bearing. Do not
// "simplify" it to a readable `../`. The inert spelling is kept as its own
// case, asserting the shell, so that a later simplification is caught by a
// failing test rather than by silently disarming this file.
//
// Every escape target must also EXIST on disk at the right depth. DIST is
// <root>/dist, so ONE `..` reaches <root>/secret.txt; two overshoots into a
// directory holding nothing, the SPA fallback fires for an unrelated reason,
// and all of these measure green against unguarded code. A first draft of this
// fixture made exactly that mistake.

let root: string;
let DIST: string;
let server: http.Server;
let base: string;

const SHELL = "<!doctype html><title>shell</title>";
const SECRET = "outside-the-build-directory";
const SIBLING = "in-a-directory-that-shares-the-prefix";
const DOTDOT_NAME = "a-real-file-whose-name-starts-with-dots";

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-dist-"));
  DIST = path.join(root, "dist");
  fs.mkdirSync(DIST);
  fs.writeFileSync(path.join(DIST, "index.html"), SHELL);
  fs.writeFileSync(path.join(DIST, "app.js"), "console.log(1)");
  fs.mkdirSync(path.join(DIST, "assets"));
  // A legitimate file inside DIST whose name begins with two dots. This is the
  // case that makes a bare rel.startsWith("..") wrong, as opposed to merely
  // less precise: without the separator in the check, this file is unreachable.
  fs.writeFileSync(path.join(DIST, "..legit.js"), DOTDOT_NAME);
  fs.writeFileSync(path.join(root, "secret.txt"), SECRET);
  // A symlink INSIDE the build folder pointing outside it. The lexical check
  // approves this path completely: it never touches the filesystem, so the
  // string looks like a normal file in dist. Only lstat catches it.
  fs.symlinkSync(path.join(root, "secret.txt"), path.join(DIST, "leak.txt"));
  // A symlinked DIRECTORY inside the build folder. This is the same escape one
  // level up, and the leaf-only check that shipped first missed it entirely:
  // measured, /linkdir/secret.txt resolved outside dist and reported clamped
  // false. Both reviewers who found it had to build this fixture to see it.
  fs.mkdirSync(path.join(root, "outside"));
  fs.writeFileSync(path.join(root, "outside", "secret.txt"), SECRET);
  fs.symlinkSync(path.join(root, "outside"), path.join(DIST, "linkdir"));
  fs.mkdirSync(path.join(root, "dist-evil"));
  fs.writeFileSync(path.join(root, "dist-evil", "secret.txt"), SIBLING);

  server = http.createServer(createHandler(DIST));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

const get = async (p: string) => {
  const res = await fetch(base + p);
  return { body: await res.text(), type: res.headers.get("content-type") };
};

describe("the escape is refused, and the bytes prove it", () => {
  // Both directions on every case. Asserting only "is the shell" would pass on
  // a handler that returns the shell for everything, including app.js.
  it("an encoded traversal out of the build folder gets the shell", async () => {
    const { body } = await get("/..%2fsecret.txt");
    expect(body).toBe(SHELL);
    expect(body).not.toBe(SECRET);
  });

  it("a sibling directory sharing the prefix gets the shell", async () => {
    // startsWith(DIST) accepts this one. path.relative does not.
    const { body } = await get("/..%2fdist-evil%2fsecret.txt");
    expect(body).toBe(SHELL);
    expect(body).not.toBe(SIBLING);
  });

  it("the readable spelling is inert, and is here so it stays that way", async () => {
    // Passes against unguarded code. Its value is that replacing the %2f above
    // with this spelling makes those tests keep passing while proving nothing,
    // and this case documents why.
    const { body } = await get("/../secret.txt");
    expect(body).toBe(SHELL);
  });

  it("a symlink inside the build folder is not followed out of it", async () => {
    // Raised by cross-model review. The four lexical conditions all pass here,
    // because the path really is inside dist; the escape happens when the read
    // follows the link. A guard that only compares strings cannot see it.
    const { body } = await get("/leak.txt");
    expect(body).toBe(SHELL);
    expect(body).not.toBe(SECRET);
  });

  it("a symlinked DIRECTORY inside the build folder is not followed either", async () => {
    // The case the leaf-only check missed. Nothing about the requested path is
    // suspicious: every segment is inside dist as a string.
    const { body } = await get("/linkdir/secret.txt");
    expect(body).toBe(SHELL);
    expect(body).not.toBe(SECRET);
  });

  it("an absolute-looking path does not escape", async () => {
    const { body } = await get("/..%2f..%2f..%2fetc%2fhostname");
    expect(body).toBe(SHELL);
  });
});

describe("the guard does not over-clamp", () => {
  it("serves normally when the build folder itself sits under a symlink", async () => {
    // THE REASON BOTH SIDES ARE REALPATH'D. Resolving the candidate while
    // comparing against a lexical `dist` looks equivalent and is not: reached
    // through a symlinked parent, every real asset resolves outside the string
    // it is compared to, so the whole build falls through to the app shell and
    // the bundle ships labelled text/html.
    //
    // This case exists because the mutation survived without it. On a machine
    // where the temp directory is not itself a link the two spellings are
    // byte-identical, so nothing else here can tell them apart. macOS, where
    // /tmp is a link to /private/tmp, is the common case that would break.
    const linked = path.join(root, "linked-root");
    fs.symlinkSync(root, linked);
    const linkedDist = path.join(linked, "dist");

    const viaLink = http.createServer(createHandler(linkedDist));
    await new Promise<void>((resolve) =>
      viaLink.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (viaLink.address() as { port: number }).port;
    try {
      const asset = await fetch(`http://127.0.0.1:${port}/app.js`);
      expect(await asset.text()).toBe("console.log(1)");
      // And the escape is still refused through the same symlinked view.
      const escape = await fetch(`http://127.0.0.1:${port}/..%2fsecret.txt`);
      expect(await escape.text()).toBe(SHELL);
    } finally {
      await new Promise<void>((resolve) => viaLink.close(() => resolve()));
      fs.rmSync(linked, { force: true });
    }
  });

  it("serves a real file whose name starts with two dots", async () => {
    // Fails if the check is rel.startsWith("..") without the separator.
    const { body } = await get("/..legit.js");
    expect(body).toBe(DOTDOT_NAME);
  });

  it("serves a normal asset unchanged", async () => {
    const { body, type } = await get("/app.js");
    expect(body).toBe("console.log(1)");
    expect(type).toBe("text/javascript");
  });
});

describe("the SPA fallback still works", () => {
  it("the root is the shell", async () => {
    // rel === "" for the root. Without that condition it is a directory and
    // takes the other branch, so this passes either way; it is here because
    // rel === "" is one of the four conditions and would otherwise be untested.
    expect((await get("/")).body).toBe(SHELL);
  });

  it("an unknown client route is the shell", async () => {
    expect((await get("/reports/12")).body).toBe(SHELL);
  });

  it("a directory inside the build folder is the shell", async () => {
    expect((await get("/assets")).body).toBe(SHELL);
  });

  it("a clamped request for a .js path is labelled text/html, not javascript", async () => {
    // The content type comes from the RESOLVED file, not the requested one.
    // Getting this backwards ships the app shell labelled as JavaScript, which
    // is how a page boots as plain text.
    const { body, type } = await get("/..%2fnope.js");
    expect(body).toBe(SHELL);
    expect(type).toBe("text/html");
  });
});

describe("an unreadable file does not kill the process", () => {
  it("answers, or closes, without an unhandled stream error", async () => {
    // chmod 000 does not deny root, and plenty of dev shells and CI images run
    // as root, where this would pass without ever reaching the listener it
    // exists to protect. Fail loudly there rather than measure green.
    if (process.getuid?.() === 0) {
      throw new Error(
        "This case is meaningless as root: chmod 000 does not deny uid 0, so " +
          "the read succeeds and no stream error is ever emitted. Run the " +
          "suite as a normal user, or replace the fixture with a failure mode " +
          "that does not depend on permissions.",
      );
    }
    // The header is already sent by the time the read starts, so there is no
    // status left to answer with; the requirement is only that the process
    // survives. Without the error listener the stream throws an unhandled
    // 'error' event, which in node ends the process, and in the gate that is a
    // mid-run death with no summary. Raised by review.
    const unreadable = path.join(DIST, "unreadable.txt");
    fs.writeFileSync(unreadable, "x");
    fs.chmodSync(unreadable, 0o000);
    try {
      await get("/unreadable.txt").catch(() => ({ body: "", type: null }));
    } finally {
      fs.chmodSync(unreadable, 0o644);
      fs.rmSync(unreadable, { force: true });
    }
    // Getting here at all is the assertion: the process is still alive and the
    // server still answers.
    expect((await get("/")).body).toBe(SHELL);
  });
});

describe("a malformed percent sequence does not kill the process", () => {
  it("answers the shell instead of throwing", async () => {
    // decodeURIComponent throws URIError here. In the gate that throw was
    // UNCAUGHT: `GET /%` ended the run with no summary. Measured.
    const { body } = await get("/%");
    expect(body).toBe(SHELL);
  });
});

describe("the gate actually uses this module", () => {
  // Without this, re-inlining a handler in mobile-gate.mjs leaves all of the
  // above green while the gate's server is unguarded again. This repo has been
  // bitten by that exact shape before: a new harness satisfying a guard about
  // the old one, and deleting the old one staying green.
  const gate = fs.readFileSync(
    path.join(import.meta.dirname, "mobile-gate.mjs"),
    "utf8",
  );

  it("imports the handler from here", () => {
    expect(gate).toMatch(
      /import \{[^}]*createHandler[^}]*\}\s*from\s*"\.\/serve-dist\.mjs"/,
    );
  });

  it("does not build a request handler of its own", () => {
    // Assembled at run time so this file does not contain the literal it
    // forbids, which would match itself if the scan is ever widened.
    const inline = "http.createServer((" + "req, res)";
    expect(gate).not.toContain(inline);
  });
});

describe("resolveFile reports WHICH rule fired", () => {
  // Every rejection ends at the same bytes, so the byte assertions above cannot
  // tell the four conditions apart. Without these, three of the four could be
  // deleted and the suite would stay green.
  it("flags an escape as clamped", () => {
    expect(resolveFile(DIST, "/..%2fsecret.txt").clamped).toBe(true);
  });

  it("flags the empty relative path as clamped", () => {
    expect(resolveFile(DIST, "/").clamped).toBe(true);
  });

  it("flags a symlink out of the tree as clamped, not as a fallback", () => {
    expect(resolveFile(DIST, "/leak.txt").clamped).toBe(true);
  });

  it("flags a symlinked directory as clamped", () => {
    expect(resolveFile(DIST, "/linkdir/secret.txt").clamped).toBe(true);
  });

  it("flags a bare parent reference as clamped", () => {
    // rel === ".." exactly, which no byte-level case above reaches. Without it
    // the escape check can be rewritten as two conditions and stay green.
    expect(resolveFile(DIST, "/..%2f").clamped).toBe(true);
  });

  it("flags a malformed sequence as clamped", () => {
    expect(resolveFile(DIST, "/%").clamped).toBe(true);
  });

  it("does NOT flag the SPA fallback as clamped", () => {
    // The fallback and the clamp end at the same file. Conflating them would
    // make "clamped" mean "served the shell", which is not a guard.
    expect(resolveFile(DIST, "/reports/12").clamped).toBe(false);
  });

  it("does NOT flag a real dotted filename as clamped", () => {
    expect(resolveFile(DIST, "/..legit.js").clamped).toBe(false);
  });
});
