/**
 * Set a NEW password on an EXISTING account, for an operator with database
 * access. There is no self-service password reset in the app and no admin UI,
 * so when a PM cannot get in, this is the only path that does not involve
 * hand-writing a bcrypt hash into production SQL.
 *
 * Deliberately NOT part of `seed-users.ts`. That script's whole contract is that
 * it never touches an account that already exists, which is what makes it safe
 * to re-run after every deploy. Teaching it to overwrite a password would mean a
 * routine re-run could silently invalidate credentials PMs are already using.
 * The two operations want opposite defaults, so they are two scripts.
 *
 * WHAT IT DOES
 *
 *   1. Refuses unless the email already exists. It never creates an account.
 *   2. Shows the operator the resolved account AND the target database, and
 *      asks before changing anything (see WHY IT CONFIRMS).
 *   3. Generates a fresh temporary password. Never takes one as an argument:
 *      argv is readable by every other process on the host via `ps`.
 *   4. Updates the hash and DELETES that user's sessions, atomically, and fails
 *      loudly if the UPDATE matched no row.
 *   5. Appends the plaintext to an owner-only file, never stdout.
 *
 * WHY IT CONFIRMS
 *
 * The change is irreversible: the old bcrypt hash is overwritten and saved
 * nowhere, and the account's sessions are gone. Refusing an email that matches
 * NO account only catches the harmless typo. The dangerous typo is the one that
 * matches a DIFFERENT real account, and the seeded PM list is full of pairs that
 * make that easy: rvera@ vs mrivera@, cbrown@ vs tbrown@. So the resolved name
 * and the target database are printed BEFORE the change, not after it, and a
 * non-interactive run has to pass `--yes` to say it meant it.
 *
 * `--yes` suppresses the ANSWER and not the QUESTION: the prompt, name and all,
 * is still written to stderr before anything is touched. It used to suppress
 * both, which left a scripted batch with no record of who it actually hit until
 * after it had hit them.
 *
 * WHY SESSIONS ARE DELETED
 *
 * A password change that leaves live cookies working is not a password change;
 * sessions are server-side rows here, so revoking is a delete.
 *
 * KNOWN GAP, do not read this as airtight: a login that is already past its
 * `SELECT` and inside its bcrypt compare (~300ms at cost 12) when the reset
 * commits will INSERT its session afterwards, and that session was minted from
 * the OLD password. Closing it needs `users.password_changed_at` plus a check in
 * `require-auth.ts`, which is tracked separately. Until then this revokes
 * sessions that exist, which is the ordinary case, and not a determined attacker
 * racing the reset.
 *
 * WHY THE CREDENTIAL IS RECORDED BEFORE THE COMMIT
 *
 * The failure to avoid is a committed password change whose plaintext nobody
 * recorded: the account is then locked out permanently. So the credential is
 * written INSIDE the transaction, before it commits, and a failed write throws
 * and rolls the change back, leaving the OLD password working.
 *
 * `seed-users.ts` now does the same thing for the same reason, and it did not
 * always: it used to insert, commit, and compensate with a DELETE only if the
 * append threw, which left an interruption between the two statements able to
 * create an account whose password existed nowhere. Both scripts write the
 * credential inside the transaction now, so in both the database is what aborts
 * the pair, and neither depends on its own error handling running.
 *
 * The residual failure this does NOT remove: the append can succeed and the
 * COMMIT still fail (connection drop, deadlock, the container recycled). The
 * file then holds a line for a password that never took effect while the old one
 * still works. That is why every line is timestamped and why the failure path
 * below tells the operator to disregard the line it just wrote.
 *
 * The logic lives behind injected dependencies (`resetPassword`) for the same
 * reason `dropbox-sync-runner.ts` does: `pnpm test` has no Postgres.
 *
 * RUN (needs DATABASE_URL in the environment)
 *
 *   ./scripts/set-password.sh someone@tmeco.com
 *   pnpm --filter @workspace/api-server run set:password someone@tmeco.com --yes
 *
 * Then read the file, hand the password over out of band, and delete the file.
 */
import fs from "fs";
import path from "path";
import { db, usersTable, sessionsTable, pool } from "@workspace/db";
import { eq } from "drizzle-orm";
import { hashPassword } from "../lib/auth";
import { isMainModule } from "../lib/is-main-module";
import { appendCredential, generateTempPassword } from "./credentials-file";
import { describeTarget } from "./database-target";

const CREDENTIALS_FILE = path.join(
  process.cwd(),
  "password-reset-credentials.txt",
);

export type ResetOutcome =
  | { status: "usage" }
  | { status: "unknown-email"; email: string }
  | { status: "cancelled"; email: string; name: string }
  | {
      status: "reset";
      email: string;
      name: string;
      revokedSessions: number;
      stamp: string;
    };

export interface ResetDeps {
  /** Resolve an account by its already-normalised email. */
  findUser(email: string): Promise<{ id: number; name: string } | undefined>;
  /**
   * Apply the change atomically and return how many sessions were revoked.
   * `recordCredential` MUST run before the change is durable, and a throw from
   * it MUST abort the whole change. Must also fail if the UPDATE matched no row.
   */
  applyReset(
    userId: number,
    passwordHash: string,
    recordCredential: () => void,
  ): Promise<number>;
  generatePassword(): string;
  hash(plaintext: string): Promise<string>;
  /** Append the plaintext and return the timestamp the line was stamped with. */
  recordCredential(email: string, password: string): string;
  /** Ask the operator to approve an irreversible change. */
  confirm(prompt: string): boolean;
}

/**
 * Lowercased and trimmed, because that is how `seed-users.ts` stores it and how
 * the login route looks it up. Without this, resetting "Ryan@TMECO.com" finds no
 * row and the operator is told the account does not exist, which is both wrong
 * and alarming.
 */
export function normaliseEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** The whole decision. Returns what happened; never prints, never exits. */
export async function resetPassword(
  rawEmail: string | undefined,
  target: string,
  deps: ResetDeps,
): Promise<ResetOutcome> {
  if (!rawEmail || rawEmail.trim() === "") return { status: "usage" };

  const email = normaliseEmail(rawEmail);

  // Look the account up before generating anything. An unknown email is an
  // operator error, and the useful response is to say so rather than to create
  // a second account.
  const user = await deps.findUser(email);
  if (!user) return { status: "unknown-email", email };

  // Everything above this line is read-only. Everything below is irreversible.
  const approved = deps.confirm(
    `Reset the password for ${email} (${user.name}) on ${target}?\n` +
      `This signs them out everywhere and cannot be undone.`,
  );
  if (!approved) return { status: "cancelled", email, name: user.name };

  const password = deps.generatePassword();
  // Hash before applying: bcrypt at cost 12 is deliberately slow, and there is
  // no reason to hold a database transaction open while it runs.
  const passwordHash = await deps.hash(password);

  let stamp = "";
  const revokedSessions = await deps.applyReset(user.id, passwordHash, () => {
    stamp = deps.recordCredential(email, password);
  });

  return { status: "reset", email, name: user.name, revokedSessions, stamp };
}

const liveDeps: ResetDeps = {
  async findUser(email) {
    const [row] = await db
      .select({ id: usersTable.id, name: usersTable.name })
      .from(usersTable)
      .where(eq(usersTable.email, email))
      .limit(1);
    return row;
  },

  applyReset(userId, passwordHash, recordCredential) {
    return db.transaction(async (tx) => {
      // `.returning()` is not decoration: the lookup happened outside this
      // transaction, so the row can be gone by now. Without this the UPDATE
      // matches nothing, the credential is still written, the transaction
      // commits clean, and the operator is told a password was reset that was
      // not. On a tool for rotating a credential believed compromised, a silent
      // no-op is the worst possible outcome.
      const updated = await tx
        .update(usersTable)
        .set({ passwordHash })
        .where(eq(usersTable.id, userId))
        .returning({ id: usersTable.id });

      if (updated.length === 0) {
        throw new Error(
          `User ${userId} disappeared between the lookup and the update; nothing was changed.`,
        );
      }

      // rowCount rather than `.returning()`: matches dropbox-sync-store.ts, and
      // there is no reason to drag every deleted session token back over the
      // wire just to count them.
      const revoked = await tx
        .delete(sessionsTable)
        .where(eq(sessionsTable.userId, userId));

      // Last, and inside the transaction on purpose — see the header. If this
      // throws, the password change is rolled back and the old one still works.
      recordCredential();

      return revoked.rowCount ?? 0;
    });
  },

  generatePassword: generateTempPassword,
  hash: hashPassword,

  recordCredential(email, password) {
    return appendCredential(CREDENTIALS_FILE, email, password);
  },

  confirm(prompt) {
    // `--yes` is handled by the caller. Reaching here means we must ask, and we
    // can only ask a terminal. A non-interactive run that did not pass `--yes`
    // gets a refusal rather than an assumed yes: this is the one irreversible
    // step in the script.
    if (!process.stdin.isTTY) {
      console.error(`\n${prompt}`);
      console.error(
        "\nRefusing: stdin is not a terminal and --yes was not passed.",
      );
      return false;
    }
    process.stderr.write(`\n${prompt} [y/N] `);
    const buf = Buffer.alloc(8);
    let answer = "";
    try {
      const read = fs.readSync(0, buf, 0, buf.length, null);
      answer = buf.toString("utf8", 0, read).trim().toLowerCase();
    } catch {
      return false;
    }
    return answer === "y" || answer === "yes";
  },
};

/**
 * The `--yes` stand-in for the operator's answer.
 *
 * It suppresses the ANSWER, never the QUESTION. `resetPassword` builds a prompt
 * carrying the resolved account name, and that name is the only thing between a
 * one-character slip and a different real person: this roster holds `rvera@`
 * beside `mrivera@` and `cbrown@` beside `tbrown@`, so a typo resolves cleanly
 * to somebody else and nothing downstream can tell. A previous version returned
 * `true` and printed nothing, which put the only mention of who was hit in the
 * SUCCESS line, after the irreversible part, which is the one place it is no
 * use. A scripted batch now scrolls the names past the operator while it works.
 *
 * Exported so that is a testable claim. It is behaviour whose entire effect is
 * a line of output, and both paths reset the password either way, so nothing
 * about the outcome can see whether this printed.
 */
export function autoApprove(prompt: string): boolean {
  console.error(`\n${prompt}\nApproved by --yes.`);
  return true;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const assumeYes = args.includes("--yes");
  const rawEmail = args.find((a) => !a.startsWith("--"));
  const target = describeTarget(process.env.DATABASE_URL);

  // `--yes` skips the ANSWER, never the QUESTION. The prompt carries the
  // resolved account name, and that name is the only thing standing between a
  // one-character slip and a different real person: this roster holds `rvera@`
  // beside `mrivera@` and `cbrown@` beside `tbrown@`, so a typo resolves
  // cleanly to somebody else and nothing downstream can tell. Printing it only
  // in the success line, as this did, put it after the irreversible part, which
  // is the one place it is no use. A batch run now scrolls the names past the
  // operator while it works.
  const deps: ResetDeps = assumeYes
    ? { ...liveDeps, confirm: autoApprove }
    : liveDeps;

  // Printed before anything is resolved or changed. The header calls running
  // against the wrong database the one mistake worth making loud, and it is only
  // loud if it is said first.
  console.error(`target database: ${target}`);

  let outcome: ResetOutcome;
  try {
    outcome = await resetPassword(rawEmail, target, deps);
  } catch (err) {
    console.error("Password reset failed:", err);
    console.error(
      `\nIf a line for ${rawEmail ?? "that address"} was written to ` +
        `${CREDENTIALS_FILE}, the change was ROLLED BACK: that password is NOT ` +
        `live and the previous one still works. Disregard that line.`,
    );
    process.exitCode = 1;
    return;
  }

  switch (outcome.status) {
    case "usage":
      console.error("Usage: set:password <email> [--yes]");
      console.error("Sets a new temporary password on an EXISTING account.");
      process.exitCode = 1;
      return;

    case "unknown-email":
      console.error(`No account with email ${outcome.email} on ${target}.`);
      console.error(
        "This script only resets an existing account. Accounts come from the " +
          "hardcoded PM list in seed-users.ts; a new address has to be added " +
          "there first (re-running seed:users will not create an arbitrary one).",
      );
      process.exitCode = 1;
      return;

    case "cancelled":
      console.error(`Cancelled. ${outcome.email} was not changed.`);
      process.exitCode = 1;
      return;

    case "reset":
      // Email, stamp and counts only — never the password — reach stdout, which
      // on a host like Render is captured into log aggregation and long outlives
      // the credential's one-time use.
      console.log(`Password reset for ${outcome.email} (${outcome.name})`);
      console.log(`  database:         ${target}`);
      console.log(`  sessions revoked: ${outcome.revokedSessions}`);
      console.log(`\nPassword written to ${CREDENTIALS_FILE} (mode 0600).`);
      console.log(`The live credential is the line stamped ${outcome.stamp}.`);
      console.log("Hand it over out of band, then delete the file.");
      // The most common reason to run this is a PM who could not get in, and
      // that PM is often throttled. The counter lives in an in-memory Map in
      // routes/auth.ts, keyed by email, and only a SUCCESSFUL login clears it —
      // which is unreachable while throttled. A separate process cannot touch
      // it, so say so rather than let the new password look broken.
      console.log(
        "\nNote: if they had already failed 10 logins, the API throttles that " +
          "address for up to 15 minutes and will answer 429 even with the new " +
          "password. That clears on its own; it is not a bad credential.",
      );
      return;
  }
}

// Only run when invoked directly, so the test file can import the logic without
// this module resetting a password and setting process.exitCode out from under
// vitest. A mismatch here is not a missing check: it exits 0 having reset
// nothing, and the operator reads that as done. The reasoning lives in
// ../lib/is-main-module.ts.
//
// Set exitCode (don't call process.exit) so stdout/stderr can drain, and close
// the pg pool so the event loop can end on its own.
if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("Password reset failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
