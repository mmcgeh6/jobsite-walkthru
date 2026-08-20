/**
 * The environment-example gate, as functions and as a process.
 *
 * The unit half covers the three pieces most likely to be quietly wrong: the
 * scope boundary, the read extractor, and the example parser. The process half
 * covers main(), the direct-invocation guard and the exit code, which are the
 * only things CI reads, and which no imported function can see. That split, and
 * the reason for it, is copied from `check-docs-hygiene.test.ts`, where turning
 * `process.exit(1)` into `process.exit(0)` on a sibling gate left the whole
 * suite green while CI reported success on a real violation.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
} from "./check-env-example.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("the scope boundary", () => {
  it.each([
    "artifacts/api-server/src/index.ts",
    "artifacts/api-server/src/lib/gemini.ts",
    "artifacts/site-readiness/src/App.tsx",
    "artifacts/site-readiness/vite.config.ts",
    "artifacts/api-server/build.mjs",
    "lib/db/src/index.ts",
    // Operational, shipped inside the API package, run against production.
    "artifacts/api-server/src/scripts/seed-users.ts",
  ])("includes %s, which runs or builds the product", (file) => {
    expect(isInScope(file)).toBe(true);
  });

  it.each([
    // Gates and harnesses. Their knobs belong where the gates are described,
    // not in a file whose first line says to copy it to .env.
    ["artifacts/site-readiness/scripts/mobile-gate.mjs", "a browser gate"],
    ["artifacts/api-server/scripts/projects-live-harness.mjs", "a harness"],
    ["scripts/src/check-migrations.ts", "a repository check"],
    ["scripts/local-stack.mjs", "the local stack"],
    // Tests, and the frontend's test harness directory.
    ["artifacts/api-server/src/lib/gemini.test.ts", "a test"],
    ["artifacts/site-readiness/src/components/x.test.tsx", "a component test"],
    ["artifacts/site-readiness/src/test/utils.tsx", "the test harness"],
    ["artifacts/site-readiness/vitest.config.ts", "the test config"],
    // Generated clients, which are rewritten wholesale by codegen.
    ["lib/api-client-react/src/generated/x.ts", "generated code"],
    // Everything else at the root.
    ["render.yaml", "a config file this gate does not read"],
    ["docs/adr/0001-deployment-architecture.md", "documentation"],
  ])("excludes %s (%s)", (file) => {
    expect(isInScope(file)).toBe(false);
  });

  /**
   * The boundary is asserted by NAME above, so this is the half that says the
   * names correspond to something. If the repository stops having any in-scope
   * file, the gate's own fail-open guard fires; this catches the subtler case
   * where the patterns drift and stop matching the tree they were written for.
   */
  it("matches real tracked files in this repository", () => {
    const tracked = execFileSync(
      "git",
      ["ls-files", "--full-name", "--", ":/"],
      { cwd: repoRoot, encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    const inScope = tracked.filter(isInScope);
    expect(inScope.length).toBeGreaterThan(50);
    expect(inScope).toContain("artifacts/api-server/src/index.ts");
    expect(inScope).toContain("lib/db/src/index.ts");
    expect(inScope.some((f) => f.startsWith("scripts/"))).toBe(false);
    expect(inScope.some((f) => /^artifacts\/[^/]+\/scripts\//.test(f))).toBe(
      false,
    );
    // But NOT everything with "scripts" in the path. These ship inside the API
    // package and are run against production, so a variable they need belongs
    // in the example.
    expect(inScope).toContain("artifacts/api-server/src/scripts/seed-users.ts");
    expect(inScope.some((f) => f.endsWith(".test.ts"))).toBe(false);
  });
});

describe("reading the reads", () => {
  it("sees both spellings, because this repository uses both", () => {
    expect(
      extractEnvReads(
        `const a = process.env["PORT"];\nconst b = process.env.DATA_DIR;\n`,
      ),
    ).toEqual(expect.arrayContaining(["PORT", "DATA_DIR"]));
  });

  it("sees single quotes and inner whitespace in the bracket form", () => {
    expect(extractEnvReads(`process.env[ 'LOG_LEVEL' ]`)).toEqual([
      "LOG_LEVEL",
    ]);
  });

  it("takes VITE_ names off import.meta.env, which are configuration", () => {
    expect(extractEnvReads(`import.meta.env.VITE_SENTRY_DSN`)).toEqual([
      "VITE_SENTRY_DSN",
    ]);
  });

  /**
   * Vite's own members are not configuration, and requiring a documented line
   * for `MODE` would be requiring documentation for a value nobody sets. Both
   * of these are really read in this repository, in `observability.ts` and
   * `App.tsx`, so getting this wrong makes the gate demand two lines that would
   * be lies.
   */
  it.each(["MODE", "BASE_URL", "DEV", "PROD", "SSR"])(
    "ignores import.meta.env.%s, which Vite owns",
    (name) => {
      expect(extractEnvReads(`import.meta.env.${name}`)).toEqual([]);
    },
  );

  it("still counts a process.env read of a name Vite happens to own", () => {
    expect(extractEnvReads(`process.env.NODE_ENV`)).toEqual(["NODE_ENV"]);
  });

  it("skips a line that begins as a comment", () => {
    expect(
      extractEnvReads(
        `// process.env.NOT_REAL\n * process.env.ALSO_NOT\n/* process.env.NOR_THIS */\n`,
      ),
    ).toEqual([]);
  });

  /**
   * The documented limitation, asserted so it is a known shape rather than a
   * surprise. A read after code on a line that also carries a trailing comment
   * is still seen, and a trailing comment MENTIONING one is seen too. The filter
   * can only ever miss a read, never invent one, which is the safe direction for
   * a required check; the floor in the gate is what stops it missing everything.
   */
  it("does see a read on a line that merely ends in a comment", () => {
    expect(extractEnvReads(`const p = process.env.PORT; // why`)).toEqual([
      "PORT",
    ]);
  });

  it("finds nothing in a file that reads nothing", () => {
    expect(extractEnvReads(`export const x = 1;\n`)).toEqual([]);
  });
});

describe("reading the example", () => {
  it("counts a plain line", () => {
    expect(parseDeclared("PORT=5000\n")).toEqual(["PORT"]);
  });

  /**
   * A commented line counts on purpose. That is how this file already documents
   * `DATA_DIR`, and the point of the gate is that the reader is TOLD a variable
   * exists, not that they are told to set it.
   */
  it("counts a commented line, which is how an optional one is documented", () => {
    expect(parseDeclared("# DATA_DIR=\n#LOG_LEVEL=info\n")).toEqual([
      "DATA_DIR",
      "LOG_LEVEL",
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
   * only through the exit code. `PORT` and `BASE_PATH` are the two that were
   * missing and that made the documented build command throw.
   */
  it("documents every variable the product reads", () => {
    const result = inspect(repoRoot);
    expect(result.missing).toEqual([]);
    expect(result.lostFloor).toEqual([]);
    expect(result.scanned).toBeGreaterThan(50);
    expect(result.read).toEqual(expect.arrayContaining([...KNOWN_FLOOR]));
    expect(result.declared).toEqual(
      expect.arrayContaining(["PORT", "BASE_PATH"]),
    );
  });
});

/**
 * The gate as a process.
 *
 * main(), the invocation guard and the exit code are the only things CI reads,
 * and no imported function can see any of them.
 */
describe("the gate as a process", () => {
  const tsx = path.join(repoRoot, "scripts/node_modules/.bin/tsx");
  const script = path.join(repoRoot, "scripts/src/check-env-example.ts");

  // The no-argument form must mean "the real repository", so the ambient value
  // is DELETED rather than merely not set. Inheriting it would make the
  // committed-repository assertion silently run against a fixture and pass.
  const envFor = (root?: string): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    if (root) env.ENV_EXAMPLE_ROOT = root;
    else delete env.ENV_EXAMPLE_ROOT;
    return env;
  };

  const run = (root?: string) =>
    spawnSync(tsx, [script], { encoding: "utf8", env: envFor(root) });

  /** A throwaway git repository, because the file list comes from git. */
  const withRepo = <T>(
    files: Record<string, string>,
    fn: (root: string) => T,
  ): T => {
    const dir = mkdtempSync(path.join(tmpdir(), "env-example-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      for (const [name, contents] of Object.entries(files)) {
        const abs = path.join(dir, name);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, contents);
      }
      if (Object.keys(files).length > 0) {
        execFileSync("git", ["add", "-A"], { cwd: dir });
      }
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  /** Every floor variable, read from an in-scope file, so a fixture can pass. */
  const floorSource = KNOWN_FLOOR.map(
    (name) => `const ${name.toLowerCase()} = process.env["${name}"];`,
  ).join("\n");
  const floorExample = KNOWN_FLOOR.map((name) => `${name}=`).join("\n");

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
        "artifacts/api-server/src/index.ts": `${floorSource}\nconst d = process.env.DROPBOX_ROOT_FOLDER;\n`,
        [EXAMPLE_FILE]: `${floorExample}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("DROPBOX_ROOT_FOLDER");
      },
    );
  });

  it("accepts a commented line as documentation", () => {
    withRepo(
      {
        "artifacts/api-server/src/index.ts": `${floorSource}\nconst d = process.env.DATA_DIR;\n`,
        [EXAMPLE_FILE]: `${floorExample}\n# DATA_DIR=\n`,
      },
      (root) => {
        expect(run(root).status).toBe(0);
      },
    );
  });

  it("exits 2, not 0, when there is nothing to read", () => {
    // An empty repository stands in for every way the file list can come back
    // empty. A gate that reports a clean sweep of nothing is the failure this
    // project has recorded twice.
    withRepo({}, (root) => {
      const result = run(root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("NOTHING was checked");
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
        expect(result.stderr).toContain("NOTHING was checked");
      },
    );
  });

  /**
   * THE FLOOR, which is the guard against this gate's own worst outcome: a scan
   * that has stopped seeing most of the tree, on a repository that happens to
   * document what little it still sees. Exit 2, because nothing can be
   * concluded, rather than exit 0 for "clean".
   */
  it("exits 2 when the scan has lost a variable it is known to read", () => {
    withRepo(
      {
        "artifacts/api-server/src/index.ts": 'const p = process.env["PORT"];\n',
        [EXAMPLE_FILE]: "PORT=5000\n",
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("DATABASE_URL");
        expect(result.stderr).toContain("not a pass");
      },
    );
  });

  it("does not treat a variable read only by a gate as undocumented", () => {
    withRepo(
      {
        "artifacts/api-server/src/index.ts": `${floorSource}\n`,
        "artifacts/site-readiness/scripts/mobile-gate.mjs":
          "const r = process.env.PLAYWRIGHT_PACKAGE_ROOT;\n",
        [EXAMPLE_FILE]: `${floorExample}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(0);
        expect(result.stdout).not.toContain("PLAYWRIGHT_PACKAGE_ROOT");
      },
    );
  });

  /**
   * The fixture value is a SENTINEL, not a credential-shaped string, and that is
   * deliberate. A realistic connection string here would be a committed file in
   * the client's repository containing something that reads as a password, which
   * the pre-push credential guard blocks and is right to block. The assertion is
   * about the program never echoing a value, and a sentinel proves that exactly
   * as well.
   */
  it("never prints a value from the example", () => {
    const sentinel = "do-not-echo-this-value";
    withRepo(
      {
        "artifacts/api-server/src/index.ts": `${floorSource}\nconst d = process.env.SOMETHING_UNDOCUMENTED;\n`,
        [EXAMPLE_FILE]: `${floorExample}\nDATABASE_URL=${sentinel}\n`,
      },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(1);
        expect(`${result.stdout}${result.stderr}`).not.toContain(sentinel);
        // And it did print the NAME it was complaining about, so the assertion
        // above is not passing because nothing was printed at all.
        expect(result.stderr).toContain("SOMETHING_UNDOCUMENTED");
      },
    );
  });
});
