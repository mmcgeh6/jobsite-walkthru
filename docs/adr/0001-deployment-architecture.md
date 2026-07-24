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

Re-validated 2026-07-23 against live vendor pricing plus an independent cross-check.
Two invoices: the TACL-managed platform, plus Google's Gemini usage. Dropbox is on
TME's existing account (no new bill to this budget — but see risk R9).

| Line | Pilot (~10/mo) | Production (~100/mo) | Source / confidence |
|---|---|---|---|
| Render web service | Starter 512MB $7 | Starter 512MB $7 | render.com — high spec / med price |
| Render worker | Standard 2GB $25 | Standard 2GB $25 | same |
| Render static site | $0 | $0 | render.com/docs/free — high |
| Render workspace | Hobby $0 | Hobby $0 | new-workspace-plans — high (25 svc, 5GB bw) |
| Render bandwidth | $0 (~2GB < 5GB incl.) | ~$3 (~20GB, $0.15/GB over) | high |
| Supabase | Free $0 | Pro $25 | supabase.com/pricing — high |
| Gemini (Google, variable) | ~$0.30–1.20 | ~$3–12 | ai.google.dev — high |
| Dropbox | TME's account | TME's account | — |
| **All-in** | **~$33/mo** | **~$63–72/mo (budget $70)** | |

Realistic worst case (500MB videos, default-resolution Gemini, worker bumped to Pro
4GB): **~$95–110/mo** — every escalation path below is individually controllable.

**Firm findings, verified:**
- Gemini bills only on video **duration + resolution, not file size**: default ~300
  tok/sec (258/frame @1fps + 32 audio), low ~100 tok/sec. A 20-min video = ~$0.05
  (low) to ~$0.12 (default) per report; 2.5 Flash has **no >200k-token tier**. The
  earlier "$10–25/mo" guess was wrong; the real Gemini line is ~$3–12/mo at 100/mo.
- The web tier can be **Starter $7** (async: it stream-receives the upload to disk and
  enqueues; only the worker holds video in RAM). Both Render figures come from a
  JS-rendered pricing page no tool could read directly — corroborated across Render's
  own docs + its "$13/mo Starter+Postgres example," but confirm the two compute prices
  live on render.com/pricing before quoting a contractual number.
- This is still above the doc's original "$20–30/mo" guess (which predated the async
  worker and Supabase Pro), but the production number is **~$70, not ~$85–100** as an
  earlier draft of this ADR stated.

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
- **R9 — the client's Dropbox plan is a real dependency (not free at volume):** at
  100 visits/mo × ~100MB, ~10GB/mo of new video accrues; with 6-month retention that
  is ~60GB standing. Dropbox Basic (2GB) breaks in weeks — TME needs Plus/Business.
  Cost is theirs, but the plan must be confirmed or the auto-save fails. Watch Dropbox
  API rate limits under bursts.
- **R10 — Supabase Free pauses after 1 week idle:** fine only for a regularly-used
  pilot; a production or intermittently-used app must be on Pro ($25) or run a
  keep-alive. Do not ship a client pilot on Free without this understood.
- **R11 — worker is always-on ($25 fixed, no scale-to-zero):** for a low-volume pilot
  a mostly-idle 2GB worker dominates cost; collapsing web+worker into one Standard 2GB
  service with an in-process queue is $25 total instead of $32, at the cost of the
  concurrency isolation the split buys.

## Open business inputs (ask Marcus/Julie — not architecture)

1. Confirm the **~$33 pilot / ~$70 production** number (worst case ~$95–110) against
   Julie's budget. Note the two Render compute prices want a 60-second live confirm.
2. Final video-retention period (Epic 6 default 6 months, "TBC with Julie/Ryan").
3. Confirm nothing in the undocumented 7/20 call contradicts "Supabase in."
4. **Confirm TME's Dropbox plan** has room for ~60GB of retained video (R9).
