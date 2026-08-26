import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * What this file protects: that the background work `index.ts` is supposed to
 * start is actually started.
 *
 * Nothing under `pnpm test` imports `index.ts`, and nothing can: it calls
 * `app.listen` at module scope, so importing it opens a socket. Every boot
 * hook it wires is therefore covered on one side only. Their own test files
 * prove each function behaves; none of them can prove it is ever CALLED, and a
 * hook that is never called is indistinguishable from one that works, right up
 * until a PM's report never recovers.
 *
 * BE HONEST ABOUT WHAT THIS IS. It is a source scan, which is the weakest kind
 * of guard: it proves a name appears in a call position in a file, not that
 * the call runs, not that its arguments are right, and not that an early
 * `return` above it makes it unreachable. It is here because the alternative
 * is nothing at all, and because the failure it catches is a deletion or a
 * rename, which is the failure that actually happens. Anything stronger needs
 * `listen` lifted out of module scope, which is a change to make deliberately
 * rather than as a side effect of writing a test.
 *
 * It reads the file rather than importing it, so it is also blind to a hook
 * moved into a helper module. If that ever happens, follow it.
 */
const INDEX = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "index.ts",
);

/**
 * Every function `index.ts` must call, and what stops running without it.
 *
 * A new background mechanism belongs in this list on the day it is written.
 * The list is asserted to be non-empty for the reason every gate in this
 * repository is: a scan that checks nothing reports the same green as a scan
 * that passes.
 */
const REQUIRED = [
  ["startDropboxSync", "no report ever reaches the client's Dropbox"],
  ["startStripSweep", "alternate frames are never reclaimed from the disk"],
  [
    "startOrphanSweep",
    "no screenshot, PDF or staged photo is ever reclaimed, and nothing reports the disk filling up",
  ],
  ["startJobWatchdog", "an abandoned report job waits for the next deploy"],
  ["reconcileInterruptedJobs", "nothing recovers a job a restart interrupted"],
  ["sweepOrphanedVideos", "an orphaned upload is never freed from the disk"],
  ["kickJobRunner", "a requeued job sits queued with nothing to claim it"],
] as const;

describe("the background work index.ts starts", () => {
  const source = fs.readFileSync(INDEX, "utf8");

  it("reads a file with something in it", () => {
    // Fail open. A scan of an empty string finds no violations and reports the
    // same clean result as a scan of correct code, which is how a guard stops
    // guarding after a move or a rename.
    expect(REQUIRED.length).toBeGreaterThan(0);
    expect(source.length).toBeGreaterThan(500);
  });

  for (const [fn, cost] of REQUIRED) {
    it(`calls ${fn}, or ${cost}`, () => {
      // A call position, not a mention: the import line names every one of
      // these too, so a substring search passes on a file that imports them
      // all and calls none.
      expect(source).toMatch(new RegExp(`(^|[^.\\w])${fn}\\s*\\(`, "m"));
    });
  }
});
