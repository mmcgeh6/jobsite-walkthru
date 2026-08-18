import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  resolveCommit,
  UNKNOWN_COMMIT,
  buildInfo,
  sentryRelease,
} from "./build-info";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("resolveCommit", () => {
  it("accepts a full SHA and returns it unchanged", () => {
    const sha = "17b3b10e5f2a4c8b9d0e1f2a3b4c5d6e7f8a9b0c";
    expect(resolveCommit(sha)).toBe(sha);
  });

  it("accepts a short SHA", () => {
    expect(resolveCommit("17b3b10")).toBe("17b3b10");
  });

  it("lowercases, so the same commit never reports two ways", () => {
    expect(resolveCommit("17B3B10E")).toBe("17b3b10e");
  });

  it("trims, because an environment variable with a stray newline is still a commit", () => {
    expect(resolveCommit(" 17b3b10 \n")).toBe("17b3b10");
  });

  it("reports unknown when the host supplied nothing", () => {
    expect(resolveCommit(undefined)).toBe(UNKNOWN_COMMIT);
  });

  // The endpoint answers without a session. Anything that is not a commit must
  // not come back out of it, or an unauthenticated route becomes a mirror for
  // host configuration.
  it.each([
    ["empty", ""],
    ["too short to be a SHA", "17b3b1"],
    ["longer than a SHA", "1".repeat(41)],
    ["not hex", "zzzzzzz"],
    ["a path", "/etc/passwd"],
    ["a sentence", "not a commit at all"],
    ["a shell fragment", "$(whoami)"],
    ["html", "<script>alert(1)</script>"],
  ])("refuses to echo %s", (_label, raw) => {
    expect(resolveCommit(raw)).toBe(UNKNOWN_COMMIT);
  });
});

describe("the build stamp", () => {
  // Pins the three deliberate omissions from the response: no version field, no
  // release tag, nothing about the environment. Without this the next person to
  // add `env` or a dependency list breaks nothing.
  it("carries exactly two keys", () => {
    expect(Object.keys(buildInfo()).sort()).toEqual(["commit", "started_at"]);
  });

  it("reports a timestamp that parses", () => {
    expect(Number.isNaN(Date.parse(buildInfo().started_at))).toBe(false);
  });

  it("is stable across calls, because it describes a process and not a request", () => {
    expect(buildInfo()).toEqual(buildInfo());
  });

  // The acceptance criterion, made mechanical: the endpoint and the error
  // tracker must name the same commit. This asserts the release string is built
  // FROM the reported commit rather than from a second read of the environment.
  // Rebuilding both sides from process.env here would prove nothing, because it
  // would re-derive the very thing that is supposed to be shared.
  it("names the same commit the error tracker is given", () => {
    expect(sentryRelease()).toBe(`tme-api@${buildInfo().commit}`);
  });
});

// The assertion above proves the two AGREE. It cannot prove observability.ts
// actually uses this module, because `initSentry` hands the string to the SDK
// and returns a boolean, so there is nothing to read back. Re-inlining the old
// `process.env["RENDER_GIT_COMMIT"] ?? "dev"` there would leave every test in
// this file green while the endpoint and the error tracker drifted apart again.
//
// A source scan is what closes that, and it is scoped to the ONE file that
// previously read the variable rather than to a whole directory.
describe("observability.ts does not read the commit for itself", () => {
  const source = fs.readFileSync(path.join(HERE, "observability.ts"), "utf8");
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("imports the shared release helper", () => {
    expect(code).toMatch(
      /import\s*\{[^}]*sentryRelease[^}]*\}\s*from\s*"\.\/build-info"/,
    );
  });

  it("never reads the host commit variable directly", () => {
    expect(code).not.toContain("RENDER_GIT_COMMIT");
  });

  it("never rebuilds the release string by hand", () => {
    expect(code).not.toMatch(/`tme-api@\$\{/);
  });
});
