# Plan 003: Return the documented JSON error shape instead of Express's HTML default

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- artifacts/api-server/src/ lib/api-spec/openapi.yaml`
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

The API has no error-handling middleware. Any error raised outside a route's own
`try/catch` — most importantly multer's file-size rejection and its
non-video-file rejection — falls through to Express's built-in handler, which
responds with an **HTML** error page. The OpenAPI contract
(`lib/api-spec/openapi.yaml`) declares that `POST /reports/generate` answers 400
and 500 with `ErrorResponse` (`{ "error": string }`), and the frontend reads
`error.data?.error` (`artifacts/site-readiness/src/pages/home.tsx:83`). So today,
a project manager who picks the wrong file or exceeds the size limit gets the
generic fallback message "An error occurred during analysis." with no indication
of what actually went wrong — while the server has that information and throws
it away.

Outside production, Express's default handler also includes the stack trace in
that HTML response.

This gets more valuable the sooner it lands: ClickUp Epic 2 (auth) and Epic 4
(report editing) add many new failure paths, and each one will need this
middleware to already exist.

## Current state

- `artifacts/api-server/src/app.ts` — the whole app assembly. There is **no**
  error-handling middleware anywhere in the file; `app.use("/api", router)` is
  the last registration:
  ```ts
  // artifacts/api-server/src/app.ts:28-40
  app.use(cors());
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true, limit: "10mb" }));

  // Increase request timeout for long-running video analysis (up to 15 minutes)
  app.use((_req, res, next) => {
    res.setTimeout(15 * 60 * 1000);
    next();
  });

  app.use("/api", router);

  export default app;
  ```

- `artifacts/api-server/src/routes/reports.ts` — the multer config whose errors
  currently escape. `cb(new Error(...))` here is delivered to Express as an
  unhandled error, and `limits.fileSize` produces a `MulterError` with
  `code === "LIMIT_FILE_SIZE"`:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:24-34
  const upload = multer({
    dest: os.tmpdir(),
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (file.mimetype.startsWith("video/")) {
        cb(null, true);
      } else {
        cb(new Error("Only video files are accepted"));
      }
    },
  });
  ```

- `lib/api-spec/openapi.yaml` — the declared error shape. This is the contract
  the middleware must produce:
  ```yaml
  ErrorResponse:
    type: object
    properties:
      error:
        type: string
    required:
      - error
  ```

- The existing in-route error convention, which the middleware must match. Every
  route already does exactly this — log with the request logger, then respond
  with `{ error }`:
  ```ts
  // artifacts/api-server/src/routes/reports.ts:68-71
  } catch (err) {
    req.log.error({ err }, "Failed to get stats");
    res.status(500).json({ error: "Failed to get stats" });
  }
  ```

### Repo conventions to match

- **Logging is pino via `pino-http`.** `req.log` is available on every request
  (configured in `app.ts:9-27`). Use `req.log.error({ err }, "message")` — the
  error object goes in the first argument under the `err` key, the message is a
  static string. Never string-concatenate the error into the message.
- **`artifacts/api-server/src/lib/logger.ts:7-11` already redacts** auth headers
  and cookies. Do not add ad-hoc redaction in the middleware.
- **ESM, TypeScript, Express 5.** Express 5 identifies error middleware by arity:
  the function must declare exactly four parameters, and the fourth must be
  present even if unused.

## Commands you will need

| Purpose    | Command                                              | Expected on success |
|------------|------------------------------------------------------|---------------------|
| Install    | `pnpm install`                                       | exit 0              |
| Typecheck  | `pnpm --filter @workspace/api-server run typecheck`  | exit 0, no errors   |
| Tests      | `pnpm --filter @workspace/api-server run test`       | all pass            |
| All tests  | `pnpm run test`                                      | all pass            |

## Scope

**In scope**:
- `artifacts/api-server/src/middlewares/error-handler.ts` (create)
- `artifacts/api-server/src/middlewares/error-handler.test.ts` (create)
- `artifacts/api-server/src/app.ts` (register the middleware)

**Out of scope** (do NOT touch, even though they look related):
- The per-route `try/catch` blocks in `artifacts/api-server/src/routes/reports.ts`.
  They already produce the right shape. This plan adds a safety net *underneath*
  them, it does not replace them. Removing them would change status codes and
  log messages, which is a larger refactor with no benefit here.
- The multer config itself. Its limits and filter are addressed elsewhere
  (`plans/004`, and ClickUp card `86bb0vkgf`).
- `lib/api-spec/openapi.yaml` and anything under `lib/api-client-react/src/generated`
  or `lib/api-zod/src/generated`. This plan makes the server *conform* to the
  existing contract; it does not change the contract, so no codegen run is needed.
- Adding a 404 handler for unmatched routes. Tempting and adjacent, but it
  changes behavior for every unknown path and belongs in its own change.

The directory `artifacts/api-server/src/middlewares/` already exists and contains
only a `.gitkeep` — it was scaffolded for exactly this purpose.

## Git workflow

- Branch: `advisor/003-json-error-contract`
- Commit style: Conventional Commits, e.g.
  `fix(api-server): return ErrorResponse JSON for unhandled route errors`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the error-handling middleware

Create `artifacts/api-server/src/middlewares/error-handler.ts` exporting a single
`errorHandler` typed as Express 5's `ErrorRequestHandler` (import the type from
`express`).

Required behavior, in order:

1. **If the response headers were already sent**, delegate to Express's default
   handler by calling `next(err)` and returning. Streaming responses exist in
   this codebase — `reports.ts:316` and `reports.ts:348` both pipe a read stream
   into `res` — and attempting to write a JSON body after that would throw.
2. **Log once**, via `req.log.error({ err }, "Unhandled error")`.
3. **Map multer errors to 400.** Import `MulterError` from `multer` and check
   `err instanceof MulterError`. Map at least:
   - `LIMIT_FILE_SIZE` → 400, `{ error: "Video exceeds the 500MB upload limit" }`
   - any other `MulterError` → 400, `{ error: err.message }`
4. **Map the fileFilter rejection to 400.** The filter passes a plain `Error`
   with the message `"Only video files are accepted"`. Match on that exact
   message string and respond 400 with it as `error`.
   Add a comment noting the coupling: this string is defined at
   `artifacts/api-server/src/routes/reports.ts:31` and the two must stay in sync.
5. **Everything else → 500** with a **fixed, generic** message:
   `{ error: "Internal server error" }`. Do not put `err.message` in a 500
   response — unexpected errors carry database strings, file paths, and upstream
   API detail, none of which should cross the network. The real detail is in the
   log from step 2.

The response body must always be exactly `{ error: <string> }` — no extra keys,
no stack, no error name.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 2: Register it as the last middleware

In `artifacts/api-server/src/app.ts`, import `errorHandler` and register it
**after** `app.use("/api", router)` and before `export default app`:

```ts
app.use("/api", router);

app.use(errorHandler);

export default app;
```

Ordering is load-bearing: Express only routes errors to a four-argument
middleware registered after the routes that produce them. Registering it earlier
silently does nothing.

**Verify**: `pnpm --filter @workspace/api-server run typecheck` → exit 0.

### Step 3: Test it

Create `artifacts/api-server/src/middlewares/error-handler.test.ts`, modeled
structurally on `artifacts/api-server/src/app.test.ts` from plan `001`
(supertest driving the app's default export).

Do **not** test through `POST /api/reports/generate` — that route reaches the
database and the Gemini client. Instead, build a small throwaway Express app in
the test that mounts a route which throws the error under test, plus
`errorHandler`. That keeps the test hermetic and fast.

Cases to cover:

| Thrown | Expected status | Expected body |
|---|---|---|
| `new MulterError("LIMIT_FILE_SIZE")` | 400 | `{ error: "Video exceeds the 500MB upload limit" }` |
| `new Error("Only video files are accepted")` | 400 | `{ error: "Only video files are accepted" }` |
| `new Error("connection terminated unexpectedly")` | 500 | `{ error: "Internal server error" }` |

Add an explicit assertion on the third case that the response body does **not**
contain the original message — that is the whole point of the generic 500, and a
future refactor could regress it without any other test noticing:

```ts
expect(JSON.stringify(res.body)).not.toContain("connection terminated");
```

Also assert `res.headers["content-type"]` matches `/application\/json/` on at
least one case — the bug being fixed is that responses were HTML.

**Verify**: `pnpm --filter @workspace/api-server run test` → all pass, including
3 new tests.

## Test plan

- New file: `artifacts/api-server/src/middlewares/error-handler.test.ts` with the
  three cases above plus the content-type and no-leak assertions.
- Structural pattern to follow: `artifacts/api-server/src/app.test.ts` (created
  by plan `001`) — vitest `describe`/`it`, supertest, explicit `expect`, no
  snapshots.
- Verification: `pnpm run test` → all pass, 3 new tests.

## Done criteria

ALL must hold:

- [ ] `artifacts/api-server/src/middlewares/error-handler.ts` exists and exports `errorHandler`
- [ ] `grep -n "errorHandler" artifacts/api-server/src/app.ts` shows it registered after `app.use("/api", router)`
- [ ] `pnpm --filter @workspace/api-server run typecheck` exits 0
- [ ] `pnpm run test` exits 0 with 3 new passing tests
- [ ] `grep -n "err.message" artifacts/api-server/src/middlewares/error-handler.ts` shows it used only on the 400 paths, never on the 500 path
- [ ] `git status` shows changes only to the three in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `artifacts/api-server/src/app.ts` no longer ends with `app.use("/api", router)`
  followed by `export default app` — the registration point this plan assumes has
  moved.
- The fileFilter error message at `artifacts/api-server/src/routes/reports.ts:31`
  is no longer the literal string `"Only video files are accepted"`. Matching on
  a stale string would silently fall through to a 500.
- `multer` does not export `MulterError` at the installed version. That means the
  package's public API differs from what this plan assumes and the mapping needs
  rethinking.
- Registering the middleware breaks the existing `GET /api/healthz` test from
  plan `001`.

## Maintenance notes

- **The string coupling in step 1.4 is the fragile part of this change.** Matching
  a rejection by its message text is not robust. The durable fix is for the
  fileFilter to reject with a typed error class instead. That was deliberately
  deferred here to keep this plan to one file and one registration; if you touch
  the multer config for any other reason (e.g. ClickUp card `86bb0vkgf`, video
  compression), take the opportunity to introduce the typed error and drop the
  string match.
- Every new route added by ClickUp Epic 2 (auth) and Epic 4 (report editing)
  inherits this handler automatically. New routes should still `try/catch` their
  own expected failures with specific messages — this middleware is the net for
  the *unexpected* ones, not a substitute for handling.
- A reviewer should check that no 500 response path can include `err.message`,
  and that the `headersSent` guard is present (without it, an error during PDF
  streaming crashes the response).
