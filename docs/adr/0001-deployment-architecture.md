# ADR 0001 — Deployment architecture: Render + Supabase + Dropbox

- **Status:** Accepted (TACL, 2026-07-23). Decision owner: Bruno (technical lead).
- **Supersedes / reconciles:** the Epic 1 spike card `86bb0vjmr`, which said "No
  Supabase — auth will be app-managed." That note is **withdrawn**: Supabase stays
  in, matching the 07/17 call decisions in the ClickUp project doc (deliverable #1
  "Render + Supabase", Supabase Auth, Supabase Storage). No documented 7/20 reversal
  exists; we proceed with Supabase in.
- **Client:** Texas Metal Equipment. Cost owner: Julie Travioli (Accounting),
  sensitive to recurring/creeping bills. Timeline: kickoff 2026-07-22, target
  2026-08-19 (~4 weeks).

## Context

The app was generated on Replit and must move off it. It records a narrated
phone walkthrough → uploads → Gemini analysis → ffmpeg frame extraction → pdfkit
PDF. Volume today ~10 inspections/month, target ~100. Videos are ~100MB+.

Constraints and decisions already documented (07/17 call + repo review):
- Individual PM logins required (no auth exists today).
- **Keep the source video** (compressed) — reverses the current delete-after-processing.
- **Async processing** (enqueue + poll) — the current synchronous 2–15 min request
  is fragile on cellular and blocks a single instance.
- Dropbox archive on **TME's own account**: compressed videos → "site visit videos"
  (auto-purge, default 6 months, configurable), PDFs → "Site Visits" (kept forever).
- Repo gotchas: change `openapi.yaml` first then run Orval codegen; keep
  `pdfkit`/`fontkit` in esbuild `external[]`; ffmpeg is invoked from PATH.

## Decision

### Compute — Render
- **Web service** (`api-server`): accepts the upload, writes it to durable storage,
  enqueues a job, returns `202` immediately. Standard 2GB ($25) — the 500MB upload
  buffer needs the headroom. (A Starter $7 web + heavier worker split is viable; see
  cost.)
- **Background worker**: runs the Gemini → ffmpeg → PDF pipeline off the request
  path, updating job status. Standard 2GB ($25). This is the load-bearing fix for
  the reliability failures below.
- **Static site** (`site-readiness`): free. Configure an `/api` rewrite to the web
  service (the generated client calls `/api` relative to origin — see risk R6).

### Data / auth / durable storage — Supabase
- **Postgres**: the app DB moves to Supabase's Postgres (replaces a separate Render
  managed Postgres). Drizzle points `DATABASE_URL` at Supabase.
- **Auth**: Supabase Auth for individual PM logins. Chosen over hand-rolled
  app-managed auth to fit the 4-week timeline and shrink the security surface.
- **Storage**: Supabase Storage (S3-compatible object storage) for screenshots and
  the servable copy of each PDF. Chosen over a Render Persistent Disk, which
  **blocks zero-downtime deploys, pins the service to a single instance, and is
  unavailable at build/pre-deploy** (verified on render.com) — all bad fits for a
  service that also needs an async worker.

### Archive — Dropbox (TME account)
- Compressed videos and finalized PDFs auto-save to TME's Dropbox (Epic 6). The
  large, growing files live on the client's own storage; Render/Supabase hold only
  bounded working artifacts. This is the structural answer to Julie's storage-cost
  concern.

### Processing model
- **ffmpeg**: ship the worker as a Docker image that `apt-get install ffmpeg`
  (provides **both `ffmpeg` and `ffprobe`** — the code needs both, and `ffmpeg-static`
  ships ffmpeg only). Add a startup preflight that fails loud if either binary is
  missing (Epic 0 card 11 / `86bb2kb14`).
- **Video memory**: fix the `readFileSync` + Blob (~2× file) buffering with
  client-side compression + streaming (Epic 6 compression, `86bb0vkgf`). Without it,
  a 500MB upload OOMs a 2GB instance under any concurrency.
- **Migrations**: adopt versioned migrations (`drizzle-kit generate` + `migrate`) for
  prod — never `push` against a live prod DB (no history, no rollback).
- **Gemini**: set `media_resolution: "low"` in `gemini.ts` (~3× fewer video tokens);
  add retry/backoff around the Files API poll (currently a 10-min hard cap, no retry).

## Firm monthly cost (for Julie)

Two invoices: the TACL-managed platform, plus Google's Gemini usage. Dropbox is on
TME's existing account (no new bill).

| | Pilot (Supabase Free, low volume) | Production (~100 visits/mo) |
|---|---|---|
| Render web service | Starter $7 | Standard $25 |
| Render worker | Standard $25 | Standard $25 |
| Render static site | $0 | $0 |
| Render workspace | Hobby $0 | Hobby $0 (Pro $25 if scaling/zero-downtime needed) |
| Supabase | Free $0 | Pro $25 (Postgres + Auth + 100GB storage) |
| **Platform subtotal** | **~$32/mo** | **~$75/mo** |
| Gemini (Google, variable) | ~$5–10/mo | ~$10–25/mo (halved by `media_resolution:low`) |
| Dropbox | TME's account | TME's account |
| **All-in** | **~$37–42/mo** | **~$85–100/mo** |

**This is materially higher than the doc's original "$20–30/mo" rough guess**, for two
honest reasons that predate this analysis: (1) async requires a second compute service
(worker), and (2) Supabase Pro + the Gemini bill were not counted. Surfacing this now
is the point — a firm number Julie can budget against, not a surprise later. The only
variable-cost line is Gemini, capped by `media_resolution:low` and bounded by the
6-month Dropbox video purge.

## Consequences / risks (from the gstack adversarial review)

- **R1 — sync/blocking execution:** today one report blocks the event loop
  (`execSync` ffmpeg, `readFileSync` video), starving even `/healthz` → Render restarts
  the instance mid-job. The worker split is mandatory, not optional. (`reports.ts`,
  `frame-extractor.ts`, `gemini.ts`)
- **R2 — 15-min inline request** won't survive cellular / proxy timeouts; the async
  `202 + poll` model replaces it. Verify Render's actual request timeout regardless.
- **R3 — OOM:** 500MB `readFileSync` + Blob ≈ 1GB+ per request; gated on the
  compression/streaming fix.
- **R4 — public unauthenticated `/generate`** on a public URL = DoS + Gemini
  cost-amplification. Auth + rate limit before it goes public.
- **R5 — storage path coupling:** code hardcodes `process.cwd()/uploads`; moving to
  Supabase Storage removes the disk-mount-path failure mode entirely.
- **R6 — static/API split:** the generated client fetches `/api` relative to origin
  and never applies a base URL, so the static site needs an `/api` rewrite to the web
  service, or it hits the static origin. (`lib/api-client-react/src/custom-fetch.ts`)
- **R7 — input format:** iPhone `.mov`/HEVC is hardcoded to Gemini as `video/mp4`
  (`gemini.ts`); preserve the real MIME (Epic 0 card 7 / `86bb2kanv`).
- **R8 — runtime `external[]` deps:** the Docker/runtime image must ship
  `node_modules` with the pnpm store intact so pdfkit can read its `.afm` fonts and
  `@google/genai` resolves at runtime.

## Open business inputs (ask Marcus/Julie — not architecture)

1. Confirm the ~$40 pilot / ~$85–100 production number against Julie's budget.
2. Final video-retention period (Epic 6 default 6 months, "TBC with Julie/Ryan").
3. Confirm nothing in the undocumented 7/20 call contradicts "Supabase in."
