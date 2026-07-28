# Plan 007: Write the report and its findings in one transaction

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- artifacts/api-server/src/routes/reports.ts lib/db/src/`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/001-verification-baseline.md` (test harness)
- **Category**: bug
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

Report generation writes to the database in three separate, unprotected steps:
insert the report row, insert all its findings, then update the row with the PDF
path. If step two fails — a `notNull` violation from a malformed finding is the
realistic trigger, and `plans/006` documents how that happens — the report row
from step one is already committed. The result is a permanent row with zero
findings and a null `pdfPath`, which the list endpoint happily renders as a
report with `findings_count: 0` and no download link. Nobody can tell it apart
from a genuinely empty inspection, and there is no cleanup path.

The same applies if the process dies between steps, which is a live concern given
that this handler runs for 2–10 minutes.

Postgres and Drizzle both support this directly; the fix is to wrap the writes.
It gets more valuable as more tables join the write path — ClickUp Epic 3
("Projects & Organization") adds a projects relation and Epic 2 adds report
ownership, both of which will want to be written atomically with the report.

## Current state

- `artifacts/api-server/src/routes/reports.ts` — the three unprotected writes.
  Note that the PDF generation (a slow, non-database operation) currently sits
  *between* the second and third write:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:151-189
  const [insertedReport] = await db
    .insert(reportsTable)
    .values({
      projectName: geminiResult.project_name ?? projectName,
      walkthroughDate: geminiResult.walkthrough_date,
      summary: geminiResult.summary,
      overallStatus: geminiResult.overall_status,
      actionItemsForGc: geminiResult.action_items_for_gc,
      pdfPath: null,
    })
    .returning();

  await db.insert(findingsTable).values(
    findingsWithScreenshots.map((f, idx) => ({
      reportId: insertedReport.id,
      findingOrder: idx + 1,
      timestamp: f.timestamp,
      title: f.title,
      location: f.location,
      description: f.description,
      status: f.status,
      trade: f.trade ?? null,
      screenshotPath: f.screenshotPath ?? null,
    }))
  );

  const safeName = (insertedReport.projectName ?? `report-${insertedReport.id}`)
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .replace(/\s+/g, "-")
    .toLowerCase();
  const pdfFilename = `${safeName}-site-readiness.pdf`;
  const pdfPath = path.join(PDFS_DIR, pdfFilename);

  await generatePdf(geminiResult, findingsWithScreenshots, projectName ?? geminiResult.project_name ?? "Unnamed Project", pdfPath);

  await db
    .update(reportsTable)
    .set({ pdfPath })
    .where(eq(reportsTable.id, insertedReport.id));
  ```
  **If `plans/005` has already landed**, lines 177-182 will instead read
  `const pdfPath = path.join(PDFS_DIR, pdfStorageFilename(insertedReport.id, insertedReport.projectName));`.
  Either form is fine — this plan does not touch the naming.

- `lib/db/src/index.ts` — the Drizzle instance. It is created from a `pg.Pool`
  with the schema attached, which is exactly what `db.transaction()` requires:
  ```ts
  // lib/db/src/index.ts:13-17
  export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  export const db = drizzle(pool, { schema });

  export * from "./schema";
  ```

- There is currently no `transaction` call anywhere in the repository —
  `grep -rn "transaction" artifacts/ lib/` returns nothing.

- The findings table's foreign key already cascades on delete, so a rolled-back
  report cannot orphan findings:
  ```ts
  // lib/db/src/schema/reports.ts:19-21
  reportId: integer("report_id")
    .notNull()
    .references(() => reportsTable.id, { onDelete: "cascade" }),
  ```

### Repo conventions to match

- **Drizzle query builder, never raw SQL for writes.** Every write in this file
  uses `db.insert(...).values(...)` / `db.update(...).set(...)`. Keep that.
- **`.returning()` to get generated ids** — see `reports.ts:161`.
- **Logging is pino** via `req.log` inside routes:
  `req.log.error({ err }, "static message")`.
- **ESM, TypeScript strict.**

## Commands you will need

| Purpose    | Command                                              | Expected on success |
|------------|------------------------------------------------------|---------------------|
| Install    | `pnpm install`                                       | exit 0              |
| Typecheck  | `pnpm --filter @workspace/api-server run typecheck`  | exit 0, no errors   |
| Tests      | `pnpm --filter @workspace/api-server run test`       | all pass            |
| All tests  | `pnpm run test`                                      | all pass            |

## Scope

**In scope**:
- `artifacts/api-server/src/routes/reports.ts` — lines 151-189 only

**Out of scope** (do NOT touch, even though they look related):
- `lib/db/src/index.ts` and `lib/db/src/schema/`. `db.transaction()` works with
  the existing setup; no schema or connection change is needed.
- The `finally` block at `reports.ts:219-225` that unlinks the temp video. It is
  correct and unrelated.
- The screenshot extraction loop at `reports.ts:141-149`. Filesystem writes cannot
  participate in a database transaction, and trying to make them "transactional"
  is a much larger design change (see Maintenance notes).
- The PDF filename computation. That is `plans/005`.
- Converting the other read-only routes to transactions. Single-statement reads
  gain nothing from one.

## Git workflow

- Branch: `advisor/007-transactional-report-write`
- Commit style: Conventional Commits, e.g.
  `fix(api-server): write report and findings atomically`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Wrap the two inserts in a transaction

Restructure `reports.ts:151-175` so both inserts run inside a single
`db.transaction`, returning the inserted report so the rest of the handler can
use it:

```ts
const insertedReport = await db.transaction(async (tx) => {
  const [report] = await tx
    .insert(reportsTable)
    .values({
      projectName: geminiResult.project_name ?? projectName,
      walkthroughDate: geminiResult.walkthrough_date,
      summary: geminiResult.summary,
      overallStatus: geminiResult.overall_status,
      actionItemsForGc: geminiResult.action_items_for_gc,
      pdfPath: null,
    })
    .returning();

  if (findingsWithScreenshots.length > 0) {
    await tx.insert(findingsTable).values(
      findingsWithScreenshots.map((f, idx) => ({
        reportId: report.id,
        findingOrder: idx + 1,
        timestamp: f.timestamp,
        title: f.title,
        location: f.location,
        description: f.description,
        status: f.status,
        trade: f.trade ?? null,
        screenshotPath: f.screenshotPath ?? null,
      })),
    );
  }

  return report;
});
```

Two changes beyond the wrapping, both required:

- **Every statement inside must use `tx`, not `db`.** Using `db` inside the
  callback silently runs on a different connection outside the transaction — the
  exact bug this plan exists to prevent, reintroduced invisibly. Check both
  inserts.
- **Guard the findings insert with a length check.** Drizzle's `.values([])`
  throws on an empty array, and a walkthrough with zero findings is a legitimate
  outcome (a site that is fully ready). Without the guard, this change would turn
  a clean report into a 500. This is a latent bug in the current code too, but
  wrapping in a transaction is what makes it fatal to the whole write.

**Verify**:
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `grep -n "await db\." artifacts/api-server/src/routes/reports.ts` → confirm no
  `db.` call remains between the `db.transaction(` line and its closing `});`.

### Step 2: Leave the PDF update outside the transaction — deliberately

Do **not** pull `generatePdf` or the subsequent `db.update({ pdfPath })` into the
transaction. Add a short comment above the update explaining why, so the next
reader does not "fix" it:

```ts
// Deliberately outside the transaction above: generatePdf writes to the
// filesystem and takes seconds, and holding a database transaction open across
// it would pin a pool connection for the duration. The report and its findings
// are already durable at this point; a failure here leaves pdfPath null, which
// the list and detail endpoints already handle by omitting the download link.
```

That last clause is verifiable — `reports.ts:102` and `reports.ts:274` both emit
`pdf_url: null` when `pdfPath` is falsy, and `reports.ts:296` returns 404 for a
missing path. So a PDF failure degrades correctly, whereas a findings failure
currently does not. That asymmetry is precisely why only the first two writes
need wrapping.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 3: Confirm the failure path

There is no database available in the test environment (plan `001` sets a
placeholder `DATABASE_URL` that is never connected), so this cannot be covered by
an automated test in this repo today. Verify by reading instead, and record what
you checked in your report:

1. `grep -n "db.transaction" artifacts/api-server/src/routes/reports.ts` → one match.
2. Read the callback body and confirm every `insert` uses `tx`.
3. Confirm the `findingsWithScreenshots.length > 0` guard is present.
4. Confirm `insertedReport` is still in scope and used by the code that follows
   (`reports.ts:177` onward references `insertedReport.id` and
   `insertedReport.projectName`).

**Verify**: `pnpm run test` → all pass (no regressions; no new tests expected).

## Test plan

**No new automated tests.** This is a deliberate, documented gap: verifying
transactional rollback requires a live Postgres, and this repository has no
integration-test infrastructure. Writing a mocked "transaction" test would assert
that Drizzle's API was called, not that a rollback happens — it would test the
mock, which the audit playbook explicitly calls out as a low-value pattern.

The honest coverage story is:

- `typecheck` proves the restructure compiles and `insertedReport` still flows.
- The `grep` checks in step 3 prove `tx` is used throughout.
- Real verification comes from an integration test against a live database, which
  belongs with ClickUp card `86bb0vjq2` ("Scaffold Render deployment") when a
  managed Postgres exists to point a test environment at.

State this gap explicitly in your completion report. Do not claim this plan is
covered by tests.

## Done criteria

ALL must hold:

- [ ] `grep -c "db.transaction" artifacts/api-server/src/routes/reports.ts` returns 1
- [ ] No `db.insert` or `db.update` call appears between `db.transaction(` and its closing brace — every write inside uses `tx`
- [ ] `grep -n "findingsWithScreenshots.length > 0" artifacts/api-server/src/routes/reports.ts` returns a match
- [ ] The comment from step 2 is present above the `pdfPath` update
- [ ] `pnpm --filter @workspace/api-server run typecheck` exits 0
- [ ] `pnpm run test` exits 0 with no new failures
- [ ] `git status` shows changes only to `artifacts/api-server/src/routes/reports.ts`
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `db.transaction` is not available on the exported `db` — that would mean
  `lib/db/src/index.ts` no longer returns a full Drizzle instance.
- The insert block at `reports.ts:151-175` does not match the excerpt above.
- Wrapping the inserts changes the type of `insertedReport` in a way that breaks
  the code after line 177. Drizzle's `.returning()` inside a transaction yields
  the same row type; if it does not here, something about the setup differs from
  what this plan assumes.
- You conclude the filesystem writes (screenshots, PDF) should also be made
  atomic. They should not be, not in this plan — see Maintenance notes.

## Maintenance notes

- **Screenshots and the PDF remain non-transactional, by design.** A failed
  generation can leave orphan `.jpg` files in
  `artifacts/api-server/uploads/screenshots/report_<timestamp>/`. That is a disk
  hygiene problem, not a data integrity one, and it disappears when ClickUp card
  `86bb0vjr4` moves storage off local disk. The right pattern there is
  write-then-commit with a cleanup sweep for orphans, not a distributed
  transaction.
- **ClickUp Epic 2 and Epic 3 will add writes to this path** — report ownership
  (`86bb0vjv9`) and a projects relation (`86bb0vjzr`). Both belong *inside* this
  transaction. Whoever picks those cards up should add their inserts to the
  existing callback rather than appending another bare `db.insert` after it.
- The empty-findings guard changes behavior in one edge case: a walkthrough that
  produces zero findings now succeeds instead of throwing. That is the correct
  outcome ("site is ready") but it is a behavior change worth mentioning in the
  PR description.
- A reviewer should check every statement inside the transaction callback uses
  `tx`. It is the one mistake that makes this change look right and do nothing.
