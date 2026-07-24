# CLAUDE.md

Entry point for coding agents. Operational facts only — how to run things and
what not to break. For *why* decisions were made, read [replit.md](./replit.md).
For queued improvement work, read [plans/README.md](./plans/README.md).

## Project

A site-readiness reporting tool: a project manager at Texas Metal Equipment films
a walkthrough of a construction job site on their phone, uploads the video, and an
LLM (Gemini) turns it into a structured readiness report (findings + screenshots +
a downloadable PDF) for the general contractor. It is a field tool used on phones,
so mobile behavior is not optional.

## Workspace layout

pnpm workspace, Node 22. Packages (import name → what it is):

```text
artifacts/api-server       @workspace/api-server        Express 5 API (report generation, PDF, screenshots)
artifacts/site-readiness   @workspace/site-readiness    React + Vite frontend
artifacts/mockup-sandbox   @workspace/mockup-sandbox     scratch UI sandbox — NOT part of the product
lib/db                     @workspace/db                Drizzle schema + Postgres pool + migrations
lib/api-spec               @workspace/api-spec          openapi.yaml — the API contract, source of truth
lib/api-zod                @workspace/api-zod           generated Zod schemas — do NOT hand-edit
lib/api-client-react       @workspace/api-client-react  generated React Query hooks — do NOT hand-edit
```

## Commands

Run from the repo root. `.env` column marks commands that need a database or env
(the dev scripts source `scripts/_load-env.sh`).

| Command | What it does | Needs .env |
|---|---|---|
| `pnpm run typecheck` | Typecheck libs (`tsc --build`) + all artifacts/scripts | no |
| `pnpm run test` | Run vitest across every package that defines a test | no |
| `pnpm run build` | Typecheck, then build every package (esbuild ESM bundle for the API, Vite for the frontend) | yes (frontend build reads `PORT`+`BASE_PATH`) |
| `pnpm run format:check` | Prettier check | no |
| `./scripts/dev-api.sh` | Build + run the API locally | yes |
| `./scripts/dev-web.sh` | Run the Vite dev server | yes |
| `./scripts/db-push.sh` | `drizzle-kit push` — diff schema into a live DB (fast local iteration) | yes |
| `./scripts/db-migrate.sh` | `drizzle-kit migrate` — apply versioned SQL migrations | yes |
| `pnpm --filter @workspace/db run generate` | Generate a new SQL migration from schema changes | yes (`drizzle.config.ts` reads `DATABASE_URL`) |
| `pnpm --filter @workspace/api-spec run codegen` | Regenerate api-zod + api-client-react from openapi.yaml | no |

CI (`.github/workflows/ci.yml`) runs `typecheck` + `test` on every PR; the `verify`
check is required to merge to `main`.

## Rules (an agent will otherwise break these)

- **pnpm only.** `npm install` / `yarn` are blocked by the root `preinstall` hook.
- **Never hand-edit generated code:** `lib/api-zod/src/generated/**` or
  `lib/api-client-react/src/generated/**`. Change `lib/api-spec/openapi.yaml` and
  run the codegen command instead.
- **Never lower or bypass `minimumReleaseAge`** (`pnpm-workspace.yaml:28`, set to
  1440 = 24h). The reasoning is at the top of that file.
- **Never commit `.env`** or any secret (tokens, keys, DB URLs). Reference variable
  *names* and `.env.example`, never values.
- **Runtime uploads under `artifacts/api-server/uploads/` are gitignored** and must
  stay that way — they are client jobsite media.
- **Keep `pdfkit`, `fontkit`, and `ffmpeg-static` in `external[]`** in
  `artifacts/api-server/build.mjs`. They resolve binaries/assets via `__dirname`;
  bundling them rebases those paths and breaks at runtime.
- **`PORT` is required** by the API (`artifacts/api-server/src/index.ts` throws if
  unset); the frontend build requires `BASE_PATH` (`vite.config.ts`).

## Gotchas

- **`ffmpeg` / `ffprobe` may be missing locally.** Without `ffmpeg`, reports still
  generate but every finding comes out with no screenshot. Missing *only* `ffprobe`
  still extracts frames — it just skips the timestamp bounds check. A startup
  preflight logs loudly (`frame-extractor.ts`). The Render image installs both.
- **Schema changes go through migrations now.** Edit `lib/db/src/schema`, run
  `db generate` to produce a `.sql` file under `lib/db/drizzle/`, and `db migrate`
  to apply it. Render runs `migrate` as its preDeploy step. `db push` is for fast
  local iteration only, not the versioned path.
- **Gemini wants `video/mov`, not `video/quicktime`**, for `.mov` uploads
  (`gemini.ts` `resolveVideoMimeType`).
- **The API's 500s are generic on purpose** — a JSON error-contract middleware
  plus per-route fixed messages, so `err.message` never crosses the wire.

## Pointers

- [replit.md](./replit.md) — architecture decisions and their reasons.
- [plans/README.md](./plans/README.md) — queued pre-work (not committed to git).
