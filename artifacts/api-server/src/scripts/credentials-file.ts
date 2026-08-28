/**
 * The one place a plaintext temporary password is written to disk. Shared by
 * `seed-users.ts` and `set-password.ts` so the security-relevant behaviour (mode
 * 0600, never truncate, no symlink follow, durable before we claim it) lives in
 * one file with one set of tests, rather than in two hand-copied blocks with
 * none.
 *
 * WHY A SINGLE FILE DESCRIPTOR
 *
 * The obvious shape is `existsSync` then `writeFileSync` then `appendFileSync`,
 * and it was wrong three ways at once:
 *
 *   - `writeFileSync` TRUNCATES. Two operators running a reset at the same
 *     moment both see no file, both write the header, and the second erases the
 *     first one's credential for a password change that is about to commit. That
 *     is the permanent lockout the caller's ordering exists to prevent.
 *   - The gap between `existsSync` and the write is a TOCTOU window, and every
 *     path-based call (`writeFileSync`, `appendFileSync`, `chmodSync`) re-resolves
 *     symlinks. Anyone able to pre-create the filename in the working directory
 *     could redirect the plaintext elsewhere and collect a `chmod 0600` on a file
 *     of their choosing.
 *   - `appendFileSync` returns before the bytes are durable. The caller writes
 *     the credential inside a database transaction specifically so it is on disk
 *     before the change commits, and without an fsync that ordering is a hope.
 *
 * One `open` with `O_APPEND | O_CREAT | O_NOFOLLOW`, then `fchmod`, `write` and
 * `fsync` against that descriptor, fixes all three: the path is resolved once,
 * `O_APPEND` makes each write atomic against other appenders, and nothing
 * truncates. `O_NOFOLLOW` refuses when the final component is a symlink.
 *
 * WHY EVERY LINE IS TIMESTAMPED
 *
 * `seed-users.ts` writes at most one line per email ever, so `email  password`
 * was unambiguous there. `set-password.ts` exists to be re-run on the same
 * address, and the file deliberately keeps old content, so without a stamp the
 * operator cannot tell which of three lines for one PM is the live credential.
 * That is not hypothetical: it happened on the first real use of the reset
 * script, which was run twice for the same account.
 */
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";

/**
 * The alphabet a temporary password is drawn from: lower case letters and
 * digits, with the characters that collide when somebody copies a typed string
 * removed. No `l`, no `1`, no `o`, no `0`, and no upper case at all, so nobody
 * has to find the shift key and no `I` or `O` can exist to be confused with
 * them in the first place.
 *
 * That is a narrower claim than "no two glyphs resemble each other", and the
 * narrower claim is the true one. `2` beside `z` and `5` beside `s` are still
 * here. Removing those and their like takes the alphabet to twenty-seven
 * characters, which costs the divisibility property below and buys protection
 * against a much weaker confusion than `l` beside `1`. The trade was made
 * deliberately in favour of keeping the mapping unbiased.
 *
 * That matters because of who types one. These passwords are read off a message
 * and typed into a phone on a job site by somebody logging in for the first
 * time, and the login route counts failures per address and answers 429 at ten
 * of them for the remainder of a fifteen minute window opened by the FIRST
 * failure. Nothing in the request path clears it early. A restart does, because
 * the counter is a plain map in one process, which is worth knowing before
 * telling somebody to wait. A password containing `l` next to `1` is therefore
 * not a cosmetic problem: it is the most likely way a new account meets a
 * lockout on its first day.
 *
 * **Its length being exactly 32 is load-bearing, twice.** 256 is a whole
 * multiple of 32, so `byte % 32` reaches every character equally often and the
 * generator needs neither a modulo-bias correction nor rejection sampling. And
 * 32 is a power of two, so each character carries exactly five bits and the
 * entropy of a password is its length times five, with no rounding to argue
 * about. Adding or removing one character breaks both properties at once, which
 * is why the tests assert them rather than assert this string.
 */
export const TEMP_PASSWORD_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/**
 * Chosen against the entropy this replaced, not against a round number.
 *
 * The previous generator was `randomBytes(9).toString("base64url")`: 12
 * characters over a 64 character alphabet, so 72 bits. Dropping to a 32
 * character alphabet costs one bit per character, and the length rises from 12
 * to 15 to more than pay that back: 15 x 5 = 75 bits. The password got easier
 * to type and harder to guess at the same time, and the test computes both
 * sides rather than restating either, so shortening this without widening the
 * alphabet fails.
 */
export const TEMP_PASSWORD_LENGTH = 15;

/**
 * A temporary password: high entropy, unambiguous, and typable one-handed.
 *
 * Lives here rather than in each script because both need the SAME shape — one
 * set of hand-over instructions has to cover a seeded account and a reset one —
 * and a duplicated copy meant the entropy parameter was stated in two places
 * while only one of them had a test.
 */
export function generateTempPassword(): string {
  const bytes = randomBytes(TEMP_PASSWORD_LENGTH);
  let password = "";
  for (const byte of bytes) {
    password += TEMP_PASSWORD_ALPHABET[byte % TEMP_PASSWORD_ALPHABET.length];
  }
  return password;
}

/**
 * Written once per file, and worth getting exactly right: it is what an
 * operator reads days later, with none of the script's output in front of them.
 *
 * The line about an attempt rather than an outcome is the one that matters.
 * Both callers append INSIDE their transaction, before it commits, because the
 * failure worth preventing is a committed password change whose plaintext
 * nobody recorded. The cost of that ordering is the mirror image: a line can
 * survive a change that rolled back. The scripts say so when it happens, and
 * this says so when they are not there to.
 */
const HEADER =
  "# Temporary passwords — distribute out of band, then delete this file.\n" +
  "# Format: <ISO timestamp>  <email>  <password>.\n" +
  "# A line is written BEFORE its change commits, so it records an ATTEMPT.\n" +
  "# Normally the last line for an address is the live password and earlier\n" +
  "# ones are superseded; if that run failed, its line is dead and the run\n" +
  "# said so at the time. A password refused on first use is the sign.\n" +
  "# All of that holds WITHIN this file. Seeding and resetting write to\n" +
  "# different files, so an address can have a newer line in the other one.\n";

/**
 * Append one credential. Returns the timestamp it was stamped with, so the
 * caller can name the exact line in its own output (and disown it if the change
 * it belongs to is rolled back).
 *
 * Throws rather than degrading: every caller writes this BEFORE committing a
 * password change, so a failure here must abort that change, not be swallowed.
 */
export function appendCredential(
  filePath: string,
  email: string,
  password: string,
  now: Date = new Date(),
): string {
  const stamp = now.toISOString();

  const fd = fs.openSync(
    filePath,
    // eslint-disable-next-line no-bitwise
    fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW,
    0o600,
  );

  let wasEmpty = false;

  try {
    // Re-assert the mode on the descriptor rather than the path: a file left
    // behind by an earlier run keeps its old permissions, and `open` only
    // applies `mode` when it creates.
    fs.fchmodSync(fd, 0o600);

    // Header only into an empty file. Checked through the descriptor so it
    // cannot be raced by another writer between the check and the write, and
    // emitted in the SAME write as the credential so one O_APPEND call carries
    // the whole record.
    wasEmpty = fs.fstatSync(fd).size === 0;
    const payload =
      (wasEmpty ? HEADER : "") + `${stamp}  ${email}  ${password}\n`;

    writeAll(fd, payload);

    // The caller's whole durability argument rests on this line.
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // fsync on the file flushes its CONTENTS, not the parent directory entry that
  // names it. On POSIX, a crash right after the caller commits can therefore
  // lose a newly created file entirely while the password change is already
  // live, which is the lockout this module exists to prevent. Only needed when
  // we just created the file; opening a directory for fsync is read-only and
  // safe. Best effort: some platforms (notably Windows) refuse to open a
  // directory, and failing to harden an already-written file is not a reason to
  // abort a password change whose credential is on disk.
  if (wasEmpty) {
    try {
      const dirFd = fs.openSync(path.dirname(filePath), fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Nothing to do; the credential line itself is already fsynced.
    }
  }

  return stamp;
}

/**
 * `fs.writeSync` may write FEWER bytes than asked without throwing (a full or
 * quota-limited filesystem is the realistic case). This module is the durability
 * gate a password change commits behind, so a silently truncated credential line
 * is exactly the failure it exists to prevent: the caller would commit a hash
 * whose plaintext is half-written.
 *
 * Not covered by a test — provoking a short write needs a filesystem at its
 * limit, which the suite cannot arrange. The loop is here because the failure is
 * unrecoverable, not because it was observed.
 */
function writeAll(fd: number, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written);
  }
}
