/**
 * Who runs the migration command, and which of them may run it unbounded.
 *
 * WHY THIS IS A TEST RATHER THAN A COMMENT. `lib/db`'s `migrate` script puts a
 * `lock_timeout` on its connection and then REFUSES to continue when the server
 * does not report it back, because an unbounded wait on migration DDL stalls
 * every reader queued behind it. PGlite accepts the startup parameter and
 * reports it back as `0`, so every caller pointed at PGlite has to switch that
 * refusal off or it cannot migrate at all.
 *
 * Two reviews of the same change found two different halves of this list, which
 * is the argument for pinning it. The failure it prevents is silent in both
 * directions: a new PGlite caller without the opt-out breaks a local harness
 * nobody runs in CI, and a DEPLOYED caller that grows the opt-out ships the
 * unbounded wait this whole mechanism exists to remove.
 *
 * So the set is exact. Adding a caller fails this test, which is the point: the
 * new one has to be classified rather than inherit a default.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** The opt-out, spelled as `lib/db/src/migrate-url.ts` spells it. */
const OPT_OUT = "MIGRATE_LOCK_TIMEOUT_PREFLIGHT";

/**
 * Callers that talk to PGlite. These MUST pass the opt-out.
 */
const PGLITE_CALLERS = [
  "artifacts/api-server/scripts/projects-live-harness.mjs",
  "scripts/local-stack.mjs",
];

/**
 * Callers that talk to a real Postgres. These must NOT pass it, and the first
 * of them is the production deploy.
 */
const REAL_POSTGRES_CALLERS = ["render.yaml", "scripts/db-migrate.sh"];

/**
 * The command as it appears on a line, in the two spellings the repo uses: a
 * shell string, and an argv array. Both are matched loosely on purpose, since
 * what matters is that a file invokes the script at all.
 */
function invokesMigrate(contents: string): boolean {
  return (
    /@workspace\/db\s+run\s+migrate/.test(contents) ||
    /"@workspace\/db",\s*"run",\s*"migrate"/.test(contents)
  );
}

function tracked(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--full-name", "--", ":/"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
}

/**
 * `migrate.ts` names the command in its own docblock, and `migrate-callers`
 * is this file. Neither is a caller.
 */
const NOT_CALLERS = new Set([
  "lib/db/src/migrate.ts",
  "scripts/src/migrate-callers.test.ts",
]);

describe("every caller of the migration command", () => {
  const callers = tracked()
    .filter((file) => !NOT_CALLERS.has(file))
    .filter((file) => {
      let contents: string;
      try {
        contents = readFileSync(path.join(REPO_ROOT, file), "utf8");
      } catch {
        return false;
      }
      return invokesMigrate(contents);
    });

  it("is one of the callers this test classifies", () => {
    expect([...callers].sort()).toEqual(
      [...PGLITE_CALLERS, ...REAL_POSTGRES_CALLERS].sort(),
    );
  });

  /**
   * The lines of a file on which the opt-out is really SET, rather than talked
   * about.
   *
   * Both PGlite callers explain the opt-out in a comment beside it, so a scan
   * of the raw text is satisfied by the explanation and stays green with the
   * code deleted. Measured: the first version of this test did exactly that,
   * and a control that commented the line out left it passing.
   *
   * Stripping whole comment LINES fixes that and leaves one asymmetry, also
   * measured: a trailing `// MIGRATE_...: "off",` after real code still
   * satisfied it, so the PGlite side failed OPEN while the real-database side
   * failed closed. Hence per line, and per OCCURRENCE: a marker anywhere before
   * the name on its own line means this one is commented out. Nothing here has
   * a `//` before the name for an innocent reason, a URL included, because the
   * name is what is being looked for.
   */
  function settingLines(file: string): string[] {
    const withoutBlocks = readFileSync(
      path.join(REPO_ROOT, file),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    return withoutBlocks.split("\n").filter((line) => {
      const at = line.indexOf(OPT_OUT);
      if (at === -1) return false;
      for (const marker of ["//", "#"]) {
        const marked = line.indexOf(marker);
        if (marked !== -1 && marked < at) return false;
      }
      return true;
    });
  }

  it.each(PGLITE_CALLERS)(
    "%s runs against PGlite, so it switches the refusal off",
    (file) => {
      const set = settingLines(file);
      expect(set).toHaveLength(1);
      expect(set[0]).toMatch(new RegExp(`${OPT_OUT}\\s*(:\\s*"off"|=off)`));
    },
  );

  it.each(REAL_POSTGRES_CALLERS)(
    "%s runs against a real database, so it must NOT switch the refusal off",
    (file) => {
      expect(settingLines(file)).toEqual([]);
    },
  );

  /**
   * The production one, named on its own so that removing it from the list
   * above cannot pass quietly.
   */
  it("includes the production pre-deploy step", () => {
    expect(REAL_POSTGRES_CALLERS).toContain("render.yaml");
    const contents = readFileSync(path.join(REPO_ROOT, "render.yaml"), "utf8");
    expect(contents).toMatch(
      /preDeployCommand:\s*pnpm --filter @workspace\/db run migrate/,
    );
  });
});
