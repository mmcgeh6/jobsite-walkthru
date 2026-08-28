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
 * insert and the append share ONE transaction, and the append runs before it
 * commits, so an account cannot exist without a recorded password: whichever
 * half fails, or is interrupted, takes the other with it. The file is only ever
 * appended to, so a re-run never erases an earlier run's credentials, and the
 * plaintext is never written to a log. No password is ever hard-coded here.
 *
 * After running: read the credentials file, hand each PM their password out of
 * band, then delete the file.
 *
 * Run (needs DATABASE_URL in the environment):
 *   ./scripts/seed-users.sh                              # local, loads .env
 *   pnpm --filter @workspace/api-server run seed:users   # Render shell (env set)
 */
import path from "path";
import { db, usersTable, pool } from "@workspace/db";
import { eq } from "drizzle-orm";
import { hashPassword } from "../lib/auth";
import { isMainModule } from "../lib/is-main-module";
import { appendCredential, generateTempPassword } from "./credentials-file";
import { describeTarget } from "./database-target";
import { PM_USERS } from "./pm-users";

const CREDENTIALS_FILE = path.join(process.cwd(), "seed-credentials.txt");

async function main(): Promise<void> {
  // Said first, and to stderr, because this script inserts rows without asking
  // anything. Run against production with a stale `.env`, or against a local
  // database with the production URL exported, it prints `created N` in exactly
  // the same words either way, and there is no un-seed anywhere in this repo.
  console.error(`target database: ${describeTarget(process.env.DATABASE_URL)}`);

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

    try {
      await db.transaction(async (tx) => {
        await tx
          .insert(usersTable)
          .values({ email, name: pm.name, passwordHash });

        // Inside the transaction, before it commits, which is what makes the
        // ordering a guarantee rather than a hope. What this replaced was an
        // insert that committed on its own followed by a compensating DELETE,
        // and the compensation only ran when the append THREW. A process killed
        // between the two statements left a live account whose plaintext
        // existed nowhere, and because this script skips an address that
        // already exists, every later run counted it as a routine skip. Now the
        // database aborts the pair for us, however the failure arrives.
        appendCredential(CREDENTIALS_FILE, email, password);
      });
    } catch (err) {
      console.error(
        `Could not create ${email}: the account was NOT created and no ` +
          `password is live for it. Fix ${CREDENTIALS_FILE}, then re-run.`,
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

// Only run when invoked directly. Without this condition, importing the module
// to test one of its helpers seeds the database and writes plaintext passwords
// to disk; the reasoning behind the condition is in ../lib/is-main-module.ts.
//
// Set exitCode (don't call process.exit) so stdout/stderr can drain, and close
// the pg pool so the event loop can end on its own.
if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
