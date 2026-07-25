/**
 * Seed the PM user accounts. There is no self-signup, so accounts are created
 * here from the client-confirmed list. Idempotent: an email that already exists
 * is left untouched (its password is NOT reset), so re-running is safe and does
 * not churn credentials.
 *
 * Each newly created user gets a freshly generated temporary password, printed
 * ONCE to stdout. Capture that output, hand each PM their credentials out of
 * band, and do not persist the log. No password is ever hard-coded in this file.
 *
 * Run (needs DATABASE_URL in the environment):
 *   ./scripts/seed-users.sh                              # local, loads .env
 *   pnpm --filter @workspace/api-server run seed:users   # Render shell (env set)
 */
import { randomBytes } from "crypto";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { hashPassword } from "../lib/auth";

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

async function main(): Promise<void> {
  const created: Array<{ email: string; password: string }> = [];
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
    await db.insert(usersTable).values({
      email,
      name: pm.name,
      passwordHash: await hashPassword(password),
    });
    created.push({ email, password });
  }

  console.log(
    `\nSeed complete: ${created.length} created, ${skipped} skipped.`,
  );
  if (created.length > 0) {
    console.log("\nTemporary passwords (share out of band, then discard):");
    for (const c of created) {
      console.log(`  ${c.email}  ${c.password}`);
    }
    console.log("");
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
