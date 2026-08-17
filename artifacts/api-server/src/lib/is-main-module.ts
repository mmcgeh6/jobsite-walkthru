/**
 * Decides whether a module is the one node was asked to run.
 *
 * A script that is also a library needs a condition around `main()`, and the
 * obvious spelling of that condition is wrong:
 *
 *     fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
 *
 * Node RESOLVES SYMLINKS when it derives `import.meta.url` for the entry
 * module and leaves `process.argv[1]` exactly as typed, so the two sides
 * disagree the moment any component of the path is a symlink. The condition is
 * false, `main()` never runs, and the process prints nothing and EXITS 0.
 *
 * For `set-password.ts` that is not a missing check, it is an operator being
 * told a password was reset when nothing ran. It is also ordinary rather than
 * exotic: `/tmp` is a symlink on macOS, and a checkout under a symlinked work
 * directory is normal anywhere.
 *
 * A deliberate second copy. The reasoning at length, and the same guard for the
 * repository's CI gates, is in scripts/src/is-main-module.ts; this package
 * cannot import that one, because `@workspace/scripts` is a private tooling
 * package with no `exports` and no runtime dependencies of its own, and this
 * module is used by scripts that run in the deployed image.
 *
 * What stops the two drifting is not that they match: it is that each package's
 * own test scans its own source. `is-main-module.test.ts`, beside this file,
 * fails on any module here that hand-rolls the comparison, and on any script
 * that defines `main()` without using this guard at all. The second scan is the
 * one that matters more: a missing condition is invisible to a search for the
 * broken spelling of a condition.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * True when `moduleUrl` is the entry point of this process. Pass
 * `import.meta.url`. `argv` is a seam for the tests.
 *
 * Falls back to the unresolved comparison, never to `false`, when a path cannot
 * be resolved: deciding not to run is the failure this exists to prevent.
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
    return false;
  }

  const resolved = path.resolve(entry);
  try {
    return realpathSync(self) === realpathSync(resolved);
  } catch {
    return self === resolved;
  }
}
