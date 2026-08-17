# Contributing

Thanks for working on the Texas Metal Site Visit application. This document is
the source of truth for how change lands in this repository. Read it once before
your first pull request.

## Toolchain

This is a **pnpm workspace**. The root `preinstall` script hard-fails any other
package manager — `npm install` and `yarn` will not work, by design.

| Tool | Version | Notes                                                                                                                                                                                                                                                                                                       |
| ---- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node | 22.18+  | The toolchain needs at least 22.18 (Orval requires ≥22.18, Vite ≥22.12), so `22.x` alone is not enough — use a recent 22 patch. Nothing in the repo enforces this yet. The production image is `node:22-bookworm-slim` (`artifacts/api-server/Dockerfile`), and local dev and CI target the same 22.x line. |
| pnpm | 10.x    | Pinned to `pnpm@10.17.0` by `packageManager` in the root `package.json`, so `corepack enable` gives you exactly that version. This row used to say the pin was still to come; it arrived.                                                                                                                   |

```bash
corepack enable          # makes the pnpm shim available on PATH
pnpm install             # installs all workspace packages
```

Then create a `.env` at the repo root with the variables the app needs — at
minimum `DATABASE_URL` (Postgres) and `GEMINI_API_KEY`; the dev launchers also
read `API_PORT` / `WEB_PORT`. The API and the database layer throw on startup if
their variables are missing. If a `.env.example` is present in your checkout,
copy it as a starting point (`cp .env.example .env`). **Never commit `.env`.**

### Packages

```
artifacts/
  api-server        Express 5 API (report generation, PDF, Gemini)
  site-readiness    React + Vite front end
  mockup-sandbox    scratch UI artifact — not shipped
lib/
  api-spec          OpenAPI source of truth (openapi.yaml) + Orval config
  api-client-react  GENERATED from api-spec — do not hand-edit
  api-zod           GENERATED from api-spec — do not hand-edit
  db                Drizzle schema + Postgres pool
```

`lib/api-client-react` and `lib/api-zod` are produced by Orval from
`lib/api-spec/openapi.yaml`. **Never hand-edit generated files** — change the
spec and regenerate. A reviewer will reject a diff that edits generated output
directly.

## Everyday commands

Run from the repo root:

| Purpose                               | Command                                           |
| ------------------------------------- | ------------------------------------------------- |
| Typecheck everything                  | `pnpm run typecheck`                              |
| Typecheck the shared libs only        | `pnpm run typecheck:libs`                         |
| Build (typecheck + per-package build) | `pnpm run build`                                  |
| Run the API in dev                    | `pnpm --filter @workspace/api-server run dev`     |
| Run the web app in dev                | `pnpm --filter @workspace/site-readiness run dev` |
| Push the Drizzle schema to a database | `pnpm --filter @workspace/db run push`            |
| Run the tests                         | `pnpm run test`                                   |
| Check formatting                      | `pnpm run format:check`                           |
| Fix formatting                        | `pnpm -w run format`                              |

If your checkout has the `scripts/` helper wrappers (`dev-api.sh`, `dev-web.sh`,
`db-push.sh`), they run the same commands and additionally load variables from
`.env` and set default ports — a convenience, not a requirement.

The `-w` on the fix command is load-bearing. Prettier resolves `.prettierignore`
from the current directory, so a bare `prettier --write .` run inside a package
reformats vendored files that the ignore list exists to protect, and the root
check stays green without telling you.

## Branching model

This repository is **trunk-based on `main`**. There is no `develop` branch yet;
a long-lived integration branch will be introduced only once a staging
environment exists (the Render migration epic).

```
feature branch  →  pull request  →  checks green  →  squash merge  →  main
```

"Checks green" is the automated `verify` status check, required on `main`. It
runs `format:check`, then `typecheck`, then `test`, then two gates a compiler
cannot cover: the committed API clients must match `openapi.yaml`, and
migrations must be ordered and immutable. `format:check` runs first because it
is the cheapest failure, which also means a formatting slip hides everything
after it, so fix that and push again rather than reading the run as "only
formatting was checked".

1. Branch off the latest `main`. Name the branch `<type>/<short-slug>`, where
   `<type>` is a Conventional Commit type: `feat/`, `fix/`, `chore/`, `docs/`,
   `refactor/`, `test/`, `perf/`. Example: `fix/video-mime-type`.
2. Keep the branch focused — one logical change. Small PRs get reviewed faster.
3. Open a pull request against `main` and fill in the template.
4. `main` is protected: no direct pushes, no force-pushes, no deletion. Every
   change goes through a PR.
5. **Merges are squash-only.** The pull request _title_ becomes the single
   commit message on `main`, so write the PR title as a Conventional Commit
   (`fix(api-server): preserve video MIME type sent to Gemini`). This keeps
   `main`'s history linear and machine-readable for future release automation.
6. The branch is deleted automatically on merge.

### Do not merge your own work without a human check

Even though the current protection does not _require_ a second approver (the
team is small), **nobody merges unreviewed**. The `verify` check must be green
and a human must read the diff before the merge button is pressed. Automation
never merges on its own.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <imperative summary>
```

Because merges are squashed, the commit that matters is the PR title. Individual
commits on your branch can be scratch — they get collapsed.

## Security

- **Never commit secrets.** `.env`, tokens, API keys, and credentials stay out
  of git. Use `.env.example` (values blanked) to document required variables.
- **Do not weaken the supply-chain guard.** `pnpm-workspace.yaml` sets
  `minimumReleaseAge: 1440` (a 24-hour quarantine on new npm releases). Do not
  lower it, disable it, or add packages to the exclude list to route around it.
  If a security fix is genuinely blocked by the window, raise it in review.
- The upload and report endpoints are behind `requireAuth`, which
  `artifacts/api-server/src/routes/index.ts` applies to `/projects`, `/jobs` and
  `/reports` as a whole. This bullet used to say they had no authentication
  "yet", which stopped being true when auth shipped and stayed here as a false
  claim about the system. Treat any change on those paths as security-sensitive
  and call it out in your PR: there is still no role model, so any signed-in PM
  can reach any report.

## Definition of done

A change is done when: it builds, `pnpm run typecheck`, `pnpm run test` and
`pnpm run format:check` pass, a human has read every line of the diff, the PR
checklist is satisfied, and any acceptance criteria on the linked ClickUp card
are met.

<!-- probe: this file deliberately points at a file that is not tracked -->

[a dead pointer](./plans/README.md)
