-- The control fixture for scripts/src/check-migration-sql.ts.
--
-- IT IS NOT A MIGRATION and must never be moved under lib/db/drizzle. Its only
-- job is to be refused: the gate lints it on every run and fails when the
-- linter does NOT report require-concurrent-index-creation against it, because
-- a linter that reports nothing looks exactly like a repository with nothing
-- wrong. Creating an index without CONCURRENTLY takes a lock that blocks every
-- writer on the table for the length of the build, which is the shape this
-- gate exists to catch, so the control is the real thing rather than a stub.
CREATE INDEX "positive_control_idx" ON "positive_control" ("name");
