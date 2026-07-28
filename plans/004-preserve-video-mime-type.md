# Plan 004: Send the real video MIME type to Gemini instead of hardcoding mp4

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

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/001-verification-baseline.md` (for the test harness)
- **Category**: bug
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

`analyzeVideo` hardcodes `video/mp4` in three places, regardless of what was
actually uploaded. Meanwhile the upload filter accepts **any** `video/*` type,
and the UI explicitly advertises MOV support ("MP4, MOV up to 500MB"). The
product's actual users are project managers filming walkthroughs on phones, and
iPhones record `.mov` (QuickTime) by default — so the most likely real-world
upload is precisely the one that gets mislabeled.

Mislabeling the container to a multimodal API is not benign: it either fails
outright with an opaque error that surfaces to the PM as a generic 500, or the
model decodes something it was told is a different format. Either way the failure
is invisible from the outside and expensive to diagnose in the field.

This is worth fixing **before** ClickUp card `86bb0vkrm` ("Field testing with
real footage"), because that card runs Garrett's real job-site video through the
pipeline. If that video is a `.mov`, this bug is what the field test will hit
first, and it would be diagnosed as a prompt or extraction problem rather than a
one-line MIME bug.

## Current state

- `artifacts/api-server/src/routes/reports.ts` — the upload filter accepts every
  video subtype:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:27-33
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("video/")) {
      cb(null, true);
    } else {
      cb(new Error("Only video files are accepted"));
    }
  },
  ```
  The multer file object carries the browser-supplied `mimetype` and the original
  filename, but the route passes **only the temp path** onward:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:117-130
  const videoFile = req.file;
  if (!videoFile) {
    res.status(400).json({ error: "No video file uploaded" });
    return;
  }

  const projectName = (req.body.project_name as string | undefined) ?? null;
  const tempVideoPath = videoFile.path;
  const reportScreenshotsDir = path.join(SCREENSHOTS_DIR, `report_${Date.now()}`);

  try {
    req.log.info({ projectName, videoSize: videoFile.size }, "Starting report generation");

    const geminiResult = await analyzeVideo(tempVideoPath);
  ```
  Note `videoFile.mimetype` and `videoFile.originalname` are available here and
  currently discarded.

- `artifacts/api-server/src/lib/gemini.ts` — the three hardcoded sites:
  ```ts
  // artifacts/api-server/src/lib/gemini.ts:67-79
  export async function analyzeVideo(videoPath: string): Promise<GeminiReportResult> {
    logger.info({ videoPath }, "Uploading video to Gemini Files API");

    const videoBuffer = fs.readFileSync(videoPath);
    const videoBlob = new Blob([videoBuffer], { type: "video/mp4" });

    const uploadedFile = await ai.files.upload({
      file: videoBlob,
      config: {
        mimeType: "video/mp4",
        displayName: path.basename(videoPath),
      },
    });
  ```
  ```ts
  // artifacts/api-server/src/lib/gemini.ts:108-116
            {
              fileData: {
                fileUri: fileInfo.uri!,
                mimeType: "video/mp4",
              },
            },
  ```
  Also note `displayName` is `path.basename(videoPath)` — a multer temp filename
  like `a1b2c3d4e5f6`, not the PM's original filename. That is a second, smaller
  defect fixed by the same change.

- The frontend contract the server is failing to honor:
  ```tsx
  // artifacts/site-readiness/src/pages/home.tsx:150
  <p className="text-sm font-mono text-muted-foreground mt-2">MP4, MOV up to 500MB</p>
  ```
  ```tsx
  // artifacts/site-readiness/src/pages/home.tsx:120
  accept="video/*"
  ```

### Repo conventions to match

- **Logging is pino.** Structured first argument, static message string:
  `logger.info({ mimeType }, "…")`. See `gemini.ts:68` for the existing style in
  this exact file.
- **Explicit interfaces for cross-module data.** `gemini.ts:46-63` defines
  `GeminiFinding` and `GeminiReportResult` rather than inlining shapes. If you
  introduce a parameter object, give it a named exported interface in the same
  style.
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
- `artifacts/api-server/src/lib/gemini.ts` — accept and propagate the MIME type
- `artifacts/api-server/src/routes/reports.ts` — pass the uploaded file's MIME type and original name (this call site only, lines 128–130)
- `artifacts/api-server/src/lib/gemini.test.ts` (create)

**Out of scope** (do NOT touch, even though they look related):
- `fs.readFileSync` at `gemini.ts:70`. Buffering the whole video into memory is a
  real separate problem, but changing the upload mechanism at the same time as
  the MIME type makes both harder to verify. It is also partly overtaken by
  ClickUp card `86bb0vkgf` ("Video compression before upload"), which will rework
  this path. Leave the `readFileSync`/`Blob` structure exactly as it is and only
  change the `type` argument.
- The `fileFilter` in `reports.ts:27-33`. Widening or narrowing accepted formats
  is a product decision, not part of this fix.
- The `SYSTEM_PROMPT` and `RESPONSE_SCHEMA` in `gemini.ts`. Prompt tuning belongs
  to ClickUp card `86bb0vkrm`.
- `artifacts/site-readiness/` — the frontend already sends the right type; it is
  the server that discards it.

## Git workflow

- Branch: `advisor/004-preserve-video-mime-type`
- Commit style: Conventional Commits, e.g.
  `fix(api-server): forward the uploaded video's MIME type to Gemini`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Widen the `analyzeVideo` signature

Change `analyzeVideo` in `artifacts/api-server/src/lib/gemini.ts` to take a
single options object instead of a bare path. Export a named interface for it,
matching the file's existing style:

```ts
export interface AnalyzeVideoInput {
  /** Absolute path to the uploaded video on local disk. */
  videoPath: string;
  /** MIME type as reported by the upload, e.g. "video/quicktime". */
  mimeType: string;
  /** The uploader's original filename, used only as a Gemini display name. */
  displayName: string;
}

export async function analyzeVideo(input: AnalyzeVideoInput): Promise<GeminiReportResult> {
```

Then replace all three hardcoded sites with `input.mimeType`:
- `new Blob([videoBuffer], { type: input.mimeType })` (was line 71)
- `config: { mimeType: input.mimeType, displayName: input.displayName }` (was lines 74-78)
- `fileData: { fileUri: fileInfo.uri!, mimeType: input.mimeType }` (was lines 109-112)

Add a **normalization guard** before the upload. Browsers are inconsistent about
QuickTime: some send `video/quicktime`, some send `video/mov`, and a few send
`application/octet-stream` for `.mov` files dragged from certain sources. Handle
it explicitly rather than passing whatever arrives straight through:

```ts
const SUPPORTED_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
  "video/mpeg",
  "video/3gpp",
]);

// Some browsers report .mov as video/mov; Gemini expects video/quicktime.
const MIME_ALIASES: Record<string, string> = {
  "video/mov": "video/quicktime",
  "video/x-quicktime": "video/quicktime",
};
```

Resolve the alias, then: if the result is not in `SUPPORTED_VIDEO_MIME_TYPES`,
log a warning with the received value and fall back to `"video/mp4"` — preserving
today's behavior for anything unrecognized rather than newly failing uploads that
currently work. Do not throw.

```ts
logger.warn({ receivedMimeType: input.mimeType }, "Unrecognized video MIME type, falling back to video/mp4");
```

Update the existing log line at `gemini.ts:68` to include the resolved type:
`logger.info({ videoPath: input.videoPath, mimeType: resolved }, "Uploading video to Gemini Files API")`.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → fails, with an
error at `artifacts/api-server/src/routes/reports.ts:130` about the argument type.
That failure is expected and proves the only call site is the one you are about
to fix. If it reports errors at *other* call sites, STOP — there is a caller this
plan did not account for.

### Step 2: Fix the call site

In `artifacts/api-server/src/routes/reports.ts`, change line 130 from:

```ts
const geminiResult = await analyzeVideo(tempVideoPath);
```

to pass the multer file's real metadata:

```ts
const geminiResult = await analyzeVideo({
  videoPath: tempVideoPath,
  mimeType: videoFile.mimetype,
  displayName: videoFile.originalname,
});
```

Also add `mimeType` to the existing start-of-generation log at line 128 so the
uploaded type is visible in production logs from the first line:

```ts
req.log.info(
  { projectName, videoSize: videoFile.size, mimeType: videoFile.mimetype },
  "Starting report generation",
);
```

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 3: Extract the resolver and test it

The MIME resolution logic from step 1 is the part worth testing, and it should
not require a network call to exercise. Export it from `gemini.ts` as a pure
function:

```ts
export function resolveVideoMimeType(received: string): string
```

and call it from `analyzeVideo`. Exporting a helper purely for testability is
acceptable here — it is genuinely a standalone rule, and this file otherwise has
no seam for a test.

Create `artifacts/api-server/src/lib/gemini.test.ts` covering:

| Input | Expected | Why |
|---|---|---|
| `"video/mp4"` | `"video/mp4"` | the common case, unchanged |
| `"video/quicktime"` | `"video/quicktime"` | iPhone recordings — the bug this plan fixes |
| `"video/mov"` | `"video/quicktime"` | browser alias normalization |
| `"video/webm"` | `"video/webm"` | Android/Chrome capture |
| `"application/octet-stream"` | `"video/mp4"` | unrecognized → documented fallback, does not throw |
| `""` | `"video/mp4"` | empty → fallback, does not throw |

Importing `gemini.ts` executes its module top level, which throws when
`GEMINI_API_KEY` is unset (`gemini.ts:6-9`). Plan `001` already sets a
placeholder for that in the vitest `env` config — confirm it is present before
writing the test. If plan `001` has not landed, set the same placeholder in this
test file's setup rather than blocking.

**Verify**: `pnpm --filter @workspace/api-server run test` → all pass, 6 new tests.

## Test plan

- New file: `artifacts/api-server/src/lib/gemini.test.ts`, 6 cases for
  `resolveVideoMimeType` as tabled above.
- Structural pattern to follow:
  `artifacts/api-server/src/lib/frame-extractor.test.ts` from plan `001` — same
  shape (pure function, table of input/expected, vitest `describe`/`it`).
- Deliberately **not** tested: `analyzeVideo` end to end. It uploads to the
  Gemini Files API and polls for minutes. Covering it means either a live API key
  in CI or a mock of the whole `@google/genai` client; neither is worth it for a
  MIME-type fix. Note this gap in your report.
- Verification: `pnpm run test` → all pass, 6 new tests.

## Done criteria

ALL must hold:

- [ ] `grep -n '"video/mp4"' artifacts/api-server/src/lib/gemini.ts` shows it only inside the fallback constant and the supported-types set — never as an argument to `Blob`, `files.upload`, or `fileData`
- [ ] `grep -n "analyzeVideo(" artifacts/api-server/src/routes/reports.ts` shows the object-argument call
- [ ] `grep -n "videoFile.mimetype" artifacts/api-server/src/routes/reports.ts` returns at least one match
- [ ] `pnpm --filter @workspace/api-server run typecheck` exits 0
- [ ] `pnpm run test` exits 0 with 6 new passing tests
- [ ] `git status` shows changes only to the three in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `pnpm --filter @workspace/api-server run typecheck` after step 1 reports
  `analyzeVideo` call sites **other than** `artifacts/api-server/src/routes/reports.ts:130`.
- `req.file` is no longer a multer file object carrying `mimetype` and
  `originalname` (i.e. the upload middleware changed).
- You conclude the fallback should throw instead of defaulting to `video/mp4`.
  That is a product decision about which uploads are rejected, and it needs the
  operator, not the executor.

## Maintenance notes

- `SUPPORTED_VIDEO_MIME_TYPES` is a snapshot of what the Gemini Files API accepts
  for video. It will drift. When ClickUp card `86bb0vkrm` (field testing) runs
  real footage, check the resolved `mimeType` in the logs against what actually
  succeeded, and correct the set from evidence rather than from documentation.
- The browser-supplied MIME type is **not** trustworthy — it comes from the
  client and describes intent, not content. This plan treats it as a hint with a
  safe fallback, which is right for choosing an API parameter. If it ever becomes
  a *security* decision (e.g. gating what gets stored or executed), it must be
  replaced with content sniffing.
- ClickUp card `86bb0vkgf` ("Video compression before upload") will rewrite this
  upload path. Whoever picks it up should preserve `resolveVideoMimeType` and
  make sure the *compressed* output's type is what gets sent, not the original's.
- A reviewer should confirm no `video/mp4` literal remains on a code path that
  reaches the Gemini API.
