import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Mock } from "vitest";
import { hashPassword, verifyPassword } from "../lib/auth";
import { randomBytes } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import {
  appendCredential,
  generateTempPassword,
  TEMP_PASSWORD_ALPHABET,
  TEMP_PASSWORD_LENGTH,
} from "./credentials-file";

// The generator's own module imports `randomBytes` as a binding, so the only
// way to watch what it draws is to replace the module it comes from. The real
// implementation is kept underneath: every test that does not stub a return
// value is still running against the actual CSPRNG.
vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

// `randomBytes` is overloaded, and the callback overload is the one type
// inference lands on, so the mock's return type comes out `void`. The generator
// only ever calls the synchronous form; this names that rather than sprinkling
// casts at each use.
const randomBytesMock = randomBytes as unknown as Mock<
  (size: number) => Buffer
>;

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

// Nothing pinned `generateTempPassword` at all before this block: not its
// length, not its alphabet, not the entropy its own docblock claimed. It is the
// function that decides what seven people type into a phone to get in for the
// first time, and it was the only unguarded thing in a file whose every other
// behaviour was written down twice.
//
// Every assertion below is computed from the exported alphabet and length
// rather than restating them. A test reading `toBe(15)` would die with the very
// edit that shortens the password, and pass again once someone updated it to
// match, which is the opposite of a guard.
describe("generateTempPassword", () => {
  it("carries at least the entropy of the base64url password it replaced", () => {
    // What it replaced: `randomBytes(9).toString("base64url")`, so nine bytes
    // of randomness. Written as the calculation rather than as 72, so the
    // comparison stays honest if either side is ever revisited.
    const replacedBits = 9 * 8;

    const bits =
      Math.log2(TEMP_PASSWORD_ALPHABET.length) * TEMP_PASSWORD_LENGTH;

    expect(bits).toBeGreaterThanOrEqual(replacedBits);
  });

  it("maps a byte to a character without modulo bias", () => {
    // The generator is a bare `byte % alphabet.length`. That is uniform only
    // while the alphabet divides 256; at any other size the first characters
    // come up more often and the entropy above is an overstatement rather than
    // a measurement.
    expect(256 % TEMP_PASSWORD_ALPHABET.length).toBe(0);
  });

  it("holds no character twice, so the alphabet is as large as it counts", () => {
    // Both the bias check and the entropy calculation read `.length`. A
    // duplicated character keeps that number and silently shrinks the real
    // alphabet, so it would weaken the password while passing both.
    expect(new Set(TEMP_PASSWORD_ALPHABET).size).toBe(
      TEMP_PASSWORD_ALPHABET.length,
    );
  });

  it("excludes the characters that collide in a typed lower case string", () => {
    for (const confusable of ["l", "I", "1", "o", "O", "0"]) {
      expect(TEMP_PASSWORD_ALPHABET).not.toContain(confusable);
    }
  });

  it("needs no shift key, because it is typed on a phone", () => {
    expect(TEMP_PASSWORD_ALPHABET).toBe(TEMP_PASSWORD_ALPHABET.toLowerCase());
  });

  it("draws only from the alphabet, at the stated length", () => {
    for (let i = 0; i < 200; i += 1) {
      const password = generateTempPassword();

      expect(password).toHaveLength(TEMP_PASSWORD_LENGTH);
      for (const character of password) {
        expect(TEMP_PASSWORD_ALPHABET).toContain(character);
      }
    }
  });

  it("reaches every character, so no part of the alphabet is unreachable", () => {
    // An off-by-one in the index arithmetic leaves one character unreachable,
    // which the length and membership checks above cannot see. Over this many
    // draws the chance of missing a reachable character is far below the chance
    // of the machine failing, so a red here is the code rather than the dice.
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      for (const character of generateTempPassword()) seen.add(character);
    }

    expect(seen.size).toBe(TEMP_PASSWORD_ALPHABET.length);
  });

  // BOTH reviewers of this change arrived at the same hole independently, which
  // is the strongest signal this repository has: every assertion above computes
  // entropy from the two exported constants and none of them watches the
  // generator draw anything. Three mutations that keep the length and the
  // alphabet intact while destroying the randomness underneath survived the
  // whole file: four bytes cycled over fifteen characters (32 bits), eight
  // bytes padded out to fifteen (40 bits), and `Math.random` in place of the
  // CSPRNG. The 75-bit claim was arithmetic on constants, not a measurement.
  //
  // These two make it a measurement. The first pins WHERE the randomness comes
  // from and HOW MUCH is consumed; the second pins that the mapping from a byte
  // to a character is the uniform one the bit count assumes.
  it("draws one CSPRNG byte per character, and nothing else", () => {
    randomBytesMock.mockClear();

    generateTempPassword();

    expect(randomBytesMock).toHaveBeenCalledTimes(1);
    expect(randomBytesMock).toHaveBeenCalledWith(TEMP_PASSWORD_LENGTH);
  });

  it("spreads all 256 byte values evenly, so a character really is five bits", () => {
    // Feeding every byte value through the real mapping is the whole proof: if
    // each of the 32 characters comes back exactly eight times, the mapping is
    // uniform, min-entropy equals the arithmetic above, and the divisibility
    // check two tests up is describing something true rather than something
    // merely stated.
    randomBytesMock.mockReturnValueOnce(
      Buffer.from(Array.from({ length: 256 }, (_unused, byte) => byte)),
    );

    const counts = new Map<string, number>();
    for (const character of generateTempPassword()) {
      counts.set(character, (counts.get(character) ?? 0) + 1);
    }

    expect(counts.size).toBe(TEMP_PASSWORD_ALPHABET.length);
    expect([...counts.values()]).toEqual(
      Array<number>(TEMP_PASSWORD_ALPHABET.length).fill(
        256 / TEMP_PASSWORD_ALPHABET.length,
      ),
    );
  });

  // Named for what it kills rather than for entropy. 500 draws distinguish a
  // constant or a counter from a random generator; they say nothing about 75
  // bits, and no achievable sample size would. The entropy claim is carried by
  // the two tests above, which watch what the generator actually draws.
  it("is not a constant or a counter dressed up as a generator", () => {
    const passwords = new Set(
      Array.from({ length: 500 }, () => generateTempPassword()),
    );

    expect(passwords.size).toBe(500);
  });
});

// The seam between the two halves of this change. Everything above proves the
// generator produces what it claims; these prove the login route can actually
// take it. There is no staging on this project and no local database here, so
// this is the furthest an automated check reaches: the real hash and the real
// compare, which is what `routes/auth.ts` calls, with only the driver missing.
describe("a generated password against the code that has to accept it", () => {
  it("survives the real hash and compare, and a near miss does not", () => {
    const password = generateTempPassword();

    return hashPassword(password).then(async (hash) => {
      await expect(verifyPassword(password, hash)).resolves.toBe(true);

      // One character different, same length, same alphabet. Without this the
      // test passes against a compare that returns true for anything.
      const wrong =
        TEMP_PASSWORD_ALPHABET[
          (TEMP_PASSWORD_ALPHABET.indexOf(password[0]) + 1) %
            TEMP_PASSWORD_ALPHABET.length
        ] + password.slice(1);
      await expect(verifyPassword(wrong, hash)).resolves.toBe(false);
    });
  });

  it("fits inside bcrypt's 72-byte input, with room that is not luck", () => {
    // bcrypt SILENTLY ignores input past 72 bytes. At fifteen ASCII characters
    // that is not close, and the reason to assert it anyway is that neither
    // half of the calculation is obviously safe on its own: a future alphabet
    // carrying any non-ASCII character makes a character cost more than a byte,
    // and nothing else here would notice. Two passwords differing only after
    // byte 72 would verify each other, which is a silent authentication defect
    // rather than a failed login.
    const password = generateTempPassword();

    expect(Buffer.byteLength(password, "utf8")).toBe(password.length);
    expect(Buffer.byteLength(password, "utf8")).toBeLessThanOrEqual(72);
  });
});
