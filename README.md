# Texas Metal Site Visit

Site-readiness reporting for Texas Metal Equipment. A project manager films a
walkthrough of a construction job site on their phone and uploads it; the app
sends the video to Gemini, extracts a screenshot at each finding's timestamp,
and produces a readiness report with a downloadable PDF for the general
contractor. Finished PDFs are delivered into the client's Dropbox.

Production: https://app.tmeco.com, which is the address project managers use.
It also answers on https://tme-site-visit-web.onrender.com, and the API on
https://tme-site-visit-api.onrender.com. Hosting, backups and day-to-day
operation: [docs/OPERATIONS.md](./docs/OPERATIONS.md).

## Run it locally

Node 22.18 or newer, pnpm 10 (`corepack enable` picks up the pinned version),
a Postgres database and a Gemini API key: the API refuses to start without the
last two. ffmpeg on PATH is optional; without it reports have no screenshots.

```sh
git clone https://github.com/The-AI-Consulting-Lab/Texas-Metal-Site-Visit.git
cd Texas-Metal-Site-Visit
corepack enable && pnpm install
cp .env.example .env       # fill in DATABASE_URL and GEMINI_API_KEY at minimum
./scripts/db-migrate.sh    # apply the schema; an exported DATABASE_URL wins over .env
./scripts/seed-users.sh    # create the PM accounts; passwords land in a local file
./scripts/dev-api.sh       # API on API_PORT (default 5000)
./scripts/dev-web.sh       # web app on WEB_PORT (default 5173)
```

`pnpm run build` reads `PORT` and `BASE_PATH` from the environment, not from
`.env`: `PORT=5000 BASE_PATH=/ pnpm run build`.

## Check it

```sh
pnpm run typecheck
pnpm run test
pnpm run format:check      # fix with: pnpm -w run format
```

CI (`.github/workflows/ci.yml`) runs those three plus the repository gates
listed under Commands in [CLAUDE.md](./CLAUDE.md). `verify` is required to
merge to `main`; merging to `main` deploys production unless only docs changed.

## Layout

pnpm workspace: `artifacts/api-server` (Express 5 API, PDF, screenshots, every
background job), `artifacts/site-readiness` (React + Vite), `lib/db` (Drizzle
schema and migrations), `lib/api-spec` (`openapi.yaml`, the contract the two
generated client packages are built from), `lib/video-upload` (what counts as
a walkthrough, shared by both ends), `scripts/` (dev launchers and CI gates).

## Read next

- [CONTRIBUTING.md](./CONTRIBUTING.md): toolchain, branching, commit convention.
- [ARCHITECTURE.md](./ARCHITECTURE.md): runtime map, where things live, why.
- [docs/GOTCHAS.md](./docs/GOTCHAS.md): the traps, in full. `CLAUDE.md` is the index.
- [docs/adr/](./docs/adr/): deployment, versioning, upload behaviour.
- [CHANGELOG.md](./CHANGELOG.md): what shipped, generated from commit history.
