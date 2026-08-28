/**
 * The guard that decides whether a script that is also a library runs.
 *
 * Its dangerous direction is silence: a false negative means `main()` never
 * runs, the process prints nothing and exits 0, and for `set-password.ts` an
 * operator reads that as a password having been reset. So the symlink case is
 * pinned as behaviour, not left to inspection, because inspection is what
 * passed it three times.
 */
import { describe, it, expect } from "vitest";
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

import { isMainModule } from "./is-main-module";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "..");
const selfPath = path.join(here, "is-main-module.test.ts");

const withTemp = <T>(body: (dir: string) => T): T => {
  const dir = mkdtempSync(path.join(tmpdir(), "is-main-module-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("isMainModule", () => {
  it("is true when the entry argument names this module", () => {
    expect(isMainModule(import.meta.url, ["node", selfPath])).toBe(true);
  });

  it("is true when the entry argument reaches it through a symlink", () => {
    // Node resolves symlinks deriving `import.meta.url` and leaves the argument
    // exactly as typed, so an unresolved comparison is false here.
    withTemp((dir) => {
      const link = path.join(dir, "lib");
      symlinkSync(here, link, "dir");
      const throughLink = path.join(link, "is-main-module.test.ts");
      expect(throughLink).not.toBe(selfPath);
      expect(isMainModule(import.meta.url, ["node", throughLink])).toBe(true);
    });
  });

  it("is true for a relative entry argument", () => {
    const relative = path.relative(process.cwd(), selfPath);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(isMainModule(import.meta.url, ["node", relative])).toBe(true);
  });

  it("is false when the entry argument is another file", () => {
    // The half that keeps a mere import from resetting a password.
    expect(
      isMainModule(import.meta.url, [
        "node",
        path.join(here, "is-main-module.ts"),
      ]),
    ).toBe(false);
  });

  it("is false when there is no entry argument", () => {
    expect(isMainModule(import.meta.url, ["node"])).toBe(false);
    expect(isMainModule(import.meta.url, ["node", ""])).toBe(false);
  });

  it("is false when the module url is not a file url", () => {
    expect(isMainModule("https://example.test/x.ts", ["node", selfPath])).toBe(
      false,
    );
  });

  it("falls back to the unresolved comparison when a path cannot be resolved", () => {
    // Never to `false`. Deciding not to run is the failure this prevents.
    withTemp((dir) => {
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
    // Pins why the comparison is on filesystem paths rather than a string-built
    // file:// URL. A rewrite to `pathToFileURL(entry).href === moduleUrl`
    // passes every other assertion here and fails on a checkout under a
    // directory with a space or a hash in its name.
    withTemp((dir) => {
      const file = path.join(dir, "a b#c.ts");
      writeFileSync(file, "");
      const url = pathToFileURL(file).href;
      expect(url).toContain("%23");
      expect(isMainModule(url, ["node", file])).toBe(true);
    });
  });

  it("is false for two different files that both exist", () => {
    withTemp((dir) => {
      const a = path.join(dir, "a.ts");
      const b = path.join(dir, "b.ts");
      writeFileSync(a, "");
      writeFileSync(b, "");
      expect(isMainModule(pathToFileURL(a).href, ["node", b])).toBe(false);
    });
  });
});

/**
 * The scans that keep this module from being quietly bypassed.
 *
 * They live next to the module they protect rather than beside any one caller.
 * The first version of them sat in set-password.test.ts, which made the whole
 * package's protection hostage to that one file: deleting the script, or
 * rewriting its tests, would have removed the guarantee and said nothing.
 *
 * Two different failures, so two scans:
 *
 *   hand-rolled    somebody writes the broken comparison again. Caught by
 *                  looking for the spelling.
 *   absent         somebody writes no condition at all, so the module runs its
 *                  work on import. A scan for the broken spelling passes that
 *                  cleanly, which is how seed-users.ts sat unguarded.
 */
/**
 * A statement beginning at column 0 that calls `main()`.
 *
 * Declared here rather than inside the test that uses it so the test below can
 * assert what it matches. The two lookaheads exclude the declaration
 * (`export async function main(`) and anything starting with whitespace, a
 * slash or a star, which covers indented code, line comments and the body of a
 * block comment.
 */
const TOP_LEVEL_MAIN_CALL =
  /^(?![\s/*])(?!.*\bfunction\s+main\b).*\bmain\s*\??\.?\s*\(/m;

describe("the api-server source", () => {
  /**
   * Files allowed to name the broken spelling, and why. A single hardcoded
   * exception with no way to add another is how a fail-closed rule gets deleted
   * instead of narrowed, so the exception list is explicit and carries reasons.
   */
  const MAY_NAME_THE_BROKEN_FORM: ReadonlyArray<[string, string]> = [
    [
      path.join("lib", "is-main-module.ts"),
      "explaining the trap is this module's whole job",
    ],
    [
      path.join("lib", "is-main-module.test.ts"),
      "this file assembles the spelling to scan for it",
    ],
  ];

  const tsFiles = (): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") walk(full);
        } else if (entry.name.endsWith(".ts")) {
          found.push(path.relative(src, full));
        }
      }
    };
    walk(src);
    return found;
  };

  it("has no hand-rolled entry-point comparison left in it", () => {
    // Assembled from fragments rather than written whole: a literal here would
    // be a hit in the tree this reads.
    const forbidden = "process." + "argv[1]";
    const allowed = new Set(MAY_NAME_THE_BROKEN_FORM.map(([file]) => file));
    const files = tsFiles();

    const offenders = files
      .filter((file) => !allowed.has(file))
      .filter((file) =>
        readFileSync(path.join(src, file), "utf8").includes(forbidden),
      );

    expect(offenders).toEqual([]);
    // A clean verdict from a walk that read nothing is the same shape of lie
    // this whole file is about, so pin what was OPENED. A floor rather than a
    // count: the tree held 110 .ts files when this was written, and the number
    // here only has to be high enough that an empty or truncated walk fails.
    expect(files.length).toBeGreaterThan(50);
  });

  it("requires the guard on every operator script, by default", () => {
    // FAIL CLOSED, and by DEFAULT rather than by detection. An earlier version
    // of this asked whether the file contained `function main(` and skipped it
    // otherwise, which meant a script written as `const main = async () => {}`
    // was not checked at all: the arrow form is ordinary style, and it is the
    // exact shape seed-users.ts shipped in.
    //
    // So the question is inverted. Everything under src/scripts/ needs the
    // guard unless it is listed here with a reason.
    const NOT_A_COMMAND: ReadonlyArray<[string, string]> = [
      [
        path.join("scripts", "credentials-file.ts"),
        "pure exports, shared by the scripts that do have entry points",
      ],
      [
        path.join("scripts", "database-target.ts"),
        "one pure function, shared so neither operator script imports the other",
      ],
      [
        path.join("scripts", "pm-users.ts"),
        "the seeded roster as data, kept away from the pool so it can be tested",
      ],
    ];
    const exempt = new Set(NOT_A_COMMAND.map(([file]) => file));

    const scripts = tsFiles().filter(
      (file) =>
        file.startsWith(`scripts${path.sep}`) && !file.endsWith(".test.ts"),
    );
    expect(scripts.length).toBeGreaterThan(1);

    const unguarded = scripts
      .filter((file) => !exempt.has(file))
      .filter(
        (file) =>
          !readFileSync(path.join(src, file), "utf8").includes(
            "isMainModule(import.meta.url)",
          ),
      );

    expect(unguarded).toEqual([]);
  });

  it("calls no main() from the top level of any module", () => {
    // The other half, and the half a substring scan for the guard cannot do.
    // `if (!isMainModule(import.meta.url))` contains the string the test above
    // looks for and inverts the meaning: the script then does nothing when run
    // and everything when imported. Measured on seed-users.ts, that mutant left
    // all 1086 tests in this package green.
    //
    // What actually distinguishes the two is INDENTATION. A guarded call sits
    // inside a block; an unguarded one starts at column 0. Crude, and that is
    // the point: it reads the one thing the two forms cannot share.
    //
    // Any statement beginning at column 0 that calls main(), not just a bare
    // `main(`: `await main()`, `void main()`, `main?.()` and
    // `const p = main()` are all the same defect, and a pattern anchored to one
    // spelling agrees with whoever wrote it and misses the rest. The two
    // lookaheads exclude the declaration (`export async function main(`) and
    // anything that starts with whitespace, a slash or a star, which covers
    // indented code, line comments and the middle of a block comment.
    //
    // This is the SECOND line of defence and is not a proof. A call laundered
    // through another name defeats it. The first line is the test above, which
    // fails closed on every module in src/scripts by default.
    const MAY_RUN_AT_IMPORT: ReadonlyArray<[string, string]> = [];
    const exempt = new Set(MAY_RUN_AT_IMPORT.map(([file]) => file));

    const files = tsFiles().filter((file) => !file.endsWith(".test.ts"));
    const offenders = files
      .filter((file) => !exempt.has(file))
      .filter((file) =>
        TOP_LEVEL_MAIN_CALL.test(readFileSync(path.join(src, file), "utf8")),
      );

    expect(offenders).toEqual([]);
    expect(files.length).toBeGreaterThan(50);
  });

  it("recognises every shape a top-level call takes", () => {
    // The scan above passes on a clean tree whatever this pattern matches, so
    // on its own it is evidence of nothing: a pattern narrowed to one spelling
    // measures exactly as green as this one. The breadth is the guarantee, so
    // the breadth is what gets asserted.
    for (const runs of [
      "main();",
      "await main();",
      "void main();",
      "main?.();",
      "const started = main();",
      "main()\n  .catch(() => {})\n  .finally(() => {});",
    ]) {
      expect(TOP_LEVEL_MAIN_CALL.test(runs), runs).toBe(true);
    }

    for (const fine of [
      "export async function main(): Promise<void> {",
      "  main();",
      "function main() {",
      "// main();",
      " * main() runs after the guard",
      "if (isMainModule(import.meta.url)) {\n  main();\n}",
    ]) {
      expect(TOP_LEVEL_MAIN_CALL.test(fine), fine).toBe(false);
    }
  });
});
