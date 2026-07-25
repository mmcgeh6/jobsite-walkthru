import { defineConfig } from "drizzle-kit";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

// Paths are relative, not absolute. drizzle-kit `generate` internally does a
// path.join against these, and an absolute value there yields a broken
// `.//home/...` snapshot path (ENOENT). Relative paths resolve against this
// config's directory, which is the CWD both under `pnpm --filter @workspace/db`
// (local) and Render's migrate step, so `generate`, `migrate`, and `push` agree.
export default defineConfig({
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
