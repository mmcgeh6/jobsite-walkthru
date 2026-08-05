import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { appendCredential } from "./credentials-file";

// These assertions exist because a mutation run proved the previous
// hand-copied version was unguarded: flipping both `0o600` literals to `0o644`
// AND `appendFileSync` to `writeFileSync` left every test in the package green.
// A world-readable file of production passwords, and a reset that erased an
// earlier still-undelivered credential, both shipped without anything going red.

describe("appendCredential", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "credfile-"));
    file = path.join(dir, "creds.txt");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates the file owner-only, because it holds plaintext passwords", () => {
    appendCredential(file, "a@tmeco.com", "pw-one");

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("tightens a file left behind with loose modes rather than trusting it", () => {
    fs.writeFileSync(file, "# stale header\n");
    fs.chmodSync(file, 0o644);

    appendCredential(file, "a@tmeco.com", "pw-one");

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("appends, so a second reset cannot erase an undelivered password", () => {
    appendCredential(file, "a@tmeco.com", "pw-one");
    appendCredential(file, "b@tmeco.com", "pw-two");

    const body = fs.readFileSync(file, "utf8");
    expect(body).toContain("a@tmeco.com  pw-one");
    expect(body).toContain("b@tmeco.com  pw-two");
  });

  it("keeps every line for one address, newest last", () => {
    // The real ambiguity this format was changed to fix: the reset script is
    // built to be re-run on the same PM, so one address gets several lines and
    // only the last is live.
    const first = appendCredential(
      file,
      "ryan@tmeco.com",
      "old-pw",
      new Date("2026-08-05T10:00:00.000Z"),
    );
    const second = appendCredential(
      file,
      "ryan@tmeco.com",
      "new-pw",
      new Date("2026-08-05T11:00:00.000Z"),
    );

    const lines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes("ryan@tmeco.com"));

    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`${first}  ryan@tmeco.com  old-pw`);
    expect(lines[1]).toBe(`${second}  ryan@tmeco.com  new-pw`);
    expect(first < second).toBe(true);
  });

  it("stamps each line and returns the stamp it used", () => {
    const stamp = appendCredential(
      file,
      "a@tmeco.com",
      "pw",
      new Date("2026-08-05T12:34:56.000Z"),
    );

    expect(stamp).toBe("2026-08-05T12:34:56.000Z");
    expect(fs.readFileSync(file, "utf8")).toContain(
      "2026-08-05T12:34:56.000Z  a@tmeco.com  pw",
    );
  });

  it("writes the header once, not once per credential", () => {
    appendCredential(file, "a@tmeco.com", "pw-one");
    appendCredential(file, "b@tmeco.com", "pw-two");

    const headerLines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("# Temporary passwords"));

    expect(headerLines).toHaveLength(1);
  });

  it("refuses to write through a symlink", () => {
    // Path-based writes re-resolve symlinks, so anyone who can pre-create this
    // filename in the working directory could redirect the plaintext. O_NOFOLLOW
    // turns that into an error instead of a silent exfiltration.
    const target = path.join(dir, "elsewhere.txt");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);

    expect(() => appendCredential(file, "a@tmeco.com", "pw")).toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("");
  });

  it("throws rather than silently skipping when the directory is missing", () => {
    // The caller writes this INSIDE a database transaction so the credential is
    // durable before the password change commits. Swallowing a failure here
    // would commit a password nobody recorded.
    const missing = path.join(dir, "no-such-dir", "creds.txt");

    expect(() => appendCredential(missing, "a@tmeco.com", "pw")).toThrow();
  });
});
