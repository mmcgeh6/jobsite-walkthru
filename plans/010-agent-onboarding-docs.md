# Plan 010: Add CLAUDE.md / AGENTS.md and correct the stale claims in replit.md

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 8d39e9f..HEAD -- replit.md CLAUDE.md AGENTS.md`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (but see step 3 — its content depends on which other plans have landed)
- **Category**: docs
- **Planned at**: commit `8d39e9f`, 2026-07-23

## Why this matters

This repository has no `CLAUDE.md` and no `AGENTS.md`. It has a good `replit.md`
— but coding agents do not read it by default, so every agent session starts by
rediscovering the workspace layout, the pnpm-only rule, the codegen step, and the
esbuild externalization gotcha. About fifty story points of implementation work
are queued across eight ClickUp epics for this repo, much of it agent-assisted.
An entry-point document is the cheapest possible leverage on all of it.

Separately, `replit.md` currently contains two claims that are **wrong**, and
wrong documentation is worse than none because it is trusted:

1. It says generated uploads are "not committed". They are tracked in git.
2. It says video processing takes "2–10 minutes" while the UI tells the user
   "1-3 minutes". Both cannot be right, and a project manager standing in a job
   site parking lot is the one who finds out.

A third claim — the ffmpeg sourcing decision — is correct as written for Replit
but is being superseded; step 3 handles it.

## Current state

- No `CLAUDE.md`, no `AGENTS.md`, no `README.md` at the repository root.
  Confirm: `ls CLAUDE.md AGENTS.md README.md` → all "No such file".

- `replit.md` exists (69 lines) and is genuinely useful. Its structure —
  Run & Operate / Stack / Where things live / Architecture decisions / Product /
  User preferences / Gotchas / Pointers — is worth preserving, not replacing.

- **Stale claim 1**, at `replit.md:38`:
  ```
  - `artifacts/api-server/uploads/` — runtime storage for screenshots and PDFs (not committed)
  ```
  Contradicted by `git ls-files artifacts/api-server/uploads`, which lists two
  PDFs and five JPEGs. `plans/009` untracks them, which *makes this line true* —
  so the correction depends on whether `009` has landed.

- **Stale claim 2**, at `replit.md:64`:
  ```
  - Video processing takes 2–10 minutes depending on length; the frontend handles this with a visible loading state
  ```
  versus the frontend:
  ```tsx
  // artifacts/site-readiness/src/pages/home.tsx:203
  This process may take 1-3 minutes. Do not close this window.
  ```

- **Superseded claim**, at `replit.md:46`:
  ```
  - **ffmpeg from system PATH**: ffmpeg is available in the Replit NixOS environment; no need for ffmpeg-static.
  ```
  True for Replit. Not true locally — `which ffmpeg ffprobe` finds neither in the
  current development environment — and the project is migrating to Render
  (ClickUp Epic 1). `plans/008` adopts the bundled `ffmpeg-static` binary.

- Verified facts an agent needs, gathered during the audit that produced these
  plans. All were confirmed by running the commands, not by reading docs:

  | Fact | How it was verified |
  |---|---|
  | `pnpm run typecheck` passes on `8d39e9f` | ran it; 3/3 packages clean |
  | pnpm is mandatory | root `package.json:6` `preinstall` hard-fails npm/yarn |
  | `minimumReleaseAge: 1440` blocks packages under 24h old | `pnpm-workspace.yaml:29` |
  | No test runner, no CI, no linter exist | no `.github/`, no `*.test.*`, no eslint/biome config |
  | Dev scripts load `.env` | `scripts/_load-env.sh`, used by `dev-api.sh`, `dev-web.sh`, `db-push.sh` |
  | `PORT` and `BASE_PATH` are required, not optional | `artifacts/api-server/src/index.ts:6-10`, `artifacts/site-readiness/vite.config.ts:7-27` — both throw when unset |
  | Schema changes use `drizzle-kit push`; there are no migration files | `lib/db/drizzle.config.ts` has no `out`; no `.sql` files exist |

### Repo conventions to match

- **`replit.md` is written in terse, factual bullets** with no marketing tone.
  Match that register.
- **Document decisions with their reason**, as `replit.md:42-46` does
  ("pdfkit externalized from esbuild: … because …"). A decision without its
  reason gets reverted.
- **Do not put secrets in documentation.** Reference `.env.example` and variable
  *names*; never values.

## Commands you will need

| Purpose        | Command                          | Expected on success |
|----------------|----------------------------------|---------------------|
| Typecheck      | `pnpm run typecheck`             | exit 0, no errors   |
| Tests          | `pnpm run test`                  | all pass            |
| Verify a claim | (the command the claim asserts)  | matches the claim   |

This plan changes no code. Its verification is that **every command it documents
actually works** — see step 4.

## Scope

**In scope**:
- `CLAUDE.md` (create)
- `AGENTS.md` (create — as a pointer, see step 2)
- `replit.md` (correct the stale lines only)

**Out of scope** (do NOT touch, even though they look related):
- Any source file. This plan is documentation only.
- Rewriting `replit.md` wholesale. It is good; correct the wrong lines and leave
  the rest. A rewrite loses institutional knowledge that is not recoverable from
  the code (for example the pdfkit/esbuild finding at line 42, which cost someone
  real time to discover).
- `README.md`. A public-facing readme is a different document with a different
  audience, and this repository is private with no external contributors.
- Documenting the ClickUp board's contents. Cards move; a copy in the repo goes
  stale immediately. Link to the board, do not mirror it.
- `.env.example`. It is already accurate and well-commented.

## Git workflow

- Branch: `advisor/010-agent-onboarding-docs`
- Commit style: Conventional Commits, e.g.
  `docs: add CLAUDE.md and correct stale claims in replit.md`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write `CLAUDE.md`

Create `CLAUDE.md` at the repository root. Keep it under roughly 80 lines — a
document an agent will not read in full is a document that does not work. Every
command in it must be one you have personally run in step 4.

Required sections:

**Project** — two sentences. What this application does and who uses it. Source:
`replit.md:3`. Name the real user (project managers at Texas Metal Equipment
filming job-site walkthroughs) — knowing the user changes how an agent judges a
tradeoff.

**Workspace layout** — the package graph, because it is not obvious from the
directory names:
```
artifacts/api-server      @workspace/api-server      Express 5 API
artifacts/site-readiness  @workspace/site-readiness  React + Vite frontend
artifacts/mockup-sandbox  @workspace/mockup-sandbox  scratch UI sandbox — not part of the product
lib/db                    @workspace/db              Drizzle schema + pool
lib/api-spec              @workspace/api-spec        openapi.yaml — the contract, source of truth
lib/api-zod               @workspace/api-zod         generated Zod schemas — do not hand-edit
lib/api-client-react      @workspace/api-client-react generated React Query hooks — do not hand-edit
```

**Commands** — a table of exactly the verified commands. Include `pnpm run typecheck`,
`pnpm run test`, the two dev scripts (`./scripts/dev-api.sh`, `./scripts/dev-web.sh`),
`./scripts/db-push.sh`, and the codegen command. Mark which ones require a `.env`.

**Rules** — the constraints an agent will otherwise violate:
- pnpm only; `npm install` and `yarn` are blocked by a `preinstall` hook.
- Never edit `lib/api-zod/src/generated/**` or `lib/api-client-react/src/generated/**`.
  Change `lib/api-spec/openapi.yaml` and run codegen instead.
- Never lower or bypass `minimumReleaseAge` in `pnpm-workspace.yaml`; the reasoning
  is documented at the top of that file.
- Never commit `.env`. Runtime uploads under `artifacts/api-server/uploads/` are
  gitignored and must stay that way.
- Keep `pdfkit` and `fontkit` in `external[]` in `artifacts/api-server/build.mjs`
  — bundling them breaks `@swc/helpers` resolution (`replit.md:42`).

**Gotchas** — carry over the durable ones from `replit.md:60-65`, corrected, plus:
- `ffmpeg` and `ffprobe` may not be installed locally. When they are missing,
  reports still generate but every finding comes out with no screenshot.
- There are no database migration files; schema changes go through
  `drizzle-kit push`.

**Pointers** — link `replit.md` for architecture decisions and `plans/README.md`
for the queued improvement work. One line each.

**Verify**: `wc -l CLAUDE.md` → under 100. Every command in the table appears in
step 4's verification list.

### Step 2: Write `AGENTS.md` as a pointer, not a copy

Create `AGENTS.md` containing a short header and a pointer to `CLAUDE.md`:

```markdown
# Agent instructions

See [CLAUDE.md](./CLAUDE.md). This repository keeps a single set of agent
instructions; `AGENTS.md` exists so tools that look for this filename find them.
```

Do **not** duplicate the content. Two copies of the same instructions drift, and
the drift is silent — an agent reading the stale one has no way to know.

**Verify**: `wc -l AGENTS.md` → under 10.

### Step 3: Correct the stale lines in `replit.md`

Make exactly three edits. Do not restructure the document.

**Line 38 — uploads.** The correct text depends on repository state. Check:
```
git ls-files artifacts/api-server/uploads
```
- **No output** (`plans/009` has landed): change the line to
  `` `artifacts/api-server/uploads/` — runtime storage for screenshots and PDFs (gitignored; ephemeral) ``
- **Files listed** (`009` has not landed): make the line accurate about the
  present, not aspirational:
  `` `artifacts/api-server/uploads/` — runtime storage for screenshots and PDFs. NOTE: some fixtures are currently tracked in git; see plans/009. ``

**Line 64 — processing time.** `replit.md` and the UI disagree, and neither is
sourced from a measurement. Do not pick one arbitrarily. Rewrite the line to state
what is actually known and flag the discrepancy:

```
- Video processing time scales with video length and has not been measured
  systematically; replit.md previously claimed 2–10 min while the upload screen
  tells users 1–3 min (artifacts/site-readiness/src/pages/home.tsx). Reconcile
  from real measurements during ClickUp card 86bb0vkrm (field testing).
```

Honest uncertainty is more useful than a confident number nobody verified.

**Line 46 — ffmpeg sourcing.** Check whether `plans/008` has landed:
```
grep -n "ffmpeg-static" artifacts/api-server/src/lib/frame-extractor.ts
```
- **Match found** (`008` landed): replace the line with
  ```
  - **ffmpeg from the bundled ffmpeg-static binary**: the server resolves ffmpeg
    via the `ffmpeg-static` package rather than the system PATH, so it works off
    Replit. `ffprobe` is still taken from PATH and is optional — without it the
    timestamp bounds check is skipped. Supersedes the earlier Replit-only
    decision to rely on the NixOS environment.
  ```
- **No match** (`008` not landed): leave line 46 as-is but append
  ` (Replit-only; ffmpeg is NOT present in local WSL development — see plans/008.)`

**Verify**: `git diff replit.md` → shows exactly three changed lines and no
structural changes.

### Step 4: Verify every command you documented

This is the step that makes the document trustworthy. Run each command that
appears in `CLAUDE.md` and confirm it behaves as documented. At minimum:

```
pnpm run typecheck
pnpm run test
```

For the commands that require `.env` or a database (`./scripts/dev-api.sh`,
`./scripts/db-push.sh`), do **not** run them if no `.env` exists — instead
confirm the script file exists and read it to confirm the documented behavior
matches:

```
ls scripts/dev-api.sh scripts/dev-web.sh scripts/db-push.sh scripts/_load-env.sh
```

For the codegen command, confirm the script exists in the package manifest rather
than running it (running it would regenerate files and produce diff noise outside
this plan's scope):

```
grep -n "codegen" lib/api-spec/package.json
```

If any documented command does not exist or does not work, **fix the document**,
not the repository. A command that does not work is out of scope to repair here;
note it in your report.

**Verify**: every command in `CLAUDE.md` has either been run successfully or had
its existence confirmed, and you can state which is which.

## Test plan

**No automated tests.** This plan produces documentation. The meaningful
verification is step 4 — that every documented command exists and works — plus
the `grep`-based done criteria below that pin the three corrected claims.

Do not add a test that parses `CLAUDE.md`. Such tests check formatting, not
accuracy, and accuracy is the entire risk here.

## Done criteria

ALL must hold:

- [ ] `CLAUDE.md` exists at the repository root and is under 100 lines
- [ ] `AGENTS.md` exists and points to `CLAUDE.md` without duplicating it
- [ ] `grep -n "not committed" replit.md` returns no matches
- [ ] `grep -n "2–10 minutes" replit.md` returns no matches, or the line explicitly notes the discrepancy with the UI
- [ ] `grep -n "minimumReleaseAge" CLAUDE.md` returns a match (the rule an agent is most likely to break)
- [ ] `grep -n "generated" CLAUDE.md` returns a match (the do-not-hand-edit rule)
- [ ] Every command in `CLAUDE.md` was run or had its existence confirmed in step 4
- [ ] `pnpm run typecheck` exits 0
- [ ] `pnpm run test` exits 0
- [ ] `git status` shows changes only to `CLAUDE.md`, `AGENTS.md`, and `replit.md`
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- A command you were about to document does not work. Do not document it as
  working, and do not fix the repository to make it work — that is a different
  plan.
- `replit.md` no longer contains the lines quoted in "Current state".
- You find a fourth claim in `replit.md` that is contradicted by the code. Report
  it rather than silently correcting it — a wrong claim usually means either the
  doc or the code drifted, and which one is right is a judgment the operator
  should make.
- A `CLAUDE.md` or `AGENTS.md` already exists. Do not overwrite it; report and ask.

## Maintenance notes

- **`CLAUDE.md` will go stale the same way `replit.md` did.** The specific
  failure mode to watch: commands drift when scripts are renamed, and the
  "no tests, no CI" statement becomes wrong the moment `plans/001` lands. Whoever
  lands `001` should update the commands table in the same PR.
- Keep `CLAUDE.md` and `replit.md` **complementary, not overlapping**: `CLAUDE.md`
  is operational (how to run, what not to break), `replit.md` is historical (why
  decisions were made). When something belongs in both, put it in one and link.
- The processing-time discrepancy is deliberately left unresolved with a pointer
  to ClickUp card `86bb0vkrm`. Whoever runs that field test should close it out in
  both `replit.md` and `artifacts/site-readiness/src/pages/home.tsx:203` — the UI
  copy is what the user actually reads.
- A reviewer should spot-check three commands from the table by running them.
  Documentation reviews that only read the prose miss exactly the errors that
  matter.
