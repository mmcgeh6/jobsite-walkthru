import {
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  index,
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
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

export type User = typeof usersTable.$inferSelect;
export type Session = typeof sessionsTable.$inferSelect;
