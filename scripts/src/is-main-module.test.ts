/**
 * Tests for the shared entry-point guard, and for the fact that every command
 * in this directory uses it.
 *
 * The bug this guards against does not look like a bug. It reads as correct, it
 * passes review, and its symptom is a required CI check printing nothing and
 * exiting 0. So the assertions come in two shapes: the behaviour of the guard
 * itself, and a scan of this directory proving no command has quietly gone back
 * to writing its own.
 *
 * The scan assembles the forbidden spelling at run time from fragments. Written
 * as a plain literal it would appear in this file, and this file is in the
 * directory the scan reads.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { isMainModule } from "./is-main-module.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const selfPath = path.join(here, "is-main-module.test.ts");
const selfUrl = import.meta.url;

/** Runs the body with a throwaway directory, and removes it either way. */
const withTemp = <T>(prefix: string, body: (dir: string) => T): T => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("isMainModule", () => {
  it("is true when argv names this module by its real path", () => {
    expect(isMainModule(selfUrl, ["node", selfPath])).toBe(true);
  });

  it("is true when argv names this module through a symlink", () => {
    // THE WHOLE POINT. Node resolves symlinks deriving `import.meta.url` and
    // leaves the argument exactly as typed, so the unresolved comparison is
    // false here, `main()` never runs, and the process exits 0 having checked
    // nothing. `/tmp` is a symlink on macOS, so this is ordinary use rather
    // than a contrived one.
    withTemp("is-main-module-link-", (dir) => {
      const link = path.join(dir, "repo");
      symlinkSync(repoRoot, link, "dir");
      const throughLink = path.join(link, "scripts/src/is-main-module.test.ts");
      expect(throughLink).not.toBe(selfPath);
      expect(isMainModule(selfUrl, ["node", throughLink])).toBe(true);
    });
  });

  it("is true when argv names this module by a relative path", () => {
    const relative = path.relative(process.cwd(), selfPath);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(isMainModule(selfUrl, ["node", relative])).toBe(true);
  });

  it("is false when argv names a different file", () => {
    // The half that keeps `import` from running `main()`. Without it, this very
    // test file's import would run the gate and could call process.exit inside
    // the vitest worker.
    expect(
      isMainModule(selfUrl, ["node", path.join(here, "is-main-module.ts")]),
    ).toBe(false);
  });

  it("is false when there is no entry argument at all", () => {
    expect(isMainModule(selfUrl, ["node"])).toBe(false);
    expect(isMainModule(selfUrl, ["node", ""])).toBe(false);
  });

  it("is false when the module url is not a file url", () => {
    expect(isMainModule("https://example.test/x.ts", ["node", selfPath])).toBe(
      false,
    );
    expect(isMainModule("not a url at all", ["node", selfPath])).toBe(false);
  });

  it("falls back to comparing unresolved paths when one cannot be resolved", () => {
    // `realpathSync` throws when the file is gone. Returning false there would
    // reintroduce the defect for a different reason: a command that decides not
    // to run is a command that exits 0 having checked nothing. The fallback is
    // the comparison every gate here used before, so the worst case is the old
    // behaviour rather than silence.
    withTemp("is-main-module-gone-", (dir) => {
      const gone = path.join(dir, "gone.ts");
      expect(isMainModule(pathToFileURL(gone).href, ["node", gone])).toBe(true);
      expect(
        isMainModule(pathToFileURL(gone).href, [
          "node",
          path.join(dir, "other.ts"),
        ]),
      ).toBe(false);
    });
  });

  it("is true through a path containing characters a URL would escape", () => {
    // The guard the deleted comments used to justify. Both replaced call sites
    // said the comparison was on filesystem paths rather than a string-built
    // file:// URL because the argument "can be relative or contain characters
    // that need URL escaping". That prose is gone, so the behaviour is pinned
    // here instead: a rewrite to `pathToFileURL(entry).href === moduleUrl`
    // passes every other assertion in this file and fails on a checkout under a
    // directory with a space or a hash in its name.
    withTemp("is-main-module esc#", (dir) => {
      const file = path.join(dir, "a b#c.ts");
      writeFileSync(file, "");
      const url = pathToFileURL(file).href;
      expect(url).toContain("%23");
      expect(isMainModule(url, ["node", file])).toBe(true);
    });
  });

  it("is false when two different real files are compared", () => {
    withTemp("is-main-module-two-", (dir) => {
      const a = path.join(dir, "a.ts");
      const b = path.join(dir, "b.ts");
      writeFileSync(a, "");
      writeFileSync(b, "");
      expect(isMainModule(pathToFileURL(a).href, ["node", b])).toBe(false);
    });
  });
});

/**
 * Every module in this directory, classified by what it must do about `main()`.
 *
 * A registry rather than a pattern match, because the failure being prevented
 * is a NEW command written from memory. An unclassified file fails the first
 * test below, which is the moment its author is told the rule exists.
 *
 * The names describe the ASSERTION, not the role. `hello.ts` is a command by
 * any ordinary reading, and package.json runs it as one, but it is a single
 * top-level statement with no `main()` and nothing imports it, so it has no
 * condition that can be wrong. What belongs in the guarded list is any module
 * that is BOTH importable and does work when run, which in this directory means
 * any module defining `main()`. Calling these buckets commands and libraries
 * said something the assertions do not check.
 */
const GUARDED_ENTRY_POINTS = [
  "check-deploy-freshness.ts",
  "check-deploy-workflow.ts",
  "check-docs-hygiene.ts",
  "check-pr-hygiene.ts",
  "check-env-example.ts",
  "check-migrations.ts",
  "check-render-config.ts",
] as const;

const NO_MAIN_FUNCTION = [
  "hello.ts",
  "is-main-module.ts",
  // Helpers the test suites share. Nothing imports them at run time.
  "test-support.ts",
] as const;

describe("every module in this directory", () => {
  // RECURSIVE. A flat listing enumerates only what sits directly here, so a
  // fourth gate filed under a subdirectory, which is the obvious way to
  // organise a fourth and fifth, would be neither classified nor scanned nor
  // spawned, and nothing would say so. Directories were being discarded by the
  // extension filter with no signal at all.
  const modules = ((): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
          found.push(path.relative(here, full));
      }
    };
    walk(here);
    return found.sort();
  })();

  const read = (file: string): string =>
    readFileSync(path.join(here, file), "utf8");

  it("is classified, so a new one cannot skip this rule by being new", () => {
    expect(modules).toEqual(
      [...GUARDED_ENTRY_POINTS, ...NO_MAIN_FUNCTION].sort(),
    );
  });

  it.each(GUARDED_ENTRY_POINTS)(
    "%s decides to run through the shared guard",
    (file) => {
      const source = read(file);
      expect(source).toContain("isMainModule(import.meta.url)");
      expect(source).toContain('from "./is-main-module.js"');
    },
  );

  it.each(GUARDED_ENTRY_POINTS)(
    "%s does not hand-roll the comparison",
    (file) => {
      // Assembled, never written whole: a literal here would be a hit in the
      // directory this reads. The same discipline the frontend uses for class
      // names quoted in comments, for the same reason.
      const forbidden = "process." + "argv[1]";
      expect(read(file)).not.toContain(forbidden);
    },
  );

  it.each(NO_MAIN_FUNCTION)(
    "%s has no entry point to guard, which is why it needs none",
    (file) => {
      expect(read(file)).not.toContain("function main(");
    },
  );
});

/**
 * The commands as processes.
 *
 * The unit tests above cover the guard in isolation, through an argv seam. Only
 * a real process covers the WIRING, which is the part CI reads, and the wiring
 * has two directions that fail differently:
 *
 *   run when invoked    a broken guard prints nothing and exits 0, so the
 *                       assertion is on OUTPUT. An exit code alone cannot tell
 *                       a clean run from a run that never happened.
 *   stay quiet on import a DELETED guard runs main() on import. Nothing in the
 *                       unit tests can see that: they call the helper, which
 *                       keeps answering correctly while nobody asks it.
 *
 * Both are needed. Measured: replacing a call site with an unconditional `if
 * (true)` left all 299 tests in this package green, and the gate's own verdict
 * was printed from inside the vitest worker.
 */
describe("each command as a process", () => {
  const tsx = path.join(repoRoot, "scripts/node_modules/.bin/tsx");

  // Named rather than resolved through PATH, so the test cannot silently run
  // whatever else is called tsx. Asserted to exist, because spawnSync reports a
  // missing binary as `error` with a NULL stdout, and the assertions below
  // would then fail on "cannot read properties of null" rather than saying so.
  it("can find the interpreter it spawns", () => {
    expect(existsSync(tsx)).toBe(true);
  });

  // The two root overrides are DELETED rather than merely unset: each points a
  // gate at a different tree, and inheriting one would make these assertions
  // pass against somebody else's checkout, which is this file's own version of
  // the failure it tests for.
  //
  // The base ref goes the other way, and is PINNED. What is under test is
  // whether main() runs, not whether the migrations are in order, and deleting
  // this leaves the child comparing against origin/main: absent in a shallow
  // clone, and absent again wherever the remote is not called origin. The gate
  // then exits 1 for a reason that has nothing to do with the guard, on a
  // required check. HEAD always resolves and is always its own merge base.
  const env = ((): NodeJS.ProcessEnv => {
    const copy = { ...process.env };
    delete copy.DOCS_HYGIENE_ROOT;
    delete copy.RENDER_CONFIG_ROOT;
    copy.MIGRATION_BASE_REF = "HEAD";
    // Same reasoning as the base ref above: what is under test is whether
    // main() runs, not whether production is fresh, and without this seam the
    // freshness gate would ask a live API from inside the suite. HEAD is its
    // own tip, so the gate answers "fresh" from git alone.
    copy.DEPLOY_FRESHNESS_DEPLOYED = "HEAD";
    return copy;
  })();

  /**
   * `timeout` on the spawn, not left to vitest, and deliberately below the
   * per-test budget passed to `it.each` at each call site.
   *
   * spawnSync is synchronous, so vitest cannot interrupt it: a wedged child
   * would be bounded by nothing under this package's 5s default and would run
   * to completion anyway, then be reported as a timeout that names the wrong
   * thing. Killing the child first produces a failure that says what happened.
   */
  const run = (entry: string): SpawnSyncReturns<string> =>
    spawnSync(tsx, [entry], {
      encoding: "utf8",
      env,
      timeout: 15000,
      killSignal: "SIGKILL",
    });

  /** Fails on the ways a spawn can produce no verdict without exiting badly. */
  const expectRan = (result: SpawnSyncReturns<string>, name: string): void => {
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    // Over BOTH streams. Every gate prints its own name on all three of its
    // paths, and the two failing paths print to stderr, so asserting on stdout
    // alone couples "did main() run" to "does this repository currently pass",
    // and a real violation anywhere would fail this file under a heading about
    // symlinks.
    expect(`${result.stdout}${result.stderr}`).toContain(`${name}:`);
    // 0 clean, 1 violations found. 2 is "nothing was checked", which is this
    // defect wearing a different exit code, so it is not accepted here.
    expect([0, 1]).toContain(result.status);
  };

  it.each(GUARDED_ENTRY_POINTS)(
    "%s still checks the repository through a symlinked path",
    (file) => {
      withTemp("gate-symlink-", (dir) => {
        const link = path.join(dir, "repo");
        symlinkSync(repoRoot, link, "dir");
        expectRan(
          run(path.join(link, "scripts/src", file)),
          path.basename(file, ".ts"),
        );
      });
    },
    20000,
  );

  it.each(GUARDED_ENTRY_POINTS)(
    "%s does nothing at all when it is merely imported",
    (file) => {
      // The direction the argv seam cannot reach. If the condition were deleted
      // outright, the helper would still answer correctly and every unit test
      // above would still pass, while importing the module ran the gate and
      // could call process.exit inside whatever imported it.
      withTemp("gate-import-", (dir) => {
        // `.mts`, so tsx treats a file outside the workspace as ESM. A bare
        // `.ts` in a directory with no package.json compiles as CommonJS and
        // the top-level await fails to transform, failing this test for a
        // reason that has nothing to do with the guard.
        const importer = path.join(dir, "importer.mts");
        writeFileSync(
          importer,
          `await import(${JSON.stringify(pathToFileURL(path.join(here, file)).href)});\n` +
            `console.log("IMPORTED-AND-STILL-HERE");\n`,
        );
        const result = run(importer);
        expect(result.error).toBeUndefined();
        expect(result.stdout).toContain("IMPORTED-AND-STILL-HERE");
        // The verdict line is the evidence main() ran. On an import there must
        // be none, on either stream.
        expect(`${result.stdout}${result.stderr}`).not.toContain(
          `${path.basename(file, ".ts")}:`,
        );
        expect(result.status).toBe(0);
      });
    },
    20000,
  );
});

/**
 * The bare-node commands, which this file could not see at all.
 *
 * `scripts/*.mjs` runs under plain `node`, so it cannot import the TypeScript
 * helper above, and the scan of `src` therefore never looked at it. Two copies
 * of the condition had accumulated there, and a third was nearly added: the
 * whole reason the helper exists is that the broken spelling reads as correct,
 * so unwatched copies are exactly the shape of the defect.
 *
 * There are now two implementations by design, one per language, and this block
 * is what keeps a THIRD from appearing. `scripts/is-main-module.mjs` is the
 * bare-node one; any command that decides whether it is the entry point must
 * import it.
 *
 * Classified by what each file DOES rather than from a list, because several
 * `.mjs` files here are scripts that simply run when invoked and have no entry
 * point condition to get wrong. A list would have to be maintained; this does
 * not, and it still catches the case that matters.
 */
describe("every bare-node command in scripts/", () => {
  const SHARED = "is-main-module.mjs";
  const dir = path.join(repoRoot, "scripts");
  const read = (name: string): string =>
    readFileSync(path.join(dir, name), "utf8");
  // DOT-PREFIXED NAMES ARE SKIPPED, and that is not tidiness: two suites in
  // this package write a temporary importer into this directory to prove their
  // command does nothing when merely imported, and this scan raced one of them.
  // A real command is not named with a leading dot, and both probes are.
  const commands = readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".mjs") &&
        !entry.name.startsWith("."),
    )
    .map((entry) => entry.name)
    .sort();
  // CODE ONLY, and MORE THAN ONE SPELLING. A string scan over the whole file
  // accepted a mention inside a comment as if it were an import, and knew only
  // the subscript form, so `process.argv.at(1)` was a hand-rolled guard it
  // could not see. Stripping comments is not a parser and does not pretend to
  // be one; it removes the half of the problem that a parser would, at the cost
  // of a regex.
  const code = (name: string): string =>
    read(name)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  const guarded = commands.filter(
    (name) => name !== SHARED && read(name).includes("isMainModule"),
  );

  // FAILS OPEN OTHERWISE. A glob that matched nothing, or a classifier that
  // put everything in the other bucket, would make every assertion below
  // vacuous, and this file's whole subject is a check that silently stops
  // checking.
  it("finds the commands it is supposed to scan", () => {
    expect(commands).toContain(SHARED);
    expect(guarded.length).toBeGreaterThanOrEqual(2);
  });

  it.each(guarded)("%s imports the shared guard", (name) => {
    expect(code(name)).toContain(`from "./${SHARED}"`);
  });

  it.each(guarded)("%s does not re-declare it", (name) => {
    expect(code(name)).not.toContain("function isMainModule");
  });

  // EVERY `.mjs` here, not only the classified ones. A file that hand-rolled
  // the comparison without ever using the name would be the copy this block
  // exists to prevent, and the classifier above would have filed it as needing
  // nothing.
  it.each(commands.filter((name) => name !== SHARED))(
    "%s does not hand-roll the comparison",
    (name) => {
      // Assembled, never written whole: a literal here would be a hit in the
      // directory this reads, the same discipline the scan above uses.
      const subscript = "argv" + "[1]";
      const method = "argv" + ".at(";
      expect(code(name)).not.toContain(subscript);
      expect(code(name)).not.toContain(method);
    },
  );
});
