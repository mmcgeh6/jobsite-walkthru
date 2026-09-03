import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * The credential fence only holds while every session that gets minted carries
 * its fingerprint. There is exactly one place that mints one, and the fence is
 * invisible from anywhere else: a second insert site added later would compile,
 * pass every test in this repository, and silently issue sessions that the
 * middleware accepts for ever because their fingerprint is NULL.
 *
 * So the count is pinned, and so is the payload. Adding a mint site is meant to
 * fail here and make somebody read this comment.
 */
const SRC = path.join(fileURLToPath(new URL(".", import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(full);
    if (!e.name.endsWith(".ts") || e.name.includes(".test.")) return [];
    return [full];
  });
}

describe("session mint sites", () => {
  const files = sourceFiles(SRC);

  it("reads a non-empty set of source files", () => {
    // A scan over nothing passes every assertion below it. Fail loud instead.
    expect(files.length).toBeGreaterThan(20);
  });

  it("has exactly one place that inserts a session", () => {
    const sites = files.flatMap((f) => {
      const body = fs.readFileSync(f, "utf8");
      return body.includes("insert(sessionsTable)")
        ? [path.relative(SRC, f)]
        : [];
    });

    expect(sites).toEqual(["routes/auth.ts"]);
  });

  it("that one place supplies the credential fingerprint", () => {
    const body = fs.readFileSync(path.join(SRC, "routes/auth.ts"), "utf8");
    const insert = body.slice(body.indexOf("insert(sessionsTable)"));
    const values = insert.slice(0, insert.indexOf("});") + 3);

    expect(values).toContain("credentialFingerprint:");
    // From the hash that was VERIFIED, never a fresh read: a re-read could pick
    // up a change that committed during the comparison.
    expect(values).toContain("hashToken(user.passwordHash)");
  });
});
