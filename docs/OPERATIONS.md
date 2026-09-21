# Operations

For whoever keeps the app running. Every claim below names the file it comes
from. Where a fact lives only in a hosting dashboard it says so: `render.yaml`
has never been applied (its header), so the service names, ids, plan and disk
below were read from the Render dashboard on 2026-09-13, and the Sentry alert
rules from the Sentry dashboard on the same day.

## Systems

| System            | What it holds                                                                                                  | Account holder                                                                                                                          | Where it is configured                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub repository | Source, CI (`.github/workflows/ci.yml`), production deploys (`.github/workflows/deploy.yml`)                   | The-AI-Consulting-Lab organisation; transfer to be confirmed at handover                                                                | Repository secret `RENDER_API_KEY`; branch protection on `main`                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Render workspace  | Web service `tme-site-visit-api` (Docker), static site `tme-site-visit-web`, Postgres `tme-site-visit-db`      | "TME Workspace", region Oregon (`render.yaml`); ADR 0001 records it on Render's Pro plan in 2026-07; holder to be confirmed at handover | Dashboard. `render.yaml` describes the intended configuration and has never been applied (its header)                                                                                                                                                                                                                                                                                                                                                                                              |
| Render disk       | `tme-data`, 10 GB at `/var/data`: uploaded videos in flight, screenshots, stored PDFs, staged photos           | Same workspace                                                                                                                          | `render.yaml` `disk:`; `DATA_DIR=/var/data` (`artifacts/api-server/src/lib/storage-paths.ts`)                                                                                                                                                                                                                                                                                                                                                                                                      |
| Sentry            | Projects `tme-api` and `tme-frontend`, one issue alert rule each                                               | To be confirmed at handover                                                                                                             | `SENTRY_DSN` on the API, `VITE_SENTRY_DSN` and `SENTRY_AUTH_TOKEN` on the static site (`.env.example`)                                                                                                                                                                                                                                                                                                                                                                                             |
| Google Gemini     | Video analysis through the Files API (`artifacts/api-server/src/lib/gemini.ts`)                                | To be confirmed at handover                                                                                                             | `GEMINI_API_KEY` on the API service                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Dropbox           | Delivered PDFs, archived walkthroughs, under `DROPBOX_ROOT_FOLDER` in the client's own account (`render.yaml`) | Texas Metal Equipment owns the account the app writes into; the app registration holder to be confirmed                                 | `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`, `DROPBOX_ROOT_FOLDER`, `DROPBOX_SYNC_EPOCH` on the API service                                                                                                                                                                                                                                                                                                                                                                   |
| Domain            | `app.tmeco.com`. The static site's `onrender.com` hostname keeps answering (`render.yaml` `domains:`)          | Texas Metal Equipment own `tmeco.com` and the CNAME in their DNS; Render issues the certificate against it                              | Attached in the Render dashboard; the blueprint has never been applied. The API has no custom domain, `/api/*` rewrites to it. A new hostname also goes into the API's origin allowlist (`require-known-origin.ts`), or every state-changing request from it answers 403. Moving OFF `tmeco.com` also means `SESSION_COOKIE_PARENT_DOMAIN` in `lib/auth.ts`: a clear naming a domain the browser will not accept is a silent no-op, and the planted-cookie recovery stops working with nothing red |

The static site never talks to the API host directly: Render rewrites
`/api/*` to it (`render.yaml` routes, `deploy.yml` smoke check).

Nothing checks that `app.tmeco.com` resolves or that its certificate is
current. The deploy smoke check, `check:deploy-freshness` and the browser gate
all use the `onrender.com` hostname on purpose, so a DNS change at the
client's registrar cannot fail our deploy. The cost is that the address people
actually type is the one no gate watches: check it by hand after any DNS or
certificate work.

## Secrets: where each one lives and how to replace it

Nothing in the repository holds a value. `render.yaml` marks every secret
`sync: false`, meaning the value exists only in the Render dashboard, and
`.env.example` names each variable with its purpose. Render redeploys a
service when its environment variables are saved; a redeploy of the API
re-runs the migration (`preDeployCommand`), which is a no-op on an unchanged
schema.

| Variable                                                         | Service  | To replace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GEMINI_API_KEY`                                                 | API      | Create a new key in Google AI Studio, save it on the service, confirm a report generates, then delete the old key. The API throws at startup without it (`.env.example`).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN` | API      | In the Dropbox App Console, regenerate the app secret, then mint a refresh token by running the app's OAuth flow with offline access, signed in as the account that owns the Site Visits folder. Save all three. The client exchanges the refresh token for a short-lived access token on the first Dropbox call after each start, and again when it expires (`artifacts/api-server/src/lib/dropbox-client.ts`). The boot log says whether delivery started and, if not, which variable stopped it (`dropbox-sync-boot.ts`); only the next delivered report proves the new credentials work. |
| `SENTRY_DSN`, `VITE_SENTRY_DSN`                                  | API, web | Sentry project Settings, Client Keys: create a key, save it, disable the old one. The web value is inlined at build time, so redeploy the static site. DSNs are public client keys, not secrets (`.env.example`).                                                                                                                                                                                                                                                                                                                                                                            |
| `SENTRY_AUTH_TOKEN`                                              | web      | Sentry organisation Auth Tokens: create a token scoped to `tme-frontend` releases, save it, revoke the old one. Used only at build time to upload source maps (`artifacts/site-readiness/vite.config.ts`).                                                                                                                                                                                                                                                                                                                                                                                   |
| `RENDER_API_KEY`                                                 | GitHub   | Render Account Settings, API Keys: create a key, paste it into the repository's Actions secret of the same name, delete the old key. `deploy.yml` fails early with a named error when it is missing.                                                                                                                                                                                                                                                                                                                                                                                         |
| `DATABASE_URL`                                                   | API      | Provided by Render from the Postgres instance. `render.yaml` declares it `fromDatabase`, but since the blueprint has never been applied the live value is whatever the dashboard holds; read it from the database page's connection strings.                                                                                                                                                                                                                                                                                                                                                 |

Non-secret switches on the API service, all shipped unset on purpose so a
deploy arms nothing: `WALKTHROUGH_ARCHIVE`, `WALKTHROUGH_PURGE_DELETE`,
`WALKTHROUGH_RETENTION_DAYS`, `ORPHAN_SWEEP_DELETE`, `DROPBOX_SYNC_EPOCH`.
Each compares against the exact string `true` where it is a switch;
`.env.example` documents every one.

## Deploy, redeploy, roll back

- Merging to `main` deploys production through `deploy.yml`: API first (its
  deploy runs the schema migration), then the static site, then a smoke check
  of `/api/healthz` on the API host and through the static site's `/api`
  rewrite. Docs-only merges do not deploy
  (`paths-ignore` in the workflow).
- Redeploy the current `main` without a commit: Actions, Deploy, "Run
  workflow" on `main`. On any other ref the deploy job is skipped and nothing
  ships. This is a full production deploy with its migration.
- Never press "Re-run jobs" on an older run to deploy: the guard in
  `scripts/deploy-commit-guard.mjs` refuses a commit that is no longer the tip.
  A red deploy job with a green tag job has two meanings, so read the
  smoke-check step before pressing anything: a 503 there means both services
  are already live at this commit and the database is the problem, and
  re-running would redeploy for nothing. When only the tag job is red,
  "Re-run failed jobs" re-runs the tagging alone and deploys nothing
  (`CLAUDE.md`, Deploys and Versioning).
- **Render's rollback button does not revert the schema.** Migrations run
  before the new image goes live, so rolling the image back leaves the newer
  schema in place; a migration that drops a column carries its restore SQL in
  a comment (`CLAUDE.md`, Deploys). Roll back with a revert commit merged
  through a pull request, which deploys forward, and keep it compatible with
  the schema that is already applied: an applied migration is never removed
  (`check:migrations` refuses it), so undoing one means a new migration.
- A red workflow run does not mean nothing shipped: `scripts/render-deploy.sh`
  watches a deploy, it does not own one. Check the Render dashboard first.
- `GET /api/version` reports the commit production is serving
  (`artifacts/api-server/src/routes/health.ts`); the `tag` job names a
  release `vYYYY.MM.DD[.N]` only after that answer matches the deployed
  commit.

## Backup and restore

**Postgres (`tme-site-visit-db`, plan `basic-256mb`, Postgres 18).** Per
Render's documentation on 2026-09-13 (https://render.com/docs/postgresql-backups),
Render keeps point-in-time recovery for a window that depends on the workspace plan
(3 days on Hobby, 7 days on Professional and above) and takes on-demand
logical exports from the database's Recovery page, kept for 7 days. Recovery
never overwrites: Render creates a new instance at the chosen moment, you
validate it, point the API's `DATABASE_URL` at it, and delete the original.
Confirm the workspace plan in the dashboard before relying on the window. A
`pg_dump` against the external connection string works from anywhere as an
extra copy.

**Disk (`tme-data`).** Per Render's documentation on 2026-09-13
(https://render.com/docs/disks), Render snapshots persistent disks once every
24 hours
and keeps the snapshots for at least 7 days. Restore from the service's Disks
page; everything written after the snapshot is lost, and a service with a
disk stops the old instance before starting the new one on every deploy, so
deploys are not zero-downtime. What is on it: uploaded videos still being
processed, screenshots, stored PDFs and staged photos under `/var/data`. PDFs
are always rebuilt from database rows (`ARCHITECTURE.md`); screenshots cannot
be regenerated once their walkthrough video is gone (`docs/GOTCHAS.md`, the
disk reclaim entry).

## Accounts and passwords

There is no self-signup and no admin screen. Accounts come from the list in
`artifacts/api-server/src/scripts/pm-users.ts`, and only from there: the seed
script takes no arguments, so a new person is added to that file first (a code
change and a deploy), then the seed run creates the account.

- **Create the accounts** (idempotent, never touches an existing one):
  `./scripts/seed-users.sh` locally, or from the Render dashboard shell on
  `tme-site-visit-api`: `pnpm --filter @workspace/api-server run seed:users`.
  New passwords are appended to `seed-credentials.txt` in the package
  directory, never printed. Read it, hand each password over out of band,
  delete the file.
- **Reset one password:** `./scripts/set-password.sh someone@example.com`
  locally, or from the Render shell:
  `pnpm --filter @workspace/api-server run set:password someone@example.com --yes`
  (`--yes` is required where there is no terminal to answer the prompt). It
  prints the target database and the resolved account before changing
  anything, generates a fresh temporary password, deletes that user's
  sessions, and writes the plaintext to `password-reset-credentials.txt` in
  `artifacts/api-server/` (`scripts/set-password.sh`,
  `artifacts/api-server/src/scripts/set-password.ts`). Delete the file after
  handing the password over; both files are gitignored and dockerignored.
- **Self-service reset is shipped disarmed.** The forgot-password page
  (linked from sign-in) answers that reset is not available yet, for every
  address, and it answers that identically for an address with an account and
  one without, so a disarmed deployment cannot be used to find out who has an
  account. `artifacts/api-server/src/lib/reset-delivery.ts` decides this, and
  it now has two delivery modes. `log` writes the link to the log and is
  refused unless `NODE_ENV` is exactly `development`, so it can never arm a
  deployed environment. `resend` sends the message.
- **Arming it** needs four variables on the API service, none of which are set:
  `PASSWORD_RESET_DELIVERY=resend`, `RESEND_API_KEY`, `PASSWORD_RESET_FROM`
  (an address on the domain verified with Resend, bare or as `Name <address>`)
  and `PASSWORD_RESET_LINK_BASE=https://app.tmeco.com`. The app answers on two
  hostnames, so that last one is what decides which one a reset link sends a
  person to, and it is refused unless it is an absolute `https` address with no
  credentials, query or fragment. Any of them missing keeps the flow disarmed, and the boot log
  states which state the deployment is in. A missing key, or a sender that is
  not shaped like an address, says why there once and not again; a link base
  that is simply wrong says nothing at any point, which is why it is worth
  reading against the hostname the PMs use. All four are
  declared in `render.yaml` as `sync: false`, so a blueprint apply prompts for
  them; the blueprint has never synced, so today they are set in the Render
  dashboard and the service is restarted.
- **Prove it armed by sending one message, not by reading the boot log.** The
  boot line reports only that the variables parsed. Resend refuses a sender on
  a domain it has not verified with a 403 at send time, and nothing before the
  first real request can tell you: the requester still sees the same answer,
  and the only record is one API log line naming the status. So after arming,
  request a reset for an address with an account, open the link from the
  inbox, set a password, and sign in with it. If nothing arrives, read the API
  log for `Resend refused the password reset email` and the status beside it,
  and check the domain's verification in the Resend dashboard. The boot log
  states which state the deployment is in
  (`artifacts/api-server/src/index.ts`).
- **The link works once and expires 60 minutes after it is issued**, and the
  message says so. Asking again invalidates the previous link.

## Monitoring

- **Sentry.** Nothing in the repository configures alerting. As read from the
  Sentry dashboard on 2026-09-13, each project has one issue alert rule,
  "Send a notification for high priority issues", whose action emails the
  issue owners and falls through to every active member of the Sentry
  organisation. To change who
  receives it: Alerts, open the rule, Edit, and under Actions pick a team,
  a member or an integration. The API initialises Sentry before anything else
  loads (`artifacts/api-server/src/instrument.ts`); the web app is DSN-gated
  and sends nothing without `VITE_SENTRY_DSN`.
- **Health.** `GET /api/healthz` answers 200 with `ok` or `degraded`, and 503
  only when a restart would help; Render restarts the instance after 60
  seconds of consecutive failures (`docs/GOTCHAS.md`, the health check
  entry). A database that refuses connections is `degraded` and still 200,
  because a fresh process would be refused too; one that stops answering, or
  reports too many connections, is 503 once the process has been up five
  minutes, because that is the case a restart can fix.
- **Logs.** The API logs JSON lines through pino to Render's log stream. Lines
  worth searching for after a deploy: `Password reset is DISARMED`,
  `Dropbox delivery is off` with its reason, `walkthrough retention is
REHEARSING`, `free space on the artifact volume`, `ffmpeg and ffprobe
available`, and `recovered report jobs interrupted by a restart`
  (`index.ts` and the boot modules under `artifacts/api-server/src/lib/`).

## Background work inside the API process

One process runs the API and every sweeper (`ARCHITECTURE.md`); there is no
worker service. Started from `artifacts/api-server/src/index.ts`:

| Job                                                     | Cadence                  | Switch                                                                                           | What to watch                                                                                                                                                                                                                                                            |
| ------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Report job runner (`job-runner.ts`)                     | On demand, concurrency 1 | none                                                                                             | A job heartbeats every 15 s; the watchdog (`job-watchdog-boot.ts`) checks every 15 s and settles one silent for 90 s: finished if its report was committed, failed if out of attempts, otherwise requeued with backoff. Interrupted jobs are reconciled at boot.         |
| Dropbox delivery (`dropbox-sync-runner.ts`)             | Every 30 s               | needs the three credentials, `DROPBOX_ROOT_FOLDER`, `DROPBOX_SYNC_EPOCH`                         | Refuses to start with any of them missing, and says which. A queue watchdog reports when the head of the delivery queue stops moving (`docs/GOTCHAS.md`).                                                                                                                |
| Walkthrough archive (`walkthrough-archive.ts`)          | Inside each finished job | `WALKTHROUGH_ARCHIVE=true`                                                                       | Not retried: a walkthrough filmed while Dropbox is unreachable is not archived (`CLAUDE.md`, Gotchas).                                                                                                                                                                   |
| Video sweep (`video-sweep-boot.ts`)                     | At boot, then hourly     | none                                                                                             | Removes uploaded videos no job needs; keeps failed ones inside a byte budget (`failed-video-retention.ts`).                                                                                                                                                              |
| Frame strip sweep (`frame-strip-boot.ts`)               | At boot, then hourly     | none                                                                                             | Reclaims expired alternate frames; skipped while a report is generating.                                                                                                                                                                                                 |
| Orphan artifact sweep (`orphan-artifact-sweep-boot.ts`) | At boot, then every 6 h  | `ORPHAN_SWEEP_DELETE=true`, otherwise it only logs what it would remove                          | The only pass that reports free disk space; it warns when space is low.                                                                                                                                                                                                  |
| Walkthrough purge (`walkthrough-purge-boot.ts`)         | At boot, then every 6 h  | `WALKTHROUGH_PURGE_DELETE=true`; `WALKTHROUGH_RETENTION_DAYS` (default 365, floor 30 when armed) | Runs only while the archive above is configured (its switch, the credentials and the root folder); otherwise every pass, rehearsal included, is idle. The only code that deletes from the client's Dropbox. Disarmed, it names what it would remove and removes nothing. |

Changing `DROPBOX_ROOT_FOLDER` takes effect at the next restart: delivery
and new archives go to the new tree, and every walkthrough already archived
under the old name sits outside the configured folder, where the purge
logs it as moved and leaves it (`render.yaml`, the comment on that
variable; `walkthrough-purge.ts`). Moving the files by hand does not update
the recorded paths, so those walkthroughs are removed by hand when their
year is up.
