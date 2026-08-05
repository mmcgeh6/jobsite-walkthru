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
 * A readable, high-entropy temporary password (~72 bits: 9 random bytes in
 * base64url = 12 characters).
 *
 * Lives here rather than in each script because both need the SAME shape — one
 * set of hand-over instructions has to cover a seeded account and a reset one —
 * and a duplicated copy meant the entropy parameter was stated in two places
 * while only one of them had a test.
 */
export function generateTempPassword(): string {
  return randomBytes(9).toString("base64url");
}

const HEADER =
  "# Temporary passwords — distribute out of band, then delete this file.\n" +
  "# Format: <ISO timestamp>  <email>  <password>. The LAST line for an\n" +
  "# address is the live one; earlier lines are superseded or rolled back.\n";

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
