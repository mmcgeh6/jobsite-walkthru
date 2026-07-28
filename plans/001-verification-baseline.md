# Plan 001: Establish a verification baseline — test runner, format check, and CI

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- package.json artifacts/api-server/ .github/`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

This repository has no test runner, no linter, and no CI. The only automated
check that exists is `tsc --noEmit`, which catches type errors and nothing else.
Sixteen other plans in `plans/` change behavior in the video-upload, PDF, and
report-serving paths; without a way to run tests, each of those lands unverified
and every future refactor is blind. This plan installs the harness and proves it
works end to end. It is a prerequisite for most other plans and should land
first.

Scope discipline matters here: this plan does **not** try to reach coverage
targets. It stands up the runner, one pure-function test, one HTTP test, a
format check, and a CI workflow. Later plans add the tests for the code they
touch.

## Current state

- `package.json` (repo root) — pnpm workspace root. Current scripts:
  ```json
  // package.json:5-10
  "scripts": {
    "preinstall": "sh -c 'rm -f package-lock.json yarn.lock; case \"$npm_config_user_agent\" in pnpm/*) ;; *) echo \"Use pnpm instead\" >&2; exit 1 ;; esac'",
    "build": "pnpm run typecheck && pnpm -r --if-present run build",
    "typecheck:libs": "tsc --build",
    "typecheck": "pnpm run typecheck:libs && pnpm -r --filter \"./artifacts/**\" --filter \"./scripts\" --if-present run typecheck"
  },
  ```
  `prettier` and `typescript` are already root devDependencies. There is no
  `test` script anywhere in the repo.

- `artifacts/api-server/package.json` — the API server package, `"type": "module"`.
  Existing scripts:
  ```json
  // artifacts/api-server/package.json:6-11
  "scripts": {
    "dev": "export NODE_ENV=development && pnpm run build && pnpm run start",
    "build": "node ./build.mjs",
    "start": "node --enable-source-maps ./dist/index.mjs",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  },
  ```

- `artifacts/api-server/src/lib/frame-extractor.ts` — contains one exported pure
  function with no I/O, which is the ideal first unit under test:
  ```ts
  // artifacts/api-server/src/lib/frame-extractor.ts:6-14
  export function timestampToSeconds(ts: string): number {
    const parts = ts.split(":").map(Number);
    if (parts.length === 2) {
      return parts[0] * 60 + parts[1];
    } else if (parts.length === 3) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
  }
  ```

- `artifacts/api-server/src/app.ts` — exports the configured Express app as the
  default export, **without** calling `listen`. `artifacts/api-server/src/index.ts`
  is what binds the port. This split means `app.ts` can be imported directly by a
  test and driven with supertest, with no port binding and no server lifecycle.
  ```ts
  // artifacts/api-server/src/app.ts:38-40
  app.use("/api", router);

  export default app;
  ```

- `artifacts/api-server/src/routes/health.ts` — a route with **no database
  dependency**, which is what makes it safe to hit in CI:
  ```ts
  // artifacts/api-server/src/routes/health.ts:7-10
  router.get("/healthz", (_req, res) => {
    const data = HealthCheckResponse.parse({ status: "ok" });
    res.json(data);
  });
  ```

- There is no `.github/` directory in this repository. CI does not exist.

### Repo conventions to match

- **Package manager is pnpm, enforced.** The root `preinstall` script hard-fails
  any non-pnpm install. Never run `npm install` or `yarn`.
- **`pnpm-workspace.yaml` sets `minimumReleaseAge: 1440`** (24 hours). Any npm
  package version published in the last day will be *refused* by pnpm. This is a
  deliberate supply-chain defense documented at length in that file — do not
  disable it, do not lower it, and do not add entries to
  `minimumReleaseAgeExclude` to work around it. If an install fails on this rule,
  pin to a slightly older published version of the same package instead.
- **Modules are ESM** (`"type": "module"` in every package).
- **Shared dependency versions use the pnpm catalog** (`"catalog:"`), defined in
  `pnpm-workspace.yaml`. Test tooling is new to this repo and has no catalog
  entry; declare explicit version ranges in the package that needs it.

## Commands you will need

| Purpose        | Command                                                      | Expected on success            |
|----------------|--------------------------------------------------------------|--------------------------------|
| Install        | `pnpm install`                                               | exit 0                         |
| Typecheck all  | `pnpm run typecheck`                                         | exit 0, no errors              |
| Typecheck api  | `pnpm --filter @workspace/api-server run typecheck`          | exit 0, no errors              |
| Tests (new)    | `pnpm --filter @workspace/api-server run test`               | all pass                       |
| Tests (root)   | `pnpm run test`                                              | all pass                       |
| Format check   | `pnpm run format:check`                                      | exit 0                         |

## Scope

**In scope** (the only files you should modify or create):
- `package.json` (root) — add `test` and `format:check` scripts
- `artifacts/api-server/package.json` — add vitest + supertest devDependencies and a `test` script
- `artifacts/api-server/vitest.config.ts` (create)
- `artifacts/api-server/src/lib/frame-extractor.test.ts` (create)
- `artifacts/api-server/src/app.test.ts` (create)
- `.github/workflows/ci.yml` (create)
- `.prettierignore` (create)
- `pnpm-lock.yaml` (will change as a result of `pnpm install` — expected)

**Out of scope** (do NOT touch, even though they look related):
- Any file under `artifacts/api-server/src/` other than the two new `*.test.ts`
  files. This plan adds no production code and changes no behavior. If you find
  a bug while writing tests, note it in your report — do not fix it here; other
  plans in `plans/` already cover the known ones.
- `artifacts/mockup-sandbox/` — a scratch artifact, not part of the product.
- `artifacts/site-readiness/` — frontend tests are deliberately deferred; the
  frontend has no test harness and adding one is a separate effort.
- Adding ESLint or Biome. The repo has Prettier and nothing else; introducing a
  linter means adopting and fixing a whole ruleset, which is its own plan.
- `pnpm-workspace.yaml` — in particular `minimumReleaseAge`. Do not edit it.

## Git workflow

- Branch: `advisor/001-verification-baseline`
- Commit style: Conventional Commits. Existing history is Replit-generated and
  does not follow it (`git log --oneline` shows "Published your App"), so match
  the convention, not the history. Example: `chore(api-server): add vitest harness and CI workflow`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add the test runner to the api-server package

Add these devDependencies to `artifacts/api-server/package.json`:

- `vitest` — `^3.2.4`
- `supertest` — `^7.1.4`
- `@types/supertest` — `^6.0.3`

Add a `test` script to the same file's `scripts` block:

```json
"test": "vitest run",
"test:watch": "vitest"
```

**Also add a `packageManager` field to the ROOT `package.json`** (not the api-server
one) so `pnpm/action-setup@v4` in CI can resolve a pnpm version — without it the CI
job fails at the setup step before installing anything. Use the pnpm major this repo's
lockfile targets (`pnpm-lock.yaml` is `lockfileVersion: '9.0'`, so pnpm 9 or 10 both
work):

```json
"packageManager": "pnpm@10.18.0"
```

Confirm the exact patch you pin is a real published version; if `minimumReleaseAge`
or resolution complains, pick a slightly older published 10.x. This field also pins
your local pnpm via Corepack, so local and CI use the same pnpm.

Then install.

**Verify**: `pnpm install` → exit 0.

If the install fails with an error mentioning `minimumReleaseAge`, the version
you picked is newer than 24 hours. Pick the previous published minor/patch of
the same package and retry. Do **not** modify `pnpm-workspace.yaml`.

### Step 2: Configure vitest

Create `artifacts/api-server/vitest.config.ts`:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // The api-server imports @workspace/db at module load, which throws when
    // DATABASE_URL is unset. Tests must not depend on a live database; any
    // test that needs one belongs behind an explicit integration tag.
    globals: false,
  },
});
```

**Verify**: `pnpm --filter @workspace/api-server run test` → exits 0 with
"No test files found" (no tests exist yet — this confirms the runner resolves
its config and starts).

### Step 3: Write the pure-function unit test

Create `artifacts/api-server/src/lib/frame-extractor.test.ts`. Import only
`timestampToSeconds` — importing the module's other exports is fine, but do not
call `getVideoDuration` or `extractFrame`, which shell out to ffmpeg and will
not exist in CI.

Cover these cases explicitly:

| Input        | Expected | Why |
|--------------|----------|-----|
| `"00:30"`    | `30`     | MM:SS, the format the OpenAPI spec documents |
| `"02:05"`    | `125`    | MM:SS with minutes |
| `"01:02:03"` | `3723`   | HH:MM:SS |
| `"7"`        | `0`      | single part — the function's documented fallback |
| `""`         | `0`      | empty string — fallback |
| `"aa:bb"`    | `NaN`    | non-numeric parts; assert the **actual current behavior**, do not assert what it should be |

The `"aa:bb"` case is a characterization test: it pins down what the function
does today so a later refactor cannot change it silently. Add a comment in the
test saying exactly that.

**Verify**: `pnpm --filter @workspace/api-server run test` → 6 tests pass, 0 fail.

### Step 4: Write the HTTP smoke test

Create `artifacts/api-server/src/app.test.ts`. Use supertest against the default
export of `./app`:

```ts
import { describe, it, expect } from "vitest";
import request from "supertest";
import app from "./app";

describe("GET /api/healthz", () => {
  it("returns 200 with status ok", async () => {
    const res = await request(app).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});
```

**Important**: `app.ts` transitively imports `./routes` → `./routes/reports` →
`@workspace/db`, and `lib/db/src/index.ts:7-11` throws at module load when
`DATABASE_URL` is unset. `artifacts/api-server/src/lib/gemini.ts:6-9` throws the
same way when `GEMINI_API_KEY` is unset. The test therefore needs both variables
set to *syntactically valid but non-functional* placeholders — no connection is
ever opened by this test, because `/healthz` touches neither.

Set them in the vitest config rather than in the test file, so every future test
inherits them. Add to `artifacts/api-server/vitest.config.ts` inside `test`:

```ts
    env: {
      DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test_unused",
      GEMINI_API_KEY: "test-placeholder-not-a-real-key",
      LOG_LEVEL: "silent",
      NODE_ENV: "production",
    },
```

`LOG_LEVEL: "silent"` keeps pino from writing request logs into the test output;
`artifacts/api-server/src/lib/logger.ts:6` reads it.

**Verify**: `pnpm --filter @workspace/api-server run test` → 7 tests pass, 0 fail.

If this test hangs instead of passing, the culprit is most likely **not** the pg
pool (it connects lazily and opens no socket here). It is the pino transport:
importing `app` builds the logger at `lib/logger.ts:5`, and when `NODE_ENV` is not
`production` pino spawns a `pino-pretty` `thread-stream` worker thread — an open
handle that `LOG_LEVEL: "silent"` does not prevent (silent gates writes, not
transport creation). The `NODE_ENV: "production"` line added to the vitest `env`
block above disables that transport at the source (`logger.ts:12`), which is why it
is there. If it still hangs after that, add `pool: "forks"` and
`teardownTimeout: 1000` and confirm the run exits; if it still hangs, STOP and report.

Note: importing `app` also runs `fs.mkdirSync` at `routes/reports.ts:16-22`, creating
`artifacts/api-server/uploads/{screenshots,pdfs}` in the working tree. That path is
gitignored and ephemeral in CI, so it is harmless, but do not be surprised to see it
appear after the first test run.

### Step 5: Wire up the root scripts

Add to the root `package.json` `scripts` block:

```json
"test": "pnpm -r --if-present run test",
"format:check": "prettier --check ."
```

Create `.prettierignore` at the repo root so the format check does not walk
build output, generated code, or committed binaries:

```
node_modules
dist
pnpm-lock.yaml
*.tsbuildinfo
artifacts/api-server/uploads
attached_assets
lib/api-client-react/src/generated
lib/api-zod/src/generated
artifacts/mockup-sandbox/src/.generated
```

**Verify**:
- `pnpm run test` → passes, and the output shows the `@workspace/api-server`
  package running 7 tests.
- `pnpm run format:check` → note the exit code. It will very likely be **non-zero**,
  because this codebase has never been formatted with Prettier. Do **not** run
  `prettier --write` across the repo — a repo-wide reformat would collide with
  every other plan in `plans/`. Instead, go to step 6.

### Step 6: Add CI

Create `.github/workflows/ci.yml`. Node version comes from `.replit:1`
(`modules = ["nodejs-24"]`) — use Node 24. Use the pnpm version from the
`packageManager` field if the root `package.json` has one; if it does not, install
the latest pnpm 10.

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm run typecheck
      - run: pnpm run test
```

**`pnpm/action-setup@v4` resolves its version from the root `package.json`
`packageManager` field, and this repo does not have one — without it the action
errors with "No pnpm version is specified" and CI dies before install.** Step 5 adds
that field, so it must land in the same PR as this workflow. If you prefer belt-and-
suspenders, also add `with:\n  version: 10` to the `pnpm/action-setup@v4` step.

Node is pinned to **22**, matching the verified local environment (`node -v` →
v22.22.x). The earlier draft used 24 from `.replit`, but the deploy target is moving
to Render (`86bb0vjq2`), local is 22, and CI-green must equal local-green. When the
Render runtime is fixed, align all three (CI, `.nvmrc`, `packageManager` engines) to it.

`permissions: contents: read` scopes the workflow token to least privilege — a
verification job needs nothing more. `concurrency` cancels superseded PR runs.

Do **not** add `format:check` to CI in this plan. The repo does not currently
pass it, and a red CI on day one trains everyone to ignore it. The script exists
so it can be adopted deliberately later; note this in your report.

**Verify**:
- `cat .github/workflows/ci.yml` → file exists and is valid YAML.
- Locally reproduce what CI will run: `pnpm run typecheck && pnpm run test` →
  both exit 0.

## Test plan

New tests, both created by this plan:

- `artifacts/api-server/src/lib/frame-extractor.test.ts` — 6 cases for
  `timestampToSeconds`: MM:SS, MM:SS with minutes, HH:MM:SS, single-part
  fallback, empty-string fallback, and the non-numeric characterization case.
- `artifacts/api-server/src/app.test.ts` — 1 case: `GET /api/healthz` returns
  200 and `{ status: "ok" }`.

There is no existing test in this repo to model after — these two files *are*
the pattern that every later plan will follow. Write them cleanly: `describe`
per unit under test, one `it` per behavior, explicit `expect` assertions, no
snapshots.

Verification: `pnpm run test` → all pass, 7 tests total.

## Done criteria

ALL must hold:

- [ ] `pnpm install` exits 0
- [ ] `pnpm run typecheck` exits 0
- [ ] `pnpm run test` exits 0 and reports 7 passing tests
- [ ] `pnpm run format:check` runs (any exit code) — the script resolves and is not a "missing script" error
- [ ] `.github/workflows/ci.yml` exists
- [ ] `git status` shows changes only to: `package.json`, `pnpm-lock.yaml`, `artifacts/api-server/package.json`, `artifacts/api-server/vitest.config.ts`, `artifacts/api-server/src/lib/frame-extractor.test.ts`, `artifacts/api-server/src/app.test.ts`, `.github/workflows/ci.yml`, `.prettierignore`
- [ ] `git diff -- pnpm-workspace.yaml` is empty
- [ ] `plans/README.md` status row for 001 updated

## STOP conditions

Stop and report back (do not improvise) if:

- `pnpm install` fails on `minimumReleaseAge` for a package and no published
  version older than 24 hours satisfies the range. Do not touch
  `pnpm-workspace.yaml` to get past it.
- The supertest test in step 4 hangs even after the `pool: "forks"` adjustment —
  this means module-load side effects are worse than this plan assumed, and the
  fix is a source change that is out of scope here.
- `artifacts/api-server/src/app.ts` does not export the app as a default export
  without calling `listen` (the excerpt in "Current state" no longer matches).
  The whole supertest approach depends on that split.
- `pnpm run typecheck` fails **before** you have made any change. That means the
  baseline was already broken and this plan's premise is wrong.

## Maintenance notes

- Every other plan in `plans/` assumes `pnpm run test` exists and works. If this
  plan's approach changes, update the "Commands you will need" table in the
  plans that depend on it.
- The vitest `env` block is the single place test environment variables are
  declared. When a future test needs a real database, do not add a live
  `DATABASE_URL` there — add a separate integration project in the vitest config
  so unit tests stay runnable without infrastructure.
- `format:check` is intentionally not enforced in CI yet. Adopting it means one
  repo-wide `prettier --write` commit, best done when no other plan is in flight.
- A reviewer should check that no production source file under
  `artifacts/api-server/src/` was modified — this plan is additive only.
