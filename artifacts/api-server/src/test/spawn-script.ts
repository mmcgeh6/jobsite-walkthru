/**
 * Runs one of this package's scripts as a real subprocess.
 *
 * Shared by the entry-point tests, which are the only tests here that need a
 * process rather than an import. Everything they assert is about what happens
 * at module load, and an import inside vitest cannot observe that: the module
 * is already loaded by the time any assertion runs, and the thing under test is
 * whether loading it does anything at all.
 *
 * Two properties are load-bearing, both learned from getting them wrong:
 *
 *   the interpreter is NAMED, not resolved through PATH, so a test that spawns
 *   the real password-reset script cannot pick up whatever else on this machine
 *   is called tsx.
 *
 *   a failure to exit normally reports `status: null`, NEVER 0. Mapping it to 0
 *   rebuilds the exact lie these tests exist to catch: a SIGKILL from the
 *   timeout, or a missing interpreter, would arrive as "ran fine, printed
 *   nothing", which is indistinguishable from a guard that skipped its work.
 *
 * `timeout` is on execFileSync rather than left to vitest, because vitest
 * cannot interrupt synchronous code: without it a stalled child is bounded by
 * nothing and hangs the run until CI kills the job.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export const TSX = path.join(packageRoot, "node_modules/.bin/tsx");

/** A URL that parses. Nothing on these paths should reach a real database. */
export const UNUSED_DATABASE_URL =
  "postgresql://test:test@127.0.0.1:5432/test_unused";

export interface SpawnResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** Both streams, for assertions that must not care which one carried it. */
  output: string;
}

export function spawnScript(
  script: string,
  options: { env?: NodeJS.ProcessEnv; interpreter?: string } = {},
): SpawnResult {
  const interpreter = options.interpreter ?? TSX;
  const env = {
    ...process.env,
    DATABASE_URL: UNUSED_DATABASE_URL,
    ...options.env,
  };

  try {
    const stdout = execFileSync(interpreter, [script], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
      killSignal: "SIGKILL",
    });
    return { status: 0, signal: null, stdout, stderr: "", output: stdout };
  } catch (err) {
    const e = err as {
      status?: number | null;
      signal?: string | null;
      stdout?: string;
      stderr?: string;
    };
    const stdout = e.stdout ?? "";
    const stderr = e.stderr ?? "";
    return {
      status: e.status ?? null,
      signal: e.signal ?? null,
      stdout,
      stderr,
      output: `${stdout}${stderr}`,
    };
  }
}

/** Printed by the importer below, so "nothing happened" has a positive control. */
export const STILL_HERE = "IMPORTED-AND-STILL-HERE";

/**
 * Writes a throwaway module into `dir` that imports `target` and then proves it
 * is still running, and returns its path.
 *
 * `.mts`, so tsx treats a file outside the workspace as ESM. A bare `.ts` in a
 * directory with no package.json compiles as CommonJS and the top-level await
 * fails to transform, which fails the test for a reason that has nothing to do
 * with the guard.
 */
export function writeImporter(dir: string, target: string): string {
  const importer = path.join(dir, "importer.mts");
  writeFileSync(
    importer,
    `await import(${JSON.stringify(pathToFileURL(target).href)});\n` +
      `console.log(${JSON.stringify(STILL_HERE)});\n`,
  );
  return importer;
}

/** Runs `body` with a throwaway directory, and removes it either way. */
export function withTempDir<T>(prefix: string, body: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
