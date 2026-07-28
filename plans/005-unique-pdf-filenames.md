# Plan 005: Stop PDFs from overwriting each other when project names repeat

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- artifacts/api-server/src/routes/reports.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/001-verification-baseline.md` (for the test harness)
- **Category**: bug
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

The generated PDF's filename on disk is derived **only** from the project name.
Two reports for the same project — the normal case for this product, since a job
site gets walked more than once — resolve to the same path, and the second write
silently overwrites the first. The database still holds a `pdfPath` for the older
report pointing at that path, so downloading report #1 now serves report #2's
content. There is no error, no log line, and nothing in the UI to indicate it: a
project manager who downloads an older report gets a newer one and has no way to
tell.

There is a second, smaller defect in the same expression: a project name made
entirely of characters the sanitizer strips (e.g. `"!!!"`, or a name in a
non-Latin script) produces an empty `safeName`, yielding the filename
`-site-readiness.pdf` for *every* such report — a guaranteed collision.

This is worth fixing now rather than folding into the storage migration. ClickUp
card `86bb0vjr4` ("Migrate file storage off local disk to Render storage")
changes *where* files live; it does not change this naming logic, and if the bug
travels to object storage unchanged it becomes a silent overwrite in a bucket
instead of on a disk.

## Current state

- `artifacts/api-server/src/routes/reports.ts` — the write path. `safeName` is
  computed from the project name and nothing else:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:177-189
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
  Note the `?? \`report-${insertedReport.id}\`` fallback only fires when
  `projectName` is **null** — not when it is a non-empty string that sanitizes to
  empty.

- The same sanitizer is duplicated on the **read** path, where it builds the
  browser's download filename (not a disk path):
  ```ts
  // artifacts/api-server/src/routes/reports.ts:306-315
  const safeName = (report.projectName ?? `report-${report.id}`)
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .replace(/\s+/g, "-")
    .toLowerCase();

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${safeName}-site-readiness.pdf"`
  );
  fs.createReadStream(report.pdfPath).pipe(res);
  ```
  This one reads `report.pdfPath` from the database, so it does **not** need the
  filename to match what is on disk. It only controls what the browser names the
  download.

- Evidence the collision is real, from files already committed to this repo:
  ```
  artifacts/api-server/uploads/pdfs/136-30th-ave-full-site-readiness.pdf
  artifacts/api-server/uploads/pdfs/136-30th-site-readiness.pdf
  ```
  Two walkthroughs of the same address. They survived only because the operator
  typed slightly different project names.

- The reports table gives each row a unique `serial` primary key, which is the
  natural disambiguator and is already available at this point in the flow
  (`insertedReport.id`):
  ```ts
  // lib/db/src/schema/reports.ts:5-7
  export const reportsTable = pgTable("reports", {
    id: serial("id").primaryKey(),
    projectName: text("project_name"),
  ```

### Repo conventions to match

- **The database is the source of truth for file locations.** `pdfPath` is
  persisted and every read path uses it (`reports.ts:296`, `301`, `316`). Keep it
  that way: the on-disk name may be ugly as long as the stored path is correct.
- **Human-facing filenames are separate from storage keys.** The
  `Content-Disposition` name is what the PM sees; the disk path is an
  implementation detail. This plan keeps the pretty name for the download and
  makes only the storage key unique.
- **ESM, TypeScript strict.** `pnpm --filter @workspace/api-server run typecheck`
  is the gate.

## Commands you will need

| Purpose    | Command                                              | Expected on success |
|------------|------------------------------------------------------|---------------------|
| Install    | `pnpm install`                                       | exit 0              |
| Typecheck  | `pnpm --filter @workspace/api-server run typecheck`  | exit 0, no errors   |
| Tests      | `pnpm --filter @workspace/api-server run test`       | all pass            |
| All tests  | `pnpm run test`                                      | all pass            |

## Scope

**In scope**:
- `artifacts/api-server/src/lib/report-filenames.ts` (create — the shared helpers)
- `artifacts/api-server/src/lib/report-filenames.test.ts` (create)
- `artifacts/api-server/src/routes/reports.ts` (use the helpers at both sites)

**Out of scope** (do NOT touch, even though they look related):
- The screenshot directory naming at `reports.ts:125`
  (`report_${Date.now()}`). It has a related weakness, but it is being replaced
  wholesale by ClickUp card `86bb0vjwg` ("Fix screenshot route authorization"),
  which ties file lookup to the report's own storage location. Changing it here
  would collide with that card.
- Migrating the two existing PDFs under `artifacts/api-server/uploads/pdfs/`.
  They are development leftovers, they are being untracked by `plans/009`, and
  the storage layout is changing entirely under ClickUp card `86bb0vjr4`.
- `artifacts/api-server/src/lib/pdf-generator.ts`. It receives `outputPath` as an
  argument and does not construct names; no change needed.
- Backfilling or rewriting `pdfPath` for existing database rows.

## Git workflow

- Branch: `advisor/005-unique-pdf-filenames`
- Commit style: Conventional Commits, e.g.
  `fix(api-server): make generated PDF paths unique per report`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Create the filename helpers

Create `artifacts/api-server/src/lib/report-filenames.ts` with two exported pure
functions. Keeping them pure and in their own module is what makes them testable
without a database or filesystem.

```ts
/**
 * Slugify a project name for use in a filename. Returns an empty string when
 * the input has no characters that survive sanitization — callers must handle
 * that case rather than interpolating the result directly.
 */
export function slugifyProjectName(projectName: string | null): string

/**
 * Storage filename for a report's PDF. Always unique per report id, even when
 * two reports share a project name or the name sanitizes to nothing.
 */
export function pdfStorageFilename(reportId: number, projectName: string | null): string

/**
 * Human-facing filename offered to the browser on download. Falls back to the
 * report id when the project name has no usable characters.
 */
export function pdfDownloadFilename(reportId: number, projectName: string | null): string
```

Behavior:

- `slugifyProjectName` keeps the existing sanitization exactly — strip anything
  outside `[a-zA-Z0-9-_ ]`, collapse whitespace runs to `-`, lowercase. Preserving
  the current rules matters so existing names slugify the same way. Additionally
  trim leading/trailing `-` so a name like `"— 136 30th"` does not yield
  `-136-30th`.
- `pdfStorageFilename` returns `` `report-${reportId}-${slug}-site-readiness.pdf` ``
  when the slug is non-empty, and `` `report-${reportId}-site-readiness.pdf` ``
  when it is empty. **Leading with the id** guarantees uniqueness regardless of
  what the name does, and keeps the file greppable by report.
- `pdfDownloadFilename` returns `` `${slug}-site-readiness.pdf` `` when the slug
  is non-empty, else `` `report-${reportId}-site-readiness.pdf` ``. This preserves
  today's pretty download name for the normal case.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 2: Test the helpers

Create `artifacts/api-server/src/lib/report-filenames.test.ts`. Model it
structurally on `artifacts/api-server/src/lib/frame-extractor.test.ts` from plan
`001`.

Cover, at minimum:

| Function | Input | Expected | Why |
|---|---|---|---|
| `pdfStorageFilename` | `(1, "136 30th")` | `report-1-136-30th-site-readiness.pdf` | normal case |
| `pdfStorageFilename` | `(2, "136 30th")` | `report-2-136-30th-site-readiness.pdf` | **the bug** — same name, different file |
| `pdfStorageFilename` | `(3, "!!!")` | `report-3-site-readiness.pdf` | slug empties out |
| `pdfStorageFilename` | `(4, null)` | `report-4-site-readiness.pdf` | null project name |
| `pdfStorageFilename` | `(5, "A/B: C")` | `report-5-ab-c-site-readiness.pdf` | separators stripped, no path traversal |
| `pdfDownloadFilename` | `(1, "136 30th")` | `136-30th-site-readiness.pdf` | pretty name preserved |
| `pdfDownloadFilename` | `(3, "!!!")` | `report-3-site-readiness.pdf` | fallback |
| `slugifyProjectName` | `"  spaced  out  "` | `spaced-out` | trimmed, no leading/trailing dash |

Add one explicit assertion that the storage filename **never** contains `/`, `\`,
or `..` for a hostile input such as `"../../etc/passwd"`. The current sanitizer
already prevents this and the fix must not regress it:

```ts
const name = pdfStorageFilename(9, "../../etc/passwd");
expect(name).not.toMatch(/[/\\]/);
expect(name).not.toContain("..");
```

**Verify**: `pnpm --filter @workspace/api-server run test` → all pass, 9 new tests.

### Step 3: Use the helper on the write path

In `artifacts/api-server/src/routes/reports.ts`, replace lines 177-182 with a
call to `pdfStorageFilename(insertedReport.id, insertedReport.projectName)`.
Delete the inline `safeName` computation at that site.

Leave the `generatePdf(...)` call and the `db.update({ pdfPath })` that follow
exactly as they are — they take `pdfPath` as a value and need no change.

**Verify**:
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `grep -n "replace(/\[\^a-zA-Z0-9" artifacts/api-server/src/routes/reports.ts`
  → one match remaining (the read path, fixed in step 4).

### Step 4: Use the helper on the read path

In the same file, replace lines 306-315's inline `safeName` with
`pdfDownloadFilename(report.id, report.projectName)` and use it in the
`Content-Disposition` header.

Do **not** change how the file is located — `fs.createReadStream(report.pdfPath)`
must keep reading the persisted path. The download name and the storage path are
now deliberately different, and that is the point.

**Verify**:
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `grep -n "replace(/\[\^a-zA-Z0-9" artifacts/api-server/src/routes/reports.ts`
  → **no matches**. Both duplicated sanitizers are gone.
- `pnpm run test` → all pass.

## Test plan

- New file: `artifacts/api-server/src/lib/report-filenames.test.ts` with the 9
  cases tabled in step 2, including the two same-project-name cases that pin the
  actual bug and the traversal-safety assertion.
- Structural pattern to follow:
  `artifacts/api-server/src/lib/frame-extractor.test.ts` (plan `001`).
- Deliberately **not** tested: the route end to end. `POST /reports/generate`
  reaches Postgres, Gemini, and ffmpeg; covering it needs infrastructure this
  repo does not have yet. The naming rule is the whole defect and it is fully
  covered as a unit. Note this gap in your report.
- Verification: `pnpm run test` → all pass, 9 new tests.

## Done criteria

ALL must hold:

- [ ] `artifacts/api-server/src/lib/report-filenames.ts` exists and exports all three functions
- [ ] `grep -c "replace(/\[\^a-zA-Z0-9" artifacts/api-server/src/routes/reports.ts` returns 0
- [ ] `grep -n "pdfStorageFilename\|pdfDownloadFilename" artifacts/api-server/src/routes/reports.ts` shows both used
- [ ] `pnpm --filter @workspace/api-server run typecheck` exits 0
- [ ] `pnpm run test` exits 0 with 9 new passing tests
- [ ] `git status` shows changes only to the three in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The `safeName` computations at `reports.ts:177-182` and `reports.ts:306-309` do
  not match the excerpts above — the file has drifted.
- The PDF read path no longer reads `report.pdfPath` from the database and
  instead reconstructs a path from the project name. If that is true, this
  plan's split between storage key and display name is unsafe and the read path
  must be reconciled first.
- You find another site in the repo that constructs a PDF path from a project
  name. `grep -rn "site-readiness.pdf" artifacts/ lib/` should return matches only
  in `reports.ts` and the new helper module.

## Maintenance notes

- **This is deliberately not a data migration.** Existing rows keep whatever
  `pdfPath` they already have, and the read path honors it, so old reports keep
  working. Only newly generated PDFs get the new naming. If a backfill is ever
  wanted, it is a separate task and needs a decision about the already-overwritten
  files (whose content cannot be recovered).
- ClickUp card `86bb0vjr4` moves this storage to Render. When it does,
  `pdfStorageFilename` becomes the object key rather than a disk path — the
  function should survive the move nearly unchanged, and its uniqueness guarantee
  matters more in a bucket than on a disk. Point whoever takes that card at this
  module.
- The `report-${id}-` prefix makes files sort by report id rather than by project.
  That is intentional (uniqueness first), but if anyone later wants
  browse-by-project on disk, that is the tradeoff to revisit.
- A reviewer should confirm the download filename in `Content-Disposition` is
  still the pretty one — the fix should be invisible to the PM downloading a
  report.
