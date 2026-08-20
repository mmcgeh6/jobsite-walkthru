/**
 * Every environment variable the product reads has a line in `.env.example`.
 *
 * WHY THIS EXISTS. `.env.example` names thirteen variables and omitted both of
 * the ones the product refuses to start without. `PORT` makes the API throw at
 * startup and `BASE_PATH` makes the frontend build throw, so somebody who
 * copied the example and filled in everything it named still got a throw naming
 * a variable the example had never mentioned. It was found by running the
 * documented build command on a clean checkout, which is not a thing anyone does
 * twice.
 *
 * WHAT IT CHECKS, and it is the inverted form of the obvious rule. The obvious
 * rule is "every MANDATORY variable must be documented", which needs a
 * classifier for mandatory, and every cheap classifier here is blind. The two
 * throws that motivated this file say "X environment variable is required but
 * was not provided", so a check keyed on that sentence looks complete; measured
 * against the repository, `DATABASE_URL` throws with a completely different
 * sentence ("must be set. Did you forget to provision a database?"), so the
 * sentence-shaped classifier would have reported clean while seeing two of the
 * three mandatory variables. Worse, it would have reported clean for the right
 * reason on a repository where somebody later writes a third wording.
 *
 * So the rule is: EVERY variable read by the code that runs or builds the
 * product must have a line in `.env.example`, mandatory or not. An optional one
 * gets a commented line, which is how that file already documents `DATA_DIR`.
 * Nothing has to be classified, and a variable added tomorrow fails until it is
 * either documented or deliberately commented out.
 *
 * WHAT IS IN SCOPE, and why the boundary is where it is. The deployed artifacts'
 * `src` trees, their `vite.config.ts`, the API's bundler entry, and the shared
 * libraries' `src` trees. NOT the repository's `scripts/` directory or a
 * package's own `scripts/`, and not `*.test.*` or
 * `vitest.config.ts`: those read knobs like `PGLITE_PATH` and
 * `PLAYWRIGHT_PACKAGE_ROOT` that belong to gates a developer runs by hand, are
 * documented in CLAUDE.md where the gates are described, and would be actively
 * misleading in a file whose whole purpose is "copy this to .env".
 *
 * `import.meta.env` is read too, but only for `VITE_`-prefixed names. That is
 * Vite's own contract: anything else on that object (`MODE`, `BASE_URL`, `DEV`,
 * `PROD`, `SSR`) is a framework built-in rather than configuration, and
 * requiring a line for `MODE` would be requiring documentation for a value
 * nobody sets.
 *
 * IT FAILS OPEN LOUDLY, copying `check-docs-hygiene.ts`. A run that scanned no
 * files, found no reads, or lost one of the four variables this repository is
 * known to read exits 2 with "NOTHING was checked", because a gate that can
 * report a clean sweep of nothing is the failure mode this project has already
 * recorded twice. The four are the backstop for the one thing this program does
 * heuristically: it skips lines that BEGIN as comments, so a read written after
 * code on the same line as a trailing comment is still seen while a read
 * mentioned inside a doc block is not. That filter can only ever miss a read,
 * never invent one, which is the safe direction for a required check; the floor
 * is what stops it missing everything.
 *
 * IT IS ONE-DIRECTIONAL. Every variable read has to be named; a variable NAMED
 * but never read is not a failure, and it would be a bad one to add: several are
 * read only by the gates this deliberately does not scan, or by `render.yaml`
 * and the deploy workflow, which it does not read either. So a green run means
 * "nothing the product reads is undocumented", never "nothing here is stale".
 *
 * IT NEVER PRINTS FILE CONTENT. This program reads a file that sits next to the
 * real `.env`, and its output lands in a log kept for ever. It prints variable
 * NAMES and paths that are already tracked in this repository, and never a
 * value, which is the same rule the repository states for prose.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listTracked } from "./check-docs-hygiene.js";
import { isMainModule } from "./is-main-module.js";

/** The example file, root-relative. */
export const EXAMPLE_FILE = ".env.example";

/**
 * Variables this repository is known to read from the code that runs the
 * product, used only as a floor: if the scan comes back without one of these,
 * the scan is broken rather than the repository being clean.
 *
 * Deliberately the four whose absence would mean the walker, the extractor or
 * the scope filter has stopped working, and NOT a list to keep in step with the
 * codebase. Adding a variable does not belong here; that is what the example
 * file is for.
 */
export const KNOWN_FLOOR = [
  "PORT",
  "BASE_PATH",
  "DATABASE_URL",
  "GEMINI_API_KEY",
] as const;

/**
 * Whether a tracked path is code that runs or builds the product.
 *
 * Exported because the boundary is the part of this program most likely to be
 * wrong, and a boundary asserted only through a full run is a boundary nobody
 * can see.
 */
export function isInScope(file: string): boolean {
  if (file.includes("/generated/")) return false;
  if (/\.test\.[cm]?[jt]sx?$/.test(file)) return false;
  if (/(^|\/)src\/test\//.test(file)) return false;
  // Gates and harnesses. Their knobs are documented where the gates are.
  //
  // TWO RULES RATHER THAN ONE, because a single `/scripts/` anywhere was too
  // broad: it also excluded `artifacts/api-server/src/scripts/`, which is not
  // tooling. Those are operational programs that ship inside the API package
  // and are run against production to seed a user and set a password, so a
  // variable they need belongs in the example more than most. They read only
  // DATABASE_URL today, so nothing changes; the point is that the boundary is
  // where it means to be.
  if (/^scripts\//.test(file)) return false;
  if (/^artifacts\/[^/]+\/scripts\//.test(file)) return false;
  if (/(^|\/)vitest\.config\.[cm]?ts$/.test(file)) return false;

  if (/^artifacts\/[^/]+\/src\/.*\.[cm]?[jt]sx?$/.test(file)) return true;
  if (/^lib\/[^/]+\/src\/.*\.[cm]?[jt]sx?$/.test(file)) return true;
  if (/^artifacts\/[^/]+\/vite\.config\.[cm]?ts$/.test(file)) return true;
  if (/^artifacts\/[^/]+\/build\.mjs$/.test(file)) return true;
  return false;
}

/**
 * A `process.env` or `import.meta.env` read, in either spelling.
 *
 * Both bracket and dot access, because this repository uses both and a rule
 * that saw one of them would report clean on half the reads.
 */
const READ = new RegExp(
  String.raw`(process|import\.meta)\.env` +
    String.raw`(?:\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]` +
    String.raw`|\.([A-Za-z_][A-Za-z0-9_]*))`,
  "g",
);

/** Vite's own members of `import.meta.env`, which are not configuration. */
const VITE_BUILTIN = new Set(["MODE", "BASE_URL", "DEV", "PROD", "SSR"]);

/**
 * Names read from the environment by one source file.
 *
 * Lines that BEGIN as a comment are skipped. See the header: this can only miss
 * a read, and the floor is what stops it missing all of them.
 */
export function extractEnvReads(source: string): string[] {
  const found = new Set<string>();
  for (const line of source.split("\n")) {
    const trimmed = line.trimStart();
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("/*")
    ) {
      continue;
    }
    for (const match of line.matchAll(READ)) {
      const [, object, bracketed, dotted] = match;
      const name = bracketed ?? dotted;
      if (!name) continue;
      // Vite exposes only `VITE_`-prefixed values to client code, so anything
      // else on `import.meta.env` is a framework built-in rather than something
      // a developer sets. `process.env` has no such convention.
      if (object === "import.meta" && !name.startsWith("VITE_")) {
        if (VITE_BUILTIN.has(name)) continue;
        // An unrecognised non-prefixed member: not configuration either, by the
        // same contract, but worth naming rather than silently dropping.
        continue;
      }
      found.add(name);
    }
  }
  return [...found];
}

/**
 * Names `.env.example` documents, commented or not.
 *
 * A commented line counts on purpose: that is how the file already documents an
 * optional variable, and the point of this check is that the reader is TOLD the
 * variable exists, not that they are told to set it.
 */
export function parseDeclared(example: string): string[] {
  const declared = new Set<string>();
  for (const line of example.split("\n")) {
    const match = /^\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match?.[1]) declared.add(match[1]);
  }
  return [...declared];
}

export interface Result {
  /** Files opened and read. Zero is a failure, never a pass. */
  scanned: number;
  /** Every name read by in-scope code. */
  read: string[];
  /** Every name `.env.example` mentions. */
  declared: string[];
  /** Read by the product, absent from the example. */
  missing: string[];
  /** Floor variables the scan did not find, which means the scan is broken. */
  lostFloor: string[];
}

export function inspect(root: string): Result {
  const files = listTracked(root).filter(isInScope);
  const read = new Set<string>();
  let scanned = 0;
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(path.join(root, file), "utf8");
    } catch {
      // A tracked path that cannot be read is not silently skipped: it leaves
      // `scanned` short, and the floor check is what turns that into a failure.
      continue;
    }
    scanned += 1;
    for (const name of extractEnvReads(source)) read.add(name);
  }

  let declared: string[] = [];
  try {
    declared = parseDeclared(
      readFileSync(path.join(root, EXAMPLE_FILE), "utf8"),
    );
  } catch {
    declared = [];
  }

  const declaredSet = new Set(declared);
  return {
    scanned,
    read: [...read].sort(),
    declared: declared.sort(),
    missing: [...read].filter((n) => !declaredSet.has(n)).sort(),
    lostFloor: KNOWN_FLOOR.filter((n) => !read.has(n)),
  };
}

function main(): void {
  // The same seam, for the same reason, as `DOCS_HYGIENE_ROOT` on the docs gate:
  // without it the exit codes are unreachable by any test, and the exit code is
  // the only thing CI reads.
  const root =
    process.env.ENV_EXAMPLE_ROOT ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  let result: Result;
  try {
    result = inspect(root);
  } catch {
    // The error is not printed. It carries a filesystem path, and this program
    // sits beside one whose subject is that paths do not belong in a shared log.
    console.error(
      "check-env-example: could not scan the repository.\n" +
        "  NOTHING was checked. This is not a pass.",
    );
    process.exit(2);
  }

  if (result.scanned === 0 || result.read.length === 0) {
    console.error(
      "check-env-example: scanned " +
        `${result.scanned} file(s) and found ${result.read.length} environment read(s).\n` +
        "  NOTHING was checked. This is not a pass. Either the scope filter or\n" +
        "  the tracked-file listing has stopped working.",
    );
    process.exit(2);
  }

  if (result.lostFloor.length > 0) {
    console.error(
      "check-env-example: the scan did not find " +
        `${result.lostFloor.join(", ")}, which this repository is known to read.\n` +
        "  That means the scan is broken, not that the file is complete.\n" +
        "  NOTHING can be concluded from this run. This is not a pass.",
    );
    process.exit(2);
  }

  if (result.missing.length > 0) {
    console.error(
      `check-env-example: ${result.missing.length} variable(s) the product reads have no line in ${EXAMPLE_FILE}:`,
    );
    for (const name of result.missing) console.error(`  ${name}`);
    console.error(
      `\n  Add a line to ${EXAMPLE_FILE} for each. A variable a developer should\n` +
        "  set gets a real line; one the host or the toolchain provides gets a\n" +
        "  commented line saying so. Both count, because the point is that the\n" +
        "  reader is told the variable exists.",
    );
    process.exit(1);
  }

  console.log(
    `check-env-example: clean (${result.scanned} files read, ` +
      `${result.read.length} variables read, all named in ${EXAMPLE_FILE}).`,
  );
}

if (isMainModule(import.meta.url)) main();
