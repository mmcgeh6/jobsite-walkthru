# Plan 006: Validate the Gemini response instead of casting it

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- artifacts/api-server/src/lib/gemini.ts artifacts/api-server/src/routes/reports.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/001-verification-baseline.md` (test harness), `plans/003-json-error-contract.md` (so a validation failure surfaces as JSON, not HTML)
- **Category**: bug
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

The entire report — every finding, status, action item, and the text that ends up
in a PDF sent to a client's General Contractor — comes from a model response that
is parsed and **type-asserted** with no runtime validation:

```ts
const result = JSON.parse(text) as GeminiReportResult;
```

A `as` cast tells the compiler to stop checking; it verifies nothing at runtime.
If the model returns a partial object, an unexpected status string, or a finding
missing `location`, TypeScript is satisfied and the bad data flows straight into
`db.insert(findingsTable)` — where `location`, `title`, and `description` are
`notNull` columns — producing a database error two layers away from the cause,
surfaced to the PM as a generic 500 after they waited several minutes for the
analysis.

The repository already has the right tool for this everywhere else: Zod is a
dependency of `lib/db` and `lib/api-zod`, `drizzle-zod` generates insert schemas
in `lib/db/src/schema/reports.ts:33-34`, and `artifacts/api-server/src/routes/health.ts:8`
validates even its trivial response. The reports path is the one place that skips
it — and it is the one place where the input is untrusted model output.

There is a second defect on the same code path. Screenshot filenames are built
from a model-supplied integer:

```ts
const screenshotFilename = `frame_${finding.id}.jpg`;
```

Nothing constrains `finding.id` to be unique. If the model emits two findings
with `id: 1`, the second frame overwrites the first and two findings silently
share one image.

## Current state

- `artifacts/api-server/src/lib/gemini.ts` — the response schema sent to the API,
  and the unchecked parse of what comes back:
  ```ts
  // artifacts/api-server/src/lib/gemini.ts:15-44 (abridged — the shape to mirror in Zod)
  const RESPONSE_SCHEMA = {
    type: "object",
    properties: {
      project_name: { type: "string", nullable: true },
      walkthrough_date: { type: "string", nullable: true },
      summary: { type: "string" },
      overall_status: { type: "string", enum: ["NOT READY", "PARTIALLY READY", "READY"] },
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "integer" },
            timestamp: { type: "string" },
            title: { type: "string" },
            location: { type: "string" },
            description: { type: "string" },
            status: { type: "string", enum: ["NOT READY", "NEEDS ATTENTION", "READY"] },
            trade: { type: "string", nullable: true },
          },
          required: ["id", "timestamp", "title", "location", "description", "status"],
        },
      },
      action_items_for_gc: { type: "array", items: { type: "string" } },
    },
    required: ["summary", "overall_status", "findings", "action_items_for_gc"],
  };
  ```
  ```ts
  // artifacts/api-server/src/lib/gemini.ts:124-139
  const text = response.text;
  logger.info({ textLength: text?.length }, "Received response from Gemini");

  if (!text) {
    throw new Error("Empty response from Gemini");
  }

  const result = JSON.parse(text) as GeminiReportResult;

  try {
    await ai.files.delete({ name: uploadedFile.name! });
  } catch (err) {
    logger.warn({ err }, "Failed to delete uploaded Gemini file");
  }

  return result;
  ```

- The hand-written interfaces the cast pretends to guarantee:
  ```ts
  // artifacts/api-server/src/lib/gemini.ts:46-63
  export interface GeminiFinding {
    id: number;
    timestamp: string;
    title: string;
    location: string;
    description: string;
    status: "NOT READY" | "NEEDS ATTENTION" | "READY";
    trade: string | null;
  }

  export interface GeminiReportResult {
    project_name: string | null;
    walkthrough_date: string | null;
    summary: string;
    overall_status: "NOT READY" | "PARTIALLY READY" | "READY";
    findings: GeminiFinding[];
    action_items_for_gc: string[];
  }
  ```

- The model-controlled filename:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:141-149
  const findingsWithScreenshots = geminiResult.findings.map((finding) => {
    const screenshotFilename = `frame_${finding.id}.jpg`;
    const screenshotPath = path.join(reportScreenshotsDir, screenshotFilename);
    const result = extractFrame(tempVideoPath, finding.timestamp, screenshotPath, videoDuration);
    return {
      ...finding,
      screenshotPath: result.success ? screenshotPath : null,
    };
  });
  ```

- The `notNull` columns that a malformed finding would violate:
  ```ts
  // lib/db/src/schema/reports.ts:17-30
  export const findingsTable = pgTable("findings", {
    id: serial("id").primaryKey(),
    reportId: integer("report_id").notNull().references(() => reportsTable.id, { onDelete: "cascade" }),
    findingOrder: integer("finding_order").notNull(),
    timestamp: text("timestamp").notNull(),
    title: text("title").notNull(),
    location: text("location").notNull(),
    description: text("description").notNull(),
    status: text("status").notNull(),
    trade: text("trade"),
    screenshotPath: text("screenshot_path"),
  });
  ```

### Repo conventions to match

- **Zod is imported as `zod/v4`**, not `zod`. See `lib/db/src/schema/reports.ts:3`:
  `import { z } from "zod/v4";`. Use the same import specifier — mixing the two
  entry points in one process causes confusing type mismatches.
- **Validate at the boundary, then trust inside.** `routes/health.ts:8` does
  `HealthCheckResponse.parse({ status: "ok" })`. Follow that: parse once where
  data enters, and let the parsed type flow onward.
- **Derive types from schemas rather than declaring both.**
  `lib/db/src/schema/reports.ts:36` does `export type InsertReport = z.infer<typeof insertReportSchema>;`.
  Do the same here so the interface and the validator cannot drift apart.
- **Logging is pino**: `logger.warn({ err }, "static message")`.

## Commands you will need

| Purpose    | Command                                              | Expected on success |
|------------|------------------------------------------------------|---------------------|
| Install    | `pnpm install`                                       | exit 0              |
| Typecheck  | `pnpm --filter @workspace/api-server run typecheck`  | exit 0, no errors   |
| Tests      | `pnpm --filter @workspace/api-server run test`       | all pass            |
| All tests  | `pnpm run test`                                      | all pass            |

## Scope

**In scope**:
- `artifacts/api-server/src/lib/gemini.ts` — add the Zod schema, replace the cast, derive the types
- `artifacts/api-server/src/lib/gemini.test.ts` — extend (created by `plans/004`; create it if `004` has not landed)
- `artifacts/api-server/src/routes/reports.ts` — use the array index for the screenshot filename (lines 141-149 only)

**Out of scope** (do NOT touch, even though they look related):
- `RESPONSE_SCHEMA` (the JSON Schema sent to the Gemini API at `gemini.ts:15-44`).
  It stays as-is. It tells the model what to produce; the new Zod schema checks
  what actually arrived. They are two different jobs and collapsing them into one
  generated artifact is a refactor for another day.
- `SYSTEM_PROMPT`. Prompt tuning belongs to ClickUp card `86bb0vkrm`.
- The database insert logic at `reports.ts:151-175`. Making it transactional is
  `plans/007`; doing both at once makes each harder to verify.
- `lib/api-zod/` and `lib/api-spec/openapi.yaml`. This validates an *upstream*
  response, not the API's own contract.
- Retrying or repairing an invalid response. Deciding what to do when the model
  returns garbage — retry, partial-accept, fail — is a product call. This plan
  fails loudly and cleanly; that is the prerequisite for any smarter policy.

## Git workflow

- Branch: `advisor/006-validate-gemini-output`
- Commit style: Conventional Commits, e.g.
  `fix(api-server): validate the Gemini response with Zod instead of casting`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add `zod` to the api-server package

Check whether `zod` is already resolvable from `artifacts/api-server`. It is a
dependency of `@workspace/db` and `@workspace/api-zod`, but pnpm does not hoist
by default (`.npmrc` sets `auto-install-peers=false`), so it must be declared
directly.

Add to `artifacts/api-server/package.json` dependencies, matching how the other
packages declare it — `lib/db/package.json` uses `"zod": "catalog:"`. Use
`"zod": "catalog:"` so the version stays pinned with the rest of the workspace.

**Verify**: `pnpm install` → exit 0, then
`node -e "require.resolve('zod')" ` from `artifacts/api-server` resolves, or
simply proceed to step 2 and let `typecheck` confirm the import resolves.

### Step 2: Define the Zod schema and derive the types

In `artifacts/api-server/src/lib/gemini.ts`, add `import { z } from "zod/v4";`
and define schemas mirroring `RESPONSE_SCHEMA`:

```ts
const GeminiFindingSchema = z.object({
  id: z.number().int(),
  timestamp: z.string(),
  title: z.string(),
  location: z.string(),
  description: z.string(),
  status: z.enum(["NOT READY", "NEEDS ATTENTION", "READY"]),
  trade: z.string().nullable().default(null),
});

const GeminiReportResultSchema = z.object({
  project_name: z.string().nullable().default(null),
  walkthrough_date: z.string().nullable().default(null),
  summary: z.string(),
  overall_status: z.enum(["NOT READY", "PARTIALLY READY", "READY"]),
  findings: z.array(GeminiFindingSchema),
  action_items_for_gc: z.array(z.string()),
});
```

The `.default(null)` on the three optional fields matters: `RESPONSE_SCHEMA` does
not list them in `required`, so the model may omit them entirely. Without the
default, validation would reject a legitimately-shaped response.

Then **replace** the two hand-written interfaces with inferred types, keeping the
same exported names so no downstream import changes:

```ts
export type GeminiFinding = z.infer<typeof GeminiFindingSchema>;
export type GeminiReportResult = z.infer<typeof GeminiReportResultSchema>;
```

`artifacts/api-server/src/lib/pdf-generator.ts:5` imports both of these — keeping
the names identical is what makes this a drop-in change.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0. If
`pdf-generator.ts` now reports errors, the inferred type differs from the old
interface; reconcile the schema to match the interface, not the other way around.

### Step 3: Replace the cast with a parse

Change `gemini.ts:131` from the cast to a validating parse. Keep the Gemini file
cleanup running regardless of whether validation succeeds — the uploaded file
should not be orphaned on the API side just because the response was malformed.
Restructure so the cleanup happens before the throw:

```ts
let parsed: unknown;
try {
  parsed = JSON.parse(text);
} catch (err) {
  logger.error({ err, textLength: text.length }, "Gemini returned non-JSON output");
  throw new Error("Gemini returned a malformed response");
}

const validation = GeminiReportResultSchema.safeParse(parsed);
if (!validation.success) {
  logger.error(
    { issues: validation.error.issues },
    "Gemini response failed schema validation",
  );
  throw new Error("Gemini returned a response in an unexpected shape");
}

const result = validation.data;
```

Two things are deliberate here:

- **`safeParse`, not `parse`** — so the failure is logged with the specific
  issues before an error is thrown. `validation.error.issues` names the exact
  failing paths, which is the difference between a five-minute and a five-hour
  diagnosis.
- **The thrown messages are generic.** The plan `003` error middleware returns a
  fixed "Internal server error" for 500s, but `routes/reports.ts:215-218` catches
  this error first and puts `err.message` in the response body. So these strings
  do reach the client — keep them free of raw model output.

Do **not** log the full response text at error level. It can be tens of
kilobytes of client site data. `textLength` and the Zod issues are enough.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 4: Stop trusting the model's id for filenames

In `artifacts/api-server/src/routes/reports.ts`, use the array index rather than
`finding.id` for the screenshot filename:

```ts
const findingsWithScreenshots = geminiResult.findings.map((finding, idx) => {
  const screenshotFilename = `frame_${idx + 1}.jpg`;
  ...
});
```

`idx + 1` (not `idx`) keeps the existing 1-based naming, which matters because
`reports.ts:328` validates incoming filenames against `/^frame_\d+\.jpg$/` and
existing files on disk are `frame_1.jpg`, `frame_2.jpg`, `frame_3.jpg`.

This also aligns the filename with `findingOrder`, which is already computed as
`idx + 1` at `reports.ts:166` — so the screenshot number and the persisted
finding order finally agree.

**Verify**:
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `grep -n 'frame_\${' artifacts/api-server/src/routes/reports.ts` → shows
  `frame_${idx + 1}.jpg`, with no reference to `finding.id`.

### Step 5: Test the validator

Extend `artifacts/api-server/src/lib/gemini.test.ts` (created by `plans/004`).
Export `GeminiReportResultSchema` from `gemini.ts` so the test can exercise it
directly.

Cases:

| Input | Expected | Why |
|---|---|---|
| A complete, well-formed response object | `success: true` | happy path |
| Same, with `project_name`/`walkthrough_date`/`trade` omitted | `success: true`, those fields `null` | the `.default(null)` behavior — these are not in `required` |
| A finding missing `location` | `success: false` | the exact case that would hit a `notNull` column |
| `overall_status: "MOSTLY READY"` | `success: false` | invented enum value |
| `findings: "none"` (wrong type) | `success: false` | wrong type where an array is required |
| `{}` | `success: false` | empty object |

Assert on `validation.success` and, for at least one failure, that
`validation.error.issues[0].path` names the offending field — that is what makes
the log line useful.

**Verify**: `pnpm --filter @workspace/api-server run test` → all pass, 6 new tests.

## Test plan

- Extend `artifacts/api-server/src/lib/gemini.test.ts` with the 6 schema cases
  above, in a new `describe("GeminiReportResultSchema")` block alongside the
  existing `resolveVideoMimeType` block from `plans/004`.
- Structural pattern to follow: the same file's existing tests, or
  `artifacts/api-server/src/lib/frame-extractor.test.ts` from plan `001`.
- Deliberately **not** tested: `analyzeVideo` end to end (it uploads to the Gemini
  Files API and polls for minutes), and the screenshot-filename change at
  `reports.ts:141` (the route reaches Postgres, Gemini, and ffmpeg). The filename
  change is verified by the `grep` in the done criteria instead. Note both gaps in
  your report.
- Verification: `pnpm run test` → all pass, 6 new tests.

## Done criteria

ALL must hold:

- [ ] `grep -n "as GeminiReportResult" artifacts/api-server/src/lib/gemini.ts` returns no matches
- [ ] `grep -n "safeParse" artifacts/api-server/src/lib/gemini.ts` returns a match
- [ ] `grep -n 'from "zod/v4"' artifacts/api-server/src/lib/gemini.ts` returns a match (not `from "zod"`)
- [ ] `grep -n "finding.id" artifacts/api-server/src/routes/reports.ts` shows no use in a filename
- [ ] `pnpm --filter @workspace/api-server run typecheck` exits 0
- [ ] `pnpm run test` exits 0 with 6 new passing tests
- [ ] `git status` shows changes only to the in-scope files plus `pnpm-lock.yaml`
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Replacing the interfaces with `z.infer` breaks
  `artifacts/api-server/src/lib/pdf-generator.ts` in a way that cannot be fixed by
  adjusting the Zod schema to match the original interface. That would mean the
  two had already drifted and reconciling them is a decision, not a mechanical fix.
- `zod/v4` does not resolve from `artifacts/api-server` after adding the
  dependency. Do not fall back to importing plain `zod` — the version mismatch
  would be worse than the current state.
- You find that `RESPONSE_SCHEMA` and the interfaces already disagree about a
  field (for instance a field required in one and optional in the other). Report
  which, rather than guessing which is authoritative.
- Making the schema strict causes a real recorded Gemini response to fail
  validation. That means the model's actual output shape differs from what
  `RESPONSE_SCHEMA` claims, which is a finding in itself.

## Maintenance notes

- **`RESPONSE_SCHEMA` and `GeminiReportResultSchema` must be edited together.**
  They describe the same contract from two sides. Anyone changing what the model
  is asked to return has to update both, and there is nothing in the build that
  enforces it — call it out in review.
- This plan makes malformed model output fail *fast and legibly*. It does not
  decide what should happen next. Retry-on-invalid is the obvious follow-up and
  fits naturally into ClickUp card `86bb0vkhw` ("Async report generation with
  status polling"), where a background job can retry without a user waiting on an
  open HTTP connection.
- Validation runs after the video upload and analysis have already been paid for.
  A failure here means a wasted Gemini call — which is another argument for the
  retry policy above rather than for loosening the schema.
- A reviewer should check that no raw model output reaches a log line or an HTTP
  response, and that `zod/v4` (not `zod`) is the import specifier.
