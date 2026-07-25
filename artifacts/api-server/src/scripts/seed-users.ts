/**
 * Seed the PM user accounts. There is no self-signup, so accounts are created
 * here from the client-confirmed list. Idempotent: an email that already exists
 * is left untouched (its password is NOT reset), so re-running is safe and does
 * not churn credentials.
 *
 * Each newly created user gets a freshly generated temporary password. Those
 * passwords are written to an owner-only (0600) file, NOT to stdout — stdout is
 * commonly captured by a host's log aggregation (e.g. Render), which would
 * persist plaintext credentials well beyond their intended one-time use. A
 * password is appended (never truncating the file) only AFTER its account is
 * inserted, so the file never lists a password for an account that does not
 * exist, and a re-run never erases an earlier run's credentials. If the append
 * fails, the just-created account is rolled back so a re-run recreates it
 * cleanly — the plaintext is never written to a log. No password is ever
 * hard-coded in this file.
 *
 * After running: read the credentials file, hand each PM their password out of
 * band, then delete the file.
 *
 * Run (needs DATABASE_URL in the environment):
 *   ./scripts/seed-users.sh                              # local, loads .env
 *   pnpm --filter @workspace/api-server run seed:users   # Render shell (env set)
 */
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { db, usersTable, pool } from "@workspace/db";
import { eq } from "drizzle-orm";
import { hashPassword } from "../lib/auth";

const CREDENTIALS_FILE = path.join(process.cwd(), "seed-credentials.txt");

const PM_USERS: ReadonlyArray<{ name: string; email: string }> = [
  { name: "Ryan Williamson", email: "rwilliamson@tmeco.com" },
  { name: "Garrett Harman", email: "garrett@tmeco.com" },
  { name: "Rick Vera", email: "rvera@tmeco.com" },
  { name: "Matt Rivera", email: "mrivera@tmeco.com" },
  { name: "Kenny Cooper", email: "kcooper@tmeco.com" },
  { name: "Trevor Brown", email: "tbrown@tmeco.com" },
  { name: "Chris Brown", email: "cbrown@tmeco.com" },
  { name: "Justin Eli", email: "jeli@tmeco.com" },
  { name: "Alim Branham", email: "abranham@tmeco.com" },
];

/** A readable, high-entropy temporary password (~72 bits). */
function generateTempPassword(): string {
  return randomBytes(9).toString("base64url");
}

// Ensure the 0600 credentials file exists WITHOUT truncating it: a previous
// (possibly partial) run may hold passwords we must never erase. Only writes the
// header when the file is new; always re-asserts owner-only permissions.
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

async function main(): Promise<void> {
  let created = 0;
  let skipped = 0;

  for (const pm of PM_USERS) {
    const email = pm.email.toLowerCase();
    const [existing] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, email))
      .limit(1);

    if (existing) {
      skipped += 1;
      continue;
    }

    const password = generateTempPassword();
    // Hash before the insert so a hashing failure never creates an account.
    const passwordHash = await hashPassword(password);

    await db.insert(usersTable).values({ email, name: pm.name, passwordHash });

    // Persist the credential only AFTER the account exists, so the file never
    // holds a password for an account that was never created (no orphan lines to
    // mistakenly distribute). If the append fails (a rare disk/permission error),
    // roll the account back so the state stays consistent — no account without a
    // recorded password, and a re-run recreates it cleanly. The plaintext is
    // never written to a log, only to the 0600 file.
    try {
      ensureCredentialsFile();
      fs.appendFileSync(CREDENTIALS_FILE, `${email}  ${password}\n`);
    } catch (err) {
      await db.delete(usersTable).where(eq(usersTable.email, email));
      console.error(
        `Could not write credentials for ${email} to ${CREDENTIALS_FILE}; ` +
          `rolled the account back — fix the file, then re-run the seed.`,
      );
      throw err;
    }

    created += 1;
    // Email only — never the password — reaches stdout.
    console.log(`created ${email}`);
  }

  console.log(`\nSeed complete: ${created} created, ${skipped} skipped.`);
  if (created > 0) {
    console.log(
      `Temporary passwords written to ${CREDENTIALS_FILE} (mode 0600).`,
    );
    console.log(
      "Read it, hand each PM their password out of band, then delete the file.",
    );
  }
}

// Set exitCode (don't call process.exit) so stdout/stderr can drain, and close
// the pg pool so the event loop can end on its own.
main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
