/**
 * Decides whether a module is the one node was asked to run.
 *
 * Every gate in this directory is both a library, so its test file can import
 * the checks, and a command, so CI can run it. That means each one needs a
 * condition around `main()`, and the obvious spelling of that condition is
 * wrong in a way that turns a required check into a no-op:
 *
 *     fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
 *
 * Node RESOLVES SYMLINKS when it derives `import.meta.url` for the entry
 * module, and leaves `process.argv[1]` exactly as it was typed. So the two
 * sides disagree the moment any component of the path is a symlink, the
 * condition is false, `main()` never runs, and the process prints nothing and
 * EXITS 0.
 *
 * Measured on the docs hygiene gate: invoked through a symlink to the
 * repository it produced no output and exit 0; on the real path it printed its
 * normal result. Nothing downstream can catch that. Each gate exits 2 for
 * "nothing was checked", but that guard lives inside the function that is never
 * called, so there is no result to report and no failure to see.
 *
 * It is ordinary rather than exotic: `/tmp` is a symlink on macOS, a checkout
 * under a symlinked work directory is normal anywhere, and Windows junctions
 * and some WSL layouts hit it too.
 *
 * This lives in its own module rather than being written three times because
 * the bug is invisible on inspection: the broken version reads as correct, both
 * of the copies that had it carried a comment explaining a DIFFERENT hazard
 * that the same line was already immune to, and one of those comments described
 * this exact failure ("silently skips main() and exits 0") without noticing it
 * was describing itself. `is-main-module.test.ts` also scans this directory, so
 * a fourth gate written from memory fails the suite rather than shipping a
 * check that checks nothing.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * True when `moduleUrl` is the entry point of this process.
 *
 * Pass `import.meta.url`. `argv` is a seam for the tests; nothing in production
 * passes it.
 *
 * FALLS BACK TO THE UNRESOLVED COMPARISON rather than to `false` when a path
 * cannot be resolved. `realpathSync` throws if the file is gone, and returning
 * false there would reintroduce the whole defect for a different reason: a gate
 * that decides not to run is a gate that exits 0 having checked nothing. The
 * unresolved comparison is what every gate here did before, so the fallback is
 * a return to the previous behaviour, never to silence-by-default.
 */
export function isMainModule(
  moduleUrl: string,
  argv: readonly string[] = process.argv,
): boolean {
  const entry = argv[1];
  if (!entry) return false;

  let self: string;
  try {
    self = fileURLToPath(moduleUrl);
  } catch {
    // Not a file: URL at all. Nothing sensible to compare, and guessing would
    // be guessing about whether to run a required check.
    return false;
  }

  const resolved = path.resolve(entry);
  try {
    return realpathSync(self) === realpathSync(resolved);
  } catch {
    return self === resolved;
  }
}
