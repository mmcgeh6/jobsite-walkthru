/**
 * The environment-example gate, as functions and as a process.
 *
 * The unit half covers the scope boundary, the read extractor, the comment
 * stripper and the example parser. The process half covers `main()`, the
 * direct-invocation guard and the exit code, which are the only things CI reads
 * and which no imported function can see: on a sibling gate, turning
 * `process.exit(1)` into `process.exit(0)` left a whole suite green while CI
 * reported success on a real violation.
 *
 * A third half exists because of a measured hole: `pnpm --filter <pkg> run
 * <name>` exits ZERO when the script name does not exist, and so does a filter
 * naming no package. So renaming the script key, or the package, disarms the CI
 * step and turns it green without running a line of the gate. That is the same
 * shape as a gate exiting 0 on a skip, which this repository has recorded, and
 * it applies to every check step in the verify job. The last describe below pins
 * all of them.
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  EXAMPLE_FILE,
  extractEnvReads,
  inspect,
  isInScope,
  KNOWN_FLOOR,
  parseDeclared,
  stripComments,
} from "./check-env-example.js";
import { listTracked } from "./check-docs-hygiene.js";
import { spawnGate, stepRunning, withFixtureRepo } from "./test-support.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const SCRIPT = "scripts/src/check-env-example.ts";
const names = (source: string): string[] =>
  extractEnvReads(source).names.sort();

describe("the scope boundary", () => {
  it.each([
    "artifacts/api-server/src/index.ts",
    "artifacts/api-server/src/lib/gemini.ts",
    "artifacts/site-readiness/src/App.tsx",
    "artifacts/site-readiness/vite.config.ts",
    "artifacts/api-server/build.mjs",
    "lib/db/src/index.ts",
    // Render runs this as the pre-deploy migration, so a variable it needs is a
    // variable production needs.
    "lib/db/drizzle.config.ts",
    // Operational, shipped inside the API package, run against production.
    "artifacts/api-server/src/scripts/seed-users.ts",
  ])("includes %s, which runs or builds the product", (file) => {
    expect(isInScope(file)).toBe(true);
  });

  it.each([
    ["artifacts/api-server/src/lib/gemini.test.ts", "a test"],
    ["artifacts/site-readiness/src/components/x.test.tsx", "a component test"],
    ["artifacts/api-server/src/lib/x.spec.ts", "the other test spelling"],
    ["artifacts/site-readiness/src/test/utils.tsx", "the test harness"],
    ["artifacts/site-readiness/vitest.config.ts", "the test config"],
    ["artifacts/api-server/vitest.live.config.ts", "the live test config"],
    ["lib/api-client-react/src/generated/x.ts", "generated code"],
    [
      "artifacts/mockup-sandbox/src/.generated/mockup-components.ts",
      "generated code in a dot-prefixed directory",
    ],
    [
      "artifacts/mockup-sandbox/src/App.tsx",
      "the sandbox, which is not the product",
    ],
    ["artifacts/mockup-sandbox/vite.config.ts", "the sandbox's own config"],
    ["render.yaml", "a config file this gate does not read"],
    ["docs/adr/0001-deployment-architecture.md", "documentation"],
    ["scripts/src/check-migrations.ts", "a repository check"],
    ["scripts/local-stack.mjs", "the local stack"],
    ["artifacts/site-readiness/scripts/mobile-gate.mjs", "a browser gate"],
  ])("excludes %s (%s)", (file) => {
    expect(isInScope(file)).toBe(false);
  });

  /**
   * WHICH EXCLUSIONS ACTUALLY DECIDE ANYTHING, because three of the ones an
   * earlier version carried decided nothing at all: no `scripts/` path can match
   * an inclusion rule, so removing those exclusions changed the result on the
   * whole tree not one bit, and the tests naming them passed either way. They are
   * gone. This asserts that every exclusion still here is load-bearing, by
   * checking each excluded fixture would otherwise have been INCLUDED.
   */
  it.each([
    "artifacts/api-server/src/lib/gemini.test.ts",
    "artifacts/api-server/src/lib/x.spec.ts",
    "artifacts/site-readiness/src/test/utils.tsx",
    "artifacts/site-readiness/vitest.config.ts",
    "artifacts/api-server/vitest.live.config.ts",
    "lib/api-client-react/src/generated/x.ts",
    "artifacts/mockup-sandbox/src/.generated/mockup-components.ts",
    "artifacts/mockup-sandbox/src/App.tsx",
  ])(
    "%s is excluded by a rule that decides it, not by fall-through",
    (file) => {
      // The inclusion rules, applied on their own. If a path does not match any of
      // them, the exclusion above it was never consulted and the case proves
      // nothing.
      const wouldBeIncluded =
        /^(artifacts|lib)\/[^/]+\/src\/.*\.[cm]?[jt]sx?$/.test(file) ||
        /^(artifacts|lib)\/[^/]+\/[^/]+\.config\.[cm]?ts$/.test(file) ||
        /^artifacts\/[^/]+\/build\.mjs$/.test(file);
      expect(wouldBeIncluded).toBe(true);
      expect(isInScope(file)).toBe(false);
    },
  );

  it("matches real tracked files in this repository", () => {
    // `listTracked`, not a hand-copied version of its git invocation. A copy
    // cannot drift with its original, and next door it did not: dropping the
    // flags from the real function left a hand-copied version of this green.
    const inScope = listTracked(repoRoot).filter(isInScope);
    expect(inScope.length).toBeGreaterThan(50);
    expect(inScope).toContain("artifacts/api-server/src/index.ts");
    expect(inScope).toContain("lib/db/src/index.ts");
    expect(inScope).toContain("lib/db/drizzle.config.ts");
    expect(inScope).toContain("artifacts/api-server/src/scripts/seed-users.ts");
    expect(inScope.some((f) => f.startsWith("scripts/"))).toBe(false);
    expect(inScope.some((f) => f.startsWith("artifacts/mockup-sandbox/"))).toBe(
      false,
    );
    expect(inScope.some((f) => /\.(test|spec)\./.test(f))).toBe(false);
  });
});

describe("the floor", () => {
  /**
   * PINNED AS DATA, because a floor asserted against itself is not a floor. An
   * earlier version wrote `expect(result.read).toEqual(arrayContaining([...
   * KNOWN_FLOOR]))`, which is a tautology with `lostFloor` being empty, and the
   * process fixtures were built from the same constant, so they shrank with it:
   * deleting two names left all 44 tests green while halving the floor's reach.
   */
  it("is exactly the five names, one per rule it pins", () => {
    expect([...KNOWN_FLOOR]).toEqual([
      "GEMINI_API_KEY",
      "DATABASE_POOL_MAX",
      "BASE_PATH",
      "VITE_SENTRY_DSN",
      "DROPBOX_ROOT_FOLDER",
    ]);
  });

  /**
   * And each one is really read only where its comment says, which is what makes
   * it pin that rule rather than merely be present. Measured through the real
   * tree: if `DATABASE_POOL_MAX` were also read from an artifact, deleting the
   * library inclusion rule would not lose it, and the rule would go back to being
   * unprotected.
   */
  it.each([
    ["GEMINI_API_KEY", /^artifacts\/[^/]+\/src\//],
    ["DATABASE_POOL_MAX", /^lib\/[^/]+\/src\//],
    ["BASE_PATH", /\.config\.[cm]?ts$/],
    ["VITE_SENTRY_DSN", /^artifacts\/[^/]+\/src\//],
    ["DROPBOX_ROOT_FOLDER", /^artifacts\/[^/]+\/src\//],
  ])("%s is read only from files the rule it pins selects", (name, shape) => {
    const readers = listTracked(repoRoot)
      .filter(isInScope)
      .filter((file) => {
        const abs = path.join(repoRoot, file);
        return names(readFileSync(abs, "utf8")).includes(name);
      });
    expect(readers.length).toBeGreaterThan(0);
    for (const file of readers) expect(file).toMatch(shape);
  });
});

describe("reading the reads", () => {
  it("sees both spellings, because this repository uses both", () => {
    expect(
      names(
        `const a = process.env["PORT"];\nconst b = process.env.DATA_DIR;\n`,
      ),
    ).toEqual(["DATA_DIR", "PORT"]);
  });

  it("sees single quotes and inner whitespace in the bracket form", () => {
    expect(names(`process.env[ 'LOG_LEVEL' ]`)).toEqual(["LOG_LEVEL"]);
  });

  /**
   * THE ALIAS, which is the spelling production actually uses for the five
   * variables that decide where the client's documents land. `index.ts` hands
   * `process.env` to the Dropbox boot as `env`. A version of this gate that saw
   * only the direct spelling reported CLEAN on a tree with every DROPBOX_ line
   * deleted from the example.
   */
  it("follows an alias called env", () => {
    expect(names(`const r = env.DROPBOX_ROOT_FOLDER?.trim();`)).toEqual([
      "DROPBOX_ROOT_FOLDER",
    ]);
  });

  it("does not treat a lower-case member of env as a variable", () => {
    expect(names(`const m = env.mode; const c = env.cwd;`)).toEqual([]);
  });

  it("does not mistake a member called env on something else for the alias", () => {
    expect(names(`const v = config.env.SOMETHING;`)).toEqual([]);
  });

  it("sees a destructured read", () => {
    expect(names(`const { PORT, SECRET_THING } = process.env;`)).toEqual([
      "PORT",
      "SECRET_THING",
    ]);
  });

  it("sees a destructured read with a rename or a default", () => {
    expect(
      names(`const { PORT: p, LOG_LEVEL = "info" } = process.env;`),
    ).toEqual(["LOG_LEVEL", "PORT"]);
  });

  it("takes VITE_ names off import.meta.env, which are configuration", () => {
    expect(names(`import.meta.env.VITE_SENTRY_DSN`)).toEqual([
      "VITE_SENTRY_DSN",
    ]);
  });

  /**
   * Vite's own members are not configuration, and requiring a line for `MODE`
   * would be requiring documentation for a value nobody sets. Both of these are
   * really read in this repository.
   */
  it.each(["MODE", "BASE_URL", "DEV", "PROD", "SSR"])(
    "ignores import.meta.env.%s, which Vite owns",
    (name) => {
      expect(names(`import.meta.env.${name}`)).toEqual([]);
    },
  );

  it("still counts a process.env read of a name Vite happens to own", () => {
    expect(names(`process.env.NODE_ENV`)).toEqual(["NODE_ENV"]);
  });

  /**
   * A WRITE IS NOT A READ. `process.env.TZ = "UTC"` sets a value this process
   * chose, and demanding a line for it would be demanding documentation for an
   * output.
   */
  it("ignores a write", () => {
    expect(names(`process.env.TZ = "UTC";`)).toEqual([]);
  });

  it("still counts a comparison, which also has an equals sign", () => {
    expect(names(`if (process.env.NODE_ENV === "production") {}`)).toEqual([
      "NODE_ENV",
    ]);
  });

  /**
   * AN ACCESS IT CANNOT RESOLVE IS COUNTED, NOT GUESSED. The name-as-argument
   * shape is house style in this repository's harnesses, so the first in-scope
   * use would otherwise be a silent hole in a green run.
   */
  it("counts an access whose key is not a literal", () => {
    const reads = extractEnvReads(`const v = process.env[name];`);
    expect(reads.names).toEqual([]);
    expect(reads.unanalysable).toBe(1);
  });

  it("counts nothing unanalysable when every key is a literal", () => {
    expect(extractEnvReads(`process.env["PORT"]`).unanalysable).toBe(0);
  });

  it("finds nothing in a file that reads nothing", () => {
    expect(names(`export const x = 1;\n`)).toEqual([]);
  });
});

describe("comments", () => {
  /**
   * COMMENTED-OUT CODE MUST NOT BE DEMANDED. An earlier version skipped lines
   * whose trimmed start was `//`, `*` or `/*`, so the inner lines of a block
   * were scanned as live code: measured, a commented-out `process.env.OLD_FLAG`
   * made this required gate demand a line in the example for a variable nothing
   * reads, with no way out but deleting the comment. That version also claimed
   * the program could "only ever miss a read, never invent one".
   */
  it("does not read a commented-out block as code", () => {
    expect(
      names(
        `/*\nconst a = process.env.OLD_FLAG;\nif (process.env.DEAD) {}\n*/\nconst b = process.env.REAL;\n`,
      ),
    ).toEqual(["REAL"]);
  });

  it("does not read a wrapped doc line without a leading asterisk", () => {
    expect(
      names(
        `/**\n * See the note about\nprocess.env.MENTIONED_ONLY here.\n */\n`,
      ),
    ).toEqual([]);
  });

  it("ignores a line comment, including a trailing one", () => {
    expect(
      names(`// process.env.NOT_REAL\nconst p = 1; // process.env.NOR_THIS`),
    ).toEqual([]);
  });

  it("still sees code that shares a line with a comment", () => {
    expect(names(`const p = process.env.PORT; // why`)).toEqual(["PORT"]);
    expect(names(`foo(); /* note */ bar(process.env.PORT);`)).toEqual(["PORT"]);
  });

  it("keeps the line count, so nothing shifts under a later reader", () => {
    expect(stripComments("a\n/* x\ny */\nb").split("\n")).toHaveLength(4);
  });
});

describe("reading the example", () => {
  it("counts a plain line", () => {
    expect(parseDeclared("PORT=5000\n")).toEqual(["PORT"]);
  });

  /**
   * A commented line counts on purpose. That is how the file documents an
   * optional variable, and it is the escape hatch: a variable the host provides
   * is documented as one rather than suppressed by a marker.
   */
  it("counts a commented line, which is how an optional one is documented", () => {
    expect(parseDeclared("# DATA_DIR=\n#LOG_LEVEL=info\n")).toEqual([
      "DATA_DIR",
      "LOG_LEVEL",
    ]);
  });

  it("counts the shell-sourceable spelling", () => {
    expect(parseDeclared("export PORT=5000\n# export DATA_DIR=\n")).toEqual([
      "PORT",
      "DATA_DIR",
    ]);
  });

  it("counts an empty value, which is most of this file", () => {
    expect(parseDeclared("GEMINI_API_KEY=\n")).toEqual(["GEMINI_API_KEY"]);
  });

  it("does not read prose as a declaration", () => {
    expect(parseDeclared("# PORT is required by the build\n")).toEqual([]);
  });
});

describe("the committed repository", () => {
  /**
   * The state this card put the repository into, asserted directly rather than
   * only through the exit code. The five DROPBOX_ names are the interesting half:
   * they are read only through the alias, and a gate that missed them reported
   * clean on a tree where every one of their lines had been deleted.
   */
  it("documents every variable the product reads", () => {
    const result = inspect(repoRoot);
    expect(result.missing).toEqual([]);
    expect(result.lostFloor).toEqual([]);
    expect(result.unreadable).toEqual([]);
    expect(result.exampleRead).toBe(true);
    expect(result.scanned).toBe(result.listed);
    expect(result.scanned).toBeGreaterThan(50);
    expect(result.read).toEqual(
      expect.arrayContaining([
        "PORT",
        "BASE_PATH",
        "DATABASE_URL",
        "GEMINI_API_KEY",
        "DROPBOX_APP_KEY",
        "DROPBOX_APP_SECRET",
        "DROPBOX_REFRESH_TOKEN",
        "DROPBOX_ROOT_FOLDER",
        "DROPBOX_SYNC_EPOCH",
      ]),
    );
  });
});

/**
 * The gate as a process.
 *
 * `main()`, the invocation guard and the exit code are the only things CI reads,
 * and no imported function can see any of them.
 */
describe("the gate as a process", () => {
  const run = (root?: string) =>
    spawnGate({
      repoRoot,
      script: SCRIPT,
      rootVar: "ENV_EXAMPLE_ROOT",
      ...(root ? { root } : {}),
    });

  const withRepo = <T>(
    files: Record<string, string>,
    fn: (root: string) => T,
  ) => withFixtureRepo("env-example", files, fn);

  /** Every floor variable, read from in-scope files, so a fixture can pass. */
  const FLOOR_SOURCES = {
    "artifacts/api-server/src/index.ts":
      'const a = process.env["GEMINI_API_KEY"];\nconst b = process.env.PORT;\nconst c = env.DROPBOX_ROOT_FOLDER;\nconst d = import.meta.env.VITE_SENTRY_DSN;\n',
    "lib/db/src/index.ts": "const e = process.env.DATABASE_POOL_MAX;\n",
    "artifacts/site-readiness/vite.config.ts":
      "const f = process.env.BASE_PATH;\n",
  };
  const FLOOR_EXAMPLE = [...KNOWN_FLOOR, "PORT"]
    .map((name) => `${name}=`)
    .join("\n");

  it("runs main at all, and exits 0 on the committed repository", () => {
    const result = run();
    // The stdout assertion is the load-bearing half. A broken invocation guard
    // skips main() entirely, prints nothing and exits 0, so a status-only
    // assertion is a dead instrument for exactly the failure it should catch.
    expect(result.stdout).toContain("check-env-example: clean");
    expect(result.status).toBe(0);
  });

  it("exits 1 and names the variable when the example does not mention it", () => {
    withRepo(
      {
        ...FLOOR_SOURCES,
        "artifacts/api-server/src/lib/dropbox.ts":
          "const g = env.DROPBOX_APP_SECRET;\n",
        [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("DROPBOX_APP_SECRET");
      },
    );
  });

  it("accepts a commented line as documentation", () => {
    withRepo(
      {
        ...FLOOR_SOURCES,
        "artifacts/api-server/src/lib/x.ts":
          "const h = process.env.DATA_DIR;\n",
        [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\n# DATA_DIR=\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.stdout).toContain("check-env-example: clean");
        expect(result.status).toBe(0);
      },
    );
  });

  it("exits 2, not 0, when there is nothing to read", () => {
    withRepo({}, (root) => {
      const result = run(root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("NOTHING was checked");
      // The counters, so the clause that reported them cannot be deleted unseen.
      expect(result.stderr).toContain("listed 0 in-scope file(s)");
    });
  });

  it("exits 2 when in-scope files exist but none reads the environment", () => {
    withRepo(
      {
        "artifacts/api-server/src/index.ts": "export const x = 1;\n",
        [EXAMPLE_FILE]: "PORT=5000\n",
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("found 0 environment read(s)");
      },
    );
  });

  /**
   * A PARTIAL SCAN IS NOT A PASS. Measured on the version that treated an
   * unreadable file as a skip: a fixture staging six in-scope files and deleting
   * five from disk printed "clean (1 files read)" and exited 0, because the one
   * survivor carried the floor variables.
   */
  it("exits 2 when a file it listed cannot be read", () => {
    withRepo(
      { ...FLOOR_SOURCES, [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\n` },
      (root) => {
        rmSync(path.join(root, "lib/db/src/index.ts"));
        const result = run(root);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("could not be read");
        expect(result.stderr).toContain("lib/db/src/index.ts");
      },
    );
  });

  it("exits 2 when the example file itself is gone", () => {
    withRepo({ ...FLOOR_SOURCES }, (root) => {
      const result = run(root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`${EXAMPLE_FILE} could not be read`);
      // NOT the violation path: listing every variable and saying "add a line
      // for each" points at the code when the fix is a deleted file.
      expect(result.stderr).not.toContain("have no line in");
    });
  });

  /**
   * THE SCAN ITSELF FAILING. Measured: replacing this path's exit 2 with a
   * printed "clean" and exit 0 left the whole suite green, so a required gate
   * that could no longer read the repository would have reported success.
   */
  it("exits 2 when the root is not a repository at all, without printing a path", () => {
    withRepo({ "a.txt": "x\n" }, (root) => {
      const notARepo = path.join(root, "not-a-repo");
      mkdirSync(notARepo);
      const result = run(notARepo);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("NOTHING was checked");
      // The second guarantee of that path: the error object is never printed,
      // because it carries an absolute filesystem path.
      expect(`${result.stdout}${result.stderr}`).not.toContain(notARepo);
    });
  });

  it.each([...KNOWN_FLOOR])(
    "exits 2 when the scan has lost %s, which pins one of its rules",
    (lost) => {
      const sources = Object.fromEntries(
        Object.entries(FLOOR_SOURCES).map(([file, source]) => [
          file,
          source
            .split("\n")
            .filter((line) => !line.includes(lost))
            .join("\n"),
        ]),
      );
      withRepo(
        {
          ...sources,
          // Something has to be read, or the earlier no-reads guard fires first
          // and this would pass for the wrong reason.
          "artifacts/api-server/src/lib/keep.ts":
            "const k = process.env.LOG_LEVEL;\n",
          [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\nLOG_LEVEL=\n`,
        },
        (root) => {
          const result = run(root);
          expect(result.status).toBe(2);
          expect(result.stderr).toContain(lost);
          expect(result.stderr).toContain("This is not a pass");
        },
      );
    },
  );

  it("does not treat a variable read only by a gate as undocumented", () => {
    withRepo(
      {
        ...FLOOR_SOURCES,
        "artifacts/site-readiness/scripts/mobile-gate.mjs":
          "const r = process.env.PLAYWRIGHT_PACKAGE_ROOT;\n",
        [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.stdout).toContain("check-env-example: clean");
        expect(result.status).toBe(0);
        expect(result.stderr).not.toContain("PLAYWRIGHT_PACKAGE_ROOT");
      },
    );
  });

  it("says on a clean run how many accesses it could not resolve", () => {
    withRepo(
      {
        ...FLOOR_SOURCES,
        "artifacts/api-server/src/lib/dynamic.ts":
          "const v = process.env[name];\n",
        [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("1 environment access(es)");
      },
    );
  });

  it("never prints a value from the example", () => {
    // A SENTINEL, not a credential-shaped string. A realistic connection string
    // here would be a committed file in this repository containing something that
    // reads as a password, which the pre-push credential guard blocks and is
    // right to block. The assertion is that no value is echoed, and a sentinel
    // proves that exactly as well.
    const sentinel = "do-not-echo-this-value";
    withRepo(
      {
        ...FLOOR_SOURCES,
        "artifacts/api-server/src/lib/x.ts":
          "const u = process.env.SOMETHING_UNDOCUMENTED;\n",
        [EXAMPLE_FILE]: `${FLOOR_EXAMPLE}\nDATABASE_URL=${sentinel}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(1);
        expect(`${result.stdout}${result.stderr}`).not.toContain(sentinel);
        // And it did print the name it was complaining about, so the assertion
        // above is not passing because nothing was printed at all.
        expect(result.stderr).toContain("SOMETHING_UNDOCUMENTED");
      },
    );
  });
});

/**
 * EVERY GATE IS WIRED, and nothing else in this repository says so.
 *
 * Measured on this machine: `pnpm --filter @workspace/scripts run
 * check:does-not-exist` prints "None of the selected packages has a ... script"
 * and exits ZERO, and `pnpm --filter @workspace/nope run check:env-example`
 * prints "No projects matched the filters" and exits ZERO. So renaming a script
 * key or the package silently disarms a step of the required job and turns it
 * green without running a line of the gate. The gate's own exit-2-for-nothing
 * -checked logic cannot see that, because the program never starts.
 *
 * This is the same shape as a gate exiting 0 on a skip, which this repository
 * has already recorded, and it applies to every check step rather than only the
 * new one, so all of them are pinned here.
 */
describe("the check scripts are wired into the required job", () => {
  const CI = ".github/workflows/ci.yml";
  const workflow = readFileSync(path.join(repoRoot, CI), "utf8");
  const pkg = JSON.parse(
    readFileSync(path.join(repoRoot, "scripts/package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  const checkNames = Object.keys(pkg.scripts).filter((n) =>
    n.startsWith("check:"),
  );

  it("has the checks this repository expects", () => {
    expect(checkNames.sort()).toEqual([
      "check:deploy-freshness",
      "check:deploy-workflow",
      "check:docs-hygiene",
      "check:env-example",
      "check:migrations",
      "check:pr-hygiene",
      "check:render-config",
    ]);
  });

  /**
   * Checks that deliberately do NOT run in `verify`, each naming the workflow
   * that runs them instead. `verify` is a required PR check, so everything in
   * it must be answerable from the diff alone; a check that asks a LIVE system
   * a question would let a hosting blip block every open PR, and a production
   * deployment that is legitimately mid-catchup would red unrelated work. The
   * wiring assertion still applies -- against the check's own workflow --
   * because a script wired into nothing is the orphan this suite exists to
   * refuse.
   */
  const NOT_IN_VERIFY: Record<string, string> = {
    "check:deploy-freshness": ".github/workflows/deploy-watch.yml",
  };

  /**
   * EVERY ONE OF THEM, not just the new one. `pnpm run` on a script whose
   * command points at a deleted module fails loudly, but a script REMOVED from
   * package.json while its step survives exits zero, and so does the reverse. So
   * both halves of each wire are asserted: the step names a script that exists,
   * and that script names a module that exists.
   */
  it.each(checkNames)("%s names a module that exists", (name) => {
    const command = pkg.scripts[name] ?? "";
    const file = /\.\/(\S+\.ts)/.exec(command)?.[1];
    expect(file).toBeTruthy();
    expect(existsSync(path.join(repoRoot, "scripts", file ?? ""))).toBe(true);
  });

  it("runs every one of them as a step of verify", () => {
    for (const name of checkNames) {
      if (name in NOT_IN_VERIFY) continue;
      expect(
        stepRunning(
          workflow,
          "verify",
          `pnpm --filter @workspace/scripts run ${name}`,
        ),
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it.each(Object.entries(NOT_IN_VERIFY))(
    "%s is wired into its own workflow, so the exception is not an orphan",
    (name, workflowPath) => {
      // Through stepRunning, not a substring: a commented-out step still
      // contains the command's text, and a script wired into a comment is
      // wired into nothing, which is the orphan this test exists to refuse.
      const own = readFileSync(path.join(repoRoot, workflowPath), "utf8");
      expect(
        stepRunning(
          own,
          "freshness",
          `pnpm --filter @workspace/scripts run ${name}`,
        ),
      ).toBeGreaterThanOrEqual(0);
      // And NOT into verify: a live-system question inside the required check
      // is exactly what the exception exists to keep out.
      expect(
        stepRunning(
          workflow,
          "verify",
          `pnpm --filter @workspace/scripts run ${name}`,
        ),
      ).toBeLessThan(0);
    },
  );
});
