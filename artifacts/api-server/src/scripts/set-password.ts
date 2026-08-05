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
 *   1. Refuses unless the email already exists. It never creates an account:
 *      creating one is `seed-users.ts`'s job, and a typo'd email here would
 *      otherwise produce a second, subtly-wrong account rather than an error.
 *   2. Generates a fresh temporary password (never accepts one as an argument —
 *      argv is visible to every other process on the host via `ps`).
 *   3. Updates the hash and DELETES that user's existing sessions, atomically.
 *   4. Appends the plaintext to an owner-only (0600) file, never stdout.
 *
 * WHY SESSIONS ARE DELETED
 *
 * A password change that leaves live sessions alone is not a password change:
 * anyone holding an old session cookie keeps full access for the rest of the
 * 30-day TTL, which defeats the reason someone asked for a reset. Sessions are
 * server-side rows here, so revoking is a delete. The cost is that the user is
 * signed out everywhere and signs in again with the new password, which is the
 * expected behaviour of a reset.
 *
 * WHY THE CREDENTIAL IS RECORDED BEFORE THE COMMIT
 *
 * The failure to avoid is a committed password change whose plaintext nobody
 * recorded: the account is then locked out permanently and the only fix is
 * another reset. So the credential is written INSIDE the transaction, before it
 * commits, and a failed write throws and rolls the change back, leaving the OLD
 * password working. This is the opposite ordering to `seed-users.ts`, which
 * inserts first and rolls back on a failed append, and the reason is that the
 * two have different worst cases: there, a lost credential means an account
 * nobody can use yet; here, it means an account someone is already using is now
 * bricked.
 *
 * The logic lives behind injected dependencies (`resetPassword` below) for the
 * same reason `dropbox-sync-runner.ts` does: `pnpm test` has no Postgres, so
 * anything welded to a live `db` handle is unreachable by the suite.
 *
 * RUN (needs DATABASE_URL in the environment)
 *
 *   ./scripts/set-password.sh someone@tmeco.com                    # local, loads .env
 *   pnpm --filter @workspace/api-server run set:password x@y.z     # Render shell
 *
 * Then read the file, hand the password over out of band, and delete the file.
 */
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { db, usersTable, sessionsTable, pool } from "@workspace/db";
import { eq } from "drizzle-orm";
import { hashPassword } from "../lib/auth";

const CREDENTIALS_FILE = path.join(
  process.cwd(),
  "password-reset-credentials.txt",
);

/** The account this script was pointed at, as far as it could be resolved. */
export type ResetOutcome =
  | { status: "usage" }
  | { status: "unknown-email"; email: string }
  | {
      status: "reset";
      email: string;
      name: string;
      revokedSessions: number;
    };

export interface ResetDeps {
  /** Resolve an account by its already-normalised email. */
  findUser(email: string): Promise<{ id: number; name: string } | undefined>;
  /**
   * Apply the change atomically and return how many sessions were revoked.
   * `recordCredential` MUST be invoked before the change is durable, and a throw
   * from it MUST abort the whole change — see the header.
   */
  applyReset(
    userId: number,
    passwordHash: string,
    recordCredential: () => void,
  ): Promise<number>;
  generatePassword(): string;
  hash(plaintext: string): Promise<string>;
  recordCredential(email: string, password: string): void;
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

/**
 * A readable, high-entropy temporary password (~72 bits). Same generator as
 * `seed-users.ts` on purpose: every PM's credential then has the same shape, so
 * one set of hand-over instructions covers both scripts.
 */
export function generateTempPassword(): string {
  return randomBytes(9).toString("base64url");
}

/** The whole decision. Returns what happened; never prints, never exits. */
export async function resetPassword(
  rawEmail: string | undefined,
  deps: ResetDeps,
): Promise<ResetOutcome> {
  if (!rawEmail || rawEmail.trim() === "") return { status: "usage" };

  const email = normaliseEmail(rawEmail);

  // Look the account up before generating anything. An unknown email is an
  // operator error (a typo, or an account that was never seeded), and the useful
  // response is to say so rather than to create a second account.
  const user = await deps.findUser(email);
  if (!user) return { status: "unknown-email", email };

  const password = deps.generatePassword();
  // Hash before applying: bcrypt at cost 12 is deliberately slow, and there is
  // no reason to hold a database transaction open while it runs.
  const passwordHash = await deps.hash(password);

  const revokedSessions = await deps.applyReset(user.id, passwordHash, () =>
    deps.recordCredential(email, password),
  );

  return {
    status: "reset",
    email,
    name: user.name,
    revokedSessions,
  };
}

/**
 * Ensure the 0600 credentials file exists WITHOUT truncating it — an earlier
 * reset's password may still be in there and must not be erased. Only writes the
 * header when the file is new; always re-asserts owner-only permissions, so a
 * file left behind with loose modes is tightened rather than trusted.
 */
function ensureCredentialsFile(): void {
  if (!fs.existsSync(CREDENTIALS_FILE)) {
    fs.writeFileSync(
      CREDENTIALS_FILE,
      "# Temporary passwords — distribute out of band, then delete this file.\n",
      { mode: 0o600 },
    );
  }
  fs.chmodSync(CREDENTIALS_FILE, 0o600);
}

/**
 * Which database this is about to write to, with the credentials stripped. This
 * script is run by hand against production, so the one mistake worth making
 * loud is running it against the wrong database and reporting success. Returns a
 * placeholder rather than throwing on an unparseable URL: failing to pretty-print
 * a host is not a reason to refuse a reset.
 */
export function describeTarget(databaseUrl: string | undefined): string {
  try {
    const url = new URL(databaseUrl ?? "");
    return `${url.host}${url.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

/**
 * The real implementations. NOTE WHAT THE SUITE CANNOT REACH: `pnpm test` has no
 * Postgres, so `applyReset` below is the one part of this script no test
 * executes — the UPDATE, the session DELETE, and the rollback-on-throw are
 * drizzle's contract here, not something asserted anywhere. `set-password.test.ts`
 * covers the decision logic around it by injecting a stand-in, and a stand-in
 * cannot prove the transaction aborts. If this grows any real branching, it
 * belongs behind the PGlite gate that already exists for the Dropbox sweeper's
 * SQL (artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs) rather than
 * staying on trust.
 */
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
      await tx
        .update(usersTable)
        .set({ passwordHash })
        .where(eq(usersTable.id, userId));

      const revoked = await tx
        .delete(sessionsTable)
        .where(eq(sessionsTable.userId, userId))
        .returning({ tokenHash: sessionsTable.tokenHash });

      // Last, and inside the transaction on purpose — see the header. If this
      // throws, the password change is rolled back and the old one still works.
      recordCredential();

      return revoked.length;
    });
  },

  generatePassword: generateTempPassword,
  hash: hashPassword,

  recordCredential(email, password) {
    ensureCredentialsFile();
    fs.appendFileSync(CREDENTIALS_FILE, `${email}  ${password}\n`);
  },
};

export async function main(): Promise<void> {
  const target = describeTarget(process.env.DATABASE_URL);
  const outcome = await resetPassword(process.argv[2], liveDeps);

  switch (outcome.status) {
    case "usage":
      console.error("Usage: set:password <email>");
      console.error("Sets a new temporary password on an EXISTING account.");
      process.exitCode = 1;
      return;

    case "unknown-email":
      console.error(`No account with email ${outcome.email} on ${target}.`);
      console.error(
        "This script only resets an existing account; run seed:users to create one.",
      );
      process.exitCode = 1;
      return;

    case "reset":
      // Email and counts only — never the password — reach stdout, which on a
      // host like Render is captured into log aggregation and long outlives the
      // credential's one-time use.
      console.log(`Password reset for ${outcome.email} (${outcome.name})`);
      console.log(`  database:         ${target}`);
      console.log(`  sessions revoked: ${outcome.revokedSessions}`);
      console.log(`\nPassword written to ${CREDENTIALS_FILE} (mode 0600).`);
      console.log("Read it, hand it over out of band, then delete the file.");
      return;
  }
}

// Only run when invoked directly, so the test file can import the logic without
// this module resetting a password and setting process.exitCode out from under
// vitest. Same guard and same reasoning as scripts/src/check-migrations.ts:
// compare resolved filesystem paths rather than string-building a file:// URL,
// because argv[1] can be relative or contain characters needing URL escaping,
// and a mismatch would silently skip main() and exit 0 having done nothing.
//
// Set exitCode (don't call process.exit) so stdout/stderr can drain, and close
// the pg pool so the event loop can end on its own.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main()
    .catch((err) => {
      console.error("Password reset failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
