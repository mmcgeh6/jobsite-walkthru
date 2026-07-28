# Plan 009: Hygiene batch — untrack client media, drop dead deps, fix the `rel` typo, replace raw SQL

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- artifacts/api-server/package.json artifacts/api-server/src/routes/reports.ts artifacts/site-readiness/src/pages/report-detail.tsx .gitignore`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/008-ffmpeg-preflight-and-visible-failures.md` — **hard dependency**, see step 2. Executing this plan before `008` would delete a dependency that `008` adopts.
- **Category**: tech-debt
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

Four small, unrelated defects, batched because each is a few minutes and none
justifies its own branch. None is urgent on its own; together they remove the
kind of noise that makes a codebase harder to reason about — a dependency list
that lies about what is used, a security attribute that does nothing because of a
typo, raw string-interpolated SQL where the ORM has a builder, and client site
photographs committed to source control.

The four steps are independent. If one turns out to be more involved than
described, do the others and report the one you skipped.

## Current state

### 1. Client jobsite media is tracked in git

`git ls-files` lists these under version control:

```
artifacts/api-server/uploads/pdfs/136-30th-ave-full-site-readiness.pdf
artifacts/api-server/uploads/pdfs/136-30th-site-readiness.pdf
artifacts/api-server/uploads/screenshots/report_1779976971323/frame_1.jpg
artifacts/api-server/uploads/screenshots/report_1779976971323/frame_2.jpg
artifacts/api-server/uploads/screenshots/report_1779976971323/frame_3.jpg
artifacts/api-server/uploads/screenshots/report_1779978053822/frame_1.jpg
artifacts/api-server/uploads/screenshots/report_1779978053822/frame_2.jpg
```

These are real photographs and generated reports from a client's construction
site, committed in `8322b1c` and `8d39e9f`. The working tree's `.gitignore`
already carries the correct rule — but it is **uncommitted**, and a `.gitignore`
rule does not untrack files that are already tracked:

```
# .gitignore:56-57 (present in the working tree, not yet committed)
# Runtime uploads: client jobsite video frames and generated PDFs
artifacts/api-server/uploads/
```

`replit.md:38` claims this directory is "not committed" — which is currently
false. `plans/010` corrects that document.

The repository is **private** (`gh repo view` reports `PRIVATE`), which is why
this is P3 rather than urgent, and why this plan does not rewrite history.

### 2. Three declared dependencies are never imported

```json
// artifacts/api-server/package.json:15,18,19
"cookie-parser": "^1.4.7",
"ffmpeg-static": "^5.3.0",
"fluent-ffmpeg": "^2.1.3",
```

`grep -rn "cookie-parser\|fluent-ffmpeg\|ffmpeg-static" artifacts/api-server/src`
returns **no matches**. Their `@types/*` counterparts are likewise unused:

```json
// artifacts/api-server/package.json:29,32
"@types/cookie-parser": "^1.4.10",
"@types/fluent-ffmpeg": "^2.1.28",
```

`ffmpeg-static` is the exception — `plans/008` adopts it deliberately. It must
**not** be removed. See step 2.

### 3. `rel` typo disables `noopener`

```tsx
// artifacts/site-readiness/src/pages/report-detail.tsx:70
<a href={report.pdf_url} target="_blank" rel="norenoopener noreferrer">
```

`norenoopener` is not a recognized link type, so the browser ignores it and only
`noreferrer` applies. Modern browsers imply `noopener` when `noreferrer` is
present, so the practical exposure today is nil — but the token is plainly a
typo, and relying on that implication is not something to leave in place
deliberately.

### 4. Raw interpolated SQL where Drizzle has a builder

```ts
// artifacts/api-server/src/routes/reports.ts:85-94
if (reportIds.length > 0) {
  const counts = await db
    .select({ reportId: findingsTable.reportId, cnt: count() })
    .from(findingsTable)
    .where(sql`${findingsTable.reportId} = ANY(${sql.raw(`ARRAY[${reportIds.join(",")}]`)})`)
    .groupBy(findingsTable.reportId);
```

**This is not a live SQL injection.** `reportIds` comes from
`reports.map((r) => r.id)` at line 82, where `id` is a Postgres `serial` — always
an integer, never user-controlled. The problem is that `sql.raw` disables the
parameterization that makes that safety automatic, so the code's correctness
depends on a fact about the data that is documented nowhere. Drizzle ships
`inArray` for exactly this.

### Repo conventions to match

- **Drizzle query builder over raw SQL.** Every other query in the file uses the
  builder — `eq`, `desc`, `count`, `.groupBy`. `inArray` comes from the same
  `drizzle-orm` import already present at `reports.ts:8`.
- **pnpm only.** Root `package.json:6` `preinstall` hard-fails other package
  managers.
- **Conventional Commits** for messages.

## Commands you will need

| Purpose         | Command                                              | Expected on success |
|-----------------|------------------------------------------------------|---------------------|
| Install         | `pnpm install`                                       | exit 0              |
| Typecheck all   | `pnpm run typecheck`                                 | exit 0, no errors   |
| Typecheck api   | `pnpm --filter @workspace/api-server run typecheck`  | exit 0, no errors   |
| Typecheck web   | `pnpm --filter @workspace/site-readiness run typecheck` | exit 0, no errors |
| Tests           | `pnpm run test`                                      | all pass            |
| Build api       | `pnpm --filter @workspace/api-server run build`      | exit 0              |

## Scope

**In scope**:
- `.gitignore` — commit the already-present uploads rule
- `artifacts/api-server/uploads/**` — untrack (remove from the index, keep on disk)
- `artifacts/api-server/package.json` — remove `cookie-parser`, `fluent-ffmpeg`, and their `@types/*`
- `artifacts/site-readiness/src/pages/report-detail.tsx` — line 70 only
- `artifacts/api-server/src/routes/reports.ts` — lines 85-94 only
- `pnpm-lock.yaml` — regenerated

**Out of scope** (do NOT touch, even though they look related):
- **`ffmpeg-static`.** `plans/008` adopts it. Removing it breaks that plan.
- **Rewriting git history.** The operator explicitly chose untrack-going-forward
  over a `git-filter-repo` purge. Do not run any history-rewriting command. The
  blobs remain reachable in history and that is the accepted decision.
- Deleting the files from disk. `git rm --cached` only. The PDFs and frames are
  useful local test fixtures.
- The frontend's `devDependencies`-only layout (`artifacts/site-readiness/package.json`
  declares `react`, `wouter` etc. as devDependencies). It is unconventional but
  harmless for a Vite-bundled app, and changing it churns the lockfile for no
  behavioral gain.
- Other `pnpm audit` advisories. `plans/002` covers the one that matters.
- `artifacts/mockup-sandbox/` — scratch artifact.

## Git workflow

- Branch: `advisor/009-hygiene-batch`
- Commit style: Conventional Commits. **Commit each step separately** — these are
  four unrelated changes and a reviewer should be able to read them apart:
  - `chore: untrack client jobsite uploads from version control`
  - `chore(api-server): remove unused cookie-parser and fluent-ffmpeg deps`
  - `fix(site-readiness): correct rel="noopener noreferrer" typo`
  - `refactor(api-server): use drizzle inArray instead of raw SQL array`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Untrack the client media

First confirm the `.gitignore` rule is present in the working tree:

```
grep -n "uploads" .gitignore
```

Expected: a match on `artifacts/api-server/uploads/`. If absent, add the rule
(with the comment shown in "Current state") before proceeding.

Then remove the files from the index while leaving them on disk:

```
git rm -r --cached artifacts/api-server/uploads
```

**Verify**:
- `git ls-files artifacts/api-server/uploads` → **no output**.
- `ls artifacts/api-server/uploads/pdfs` → still lists the two PDFs (files kept
  on disk).
- `git status --short artifacts/api-server/uploads` → shows only deletions from
  the index, and the path does not appear as untracked (the ignore rule covers it).

Commit `.gitignore` together with this removal so a fresh clone never re-adds them.

### Step 2: Remove the genuinely unused dependencies

**Before touching anything, check whether `plans/008` has landed:**

```
grep -n "ffmpeg-static" artifacts/api-server/src/lib/frame-extractor.ts
```

- **If it returns a match** — `008` has landed and `ffmpeg-static` is in use.
  Remove only `cookie-parser`, `fluent-ffmpeg`, `@types/cookie-parser`, and
  `@types/fluent-ffmpeg`.
- **If it returns nothing** — `008` has not landed. **Still remove only those
  four.** Leave `ffmpeg-static` in place regardless; `008` is queued to adopt it,
  and removing it now would force that plan to re-add it.

Re-verify nothing imports what you are about to delete:

```
grep -rn "cookie-parser\|fluent-ffmpeg" artifacts/ lib/ scripts/ --include=*.ts --include=*.tsx --include=*.mjs
```

Expected: no matches.

Remove the four entries from `artifacts/api-server/package.json` and run
`pnpm install`.

**Verify**:
- `grep -c "cookie-parser\|fluent-ffmpeg" artifacts/api-server/package.json` → 0.
- `grep -c "ffmpeg-static" artifacts/api-server/package.json` → 1 (still present).
- `pnpm install` → exit 0.
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `pnpm --filter @workspace/api-server run build` → exit 0. This is the important
  one: the esbuild bundle is where a missed runtime import would surface.

### Step 3: Fix the `rel` typo

In `artifacts/site-readiness/src/pages/report-detail.tsx`, line 70, change
`rel="norenoopener noreferrer"` to `rel="noopener noreferrer"`.

**Verify**:
- `grep -rn "norenoopener" artifacts/site-readiness/src` → **no matches**.
- `pnpm --filter @workspace/site-readiness run typecheck` → exit 0.

Note: `grep -rn "norenoopener" artifacts/` will still match
`artifacts/site-readiness/dist/` if a stale build exists there. `dist` is
gitignored — ignore those matches, or delete the stale build directory.

### Step 4: Replace the raw SQL with `inArray`

In `artifacts/api-server/src/routes/reports.ts`:

1. Add `inArray` to the existing `drizzle-orm` import on line 8:
   ```ts
   import { eq, desc, count, sql, inArray } from "drizzle-orm";
   ```
2. Replace the `.where(...)` clause at line 89 with:
   ```ts
   .where(inArray(findingsTable.reportId, reportIds))
   ```
3. Check whether `sql` is still used anywhere else in the file
   (`grep -n "sql\`" artifacts/api-server/src/routes/reports.ts`). If it is not,
   drop `sql` from the import to keep it honest.

Leave the surrounding `if (reportIds.length > 0)` guard in place — `inArray` with
an empty array is a footgun in several ORM versions, and the guard is correct
regardless.

**Verify**:
- `grep -n "sql.raw" artifacts/api-server/src/routes/reports.ts` → **no matches**.
- `grep -n "inArray" artifacts/api-server/src/routes/reports.ts` → matches on the
  import and the `.where`.
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `pnpm run test` → all pass.

## Test plan

**No new tests.** All four changes are either non-code (untracking files, editing
a manifest) or single-expression substitutions whose correctness is established
by the type checker and the build:

- Step 1 is verified by `git ls-files`.
- Step 2 is verified by `typecheck` plus `build` — an unused dependency that was
  secretly used would fail the esbuild bundle.
- Step 3 is verified by `grep` plus `typecheck`.
- Step 4 is verified by `typecheck`; `inArray` produces the same
  `report_id = ANY($1)` predicate with a bound parameter instead of an
  interpolated literal.

The existing suite from plan `001` must keep passing — that is the regression
gate. Writing a test for `inArray` would be testing Drizzle, not this codebase.

Behavioral verification of step 4 (that the reports list still shows correct
finding counts) needs a live database and belongs with the integration-test work
noted in `plans/007`. State that gap in your report.

## Done criteria

ALL must hold:

- [ ] `git ls-files artifacts/api-server/uploads` returns no output
- [ ] `ls artifacts/api-server/uploads/pdfs` still lists the PDF files on disk
- [ ] `grep -n "artifacts/api-server/uploads" .gitignore` returns a match, and `.gitignore` is staged/committed
- [ ] `grep -c "cookie-parser\|fluent-ffmpeg" artifacts/api-server/package.json` returns 0
- [ ] `grep -c "ffmpeg-static" artifacts/api-server/package.json` returns 1
- [ ] `grep -rn "norenoopener" artifacts/site-readiness/src` returns no matches
- [ ] `grep -n "sql.raw" artifacts/api-server/src/routes/reports.ts` returns no matches
- [ ] `pnpm run typecheck` exits 0
- [ ] `pnpm --filter @workspace/api-server run build` exits 0
- [ ] `pnpm run test` exits 0
- [ ] `git log --oneline` shows four separate commits for this plan
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `grep` finds an import of `cookie-parser` or `fluent-ffmpeg` anywhere in
  `artifacts/` or `lib/`. The dependency is live and removing it breaks the build.
- `pnpm --filter @workspace/api-server run build` fails after step 2. Bundling
  interactions in this repo are known to be delicate (`replit.md:42` documents the
  pdfkit/fontkit case) — report rather than guessing.
- Any instruction appears to require rewriting git history. The operator chose
  untrack-only; escalate instead.
- `inArray` is not exported by the installed `drizzle-orm` version.
- The `sql.raw` expression at `reports.ts:89` does not match the excerpt above.

## Maintenance notes

- **The committed blobs remain in git history.** That is the accepted decision
  (private repo, small team). If the repository is ever made public or handed to
  a third party, this becomes a real exposure and a `git-filter-repo` purge —
  with the force-push and re-clone it implies — is the follow-up. Record the
  decision so it is not rediscovered as a surprise.
- After step 1, generated PDFs and frames stay local to each developer. Anyone who
  needs a shared fixture should get one from ClickUp card `86bazmcy5`
  ("CLIENT: Test site inspection video from the field"), not from git.
- Step 4 removes the last `sql.raw` in the codebase. If one reappears in review,
  the question to ask is whether the interpolated values can ever originate from a
  request — here they could not, but that was invisible from the code.
- A reviewer should confirm `ffmpeg-static` survived step 2, and that
  `git rm --cached` (not `git rm`) was used so the files remain on disk.
