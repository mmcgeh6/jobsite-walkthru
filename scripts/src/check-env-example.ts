/**
 * Every environment variable the product reads has a line in `.env.example`.
 *
 * WHY THIS EXISTS. `.env.example` omitted both of the variables the documented
 * build command throws without. `PORT` and `BASE_PATH` are read by
 * `artifacts/site-readiness/vite.config.ts`, which throws by name, so somebody
 * who copied the example and filled in everything it named still got a throw
 * naming a variable the file had never mentioned. Found by running the
 * documented command on a checkout whose `.env` came only from the example.
 *
 * WHAT IT CHECKS, and it is the inverted form of the obvious rule. The obvious
 * rule is "every MANDATORY variable must be documented", which needs a
 * classifier for mandatory, and every cheap classifier here is blind. The two
 * throws that motivated this file say "X environment variable is required but
 * was not provided", so a check keyed on that sentence looks complete; measured
 * against the repository, `DATABASE_URL` throws with a completely different
 * sentence ("must be set. Did you forget to provision a database?"), so the
 * sentence-shaped classifier would have reported clean while seeing two of the
 * three mandatory variables.
 *
 * So the rule is: EVERY variable read by the code that runs or builds the
 * product must have a line in `.env.example`, mandatory or not. An optional one
 * gets a commented line, which is how that file already documents `DATA_DIR`,
 * and a commented line is also the escape hatch: a variable the host or the
 * toolchain provides is documented as one rather than suppressed.
 *
 * FOUR SPELLINGS ARE READ, and the third is the one that matters.
 *
 *   1. `process.env.NAME` and `process.env["NAME"]`
 *   2. `import.meta.env.VITE_NAME`
 *   3. `env.NAME`, where `env` is an identifier holding `process.env`
 *   4. `const { NAME } = process.env`
 *
 * The alias is not hypothetical or defensive. `index.ts` hands `process.env` to
 * the Dropbox boot as `env`, and five DROPBOX_ variables are read off it in
 * `dropbox-client.ts` and `dropbox-sync-boot.ts`. A first version of this file
 * saw only the direct spelling, and it was measured reporting CLEAN on a tree
 * with every DROPBOX_ line deleted from the example. Those are the highest
 * stakes variables in that file: the example's own prose says a blank
 * `DROPBOX_ROOT_FOLDER` boots normally and then fails every report.
 *
 * An alias is followed only under the name `env`, and only for names in
 * SCREAMING_SNAKE, so `env.mode` is not a candidate. Measured over the tracked
 * tree, that spelling produces environment-variable names and nothing else. An
 * alias under any OTHER name stays invisible.
 *
 * WHAT IT STILL CANNOT SEE, and reports rather than hides: an access whose key
 * is not a literal, `process.env[key]` or a helper taking the name as an
 * argument. That house style exists in this repository, in the harnesses, so the
 * first in-scope use would be a silent hole. Those are counted and PRINTED on a
 * clean run, so the coverage of a green result is visible rather than assumed.
 * They do not fail the run: a legitimate first use should not block every open
 * pull request.
 *
 * WHAT IS IN SCOPE: each artifact's and library's `src` tree, each package's
 * root `*.config.ts`, and the API's bundler entry. `lib/db/drizzle.config.ts`
 * is in that set on purpose: Render runs it as the pre-deploy migration, so a
 * variable it needs is a variable production needs.
 *
 * OUT: anything whose basename starts with `vitest.` (which covers
 * `vitest.live.config.ts`), `*.test.*`, `*.spec.*`, the frontend's `src/test`
 * harness, and generated output including the sandbox's dot-prefixed directory.
 * Those read knobs like `PGLITE_PATH` and `PLAYWRIGHT_PACKAGE_ROOT` that belong
 * to gates a developer runs by hand, are documented in CLAUDE.md where the gates
 * are described, and would be misleading in a file whose first line says to copy
 * it to `.env`.
 *
 * ALSO OUT: `artifacts/mockup-sandbox`, which CLAUDE.md calls no part of the
 * product. Keeping it in was tried and rejected: a scratch knob added there
 * would make this required check demand a line in the product's example file,
 * and a required check that fails on a non-defect is a check somebody deletes.
 * The cost is real and stated rather than hidden: the root `build` script builds
 * the sandbox, so a variable only IT needs can still stop a newcomer's build.
 * The two it reads today are the two site-readiness reads anyway.
 *
 * There is NO exclusion for `scripts/` directories, deliberately: the inclusion
 * rules are an allowlist that no such path can match, so an exclusion would be a
 * rule nothing could ever execute. One consequence is worth naming:
 * `artifacts/api-server/src/scripts/` IS scanned, which is right, because those
 * ship inside the API and are run against production.
 *
 * IT FAILS OPEN LOUDLY, five ways, copying `check-docs-hygiene.ts`. A run that
 * could not list the tree, scanned nothing, found no reads, could not READ a
 * file it had listed, could not read the example file, or lost one of the floor
 * variables exits 2 with "NOTHING was checked", because a gate that can report a
 * clean sweep of nothing is the failure mode this project has already recorded
 * twice. The unreadable case is separate on purpose: a version of this file
 * treated it as a skip and claimed the floor would catch it, which was false.
 *
 * THE FLOOR IS ONE NAME PER RULE, not four names that happen to be famous. A
 * version with a four-name floor was measured surviving the deletion of the
 * whole `lib` source inclusion rule (210 files instead of 220, exit 0) and of the
 * whole `import.meta.env` branch (13 variables instead of 15, exit 0), because
 * `DATABASE_URL` is also read from the API. Each entry below names the rule it
 * pins.
 *
 * BLOCK COMMENTS ARE TRACKED, not pattern-matched per line. An earlier version
 * skipped lines whose trimmed start was `//`, `*` or `/*`, which left the inner
 * lines of a commented-out block being scanned as live code: measured, a
 * commented-out `const legacy = process.env.OLD_FLAG` made this gate demand a
 * line in the example for a variable nothing reads. That version also claimed
 * this program "can only ever miss a read, never invent one", which was false in
 * exactly that case. A `/*` inside a string literal would still confuse the
 * tracking; the floor is what bounds that.
 *
 * A WRITE IS NOT A READ. `process.env.TZ = "UTC"` sets a value this process
 * chose, and nobody has to be told to provide it.
 *
 * IT IS ONE-DIRECTIONAL. Every variable read has to be named; a variable NAMED
 * but never read is not a failure, and it would be a bad one to add: several are
 * read only by the gates this deliberately does not scan, or by `render.yaml`
 * and the deploy workflow, which it does not read either. So a green run means
 * "nothing the product reads is undocumented", never "nothing here is stale".
 *
 * IT NEVER PRINTS FILE CONTENT. This program reads a file that sits next to the
 * real `.env`, and its output lands in a log kept for ever. It prints variable
 * NAMES and paths already tracked in this repository, never a value.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listTracked } from "./check-docs-hygiene.js";
import { isMainModule } from "./is-main-module.js";

/** The example file, root-relative. */
export const EXAMPLE_FILE = ".env.example";

/**
 * One variable per inclusion rule and per extractor branch, so that losing a
 * rule loses a floor entry rather than going quiet.
 *
 * NOT a list to keep in step with the codebase. Adding a variable to the product
 * does not belong here; that is what the example file is for. What belongs here
 * is a name whose disappearance means a RULE has stopped working.
 */
export const KNOWN_FLOOR = [
  /** artifacts/{*}/src: read in artifacts/api-server/src/lib/gemini.ts. */
  "GEMINI_API_KEY",
  /** lib/{*}/src: read only in lib/db/src/index.ts. */
  "DATABASE_POOL_MAX",
  /** the package-root config rule: read only in a vite.config.ts. */
  "BASE_PATH",
  /** the import.meta.env branch: read only in the frontend's own source. */
  "VITE_SENTRY_DSN",
  /** the `env` alias branch: read nowhere else. */
  "DROPBOX_ROOT_FOLDER",
] as const;

/**
 * Whether a tracked path is code that runs or builds the product.
 *
 * Exported because the boundary is the part of this program most likely to be
 * wrong, and a boundary asserted only through a full run is a boundary nobody
 * can see.
 */
export function isInScope(file: string): boolean {
  const base = path.posix.basename(file);
  // Test and harness code, in every spelling this repository or vitest uses.
  if (base.startsWith("vitest.")) return false;
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return false;
  if (/(^|\/)src\/test\//.test(file)) return false;
  // Generated output, including the sandbox's dot-prefixed directory.
  if (/(^|\/)\.?generated\//.test(file)) return false;
  // Not the product. See the header for what this costs.
  if (file.startsWith("artifacts/mockup-sandbox/")) return false;

  const CODE = /\.[cm]?[jt]sx?$/;
  if (/^(artifacts|lib)\/[^/]+\/src\//.test(file) && CODE.test(base))
    return true;
  // A package's own root config: a vite.config.ts, and lib/db/drizzle.config.ts,
  // which Render runs as the pre-deploy migration on every deploy.
  if (/^(artifacts|lib)\/[^/]+\/[^/]+\.config\.[cm]?ts$/.test(file))
    return true;
  // The API's bundler entry. Nothing in it reads the environment today, so
  // nothing in the floor pins this rule; it is here so that the day something
  // does, the gate sees it.
  if (/^artifacts\/[^/]+\/build\.mjs$/.test(file)) return true;
  return false;
}

/**
 * A member read off `process.env`, `import.meta.env`, or an identifier `env`.
 *
 * `(?<![.\w$])env` for the alias, so a member called `env` on something else
 * (`config.env.FOO`) is not mistaken for it. The alternation puts the long forms
 * first, so `process.env.X` is consumed whole and never re-matched as `env.X`.
 */
const READ = new RegExp(
  String.raw`(?<![.\w$])(process\.env|import\.meta\.env|env)` +
    String.raw`(?:\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]` +
    String.raw`|\.([A-Za-z_][A-Za-z0-9_]*))`,
  "g",
);

/** `const { A, B } = process.env`, which the member regex cannot see. */
const DESTRUCTURED = new RegExp(
  String.raw`\{([^{}]*)\}\s*=\s*(?<![.\w$])(?:process\.env|env)\b`,
  "g",
);

/**
 * An access this program cannot resolve to a name: a computed key, or the name
 * arriving as a variable. Counted and printed rather than guessed at.
 */
const UNANALYSABLE = new RegExp(
  String.raw`(?<![.\w$])(?:process\.env|import\.meta\.env|env)\[\s*(?!["'])`,
  "g",
);

/** SCREAMING_SNAKE, which is the only shape the bare alias is trusted for. */
const SHOUTED = /^[A-Z][A-Z0-9_]*$/;

/** Source with comments blanked, so prose cannot look like code. */
export function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of source.split("\n")) {
    let rest = raw;
    let code = "";
    for (;;) {
      if (inBlock) {
        const close = rest.indexOf("*/");
        if (close === -1) {
          rest = "";
          break;
        }
        inBlock = false;
        rest = rest.slice(close + 2);
        continue;
      }
      const open = rest.indexOf("/*");
      if (open === -1) {
        code += rest;
        rest = "";
        break;
      }
      code += rest.slice(0, open);
      inBlock = true;
      rest = rest.slice(open + 2);
    }
    const lineComment = code.indexOf("//");
    out.push(lineComment === -1 ? code : code.slice(0, lineComment));
  }
  return out.join("\n");
}

export interface FileReads {
  /** Names this file reads from the environment. */
  names: string[];
  /** Accesses whose key this program could not resolve. */
  unanalysable: number;
}

/** Names read from the environment by one source file. */
export function extractEnvReads(source: string): FileReads {
  const code = stripComments(source);
  const found = new Set<string>();

  for (const line of code.split("\n")) {
    for (const match of line.matchAll(READ)) {
      const [whole, object, bracketed, dotted] = match;
      const name = bracketed ?? dotted;
      if (!name) continue;
      // A WRITE is not a read.
      if (/^\s*=[^=]/.test(line.slice((match.index ?? 0) + whole.length)))
        continue;
      // Vite exposes only `VITE_`-prefixed values to client code, so anything
      // else on `import.meta.env` is a framework built-in rather than something
      // a developer sets.
      if (object === "import.meta.env" && !name.startsWith("VITE_")) continue;
      // The bare alias is trusted only for names shaped like an environment
      // variable, which is what keeps `env.mode` out.
      if (object === "env" && !SHOUTED.test(name)) continue;
      found.add(name);
    }
  }

  for (const match of code.matchAll(DESTRUCTURED)) {
    for (const part of (match[1] ?? "").split(",")) {
      // `A`, `A: b`, `A = "x"` all bind the environment name on the left.
      const name = part.trim().split(/[:=]/)[0]?.trim() ?? "";
      if (SHOUTED.test(name)) found.add(name);
    }
  }

  return {
    names: [...found],
    unanalysable: [...code.matchAll(UNANALYSABLE)].length,
  };
}

/**
 * Names `.env.example` documents, commented or not.
 *
 * A commented line counts on purpose: that is how the file already documents an
 * optional variable, and the point of this check is that the reader is TOLD the
 * variable exists, not that they are told to set it. `export NAME=` counts too,
 * because that file is sourced by shell wrappers and somebody will write it.
 */
export function parseDeclared(example: string): string[] {
  const declared = new Set<string>();
  for (const line of example.split("\n")) {
    const match = /^\s*#?\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(
      line,
    );
    if (match?.[1]) declared.add(match[1]);
  }
  return [...declared];
}

export interface Result {
  /** In-scope files git listed. */
  listed: number;
  /** In-scope files actually opened and read. Short of `listed` is a failure. */
  scanned: number;
  /** Paths listed and not readable. Counted so a partial scan is not silent. */
  unreadable: string[];
  /** Whether the example file itself could be read. */
  exampleRead: boolean;
  /** Accesses whose key could not be resolved, across the tree. */
  unanalysable: number;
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
  const unreadable: string[] = [];
  let scanned = 0;
  let unanalysable = 0;

  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(path.join(root, file), "utf8");
    } catch {
      // NOT a skip. A listed file this program cannot open means the scan is
      // partial, and a partial scan that prints "clean" is the failure this gate
      // exists to prevent.
      unreadable.push(file);
      continue;
    }
    scanned += 1;
    const reads = extractEnvReads(source);
    unanalysable += reads.unanalysable;
    for (const name of reads.names) read.add(name);
  }

  let declared: string[] = [];
  let exampleRead = true;
  try {
    declared = parseDeclared(
      readFileSync(path.join(root, EXAMPLE_FILE), "utf8"),
    );
  } catch {
    exampleRead = false;
  }

  const declaredSet = new Set(declared);
  return {
    listed: files.length,
    scanned,
    unreadable,
    exampleRead,
    unanalysable,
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

  const notAPass = (detail: string): never => {
    console.error(`check-env-example: ${detail}\n  This is not a pass.`);
    process.exit(2);
  };

  if (result.scanned === 0 || result.read.length === 0) {
    notAPass(
      `listed ${result.listed} in-scope file(s), scanned ${result.scanned}, and ` +
        `found ${result.read.length} environment read(s).\n` +
        "  NOTHING was checked. Either the scope filter or the tracked-file\n" +
        "  listing has stopped working.",
    );
  }

  if (result.unreadable.length > 0) {
    notAPass(
      `${result.unreadable.length} of ${result.listed} in-scope file(s) could not be read:\n` +
        result.unreadable.map((f) => `    ${f}`).join("\n") +
        "\n  Those were NOT checked, so this run cannot say the example file is\n" +
        "  complete.",
    );
  }

  if (!result.exampleRead) {
    // Distinguished from a violation on purpose. Listing every variable in the
    // repository and advising "add a line for each" points at the code when the
    // fix is a deleted file.
    notAPass(
      `${EXAMPLE_FILE} could not be read. NOTHING was compared against it.`,
    );
  }

  if (result.lostFloor.length > 0) {
    notAPass(
      `the scan did not find ${result.lostFloor.join(", ")}, which this ` +
        "repository is known to read.\n" +
        "  Each of those pins one scope rule or one spelling of an environment\n" +
        "  read, so a missing one means the scan is broken rather than the file\n" +
        "  being complete. NOTHING can be concluded from this run.",
    );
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
    `check-env-example: clean (${result.scanned} of ${result.listed} files read, ` +
      `${result.read.length} variables read, all named in ${EXAMPLE_FILE}).`,
  );
  if (result.unanalysable > 0) {
    // Printed on a CLEAN run, so the coverage of a green result is visible. An
    // access with a computed key cannot be resolved to a name here, and saying
    // nothing would let a green run imply coverage it does not have.
    console.log(
      `  ${result.unanalysable} environment access(es) have a key this check ` +
        "cannot resolve, so they were not compared.",
    );
  }
}

if (isMainModule(import.meta.url)) main();
