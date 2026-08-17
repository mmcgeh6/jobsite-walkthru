/**
 * The entry-point guard on the seeding script, in both directions.
 *
 * This script had NO guard until 2026-08-17: it called `main()` at the top
 * level, so importing it to test one of its helpers would have seeded the
 * database and written plaintext passwords to disk. Adding the guard fixed
 * that and created a second way to be wrong, which is why both directions are
 * spawned here rather than asserted from a source scan.
 *
 * A scan cannot tell a guard from its negation. `if (!isMainModule(...))`
 * contains every string a scan looks for and inverts the meaning: run it and
 * nothing happens, import it and everything does. Measured, before these tests
 * existed, that mutant left all 1086 tests in this package green.
 *
 * The cost of the run-direction being wrong is specific and expensive. This is
 * the post-deploy seed step, run by hand in a production shell against output
 * nobody has a baseline for, so silence plus exit 0 reads as "already seeded".
 *
 * Neither test needs a database. The connection is pointed at a port with
 * nothing on it, so a script that reaches its work fails at connect, loudly,
 * and that failure IS the evidence that it ran.
 */
import { describe, it, expect } from "vitest";
import { symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  spawnScript,
  STILL_HERE,
  withTempDir,
  writeImporter,
} from "../test/spawn-script";

const script = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "seed-users.ts",
);

// Nothing listens here. Chosen over the shared unused URL so the failure is
// certain rather than dependent on whether a local Postgres happens to be up.
const DEAD_DATABASE = "postgresql://test:test@127.0.0.1:1/seed_users_unused";

describe("the seeding script's entry-point guard", () => {
  it("runs main() when the script is invoked directly", () => {
    const result = spawnScript(script, {
      env: { DATABASE_URL: DEAD_DATABASE },
    });

    // Reaching the connection is what proves main() ran. A guard that never
    // fires produces no output and exit 0, which is the failure.
    expect(result.signal).toBeNull();
    expect(result.output).toContain("Seed failed:");
    expect(result.status).toBe(1);
  });

  it("still runs main() when the path to it goes through a symlink", () => {
    // The defect this whole change is about, on the script that reaches a
    // database. Through a symlink the unresolved comparison is false, so
    // nothing runs and the process exits 0 having seeded nothing.
    withTempDir("seed-users-link-", (dir) => {
      const link = path.join(dir, "scripts");
      symlinkSync(path.dirname(script), link, "dir");
      const result = spawnScript(path.join(link, "seed-users.ts"), {
        env: { DATABASE_URL: DEAD_DATABASE },
      });

      expect(result.output).toContain("Seed failed:");
      expect(result.status).toBe(1);
    });
  });

  it("does nothing at all when the module is merely imported", () => {
    withTempDir("seed-users-import-", (dir) => {
      const result = spawnScript(writeImporter(dir, script), {
        env: { DATABASE_URL: DEAD_DATABASE },
      });

      expect(result.stdout).toContain(STILL_HERE);
      // Every path main() can take says one of these. An inverted guard fails
      // here rather than seeding whatever imported the module.
      expect(result.output).not.toContain("Seed failed:");
      expect(result.output).not.toContain("Seed complete");
      expect(result.output).not.toContain("created ");
      expect(result.status).toBe(0);
    });
  });
});
