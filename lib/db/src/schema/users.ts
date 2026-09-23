import {
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { DB_NOW_NAIVE } from "./sql-time";

// Application-managed accounts. There is no self-signup: rows are created by the
// seed script (scripts/seed-users.ts) from the client-confirmed PM list. Email is
// stored lowercased and unique so login lookups are case-insensitive without a
// functional index. passwordHash is a bcrypt hash — never a plaintext password.
export const usersTable = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamp("created_at").default(DB_NOW_NAIVE).notNull(),
});

// Server-side sessions. The cookie carries a random opaque token; only its SHA-256
// hash is stored here, so a database leak does not hand an attacker a set of live
// session tokens. Sessions are deleted on logout and expire at expiresAt; the
// cascade drops a user's sessions if the user row is ever removed.
export const sessionsTable = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").default(DB_NOW_NAIVE).notNull(),
    // The credential this session was minted under: the SHA-256 of the
    // password_hash that authenticated it. requireAuth refuses a session whose
    // fingerprint no longer matches the account's current hash, so changing a
    // password invalidates every session minted under the old one.
    //
    // It is a fingerprint rather than a timestamp for one reason. A login
    // already inside its bcrypt compare when a password change commits inserts
    // its session AFTERWARDS, so that session's created_at is LATER than the
    // change and no clock comparison can express that it is stale. What it was
    // minted under can.
    //
    // NULL means minted before this column existed. Those are accepted, and
    // they drain on their own within SESSION_TTL_MS.
    credentialFingerprint: text("credential_fingerprint"),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

// One-time password reset grants. The emailed token is random and opaque; only
// its SHA-256 hash is stored, the same way session tokens are, so a database
// leak hands nobody a live reset link.
//
// Single use is enforced by the UPDATE that redeems it rather than by a read:
// `used_at IS NULL` lives in the WHERE, so two redemptions of one token cannot
// both find it unused. A refusal that a row can decide belongs in the query.
//
// One grant per account, held by the unique index: a new link replaces the
// row through an upsert, so two requests racing cannot leave two live links.
export const passwordResetTokensTable = pgTable(
  "password_reset_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    createdAt: timestamp("created_at").default(DB_NOW_NAIVE).notNull(),
  },
  (table) => [
    uniqueIndex("password_reset_tokens_user_id_idx").on(table.userId),
  ],
);

export type User = typeof usersTable.$inferSelect;
export type Session = typeof sessionsTable.$inferSelect;
export type PasswordResetToken = typeof passwordResetTokensTable.$inferSelect;
