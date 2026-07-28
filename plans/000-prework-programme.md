<!-- /autoplan restore point: ~/.gstack/projects/The-AI-Consulting-Lab-Texas-Metal-Site-Visit/main-autoplan-restore-20260723-140821.md -->
# Pre-work Programme — 13 cards before the ClickUp implementation epics

**Status**: reframed by /office-hours 2026-07-23 (design doc APPROVED). Not yet published to ClickUp.
**Planned at**: commit `8d39e9f`, 2026-07-23.
**Design doc**: `~/.gstack/projects/The-AI-Consulting-Lab-Texas-Metal-Site-Visit/senna-main-design-20260723-143223.md`

## DECISION FROM /office-hours (supersedes the flat 13-card reading below)

The 13-card programme was reframed. **Only 3 cards are the wedge that ships now
(7 pts): card 1 (branch model + `develop`), card 4 (vitest + GitHub Actions CI with
a real seed test), card 5 (multer → `^2.2.0` for GHSA-72gw-mp4g-v24j).** The other
10 cards go into the "Epic 0: Code Health" list as an explicit backlog with **no due
date** (Approach B). Card 11 (ffmpeg) is owned by the Render epic `86bb0vjq2`,
cross-linked into Epic 0 for inventory. The table below stays as the full inventory;
the wedge is what gets a due date this sprint. See the design doc for the full
premise set and open questions (notably: nobody has observed real PM usage yet).

**Published to ClickUp** 2026-07-23, list "Epic 0: Code Health" (`901418410099`):
wedge = 1 (86bb2k9zy), 4 (86bb2ka4t), 5 (86bb2ka95) with due dates; backlog (no due
date) = 6 (86bb2kahp), 7 (86bb2kanv), 8 (86bb2kar9), 9 (86bb2kaum), 10 (86bb2kax9),
11 (86bb2kb14, owned by 86bb0vjq2), 12 (86bb2kb6v), 13 (86bb2kb8c), 2 (86bb2kbht),
3 (86bb2kbqb).

**Target**: new ClickUp list "Epic 0: Code Health" in folder `901410827022`
(Site Visit Application Project, space Texas Metal Equip `90146554492`).
Story Points custom field: `13f5999e-c195-4a2c-bbda-be04a0b83414`.

## Why this programme exists

This repository was generated on Replit and picked up by TACL on 2026-07-23. A
ClickUp board already carries 8 epics and roughly 50 story points of feature
implementation, starting with Epic 1 (Render migration), whose three cards are
already past their due dates.

An `improve` audit of the repo at `8d39e9f` produced 21 findings. Nine of them
are already covered by cards on that board and were dropped. The remainder are
either defects the board does not know about, or engineering practices the repo
does not yet have. This programme is the set that should land **before** the
epics start, because each item gets more expensive once 50 points of feature work
is layered on top of it.

The single strongest argument for this programme: **Epic 8 "Testing & Rollout"
contains no automated testing.** Its two cards are field testing with a real video
(`86bb0vkrm`) and PM rollout (`86bb0vkx5`) — both manual QA. The repo has no test
runner, no CI, and no linter. The only automated check that exists today is
`tsc --noEmit`, verified passing at `8d39e9f`.

## What is being decided

Whether these 13 cards are the right set, at the right sizes, in the right order,
and whether the three engineering-practice cards (1, 2, 3) describe the right
approach. Cards 4–13 each have a detailed, self-contained implementation plan in
`plans/001-010`. Cards 1–3 have no written plan yet — they are the design
decisions in this document that most need challenge.

## The 13 cards

| # | Card | U/C/V | Pts | Conf | Depends on | Plan |
|---|---|---|---|---|---|---|
| 1 | Branch model, protections, contributor docs | 1/2/2 | 3 | High | — | none yet |
| 2 | Conventional Commits enforcement | 1/2/2 | 3 | High | 1 | none yet |
| 3 | Automated releases: release-please + back-merge | 2/3/2 | 5 | Medium | 1, 2 | none yet |
| 4 | Verification baseline: vitest + CI | 1/2/2 | 3 | Medium | 1 | `plans/001` |
| 5 | Bump multer past DoS advisory | 1/1/1 | 1 | High | 1 | `plans/002` |
| 6 | JSON error contract middleware | 1/2/2 | 3 | High | 4 | `plans/003` |
| 7 | Preserve video MIME type to Gemini | 2/2/1 | 3 | Medium | 4 | `plans/004` |
| 8 | Unique PDF filenames | 1/2/2 | 3 | High | 4 | `plans/005` |
| 9 | Validate Gemini output with Zod | 1/2/2 | 3 | High | 4, 6 | `plans/006` |
| 10 | Transactional report write | 1/2/1 | 2 | Medium | 4 | `plans/007` |
| 11 | ffmpeg preflight + visible failures | 2/2/2 | 5 | Medium | 4 | `plans/008` |
| 12 | Hygiene batch | 1/1/2 | 2 | High | 11 | `plans/009` |
| 13 | Agent onboarding docs | 1/1/2 | 2 | High | 4 (soft) | `plans/010` |

**Total: 38 points across 13 cards.** No spikes, no unpointed cards.

Sizing calibrated against the existing board's cards, which already carry U/C/V
scores: `86bb0vjwg` (1/2/1 → 2), `86bb0vjr4` (1/2/2 → 3), `86bb0vkqd` (1/2/2 → 3),
`86bb0vjq2` (2/2/2 → 5), `86bb0vkgf` (2/2/2 → 5), `86bb0vkhw` (2/3/3 → 8).

## The three engineering-practice cards (no written plan — most in need of review)

### Card 1 — Branch model, protections, contributor docs

Current state: the repository has one branch (`main`), zero tags, zero releases,
and no branch protection. `gh repo view` reports `deleteBranchOnMerge: false` and
all three merge methods enabled. The org (`The-AI-Consulting-Lab`) is on the Team
plan with 3 seats, so branch protection is available on a private repo.

Proposed:
- Create `develop`. `main` becomes release-only.
- Flow: `feature/* → PR → develop → (staging, once Render exists) → PR → main = release`.
- Protect both `main` and `develop`: require PR, require CI status checks, no force
  push, no deletion.
- Restrict merges to **squash only** (see card 2 for why this is load-bearing).
- Enable `deleteBranchOnMerge`.
- NO-AUTO-MERGE: `allow_auto_merge` stays `false` (already is).
- Write `CONTRIBUTING.md`, `.github/pull_request_template.md`, `CODEOWNERS`.

Known tension: there is no staging environment yet. Epic 1 (`86bb0vjq2`, Render
scaffold) has not run. A `develop` branch with no staging behind it is ceremony
until that lands.

### Card 2 — Conventional Commits enforcement

Proposed: commitlint with `@commitlint/config-conventional`, husky v9 for the local
`commit-msg` hook, plus a **PR title lint in CI**.

The PR title check is the part that matters. With squash merge, GitHub uses the PR
title as the squashed commit message — so the PR title is what release-please
parses. A local hook that lints individual commit messages does nothing for a
squashed history. The CI check is the real gate; the local hook is a convenience.

Known tension: husky v9 needs a `prepare` script and a `.husky/` directory. pnpm
runs `prepare` on install. Lefthook is faster but the pnpm integration requires
`onlyBuiltDependencies` configuration, and `pnpm-workspace.yaml` in this repo
carries a strongly-worded `minimumReleaseAge` policy that must not be touched.

### Card 3 — Automated releases: release-please + back-merge

Proposed: `release-please-action@v4` with `target-branch: main`, manifest config
(`release-please-config.json` + `.release-please-manifest.json`), release type
appropriate for a monorepo where **nothing is published to npm** (all 7 packages
are `private: true` at version `0.0.0`) — one version for the deployed app, not
per-package versions.

Flow: the weekly `develop → main` PR merges → release-please opens a
`chore(main): release X.Y.Z` PR against `main` → a human merges it → tag + GitHub
Release + CHANGELOG.

Known tension, and the weakest point in this whole programme: that release commit
lands on `main` only, so `develop` drifts behind by the version bump and CHANGELOG
every single release. The proposed fix is an automated back-merge PR `main → develop`
after each release. That mechanism is untested here and can conflict or loop.

Hard prerequisite discovered during research: `gh api` reports
`can_approve_pull_request_reviews: false` and `default_workflow_permissions: read`
on this repo. release-please cannot open PRs until the "Allow GitHub Actions to
create and approve pull requests" setting is enabled. Plan is to leave
`default_workflow_permissions` at `read` (safer) and grant `contents/issues/pull-requests: write`
per workflow.

Alternative considered: run release-please with `target-branch: develop` instead.
Eliminates the drift entirely, but puts tags and GitHub Releases on `develop`,
contradicting "main = release".

## Cards 4–13: the audit findings

Each has a self-contained plan in `plans/`. In short:

- **4** (`plans/001`): vitest + supertest + GitHub Actions CI + a Prettier check
  script. Two seed tests: `timestampToSeconds` and `GET /api/healthz`. Prerequisite
  for 6–11.
- **5** (`plans/002`): multer 2.1.1 → ^2.2.0. GHSA-72gw-mp4g-v24j is high severity,
  on the upload path, which has no authentication in front of it today.
- **6** (`plans/003`): Express error middleware. No error handler exists, so multer
  rejections return HTML while the OpenAPI contract declares `{ error: string }`.
- **7** (`plans/004`): `gemini.ts` hardcodes `video/mp4` in three places while the
  upload filter accepts any `video/*` and the UI advertises MOV. iPhone footage is
  `.mov`.
- **8** (`plans/005`): PDF filenames derive only from project name, so two reports
  for the same project overwrite each other and the older row's `pdfPath` then
  serves the newer content.
- **9** (`plans/006`): `JSON.parse(text) as GeminiReportResult` — a cast, no runtime
  validation, on the model output that becomes a client-facing PDF. Repo already
  uses Zod everywhere else.
- **10** (`plans/007`): report insert and findings insert are not in a transaction.
- **11** (`plans/008`): ffmpeg/ffprobe are called from PATH and both failure paths
  are swallowed. Neither binary is installed in the current dev environment, so
  reports generate with zero screenshots and no signal. `ffmpeg-static` is already
  an installed, unused dependency.
- **12** (`plans/009`): untrack committed client jobsite media, drop three unused
  dependencies, fix a `rel="norenoopener"` typo, replace `sql.raw` with `inArray`.
- **13** (`plans/010`): write `CLAUDE.md` / `AGENTS.md`, correct two claims in
  `replit.md` that are provably false.

## Explicitly NOT in scope

Nine audit findings were dropped because the ClickUp board already covers them:
the screenshot route serving the wrong report's frame (`86bb0vjwg`), authentication
(`86bb0vjte`, `86bb0vjv9`), object storage (`86bb0vjr4`), `execSync` blocking the
event loop (`86bb0vkhw`), the long synchronous request (`86bb0vkhw`), human review
before the PDF reaches the GC (Epic 4), mobile UI (`86bb0vkqd`), dropzone
accessibility and upload progress (`86bb0vkqd` + `86bb0vkhw`), and video memory
usage (partially `86bb0vkgf`).

Five further findings are recorded in `plans/README.md` as notes to add to existing
cards rather than new work — most importantly that **no database migration files
exist** (only `drizzle-kit push`), which Epic 1's Render card should decide before
it runs.

## Open questions this review should answer

1. Is `develop` justified now, before staging exists, or is it premature ceremony?
2. Is the release-please back-merge the right mechanism, or is `target-branch: develop`
   the better trade despite putting tags off `main`?
3. Is card 12 (four unrelated hygiene fixes in one card) correctly batched, or
   should it split into four 1-point cards?
4. Is 38 points of pre-work defensible when Epic 1 is already overdue, or should
   some of it interleave with the epics instead of blocking them?
5. Are any of cards 4–13 actually redundant with a board card I mis-read?
