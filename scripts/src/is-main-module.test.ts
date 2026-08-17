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
import { spawnSync } from "node:child_process";
import {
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
 */
const COMMANDS = [
  "check-docs-hygiene.ts",
  "check-migrations.ts",
  "check-render-config.ts",
] as const;

const LIBRARIES = ["hello.ts", "is-main-module.ts"] as const;

describe("every command in this directory", () => {
  const modules = readdirSync(here)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .sort();

  const read = (file: string): string =>
    readFileSync(path.join(here, file), "utf8");

  it("is classified, so a new one cannot skip this rule by being new", () => {
    expect(modules).toEqual([...COMMANDS, ...LIBRARIES].sort());
  });

  it.each(COMMANDS)("%s decides to run through the shared guard", (file) => {
    const source = read(file);
    expect(source).toContain("isMainModule");
    expect(source).toContain('from "./is-main-module.js"');
  });

  it.each(COMMANDS)("%s does not hand-roll the comparison", (file) => {
    // Assembled, never written whole: a literal here would be a hit in the
    // directory this reads. The same discipline the frontend uses for class
    // names quoted in comments, for the same reason.
    const forbidden = "process." + "argv[1]";
    expect(read(file)).not.toContain(forbidden);
  });

  it.each(LIBRARIES)("%s has no entry point to guard", (file) => {
    expect(read(file)).not.toContain("function main(");
  });
});

/**
 * The commands as processes, through a symlinked path.
 *
 * The unit tests above cover the guard. This covers the thing the guard is
 * wired into, which is the only part CI reads, and it asserts on STDOUT as well
 * as the exit code: the exact failure being tested is a silent, successful exit.
 */
describe("each command, spawned through a symlinked repository path", () => {
  const tsx = path.join(repoRoot, "scripts/node_modules/.bin/tsx");

  // Deleted rather than merely unset. Every one of these redirects a gate at a
  // different tree or base ref, and inheriting one would make these assertions
  // pass against something other than this repository.
  const env = ((): NodeJS.ProcessEnv => {
    const copy = { ...process.env };
    delete copy.DOCS_HYGIENE_ROOT;
    delete copy.RENDER_CONFIG_ROOT;
    delete copy.MIGRATION_BASE_REF;
    return copy;
  })();

  it.each(COMMANDS)("%s still checks the repository", (file) => {
    withTemp("gate-symlink-", (dir) => {
      const link = path.join(dir, "repo");
      symlinkSync(repoRoot, link, "dir");
      const result = spawnSync(tsx, [path.join(link, "scripts/src", file)], {
        encoding: "utf8",
        env,
      });
      // The name it prints, which is the evidence it ran at all. Exit 0 on its
      // own is exactly what the defect produced.
      expect(result.stdout).toContain(`${path.basename(file, ".ts")}:`);
      expect(result.status).toBe(0);
    });
  });
});
