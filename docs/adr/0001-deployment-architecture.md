# ADR 0001 — Deployment architecture: Render + Dropbox

- **Status:** Accepted (TACL, 2026-07-23; **revised 2026-07-24 — Postgres moved to
  Render, Supabase dropped**). **Deployed live 2026-07-24** on the TME Render workspace
  (API https://tme-site-visit-api.onrender.com, site https://tme-site-visit-web.onrender.com;
  pending only the real Gemini key). Decision owner: Bruno (technical lead).
- **2026-07-24 correction:** an earlier revision of this ADR put Postgres, Auth and
  Storage on Supabase, reasoning from the 07/17 project doc that no later reversal was
  documented. That was wrong. A subsequent Bruno/Marcus call **dropped Supabase and put
  Postgres on Render** — which is what the Epic 1 spike card `86bb0vjmr` ("No Supabase —
  auth will be app-managed") and the scaffold card `86bb0vjq2` ("managed Postgres and a
  storage bucket") already said. This ADR now matches them: **Render for compute +
  Postgres, app-managed auth, object storage for working files, Dropbox for the archive.
  No Supabase.**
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
  (auto-purge, default one year, configurable), PDFs → "Site Visits" (kept forever).
  What shipped differs on compression: nothing on the server compresses video,
  and the browser-side compression exists only as the `/lab/compression` route
  (`artifacts/site-readiness/src/pages/compression-lab.tsx`), a measurement
  page outside the upload flow. Archived walkthroughs are the uploaded bytes.
- Repo gotchas: change `openapi.yaml` first then run Orval codegen; keep
  `pdfkit`/`fontkit` in esbuild `external[]`; ffmpeg is invoked from PATH.

## Decision

### Compute — Render

Two stages, because the scaffold card ("off Replit, pipeline runs E2E") and the
reliability hardening are different amounts of work:

- **Scaffold MVP — one combined service, Standard 2GB ($25).** Runs the whole app
  (upload + Gemini → ffmpeg → PDF) in a single Render web service with an in-process job
  queue, mounting a Persistent Disk for the servable PDF. Gets it off Replit and running
  end to end with the fewest moving parts. It must still not block the event loop on a
  request (see R1).
- **Hardening — split into web + worker.** Once volume/reliability demand it:
  - **Web service** (`api-server`): stream-receives the upload, enqueues a job, returns
    `202`. **Starter 512MB ($7)** suffices — it never holds the video in RAM.
  - **Background worker**: runs Gemini → ffmpeg → PDF off the request path. **Standard
    2GB ($25).** The load-bearing fix for the reliability failures below.
  - Splitting means the two services can no longer share a Render disk → working files
    move to external object storage (see storage below).
- **Static site** (`site-readiness`): free. Configure an `/api` rewrite to the app
  service (the generated client calls `/api` relative to origin — see risk R6).

### Data / auth / durable storage — Render (no Supabase)

- **Postgres**: Render managed Postgres, Basic-256mb — **$10.5/mo as actually provisioned**
  ($6 compute + Render's default 15GB disk at $0.30/GB = $4.5) — the relational data
  (reports + findings) is small; media never lives here. Drizzle points `DATABASE_URL` at
  it. (Render Postgres **Free is $0 but self-deletes after 30 days** — unusable for a real
  deployment; the smallest paid tier is the floor.)
- **Auth**: **app-managed** individual PM logins (a later epic), per spike card
  `86bb0vjmr`. Trade-off accepted: a session store, password hashing and reset flow we own
  and must secure, rather than a managed Auth. Out of scope for the scaffold card; does not
  block it — but `/generate` must not be public until auth lands (R4).
- **Working-file storage**: screenshots are intermediate (embedded into the PDF, then
  disposable) and can live in the worker's tmp. The one durable working artifact is the
  **servable copy of each finished PDF**:
  - **Scaffold MVP — combined service + Render Persistent Disk ($0.25/GB/mo).** Simplest
    lift off Replit. A Render disk mounts to exactly **one** service, so this holds only
    while web + worker are the _same_ service. Accepts the disk trade-offs (no
    zero-downtime deploy, single instance, absent at build/pre-deploy — verified on
    render.com); fine for one low-traffic client.
  - **After the worker split — external object storage** (Cloudflare R2, ~$0.015/GB, no
    egress) shared by both services, since a Render disk cannot span the two. This is the
    job of card `86bb0vjr4` and the storage answer the day this needs to scale. The big
    files (videos, finished PDFs) go to **Dropbox** regardless (Epic 6), so this bucket
    only ever holds small, bounded working copies.

### Archive — Dropbox (TME account)

- Compressed videos and finalized PDFs auto-save to TME's Dropbox (Epic 6). The
  large, growing files live on the client's own storage; Render holds only bounded
  working artifacts. This is the structural answer to Julie's storage-cost concern.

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
- **Gemini**: set `media_resolution: "low"` in `gemini.ts` (~3× fewer video tokens).
  The 10-min cap is now enforced against the request rather than only between
  requests, and exceeding it requeues the job under the attempt cap with the
  video kept, so "no retry" no longer holds. That cap now covers the whole
  analysis, not just the Files API poll: `files.upload` and `generateContent`
  share the same budget rather than carrying separate caps of their own, so the
  worst case stays the ten minutes a project manager is told about instead of
  becoming the sum of three numbers. Measured against seven complete production
  runs on 2026-08-23, whose worst total was 110.4s across all three phases.
  Note the SDK documents its abort signal as client-side only: an expired
  budget stops the server waiting, and does not stop Gemini working or billing.
  Still open, and a capacity fact rather than a tidiness one: on the UPLOAD the
  signal is not merely advisory, it is never read at all, so an expired budget
  leaves the chunked transfer running with its own retries, holding a file
  handle, a socket and ~16MB of live buffers on the 2GB instance that is also
  the web server. The retry used to be immediate, so it competed with that
  abandoned transfer for one uplink and was more likely to expire than the
  attempt that provoked it. That part is repaired: `not_before` shipped, and
  the wait is now `retryDelayMs`, one minute before the first retry and
  doubling after it.

  What the wait does not repair is OVERLAP, and raising the attempt cap to four
  widened it, so state the bound rather than leaving it to be discovered. Keep
  two numbers apart here, because conflating them is what makes this sound
  worse than it is: a job that expires on the upload every time now makes four
  STARTS instead of two, but the most transfers that can be live AT ONCE is
  three, for the reason worked out below.

  Three is therefore the number to budget. The SDK chunk-reads from a path at
  an 8MB `MAX_CHUNK_SIZE` and copies each chunk into a Blob, so a transfer is
  ~16MB of live buffers: three is ~48 to 72MB on a 2GB instance, 2 to 4% of
  RAM, rather than three copies of a 500MB file, plus three file descriptors
  and three sockets. Against the two that were already reachable, this change
  buys one more live transfer, so roughly 16 to 24MB, one descriptor and one
  socket.

  Read the direction carefully, because the count rising makes it sound worse
  than it measures. Each chunk POST carries no signal and no timeout, so an
  abandoned transfer dies at undici's 300s default times three retries, roughly
  fifteen minutes. For a first transfer to still be live when a fourth start
  begins it would have to survive about 1620s, counting the runs as well as the
  waits. It cannot, so four at once is not actually reachable: the most that
  can overlap is three, and only briefly. And because the waits GROW, each
  successive retry gives the previous abandoned transfer more time to die than
  the flat minute did. Per-retry overlap is strictly less likely after this
  change; only the number of overlaps that are possible at all went up.

  The same doubling applies on Gemini's side: a requeue re-uploads under a new
  name and nothing deletes the old one, so four starts can leave four remote
  copies of a walkthrough instead of two, reclaimed by Gemini's own expiry
  rather than by us.
  Also still open: any backoff WITHIN the poll.

## Firm monthly cost (for Julie)

Numbers below are the **actual** figures from Render's Blueprint provisioning on 2026-07-24
(the pilot line is what Render quoted and billed), not just list pricing. Two invoices: the
TACL-managed Render platform, plus Google's Gemini usage. Dropbox is on TME's existing
account (no new bill to this budget — but see risk R9).

| Line                      | Pilot (~10/mo)               | Production (~100/mo)                       | Source / confidence                |
| ------------------------- | ---------------------------- | ------------------------------------------ | ---------------------------------- |
| Render compute            | Combined Standard 2GB $25    | Web Starter $7 + Worker Standard $25 = $32 | render.com/pricing — **confirmed** |
| Render Postgres           | Basic-256mb + 15GB **$10.5** | Basic-256mb + 15GB **$10.5**               | Render Blueprint — **actual**      |
| Working-file storage      | Render Disk 10GB $2.5        | R2 ~$1–3                                   | Render Blueprint — actual (pilot)  |
| Render static site        | $0                           | $0                                         | render.com/docs/free — high        |
| Render workspace          | see note                     | see note                                   | TME workspace is on **Pro**        |
| Render bandwidth          | $0 (~2GB < 5GB incl.)        | ~$3 (~20GB, $0.15/GB over)                 | high                               |
| Gemini (Google, variable) | ~$0.30–1.20                  | ~$3–12                                     | ai.google.dev — high               |
| Dropbox                   | TME's account                | TME's account                              | —                                  |
| **All-in**                | **~$38/mo**                  | **~$54–62/mo (budget $70)**                |                                    |

The pilot **$38/mo** is the number Render itself showed at deploy (compute $25 + Postgres
$10.5 + disk $2.5). The Postgres came in at **$10.5, not the $6** an earlier draft quoted —
the $6 is the compute tier; Render provisions a **default 15GB DB disk** ($4.5) on top.
Workspace note: the **TME workspace is on Render's Pro plan**, which may carry a workspace
fee beyond these per-service costs (a pre-existing account setting, shared with FEP/LCA).
Keeping production on the **combined** Standard 2GB service (no split) holds compute at
$25 → all-in ~$44–53; split only when concurrency demands it. Realistic worst case
(500MB videos, default-resolution Gemini, worker bumped to Pro-4gb $85, Postgres
Basic-1gb $19): **~$95–130/mo** — every escalation path below is individually
controllable.

**Firm findings, verified:**

- **Render Postgres, actual:** the Basic-256mb **compute** tier is $6, but Render provisions a
  default **15GB DB disk** ($0.30/GB = $4.5) on top, so the real line is **$10.5/mo** (seen at
  provisioning). Tiers for reference (render.com/pricing): Free $0 but **self-deletes after 30
  days**, Basic-256mb $6, Basic-1gb $19, Basic-4gb $75, Pro-4gb $55. The data is tiny; the
  15GB is Render's floor, not our need (can't shrink a DB disk after creation).
- Gemini bills only on video **duration + resolution, not file size**: default ~300
  tok/sec (258/frame @1fps + 32 audio), low ~100 tok/sec. A 20-min video = ~$0.05 (low) to
  ~$0.12 (default) per report; 2.5 Flash has **no >200k-token tier**. Real Gemini line is
  ~$3–12/mo at 100/mo. Lever: set `media_resolution:"low"` in `gemini.ts`.
- Render compute confirmed: Starter $7, Standard 2GB $25, Pro-4gb $85 (worst-case worker).
- **Still cheaper than the withdrawn Supabase design** (~$63–72 production): dropping Supabase
  Pro ($25) for Render Postgres ($10.5 all-in) nets ~$14/mo, removes the Supabase-Free-pause
  failure mode, and collapses the stack to a single vendor and bill.

## Consequences / risks (from adversarial review of this design)

- **R1 — sync/blocking execution:** today one report blocks the event loop
  (`execSync` ffmpeg, `readFileSync` video), starving even `/healthz` → Render restarts
  the instance mid-job. The worker split is mandatory, not optional. (`reports.ts`,
  `frame-extractor.ts`, `gemini.ts`)
  **RESOLVED.** Both halves are gone: `execSync` became async `spawn` (PR #27)
  and the synchronous `readFileSync` of the video became a streamed upload
  (card `86bb80pb0`), and the in-process job runner with concurrency 1 replaced
  the worker split this risk called mandatory. See R11 for why that split stayed
  unbuilt.
  Narrowed deliberately: BOTH HALVES THIS RISK NAMED are gone, which is not the
  same as "nothing blocks the event loop". pdfkit is entirely synchronous and is
  on the report path (`generatePdf` reads each screenshot through `readFileSync`
  inside `doc.image`, then assembles on `doc.end()`), measured at roughly 90ms
  unbroken for a 25-finding report with small fixtures. That is two orders of
  magnitude away from the multi-second stalls this risk was about, so it is not
  reopened, but the earlier sentence claimed more than shipped.
- **R2 — 15-min inline request** won't survive cellular / proxy timeouts; the async
  `202 + poll` model replaces it. Verify Render's actual request timeout regardless.
- **R3 — OOM:** 500MB `readFileSync` + Blob ≈ 1GB+ per request; gated on the
  compression/streaming fix.
  **Streaming half RESOLVED 2026-08-04** (card `86bb80pb0`): `gemini.ts` hands
  the SDK the file path, so peak upload memory no longer scales with the file.
  The compression half is still open (card `86bb0vkgf`).

  **The figure, corrected 2026-08-05, because the first one was wrong by roughly
  8x and this is the number the next capacity decision gets made from.** An
  earlier version of this entry said "a constant ~16MB". 16MB is the SDK's
  PER-CHUNK allocation (`MAX_CHUNK_SIZE` 8MB, plus a Blob copy of each chunk),
  not the cost to the process. Measured against the real 2.6.0 uploader with a
  500MB file and forced GC between rounds: peak RSS ~220MB and settled ~194MB
  against a ~77MB baseline, so the delta is roughly **+115MB steady, +140MB
  peak**. The old shape measured 1188MB peak on the same harness, so the fix is
  real and large; only the number was wrong.

  "Constant" survives, and that is the part that matters: 100MB, 250MB and
  500MB files all plateau around the same figure, so this is not a leak and it
  does not scale with the upload cap. But two concurrent uploads is ~280MB on a
  2GB box that is also the web server, which reads very differently from 32MB.
  Budget against the measured figure before raising job concurrency past 1 or
  raising multer's 500MB cap. Caveat: measured against a loopback stand-in for
  the Files API, so real peak is likely lower, since GC gets more room when the
  chunk POSTs are not instant. It cannot be 16MB.

  Note the resolution is only as durable as `@google/genai`'s uploader, which no
  test can exercise directly. `gemini.test.ts` pins the installed version to
  exactly 2.6.0 so a bump goes red — see the Gemini bullet in CLAUDE.md.

- **R4 — public unauthenticated `/generate`** on a public URL = DoS + Gemini
  cost-amplification. Auth + rate limit before it goes public.
- **R5 — storage path coupling:** code hardcodes `process.cwd()/uploads`. Fine behind a
  Render disk while the app is one service; the moment the worker splits, move working
  files to object storage (R2) so no code depends on a shared mount path.
- **R6 — static/API split:** the generated client fetches `/api` relative to origin
  and never applies a base URL, so the static site needs an `/api` rewrite to the web
  service, or it hits the static origin. (`lib/api-client-react/src/custom-fetch.ts`)
- **R7 — input format:** iPhone `.mov`/HEVC is hardcoded to Gemini as `video/mp4`
  (`gemini.ts`); preserve the real MIME (Epic 0 card 7 / `86bb2kanv`).
- **R8 — runtime `external[]` deps:** the Docker/runtime image must ship
  `node_modules` with the pnpm store intact so pdfkit can read its `.afm` fonts and
  `@google/genai` resolves at runtime.
- **R9 — the client's Dropbox plan is a real dependency (not free at volume):** at
  100 visits/mo × ~100MB, ~10GB/mo of new video accrues; with the one-year retention
  the client settled on, that is ~120GB standing, twice what this record first sized.
  Dropbox Basic (2GB) breaks in weeks — TME needs Plus/Business.
  Cost is theirs, but the plan must be confirmed or the auto-save fails. Watch Dropbox
  API rate limits under bursts.
- **R10 — app-managed auth is a real build cost & security surface:** dropping Supabase
  Auth means individual PM logins are ours to build and secure — session store, password
  hashing, reset flow, rate-limiting. Real work in a later epic. The scaffold ships without
  auth, so `/generate` must not be publicly reachable until it lands (compounds R4).
- **R11 — worker is always-on ($25 fixed, no scale-to-zero):** for a low-volume pilot a
  mostly-idle 2GB worker dominates cost; the scaffold MVP therefore _starts_ as one
  combined Standard 2GB service ($25) with an in-process queue, splitting into web+worker
  only when concurrency demands it.
- **R12 — a Render Persistent Disk mounts to one service only:** the day the async worker
  becomes its own service, web and worker cannot share a disk. Do not build the scaffold's
  storage layer assuming a shared mount survives the split — the servable-PDF path must be
  swappable to object storage (R2) without a rewrite (card `86bb0vjr4`).

## Amendment, 2026-08-10: how `render.yaml` is applied

This ADR provisioned the stack from a Render Blueprint on 2026-07-24. That
Blueprint has synced exactly twice, both times on that night, and both syncs
errored. It has not attempted a sync since, including on 2026-07-28 when
`render.yaml` itself changed, which contradicts Render's documented behaviour
that a push modifying the blueprint file triggers one. Auto-sync is dead here,
not merely failing.

Neither sync failed on the file. Sync 1 created the static site and the Postgres
and then errored while the static build was failing (`corepack enable` against
Render's read-only filesystem). Sync 2 created the API, whose first deploy hit
`update_failed`. Resource creation timestamps sit inside the sync windows, which
is what establishes the order.

**Decision: `render.yaml` is the source of truth for Render configuration, and
applying it is a deliberate act rather than an automatic one.** Auto-sync was
turned off on 2026-08-11 (`autoSync: false`, `status: paused`), so nothing can
apply this file without someone choosing to.

It was turned off through `PATCH /v1/blueprints/{id}`, an endpoint the API does
not document and which answers `OPTIONS` with `Allow: GET`. Worth recording for
whoever needs it next, and worth recording how it was found: the PATCH was sent
as a probe for whether the endpoint existed, which is a state change dressed as
a question and not a thing to repeat.

No sync has ever succeeded, so **nothing in `render.yaml` has been applied to
the live services**; they were configured by hand. Making a sync succeed means
accepting one unordered redeploy of both services plus a re-run of the preDeploy
migration, which is a deliberate release decision rather than a tidy-up.

**Rejected: disconnecting the Blueprint.** It would leave the file as prose with
nothing claiming to own the configuration, which is the state that produced this
problem.

**Rejected: restoring auto-sync.** Render applies a Blueprint by redeploying
every affected service at once, in its own order. `.github/workflows/deploy.yml`
exists precisely because Render's per-service toggle cannot express "after", and
the API must go first because its deploy carries the schema migration. Automatic
sync would reintroduce that race, and a sync is also unpinned: it reads the file
at the tip of `main` rather than at a chosen commit, and it re-runs the preDeploy
migration with none of the workflow's checks in front of it. That is why the file
header carries a runbook whose last step is re-running the ordered deploy.

**What holds it honest:** `pnpm --filter @workspace/scripts run check:render-config`
checks the file's internal coherence and runs in CI. Comparing it against the live
services needs a Render credential and is a separate, manual gate. Neither is a
substitute for the other, and a green structural run says nothing about whether
production matches the file.

## Open business inputs (ask Marcus/Julie — not architecture)

1. Confirm the **~$38 pilot / ~$54–62 production** number (worst case ~$95–130) against
   Julie's budget. The pilot figure is what Render actually provisioned on 2026-07-24 (the
   Postgres line is $10.5, not the $6 first quoted); this is a real, billed number. Check
   whether the TME workspace's Pro plan adds a separate workspace fee.
2. ~~Final video-retention period.~~ **Settled 2026-07-28: one year**, superseding the
   six months floated here. The default and the standing-storage figure in R9 above
   were both updated when the retention pass was built.
3. **Confirm TME's Dropbox plan** has room for ~120GB of retained video (R9,
   at the one-year retention the client settled on).
