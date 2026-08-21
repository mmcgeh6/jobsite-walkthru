/**
 * Decides whether a module is the one node was asked to run.
 *
 * The bare-node twin of `scripts/src/is-main-module.ts`. Two copies exist
 * because the commands in this directory run under plain `node` with no build
 * step, and plain `node` cannot import a `.ts` file. That is the ONLY reason:
 * an earlier comment claimed these commands run before any dependency install,
 * which is false for the deploy job, where `pnpm install` runs several steps
 * earlier. The barrier is the file extension, not the install.
 *
 * Both copies are kept honest by `scripts/src/is-main-module.test.ts`, which
 * scans this directory as well as `src`, so a third hand-rolled copy fails the
 * suite rather than shipping.
 *
 * The bug it exists to prevent, which is invisible on inspection:
 *
 *     fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
 *
 * Node RESOLVES SYMLINKS when it derives `import.meta.url` for the entry
 * module, and leaves the argument exactly as it was typed. The two sides
 * disagree the moment any path component is a symlink, the condition is false,
 * and the command PRINTS NOTHING AND EXITS 0. Measured on another gate in this
 * repository: invoked through a symlink it produced no output and exit 0, and
 * nothing downstream could tell that apart from a clean run.
 *
 * It is ordinary rather than exotic: a checkout under a symlinked work
 * directory is normal, `/tmp` is a symlink on macOS, and some WSL layouts hit
 * it too.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * True when `moduleUrl` is the entry point of this process.
 *
 * Pass `import.meta.url`. `argv` is a seam for the tests.
 *
 * FALLS BACK TO THE UNRESOLVED COMPARISON rather than to `false` when a path
 * cannot be resolved. `realpathSync` throws if the file is gone, and returning
 * false there would reintroduce the whole defect for a different reason: a
 * command that decides not to run is a command that exits 0 having done
 * nothing.
 */
export function isMainModule(moduleUrl, argv = process.argv) {
  const entry = argv[1];
  if (!entry) return false;

  let self;
  try {
    self = fileURLToPath(moduleUrl);
  } catch {
    // Not a file: URL at all. Nothing sensible to compare, and guessing would
    // be guessing about whether to run.
    return false;
  }

  const resolved = path.resolve(entry);
  try {
    return realpathSync(self) === realpathSync(resolved);
  } catch {
    return self === resolved;
  }
}
