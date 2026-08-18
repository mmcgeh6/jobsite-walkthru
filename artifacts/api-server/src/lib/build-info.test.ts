import { describe, it, expect, vi, afterEach } from "vitest";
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

  it("lowercases, so the same commit never reports two ways", () => {
    const sha = "17B3B10E5F2A4C8B9D0E1F2A3B4C5D6E7F8A9B0C";
    expect(resolveCommit(sha)).toBe(sha.toLowerCase());
  });

  it("trims, because an environment variable with a stray newline is still a commit", () => {
    const sha = "17b3b10e5f2a4c8b9d0e1f2a3b4c5d6e7f8a9b0c";
    expect(resolveCommit(` ${sha} \n`)).toBe(sha);
  });

  it("reports unknown when the host supplied nothing", () => {
    expect(resolveCommit(undefined)).toBe(UNKNOWN_COMMIT);
  });

  // The endpoint answers without a session. Anything that is not a commit must
  // not come back out of it, or an unauthenticated route becomes a mirror for
  // host configuration.
  it.each([
    ["empty", ""],
    ["a short SHA, which the contract does not promise", "17b3b10"],
    ["one character short of a SHA", "a".repeat(39)],
    ["one character longer than a SHA", "a".repeat(41)],
    ["not hex", "z".repeat(40)],
    ["a path", "/etc/passwd"],
    ["a sentence", "not a commit at all"],
    ["a shell fragment", "$(whoami)"],
    ["html", "<script>alert(1)</script>"],
    ["a hex secret of the wrong length", "deadbeef"],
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

  // Two immediate calls can land in the same millisecond, so comparing them
  // proves nothing: a per-request `new Date()` would pass. Waiting first is
  // what separates "resolved once at import" from "resolved whenever asked",
  // which is the whole claim the field name makes. (review: codex)
  it("does not move while the process runs, even after time passes", async () => {
    const first = buildInfo().started_at;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(buildInfo().started_at).toBe(first);
  });

  it("reports a start time in the past, not a build-time placeholder in the future", () => {
    const started = Date.parse(buildInfo().started_at);
    expect(started).toBeLessThanOrEqual(Date.now());
    // Generous, but it fails on a literal baked in at build time.
    expect(Date.now() - started).toBeLessThan(60 * 60 * 1000);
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

  // Any spelling, not just the template-literal one. The first version scanned
  // for /`tme-api@\$\{/ only, so `"tme-api@" + COMMIT` and the bare literal
  // "tme-api@unknown" both slipped through while the test name promised they
  // could not. build-info.ts owns that prefix now, so this file should not
  // contain it at all. (review: maintainability specialist)
  it("never rebuilds the release string by hand, in any spelling", () => {
    expect(code).not.toContain("tme-api@");
  });
});

// The wiring, not the pure function.
//
// Everything above tests `resolveCommit` in isolation, which left the one line
// that actually matters uncovered: `resolveCommit(process.env["RENDER_GIT_COMMIT"])`.
// Replacing that with `resolveCommit(undefined)` kept every test in this file,
// health.test.ts and observability.test.ts green EVEN WITH the variable exported
// to a real SHA. Production would then report `unknown` for every build and every
// error-tracker release, which is precisely the failure this endpoint exists to
// detect. (review: testing specialist, proven by mutation)
//
// It needs a fresh module because the constants resolve once at import, so the
// value has to be in the environment BEFORE the import happens.
describe("the commit is read from the host, not from a constant", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("reports the SHA the host supplied", async () => {
    const sha = "a".repeat(39) + "b";
    vi.resetModules();
    vi.stubEnv("RENDER_GIT_COMMIT", sha);
    const fresh = await import("./build-info");
    expect(fresh.COMMIT).toBe(sha);
    expect(fresh.buildInfo().commit).toBe(sha);
    expect(fresh.sentryRelease()).toBe(`tme-api@${sha}`);
  });

  it("reports unknown only when the host supplied nothing usable", async () => {
    vi.resetModules();
    vi.stubEnv("RENDER_GIT_COMMIT", "");
    const fresh = await import("./build-info");
    expect(fresh.buildInfo().commit).toBe(fresh.UNKNOWN_COMMIT);
    expect(fresh.sentryRelease()).toBe("tme-api@unknown");
  });
});
