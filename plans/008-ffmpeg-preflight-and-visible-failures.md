# Plan 008: Make missing ffmpeg fail loudly instead of silently producing photo-less reports

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- artifacts/api-server/src/lib/frame-extractor.ts artifacts/api-server/src/routes/reports.ts artifacts/api-server/package.json`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/001-verification-baseline.md` (test harness)
- **Category**: dx
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

Frame extraction shells out to `ffmpeg` and `ffprobe` from the system `PATH`, and
**both failure paths are swallowed**. `getVideoDuration` catches and returns `0`;
`extractFrame` catches and returns `{ success: false }`. The caller maps a failed
extraction to `screenshotPath: null` and carries on. The result: if the binaries
are missing, every report generates successfully with zero photographs, the PDF
renders with no images, the UI shows "No Image Available" on every finding, and
nothing — no error, no health check, no startup warning — indicates anything is
wrong.

This is not hypothetical. `which ffmpeg ffprobe` in the current development
environment returns nothing: **the binaries are not installed here**. Anyone
developing against this repo today gets photo-less reports and no explanation.

It is also directly relevant to work already scheduled. ClickUp card `86bb0vjq2`
("Scaffold Render deployment") carries the note *"ffmpeg needs to be available in
the Render environment"* — a manual reminder that this plan turns into an
enforced check. And card `86bb0vkrm` ("Field testing with real footage +
screenshot accuracy") calls screenshot capture *"the highest-risk area of the
whole project"*; that test is far harder to interpret if a missing binary is
indistinguishable from a bad timestamp.

There is a ready-made fix already paid for: `ffmpeg-static` is **already a
declared dependency** (`artifacts/api-server/package.json:18`) and is imported
nowhere. It ships a bundled ffmpeg binary, which removes the system dependency
entirely for the ffmpeg half.

## Current state

- `artifacts/api-server/src/lib/frame-extractor.ts` — both swallowed failures.
  This is the whole file's relevant portion:
  ```ts
  // artifacts/api-server/src/lib/frame-extractor.ts:16-58
  export function getVideoDuration(videoPath: string): number {
    try {
      const output = execSync(
        `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${videoPath}"`,
        { encoding: "utf8" }
      ).trim();
      return parseFloat(output);
    } catch {
      return 0;
    }
  }

  export function extractFrame(
    videoPath: string,
    timestamp: string,
    outputPath: string,
    videoDuration: number
  ): { success: boolean; note?: string } {
    const seconds = timestampToSeconds(timestamp);

    if (videoDuration > 0 && seconds > videoDuration) {
      const note = `Timestamp ${timestamp} is beyond video duration (${videoDuration.toFixed(0)}s) — frame skipped`;
      logger.warn({ timestamp, videoDuration }, note);
      return { success: false, note };
    }

    try {
      const dir = path.dirname(outputPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      execSync(
        `ffmpeg -ss ${seconds} -i "${videoPath}" -frames:v 1 -q:v 2 "${outputPath}" -y`,
        { stdio: "pipe" }
      );

      return { success: fs.existsSync(outputPath) };
    } catch (err) {
      logger.warn({ err, timestamp }, "ffmpeg frame extraction failed");
      return { success: false, note: `Frame extraction failed for timestamp ${timestamp}` };
    }
  }
  ```
  Note the bare `catch {}` in `getVideoDuration` — it does not even log.

- The caller, which discards every note and never counts failures:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:135-149
  const videoDuration = getVideoDuration(tempVideoPath);

  if (!fs.existsSync(reportScreenshotsDir)) {
    fs.mkdirSync(reportScreenshotsDir, { recursive: true });
  }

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
  **If `plans/006` has already landed**, line 141 will read
  `.map((finding, idx) =>` and line 142 `` `frame_${idx + 1}.jpg` ``. Either form
  is fine — this plan does not change the filename.

- The unused dependency that solves half the problem:
  ```json
  // artifacts/api-server/package.json:18
  "ffmpeg-static": "^5.3.0",
  ```
  `grep -rn "ffmpeg-static" artifacts/api-server/src` returns **no matches**.

- The startup entry point, where a preflight check belongs:
  ```ts
  // artifacts/api-server/src/index.ts:22-25
  app.listen(port, (err) => {
    if (err) { logger.error({ err }, "Error listening on port"); process.exit(1); }
    logger.info({ port }, "Server listening");
  });
  ```

- The documented (now stale) rationale for the current approach:
  > `replit.md:46` — "**ffmpeg from system PATH**: ffmpeg is available in the
  > Replit NixOS environment; no need for ffmpeg-static."

  That decision was correct **for Replit**. The project is migrating to Render
  (ClickUp Epic 1), and it was never true for local development. This plan
  supersedes it; `plans/010` updates `replit.md` to say so.

### Repo conventions to match

- **Logging is pino.** `logger.warn({ err }, "static message")` — structured
  first argument, static string second. See `frame-extractor.ts:38` and `:55`.
- **Fail fast on missing required configuration at startup.** The repo already
  does this in three places: `lib/db/src/index.ts:7-11` (DATABASE_URL),
  `artifacts/api-server/src/lib/gemini.ts:6-9` (GEMINI_API_KEY), and
  `artifacts/api-server/src/index.ts:6-10` (PORT). All throw at module load with
  an explicit message. Match that style — but see step 3 for why ffprobe warns
  rather than throws.
- **Functions return result objects, not exceptions, for expected failures** —
  `extractFrame` returns `{ success, note }`. Keep that shape.

## Commands you will need

| Purpose        | Command                                              | Expected on success |
|----------------|------------------------------------------------------|---------------------|
| Install        | `pnpm install`                                       | exit 0              |
| Typecheck      | `pnpm --filter @workspace/api-server run typecheck`  | exit 0, no errors   |
| Tests          | `pnpm --filter @workspace/api-server run test`       | all pass            |
| All tests      | `pnpm run test`                                      | all pass            |
| Check binaries | `which ffmpeg ffprobe`                               | (may print nothing — that is the point) |

## Scope

**In scope**:
- `artifacts/api-server/src/lib/frame-extractor.ts` — resolve the ffmpeg binary, add a preflight check, stop swallowing errors silently
- `artifacts/api-server/src/lib/frame-extractor.test.ts` — extend (created by plan `001`)
- `artifacts/api-server/src/index.ts` — call the preflight check at startup
- `artifacts/api-server/src/routes/reports.ts` — log an extraction-failure summary (lines 135-149 only)
- `artifacts/api-server/build.mjs` — add `ffmpeg-static` to `external[]` if bundling requires it (step 2)

**Out of scope** (do NOT touch, even though they look related):
- **Converting `execSync` to async `spawn`.** This is a real problem — it blocks
  the event loop — but it is explicitly claimed by ClickUp card `86bb0vkhw`
  ("Async report generation with status polling"), whose description reads
  *"Includes converting execSync ffmpeg calls to async spawn (currently blocks
  the event loop)"*. Doing it here would collide with an 8-point card. Leave
  `execSync` exactly as it is.
- **Surfacing extraction failures in the API response or UI.** Tempting, but it
  changes the OpenAPI contract and needs codegen plus frontend work. This plan
  makes failures visible in *logs and at startup*, which is the cheap 90%.
- `fluent-ffmpeg` (`artifacts/api-server/package.json:19`). It is also unused;
  `plans/009` removes it. Do not adopt it here — `execSync` with a resolved
  binary path is a smaller change than a new abstraction.
- Retrying extraction or picking alternate frames. ClickUp card `86bb0vkrm`
  explicitly says *"don't build preemptively"* about that fallback.

## Git workflow

- Branch: `advisor/008-ffmpeg-preflight`
- Commit style: Conventional Commits, e.g.
  `fix(api-server): resolve bundled ffmpeg and fail loudly when it is missing`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Resolve the ffmpeg binary instead of trusting PATH

In `artifacts/api-server/src/lib/frame-extractor.ts`, import the bundled binary
and prefer it, falling back to `PATH`:

```ts
import ffmpegStatic from "ffmpeg-static";

/**
 * Path to the ffmpeg binary. Prefers the bundled ffmpeg-static build so the
 * server does not depend on a system install; falls back to PATH when the
 * bundled binary is unavailable (it is not published for every platform).
 */
const FFMPEG_BIN = ffmpegStatic ?? "ffmpeg";
```

`ffmpeg-static` exports the absolute path as its default export, or `null` on
unsupported platforms — hence the fallback. You may need
`@types/ffmpeg-static`, or a small `declare module` if no types ship; check what
`typecheck` says before adding a dependency.

Use `FFMPEG_BIN` in the `execSync` call, quoted, since the resolved path may
contain spaces:

```ts
execSync(
  `"${FFMPEG_BIN}" -ss ${seconds} -i "${videoPath}" -frames:v 1 -q:v 2 "${outputPath}" -y`,
  { stdio: "pipe" }
);
```

Leave `ffprobe` on `PATH` — `ffmpeg-static` does not bundle it. Step 3 handles
its absence.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 2: Confirm the bundled binary survives the esbuild bundle

`artifacts/api-server/build.mjs` bundles the server with esbuild. A package that
resolves to a binary file path can break when bundled — this repo already has
precedent, documented at `replit.md:42`:

> "**pdfkit externalized from esbuild**: pdfkit → fontkit → @swc/helpers chain
> breaks esbuild bundling. Added `pdfkit` and `fontkit` to `external[]` in
> `build.mjs`."

Run the build and check whether the resolved path is still correct at runtime:

```
pnpm --filter @workspace/api-server run build
```

If the build fails, or if `ffmpeg-static` resolves to a path inside `dist/`
rather than `node_modules/`, add `"ffmpeg-static"` to the `external[]` array in
`artifacts/api-server/build.mjs` alongside the existing entries and rebuild.

**Verify**: `pnpm --filter @workspace/api-server run build` → exit 0. Then
confirm the emitted bundle references the package externally if you added it:
`grep -c "ffmpeg-static" artifacts/api-server/dist/index.mjs` → non-zero.

### Step 3: Add a preflight check

Add an exported function to `frame-extractor.ts` that probes both binaries once
and reports what it found:

```ts
export interface FfmpegAvailability {
  ffmpeg: boolean;
  ffprobe: boolean;
  ffmpegPath: string;
}

/**
 * Probe the ffmpeg and ffprobe binaries. Called once at startup so a missing
 * binary is visible immediately rather than as silently photo-less reports.
 */
export function checkFfmpegAvailability(): FfmpegAvailability
```

Implement it by running each binary with `-version` under `execSync` with
`stdio: "pipe"`, catching per-binary and recording a boolean. Do not throw from
this function; it reports, the caller decides.

Then, in `artifacts/api-server/src/index.ts`, call it inside the `app.listen`
callback (after the "Server listening" log) and react:

- **ffmpeg missing** → `logger.error(...)` with a message naming the consequence
  explicitly: reports will generate with no screenshots. Do **not** `process.exit`.
  A missing ffmpeg degrades the product but the rest of the API — listing
  reports, downloading existing PDFs — still works, and killing the server would
  turn a degraded deployment into an outage.
- **ffprobe missing** → `logger.warn(...)`. Its only role is the
  beyond-video-duration guard at `frame-extractor.ts:36`; without it
  `getVideoDuration` returns `0`, the guard is skipped, and extraction still
  works. Lower severity, genuinely.
- **both present** → `logger.info({ ffmpegPath }, "ffmpeg and ffprobe available")`.

Make the error message actionable — it is the whole point of the plan:

```ts
logger.error(
  { ffmpegPath: availability.ffmpegPath },
  "ffmpeg is not available — reports will be generated without any screenshots. Install ffmpeg or ensure the ffmpeg-static dependency resolved for this platform.",
);
```

**Verify**:
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- Read back `artifacts/api-server/src/index.ts` and confirm no `process.exit` was
  added on the ffmpeg path.

### Step 4: Stop the silent catch in `getVideoDuration`

Replace the bare `catch {}` at `frame-extractor.ts:23-25` with one that logs:

```ts
} catch (err) {
  logger.warn(
    { err, videoPath },
    "ffprobe failed; video duration unknown, timestamp bounds check will be skipped",
  );
  return 0;
}
```

Keep the `return 0` — the caller's contract depends on it (`extractFrame` treats
`videoDuration > 0` as "known"). This step changes observability only, not
behavior.

Also guard against `parseFloat` returning `NaN` on unexpected output, which would
make `videoDuration > 0` false in a confusing way:

```ts
const duration = parseFloat(output);
return Number.isFinite(duration) ? duration : 0;
```

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 5: Log an extraction summary per report

In `artifacts/api-server/src/routes/reports.ts`, after the
`findingsWithScreenshots` map (line 149), count failures and log once:

```ts
const failedExtractions = findingsWithScreenshots.filter((f) => f.screenshotPath === null).length;
if (failedExtractions > 0) {
  req.log.warn(
    { failedExtractions, totalFindings: findingsWithScreenshots.length },
    "Some findings have no screenshot",
  );
}
```

One aggregate line per report, not one per finding — a 30-finding report with no
ffmpeg would otherwise produce 30 warnings that bury everything else.

**Verify**:
- `pnpm --filter @workspace/api-server run typecheck` → exit 0.
- `grep -n "failedExtractions" artifacts/api-server/src/routes/reports.ts` → matches.

### Step 6: Test what is testable

Extend `artifacts/api-server/src/lib/frame-extractor.test.ts` (created by plan
`001`). `checkFfmpegAvailability` actually executes binaries, so its result
depends on the machine — assert on its *shape and contract*, not on whether
ffmpeg happens to be installed on the runner:

```ts
describe("checkFfmpegAvailability", () => {
  it("reports a boolean for each binary and never throws", () => {
    const result = checkFfmpegAvailability();
    expect(typeof result.ffmpeg).toBe("boolean");
    expect(typeof result.ffprobe).toBe("boolean");
    expect(typeof result.ffmpegPath).toBe("string");
    expect(result.ffmpegPath.length).toBeGreaterThan(0);
  });
});
```

The "never throws" property is the one that matters: this function runs at
startup, and if it threw on a machine without ffmpeg it would take the whole
server down — the opposite of the plan's intent. Add a comment in the test saying
exactly that, so nobody later "strengthens" it into an assertion that ffmpeg
exists.

Do **not** add a test asserting `result.ffmpeg === true`. CI runners may or may
not have ffmpeg, and `ffmpeg-static` may not publish a binary for the runner's
platform; such a test would be flaky by construction.

**Verify**: `pnpm --filter @workspace/api-server run test` → all pass, 1 new test.

## Test plan

- Extend `artifacts/api-server/src/lib/frame-extractor.test.ts` with the
  contract test for `checkFfmpegAvailability` described in step 6.
- Structural pattern to follow: the existing `timestampToSeconds` tests in the
  same file (plan `001`).
- Deliberately **not** tested: `extractFrame` and `getVideoDuration` end to end.
  Both need a real video file and real binaries; covering them means committing a
  fixture video and requiring ffmpeg on every CI runner, which is a poor trade for
  functions whose logic is two lines around a subprocess call. The observability
  changes in steps 4 and 5 are verified by `grep` in the done criteria. Note this
  gap in your report.
- Verification: `pnpm run test` → all pass, 1 new test.

## Done criteria

ALL must hold:

- [ ] `grep -n "ffmpeg-static" artifacts/api-server/src/lib/frame-extractor.ts` returns a match
- [ ] `grep -n "checkFfmpegAvailability" artifacts/api-server/src/index.ts` returns a match
- [ ] `grep -n "process.exit" artifacts/api-server/src/index.ts` shows it only on the pre-existing listen-error path, not on the ffmpeg path
- [ ] `grep -A2 "catch" artifacts/api-server/src/lib/frame-extractor.ts` shows no bare `catch {` without a log
- [ ] `grep -n "failedExtractions" artifacts/api-server/src/routes/reports.ts` returns a match
- [ ] `pnpm --filter @workspace/api-server run typecheck` exits 0
- [ ] `pnpm --filter @workspace/api-server run build` exits 0
- [ ] `pnpm run test` exits 0 with 1 new passing test
- [ ] `git status` shows changes only to the in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `ffmpeg-static` resolves to `null` on this platform **and** `ffmpeg` is not on
  `PATH`. The code will still be correct (it will log the error it is designed to
  log), but you cannot verify the happy path — say so rather than claiming it works.
- `pnpm --filter @workspace/api-server run build` fails and adding `ffmpeg-static`
  to `external[]` does not fix it. Bundling interactions are exactly the class of
  problem `replit.md:42` documents, and guessing further risks breaking the
  production build.
- You find yourself needing to change `execSync` to `spawn` to complete a step.
  That is claimed by ClickUp card `86bb0vkhw` — stop and report the conflict.
- `artifacts/api-server/src/index.ts` no longer has an `app.listen` callback to
  hook into.

## Maintenance notes

- **This plan supersedes the decision recorded at `replit.md:46`** ("ffmpeg from
  system PATH … no need for ffmpeg-static"). That was true for Replit's NixOS
  image and is not true for local development or, necessarily, for Render.
  `plans/010` updates that document; if `010` has not run yet, note the
  contradiction in your report so it does not get "corrected" back.
- **ffprobe remains a system dependency.** `ffmpeg-static` does not bundle it. If
  it turns out to be missing on Render, the options are `ffprobe-static` as a
  second dependency or dropping the duration guard entirely — the guard only
  prevents a wasted ffmpeg call for out-of-range timestamps, so it is not
  load-bearing. Flag this on ClickUp card `86bb0vjq2`.
- ClickUp card `86bb0vkhw` will rewrite these `execSync` calls as async `spawn`.
  `FFMPEG_BIN` and `checkFfmpegAvailability` should survive that change unchanged
  — point whoever takes it at this module.
- A reviewer should check that the startup path does **not** exit on missing
  ffmpeg, and that the extraction-failure log is one line per report rather than
  per finding.
