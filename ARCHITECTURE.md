# Site Readiness Report

A field inspection tool for Texas Metal Equipment. Project managers upload a narrated walkthrough video of a construction job site; the app sends it to Gemini AI, extracts frame screenshots at each finding's timestamp, and generates a professional multi-page PDF report for the General Contractor.

## Run & Operate

- `./scripts/dev-api.sh` — run the API server locally (API_PORT, default 5000; sources `.env`). The raw `pnpm --filter @workspace/api-server run dev` throws without `PORT`.
- `./scripts/dev-web.sh` — run the Vite frontend (WEB_PORT, default 5173; sources `.env`). The raw package `dev` script throws without `PORT` and `BASE_PATH`.
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string
- Required env: `GEMINI_API_KEY` — Google Gemini API key (for video analysis via Files API)

## Stack

- pnpm workspaces, Node.js 22, TypeScript 5.9
- Frontend: React + Vite + Tailwind (shadcn/ui)
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- AI: Google Gemini 2.5 Flash via `@google/genai` SDK (Files API for video upload)
- Video frame extraction: ffmpeg via `child_process`, resolved from the bundled `ffmpeg-static` binary when runnable, falling back to system PATH; `ffprobe` is PATH-only (see the ffmpeg decision below)
- PDF generation: pdfkit (externalized from esbuild bundle)
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (ESM bundle, `.mjs`) for the API; Vite for the frontend

## Runtime architecture

Two Render services plus a managed Postgres. The static site serves the SPA; one
Docker web service runs the API together with every background worker in-process
(job runner, Dropbox sweeper, retention sweeps). There is no queue library and no
worker service on purpose; the header of
`artifacts/api-server/src/lib/job-runner.ts` carries the measured reasoning.

```mermaid
flowchart LR
    PM(["Project manager"]) -->|walkthrough video| SPA["Site Readiness SPA<br/>static site"]
    SPA -->|"HTTPS /api, session cookie"| API
    subgraph APISVC["api service · Docker, one process"]
        API["Express 5 API"]
        RUNNER["job runner<br/>concurrency 1"]
        FF["frame extractor<br/>ffmpeg"]
        PDF["PDF generator<br/>pdfkit, from DB rows"]
        DSYNC["Dropbox sweeper<br/>30s tick"]
    end
    API -->|"queue job row, answer 202"| DB[("PostgreSQL")]
    API -->|"video via multer, in-request"| DISK[("mounted disk<br/>DATA_DIR")]
    API -->|kick| RUNNER
    RUNNER -->|"1 · analyze"| GEMINI["Gemini 2.5 Flash<br/>Files API"]
    RUNNER -->|"2 · frames + strips"| FF
    FF -->|screenshots| DISK
    RUNNER -->|"3 · commit report + findings"| DB
    RUNNER -->|"4 · ensureFreshPdf"| PDF
    PDF -->|"PDF, atomic rename"| DISK
    DB -.->|behind reports| DSYNC
    DSYNC -->|push PDF| DROPBOX["Dropbox<br/>client folder"]
    API -.->|errors| SENTRY["Sentry"]
    SPA -.->|errors| SENTRY
```

Diagrams verified against commit `10f0456` (2026-08-30). An interactive,
source-linked version of the same runtime map lives at
[docs/architecture/runtime.architecture.html](./docs/architecture/runtime.architecture.html)
(a single file with no external scripts; fonts load from Google Fonts when
online and fall back offline; each node links the files and lines behind it). Its typed source is
[docs/architecture/runtime.architecture.json](./docs/architecture/runtime.architecture.json),
which pins the commit above and lists every file it cites — regenerate both
and re-pin whenever a cited file changes. The HTML is generated, never
hand-edited: it is rendered from the JSON by the Archify CLI (tt-a1i/archify,
MIT, v2.16), `archify deliver architecture <json> <html> --quality showcase
--repo-root .`, which validates the JSON and its source references before
replacing the file.

Report generation is a background job, not a long request. The route answers
202 after committing the job row; the SPA polls; the runner does the work and
its PDF render is the same `ensureFreshPdf` call the download route and the
Dropbox sweeper make, so a PDF is always rebuilt from database rows rather
than trusted from disk.

```mermaid
sequenceDiagram
    participant PM as Project manager
    participant SPA
    participant API
    participant DB as Postgres
    participant R as Job runner
    participant G as Gemini
    PM->>SPA: select walkthrough video
    SPA->>API: POST /api/reports/generate
    Note over API: multer writes the video to the mounted disk during the request
    API->>DB: insert report_jobs row
    API-->>SPA: 202 + job id
    API->>R: kick drain
    SPA->>API: poll job status (until terminal)
    R->>G: upload + analyze (10 min budget)
    G-->>R: findings + timestamps
    R->>R: extract frame + alternate strip per finding (ffmpeg)
    R->>DB: one transaction: report, findings, frame candidates
    R->>R: ensureFreshPdf — render from DB rows, atomic rename
    SPA-->>PM: report ready
```

## Where things live

- `lib/api-spec/openapi.yaml` — OpenAPI contract (source of truth)
- `lib/db/src/schema/reports.ts` — DB schema (reports + findings tables)
- `artifacts/api-server/src/routes/reports.ts` — core report generation route
- `artifacts/api-server/src/lib/job-runner.ts` — in-process job runner (concurrency 1, watchdog, bounded retries)
- `artifacts/api-server/src/lib/report-pipeline.ts` — the four-stage generation pipeline (analyze, extract, commit, render)
- `artifacts/api-server/src/lib/dropbox-sync-runner.ts` — Dropbox delivery sweeper
- `artifacts/api-server/src/lib/gemini.ts` — Gemini Files API + video analysis
- `lib/video-upload/src/index.ts` — the one rule for which uploads are walkthroughs, read by the front end, the API upload filter and the Gemini MIME resolution
- `artifacts/api-server/src/lib/pdf-generator.ts` — PDF report generation (pdfkit)
- `artifacts/api-server/src/lib/frame-extractor.ts` — ffmpeg frame extraction
- `artifacts/site-readiness/src/` — React frontend (upload, report history, report detail)
- `artifacts/api-server/uploads/` — runtime storage for videos, screenshots and PDFs in development (gitignored); production uses the same layout under the mounted disk (`DATA_DIR=/var/data`, see `src/lib/storage-paths.ts`)

## Architecture decisions

- **pdfkit externalized from esbuild**: pdfkit → fontkit → @swc/helpers chain breaks esbuild bundling. Added `pdfkit` and `fontkit` to `external[]` in `build.mjs` so they load from node_modules at runtime.
- **api-zod lib gets `"dom"` in tsconfig**: The multipart form schema generates `File` and `Blob` types; adding `"dom"` to lib makes them available without removing the binary type from the spec.
- **Gemini Files API used directly**: The Replit AI Integrations proxy does not support the Files API (required for video upload), so the app uses the user's own `GEMINI_API_KEY` with the `@google/genai` SDK.
- **Express timeout extended to 15 min**: Video analysis via Gemini can take several minutes; the default Express timeout would kill long-running requests. Generation has since moved to a background job and the route answers 202, so the global 15-minute `res.setTimeout` in `app.ts` predates that move rather than guarding analysis.
- **ffmpeg from the bundled `ffmpeg-static` binary**: the server resolves ffmpeg via the `ffmpeg-static` package (only if it actually runs), falling back to PATH, so it works off Replit. `ffprobe` is still taken from PATH and is optional — without it the timestamp bounds check is skipped. Supersedes the earlier Replit-only decision to rely on the NixOS environment.

## Product

- Upload page: drag-and-drop video upload with optional project name, generates a report with AI, shows loading state during processing
- Report history: past reports listed on the upload page with status badges and finding counts
- Report detail: full findings list with embedded screenshots, status badges, action items, and a PDF download button
- Stats header: real-time counts of total reports, findings, and status breakdown

## User preferences

- Company name: Texas Metal Equipment
- Brand colors: silver and black

## Gotchas

- pdfkit must remain in `external[]` in `build.mjs` — bundling it breaks @swc/helpers resolution
- After any `lib/api-spec/openapi.yaml` change, run codegen before touching frontend code
- Video processing time scales with video length and has not been measured systematically; ARCHITECTURE.md previously claimed 2–10 min while the upload screen tells users 1–3 min (`artifacts/site-readiness/src/pages/home.tsx`). Reconcile from real measurements during ClickUp card 86bb0vkrm (field testing). The frontend shows a visible loading state throughout.
- Screenshots, PDFs and videos live under `DATA_DIR` (`src/lib/storage-paths.ts`) — the working directory in development, the mounted 10 GB Render disk in production, so they survive a redeploy. Object storage becomes necessary only if the pipeline ever splits into its own service (ADR 0001 R5/R12)

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
