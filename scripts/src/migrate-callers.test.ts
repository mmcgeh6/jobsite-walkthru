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
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** The opt-out, spelled as `lib/db/src/migrate-url.ts` spells it. */
const OPT_OUT = "MIGRATE_TIMEOUT_PREFLIGHT";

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
   * Stripping whole comment LINES fixed that and left one asymmetry, also
   * measured: a trailing `// MIGRATE_...: "off",` after real code still
   * satisfied it, so the PGlite side failed OPEN.
   *
   * Deciding per line on "the first marker wins" then moved the hole rather
   * than closing it, and a review measured that too: a line reading
   * `DATABASE_URL: "postgres://host/db", MIGRATE_..._PREFLIGHT: "off"` contains
   * `//` inside the URL, before the name, so a REAL setting read as commented
   * out and the real-database direction failed open. The docblock here used to
   * claim that could not happen. It is the ordinary one-line spelling of the
   * env object, so it is exactly what would happen.
   *
   * So the comment marker is found by SCANNING, skipping anything inside a
   * quoted string, and `#` counts only outside quotes as well. Over-strict is
   * safe in the one direction and unsafe in the other, so where this is unsure
   * it keeps the line, which makes a real setting visible rather than hidden.
   */
  function commentStart(line: string): number {
    let quote: string | null = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "#") return i;
      if (ch === "/" && line[i + 1] === "/") return i;
    }
    return -1;
  }

  function settingLines(file: string): string[] {
    const withoutBlocks = readFileSync(
      path.join(REPO_ROOT, file),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    return withoutBlocks.split("\n").filter((line) => {
      const at = line.indexOf(OPT_OUT);
      if (at === -1) return false;
      const marker = commentStart(line);
      return marker === -1 || marker > at;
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

  /**
   * THE TWO DIRECTIONS DO NOT SHARE AN INSTRUMENT, and trying to make them was
   * how this check failed open three separate times.
   *
   * Comment awareness exists so a PGlite caller's EXPLANATION of the opt-out
   * does not count as setting it. A real-database caller has no such need: it
   * may not set the opt-out in any form, so there is nothing for comment
   * stripping to buy here and it only ever created holes. Each fix moved the
   * hole rather than closing it, all three measured:
   *
   *   raw text            -> a comment mentioning the name satisfied it
   *   whole comment LINES -> a trailing comment after real code satisfied it
   *   first marker wins   -> `postgres://` in a URL read as a comment marker,
   *                          so a REAL setting looked commented out
   *   skip quoted strings -> closed that only for a QUOTED url. The ordinary
   *                          shell spelling is unquoted:
   *                            DATABASE_URL=postgres://h/db OPT=off pnpm ...
   *                          and an unquoted `#` in a password does the same.
   *
   * So this side reads the file RAW and looks for an assignment of the opt-out
   * to anything. A line of prose that happens to spell out an assignment trips
   * it, which is a false alarm rather than a false pass, and the remedy is to
   * reword the prose. That direction is the safe one to be wrong in.
   */
  const ASSIGNS_OPT_OUT = new RegExp(
    `${OPT_OUT}\\s*[:=]\\s*["'\`]?[A-Za-z0-9_-]`,
  );

  it.each(REAL_POSTGRES_CALLERS)(
    "%s runs against a real database, so it must NOT switch the refusal off",
    (file) => {
      const raw = readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(raw).not.toMatch(ASSIGNS_OPT_OUT);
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

/**
 * WHAT THAT COMMAND ACTUALLY RUNS, which nothing else checks.
 *
 * Every caller above invokes `pnpm --filter @workspace/db run migrate`, and the
 * whole bound lives in what that script points at. A review found the feature
 * was one silent line-revert away: putting `drizzle-kit migrate` back in this
 * script leaves the entire suite green, turns the runner into dead code, and
 * migrates production unbounded again. It is also exactly the line somebody
 * tidying "why does lib/db depend on tsx" would reach for.
 */
describe("the migrate script", () => {
  const manifest: {
    scripts: Record<string, string>;
    exports: Record<string, string>;
    devDependencies: Record<string, string>;
  } = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "lib/db/package.json"), "utf8"),
  );

  it("runs the wrapper, not drizzle-kit directly", () => {
    expect(manifest.scripts.migrate).toBe("tsx ./src/migrate.ts");
  });

  it("has the runner it names", () => {
    expect(existsSync(path.join(REPO_ROOT, "lib/db/src/migrate.ts"))).toBe(
      true,
    );
  });

  /**
   * The runner is TypeScript, so the thing that executes it has to be present
   * when the deploy runs it. It is a devDependency, like drizzle-kit before it,
   * which the running deploy already proves are installed at that point.
   */
  it("declares what runs the runner", () => {
    expect(manifest.devDependencies.tsx).toBeDefined();
  });

  /**
   * The pure half is imported through this entry by the api-server tests.
   * Remove it and those tests stop compiling rather than stop asserting, but
   * naming it here says it is an interface rather than an accident.
   */
  it("exports the pure half so it can be tested", () => {
    expect(manifest.exports["./migrate-url"]).toBe("./src/migrate-url.ts");
  });

  /**
   * `generate` and `push` share `drizzle.config.ts` and are deliberately NOT
   * routed through the wrapper: the bound belongs on the deploy path only.
   */
  it("leaves generate and push on drizzle-kit", () => {
    expect(manifest.scripts.generate).toContain("drizzle-kit generate");
    expect(manifest.scripts.push).toContain("drizzle-kit push");
  });
});

/**
 * THE LAST HOP, which no other test in this repository covers.
 *
 * The runner builds a URL carrying the connection's bounds and hands it to the
 * child as `DATABASE_URL`. From there it is `drizzle.config.ts` that decides
 * what reaches the pool, and that file is shared with `generate` and `push`, so
 * it is edited for reasons that have nothing to do with the deploy.
 *
 * Two edits would take the bounds off the migration connection and break
 * nothing else: rebuilding the URL here, and moving to the discrete host, port
 * and database fields, which drizzle-kit reads through a different branch that
 * never sees a query string. Both leave every test in this repository green,
 * both leave the preflight passing, because the preflight connects on the URL
 * it built, and the migration then runs unbounded against production.
 */
describe("the config the migration child connects through", () => {
  const config = readFileSync(
    path.join(REPO_ROOT, "lib/db/drizzle.config.ts"),
    "utf8",
  );
  const code = config.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("passes DATABASE_URL through without rewriting it", () => {
    expect(code).toMatch(/url:\s*process\.env\.DATABASE_URL\s*,/);
  });

  it("does not rebuild the URL on the way through", () => {
    expect(code).not.toContain("new URL(");
    expect(code).not.toContain("searchParams");
  });

  /**
   * The discrete-host branch builds the pool from separate fields, so a query
   * string never reaches it and the startup packet carries neither bound.
   */
  it("does not use the discrete host fields instead of the URL", () => {
    for (const field of ["host:", "port:", "database:", "password:"]) {
      expect(code).not.toContain(field);
    }
  });
});
