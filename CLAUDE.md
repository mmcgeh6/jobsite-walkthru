# CLAUDE.md

Entry point for coding agents. Operational facts only — how to run things and
what not to break. For _why_ decisions were made, read [ARCHITECTURE.md](./ARCHITECTURE.md)
and [docs/adr/](./docs/adr/).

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
lib/video-upload           @workspace/video-upload       what counts as an uploadable walkthrough, shared by BOTH ends
```

## Commands

Run from the repo root. `.env` column marks commands that need a database or env
(the dev scripts source `scripts/_load-env.sh`).

**`pnpm run build` does not read `.env`, and that is the trap in this table.**
The `scripts/*.sh` wrappers source it, all six of them, and nothing else does.
The build needs `PORT` and `BASE_PATH` to be set in the ENVIRONMENT, and
`artifacts/site-readiness/vite.config.ts` throws by name without them, so the
working invocation is `PORT=5000 BASE_PATH=/ pnpm run build`. Putting them in
`.env` and running the bare command still throws, which is how somebody
following the repository's own instructions on a fresh checkout gets stopped.
The api-server build needs neither, measured: it is esbuild only. `PORT` is
separately required when the API starts, by `artifacts/api-server/src/index.ts`.

`.env.example` names them both now, and `check:env-example` fails if code that
runs or builds the product reads a variable that file does not name. It is
one-directional: a stale line in the example is not a failure, and variables
consumed only by `render.yaml`, the deploy workflow or a manual gate are never
required. The dev scripts export their own `PORT` regardless (from `API_PORT` /
`WEB_PORT`), so a value in `.env` does not change what they listen on;
`BASE_PATH` is only defaulted there, so a value in `.env` does take effect.

| Command                                                       | What it does                                                                                                                                                                              | Needs .env                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `pnpm run typecheck`                                          | Typecheck libs (`tsc --build`) + all artifacts/scripts                                                                                                                                    | no                                                    |
| `pnpm run test`                                               | Run vitest across every package that defines a test                                                                                                                                       | no                                                    |
| `pnpm run build`                                              | Typecheck, then build every package (esbuild ESM bundle for the API, Vite for the frontend)                                                                                               | no, but see below: `PORT` and `BASE_PATH` must be SET |
| `pnpm run format:check`                                       | Prettier check (runs in CI; required to merge)                                                                                                                                            | no                                                    |
| `pnpm -w run format`                                          | Fix formatting. The `-w` is load-bearing, see the rule below                                                                                                                              | no                                                    |
| `./scripts/dev-api.sh`                                        | Build + run the API locally                                                                                                                                                               | yes                                                   |
| `./scripts/dev-web.sh`                                        | Run the Vite dev server                                                                                                                                                                   | yes                                                   |
| `./scripts/db-push.sh`                                        | `drizzle-kit push` — diff schema into a live DB (fast local iteration)                                                                                                                    | yes                                                   |
| `./scripts/db-migrate.sh`                                     | Apply versioned SQL migrations, through `lib/db/src/migrate.ts`, which bounds `lock_timeout`                                                                                              | yes                                                   |
| `pnpm --filter @workspace/db run generate`                    | Generate a new SQL migration from schema changes                                                                                                                                          | yes (`drizzle.config.ts` reads `DATABASE_URL`)        |
| `pnpm --filter @workspace/api-spec run codegen`               | Regenerate api-zod + api-client-react from openapi.yaml                                                                                                                                   | no                                                    |
| `pnpm --filter @workspace/scripts run check:migrations`       | Check migration order/immutability against `origin/main` (override with `MIGRATION_BASE_REF`)                                                                                             | no                                                    |
| `pnpm --filter @workspace/scripts run check:render-config`    | Structural checks on `render.yaml` (route order, value ownership, deploy triggers)                                                                                                        | no                                                    |
| `pnpm --filter @workspace/scripts run check:docs-hygiene`     | Machine-specific paths, dead relative links and authoring scaffolding, over every tracked file                                                                                            | no                                                    |
| `pnpm --filter @workspace/scripts run check:pr-hygiene`       | The same rules, over commit messages, the PR title and body, and the branch name. Needs `PR_TITLE`/`PR_BODY`/`PR_BRANCH` in the environment to see all four                               | no                                                    |
| `pnpm --filter @workspace/scripts run check:deploy-workflow`  | The deploy workflow's permission split: the job with the hosting key cannot write to the repo                                                                                             | no                                                    |
| `pnpm --filter @workspace/scripts run check:env-example`      | Every variable the product's own code reads has a line in `.env.example`                                                                                                                  | no                                                    |
| `pnpm --filter @workspace/scripts run check:deploy-freshness` | Production serves the tip of `main`, or the gap is one the deploy filter skips. Runs on a schedule in `deploy-watch.yml`, deliberately NOT in `verify` (it asks a live system a question) | no                                                    |

**Manual gates, not in CI.** Some checks cannot run under `pnpm run test`, each
because it needs something deliberately absent from the repo. They are easy to
miss precisely because nothing reminds you, so they are listed here rather than
only in the gotchas below.

| Gate                                                              | What it proves                                                                                                                                                                         | What it needs                                       | Exit when it cannot run |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------- |
| `node artifacts/site-readiness/scripts/mobile-gate.mjs`           | Touch targets, layout and interaction feedback in a real browser                                                                                                                       | `PLAYWRIGHT_PACKAGE_ROOT` + `MOBILE_GATE_FONT_ROOT` | `2` (see below)         |
| `node artifacts/site-readiness/scripts/capture-font-snapshot.mjs` | Captures the typeface snapshot the browser check measures against, ONLINE and by hand                                                                                                  | `PLAYWRIGHT_PACKAGE_ROOT` + `MOBILE_GATE_FONT_ROOT` | `1`                     |
| `node artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs`     | The Dropbox sweeper's SQL, the retention purge's SQL, the schema's delete rules and check constraints, and the frame picker's claim execute                                            | `PGLITE_PATH`                                       | `2`                     |
| `node artifacts/api-server/scripts/projects-live-harness.mjs`     | The project routes, through the REAL `pg` driver. **Flaky by instrument, see below**                                                                                                   | `PGLITE_PATH` + `PGLITE_SOCKET_PATH`                | `2`                     |
| `node artifacts/api-server/scripts/frame-strip-ffmpeg-gate.mjs`   | The alternate-frame extraction against a REAL ffmpeg, counting the files it wrote                                                                                                      | a runnable ffmpeg, see below                        | `2`                     |
| `node artifacts/api-server/scripts/credential-fence-gate.mjs`     | That a session stops working the moment the password it was minted under changes, and that a reset grant is single use and expires, against a real engine with every migration applied | `PGLITE_PATH`                                       | `2`                     |

**The projects harness is DIAGNOSTIC, not a gate, and it is flaky on purpose
rather than by accident.** Ten consecutive runs on an idle machine: seven
clean, three with failures, every bad run carrying "Received unexpected
commandComplete message from backend". That is PGlite's socket server losing
protocol sync, not the routes. A failure means run it again and read it; the
same assertion failing twice is real, different ones each time is the
instrument. Do not put it in CI and do not revert on one red run. The
regression protection lives in `pnpm test` instead: `projects-count-sql.test.ts`
and the two fixtures in `projects.test.ts`, all mutation-tested.

**It exists because three bugs shipped through a green suite in
one afternoon.** It runs `projects.live-test.ts` against PGlite over the WIRE
PROTOCOL, so `pg` under drizzle is on the path exactly as production has it,
which is the layer `dropbox-sync-sql-gate.mjs` explicitly cannot see. All three
were invisible to the 23 route tests, which run against a recording fake:

- **`ON DELETE RESTRICT` raises SQLSTATE `23001`, not `23503`.** The route
  accepted only `23503`, so every refusal fell through to a 500 and the whole
  point of the operation, saying WHY it refused, did not work. The fake raised
  whatever the fixture invented, and the fixture said `23503`.
- **drizzle WRAPS the driver error.** `code` and `constraint` are on `.cause`,
  so reading the top-level error found neither.
- **drizzle renders a column reference inside a raw `sql` template UNQUALIFIED
  when it is a selected field.** A correlated subquery came out as
  `where "project_id" = "id"`, counting rows whose foreign key equalled their
  own id. Use `db.$count`, and note the trap: the same fragment rendered on its
  own IS qualified, so a probe that does not render it inside a `.select({...})`
  reports the code as correct. `projects-count-sql.test.ts` pins this and needs
  no database.

**The frame-strip gate needs an ffmpeg this repository does not reliably have.**
`ffmpeg-static` is a dependency of the api-server, but it is NOT listed in
`onlyBuiltDependencies` in `pnpm-workspace.yaml`, so its postinstall never runs
and the binary is never downloaded. `resolveFfmpegBin` then falls back to
whatever is on PATH, which on a CI runner is nothing. That is why this is a gate
rather than a test, and it is also worth knowing on its own: the bundled path
that `frame-extractor.ts` prefers is unreachable on a fresh install, so every
extraction in production is using the system binary the Render image installs.

What it catches that the suite cannot: `-t` after `-i` is an ffmpeg OUTPUT
option, so it bounds only the output that follows it and the thumbnail branch
runs to end of video. Measured on a 2 minute clip with a 10 second window, ninety
thumbnails instead of ten. The argv test now asserts the flag's SCOPE and kills
that mutation on its own; this gate is what proves the arguments produce what
that test believes they produce. It also refuses to run at all when its copy of
the argv has drifted from `frame-strip.ts`, because a gate measuring something
the product no longer does reports green about code that is not running.

\*\*All five gates exit `2` for "nothing was checked", so a skip is never
readable as a pass. The mobile gate exited `0` until 2026-08-16 and this section
recorded that as a defect to avoid copying rather than to fix. It is fixed now,
and what forced it is worth keeping: the gate was run ten times in a row against
a `PLAYWRIGHT_PACKAGE_ROOT` whose matching chromium had never been downloaded.
All ten skipped, all ten exited `0`, and all ten were read as ten clean passes,
on the very card whose acceptance criterion was the sentence "ten consecutive
gate runs pass". A gate that can fake its own acceptance criterion is worth two
lines to fix.

Note that a skip is now `2` and a genuine FAILURE is still `1`, which is the
distinction `1` alone would lose.

**Nothing compares `render.yaml` to the live Render services.** That gate does
not exist. `check:render-config` reads the file only, takes no credential, and
passes on a file that has drifted from production; whether the two agree is
answered by reading the Render dashboard.

CI (`.github/workflows/ci.yml`) runs `format:check` + `typecheck` + `test` on
every PR, then seven gates for artifacts a compiler cannot check: the committed
API clients must match `openapi.yaml`, migrations must be ordered and immutable,
`render.yaml` must be structurally sound, committed documentation must be
readable off the machine that wrote it (no path into somebody's home directory,
no relative link that resolves to nothing tracked), the same must hold for the
commit messages, pull request title and body, and branch name, the deploy
workflow must keep the job holding the hosting key separate from the one that
can write to this repository, and every environment variable the product reads
must have a line in `.env.example`.

**A single line can opt out of the docs check, and it must say why.** Write an
HTML comment on that line whose body is the word docs-hygiene-ignore, a colon,
and the reason. A marker with no reason suppresses nothing, deliberately: a bare
one is how a rule quietly stops applying and it is indistinguishable from a
considered exception at review time. The exact spelling is in the header of
`scripts/src/check-docs-hygiene.ts` and is described here rather than quoted,
for the same reason class names are described rather than quoted elsewhere in
this file: a doc line containing the marker suppresses its own checks. That
check reads FILES only. Commit messages, PR bodies and branch names are the
surfaces it cannot reach, and they are the ones that need rewriting history to
fix. They are no longer a reading job: `check:pr-hygiene` runs the same rules
over them and is in `verify`. It reads the title and body from the EVENT, so a
re-run cannot see an edited body, and the squash body here comes from the commit
messages rather than the PR body.
[Full entry](docs/GOTCHAS.md#the-pr-hygiene-gate-reads-the-event-so-a-re-run-cannot-see-an-edited-body)

All of it is the `verify` check, which is required to merge to `main`. `verify`
checks out at `fetch-depth: 0` because the migration gate diffs against the base
branch. `format:check` runs first because it is the cheapest failure; the cost is
that it short-circuits everything after it, so one run reports one category.

**Review bots:** `.coderabbit.yaml` turns off per-push incremental review, so a PR
gets one review when it opens. After pushing review fixes, ask for another with a
`@coderabbitai review` comment. It also skips generated code (`lib/api-zod`,
`lib/api-client-react`, drizzle snapshots) and the lockfile, which codegen rewrites
wholesale on every spec change.

## Rules (an agent will otherwise break these)

- **pnpm only.** `npm install` / `yarn` are blocked by the root `preinstall` hook.
- **Never hand-edit generated code:** `lib/api-zod/src/generated/**` or
  `lib/api-client-react/src/generated/**`. Change `lib/api-spec/openapi.yaml` and
  run the codegen command instead.
- **A spec change and its regenerated output go in the same commit.** CI runs
  codegen and fails if the result differs from what is committed. Bump
  `info.version` BEFORE running codegen, not after: the version is stamped into
  the header of every generated file, so a late bump leaves all fifty-eight of
  them stale and the failure names each one rather than the one line that caused
  it. Nothing about
  a stale client is a type error: the spec and every consumer generated from it
  can disagree while `typecheck` and `test` stay green, which is exactly how it
  got through review before the gate existed.
- **Never edit a migration that already exists on `main`, and never hand-merge a
  reordered journal.** Both are silent in a way CI now catches; see the
  migrations gotcha below for why.
- **Never lower or bypass `minimumReleaseAge`** (`pnpm-workspace.yaml:28`, set to
  1440 = 24h). The reasoning is at the top of that file.
- **Check `git diff pnpm-workspace.yaml` after any `pnpm add`.** pnpm rewrites
  that file wholesale rather than editing it in place: it strips every comment,
  including the block that documents `minimumReleaseAge` and says not to remove
  it, and it rewrites catalog ranges as exact pins (`vitest: ^3.2.4` became
  `vitest: 3.2.7`) for every package that uses `catalog:`. Nothing fails, and
  `pnpm add` is the documented way to add a dependency, so the damage is easy to
  commit by accident. If you did not mean to change the catalog, revert the file
  and re-run `pnpm install`.
- **Fix formatting with `pnpm -w run format`, never a bare `prettier --write`.**
  Prettier resolves `.prettierignore` from the current directory, and most
  commands here run inside a package via `pnpm --filter`. From
  `artifacts/site-readiness` a bare `prettier --write .` finds no ignore file and
  reformats the 55 vendored shadcn components, while the root `format:check`
  stays green and never tells you. `-w` forces the workspace root.
- **Do not format what a generator writes.** `.prettierignore` exempts
  `lib/api-zod`/`lib/api-client-react` generated output, `lib/db/drizzle/meta`,
  `pnpm-workspace.yaml`, the vendored `components/ui`, `mockup-sandbox`,
  `CHANGELOG.md`, and the generated diagram viewer HTML under
  `docs/architecture/` (its `.architecture.json` source is NOT exempt).
  Formatting any of those does not stay fixed: the next person to run `db
generate`, `pnpm add` or codegen gets a red `format:check` for a file they never
  opened. Prettier is also pinned to an exact version, because it changes output
  in minor releases and six files in the PDF renderer's digest would move with
  it; `scripts/src/format-gate.test.ts` fails if any of this is undone.
- **Never commit `.env`** or any secret (tokens, keys, DB URLs). Reference variable
  _names_ and `.env.example`, never values.
- **Runtime uploads under `artifacts/api-server/uploads/` are gitignored** and must
  stay that way — they are client jobsite media.
- **Keep `pdfkit`, `fontkit`, and `ffmpeg-static` in `external[]`** in
  `artifacts/api-server/build.mjs`. They resolve binaries/assets via `__dirname`;
  bundling them rebases those paths and breaks at runtime.
- **`PORT` is required** by the API when it starts
  (`artifacts/api-server/src/index.ts` throws if unset), and the frontend BUILD
  requires both `PORT` and `BASE_PATH` (`vite.config.ts` throws on either). The
  api-server build requires neither. Both are named in `.env.example`, and the
  bare `pnpm run build` does not read that file: see the note under Commands.
- **Do not replace `dropbox-client.ts` with the official `dropbox` SDK.** It is
  hand-rolled REST on purpose: every method on it takes an `AbortSignal`, the
  runner's whole liveness argument rests on that deadline, and the SDK's
  generated methods take no per-call request options. This bullet said "both
  `DropboxUploader` methods" until the walkthrough archive added a third,
  `uploadLargeFile`, which is the chunked upload session; the count was the part
  that went stale, never the rule. The sweeper that
  uses it runs in production on a 30 second tick, started from `index.ts` through
  `dropbox-sync-boot.ts`, so a change here writes into the client's own storage.
  This bullet said "not yet wired into `index.ts`" for a day after it was, which
  is how a change to that path gets sized as touching nothing live.

## Gotchas

The short entries are here in full. The ones that run long are one line each,
linking to the full entry in [`docs/GOTCHAS.md`](docs/GOTCHAS.md): same words, moved
rather than cut, because this file is read in full at the start of every session and
the long entries were 65% of it when the split was made.

- **`ffmpeg` / `ffprobe` may be missing locally.** Without `ffmpeg`, reports still
  generate but every finding comes out with no screenshot. Missing _only_ `ffprobe`
  still extracts frames — it just skips the timestamp bounds check. A startup
  preflight logs loudly (`frame-extractor.ts`). The Render image installs both.

- **Every timestamp column here is naive, and the clock is written ONE way.**
  There is no `timestamptz` in the schema, so which zone a stored wall-clock
  reading is in is a convention rather than a type, and the convention is UTC.
  A bare `now()` is a `timestamptz`; assigning one to a naive column converts it
  through the SESSION time zone, while the sweeper reads the same column back as
  UTC, so the two agree only while the session is UTC and nothing in a database
  makes that permanent. Write through `DB_NOW_NAIVE` from
  `@workspace/db/schema`, in a `.set()` and in a column default alike, or pass a
  JavaScript `Date`, which drizzle sends as `toISOString()` and is the same
  convention from the other side. `db-time.test.ts` reads the source of both
  packages and the migrations and fails on anything else; it also fails if a
  column reaches for drizzle's `defaultNow()`, which emits the bare form without
  the string ever appearing in the source. Migration `0027` corrected all
  thirteen defaults, and the ones written before it are listed there by name.
  What made it worth closing rather than pinning the session: `reports.updated_at`
  is how delivery decides a project manager has stopped editing, and a
  disagreement is silent in both directions, sending half-corrected reports to
  the general contractor or never sending them at all.

- **Schema changes go through migrations now.** Edit `lib/db/src/schema`, run
  `db generate` to produce a `.sql` file under `lib/db/drizzle/`, and `db migrate`
  to apply it. Render runs `migrate` as its preDeploy step. `db push` is for fast
  local iteration only, not the versioned path.

- **The `migrate` script is not `drizzle-kit` any more, and the reason is the
  only lever this repository has over that connection.** It runs
  `lib/db/src/migrate.ts`, which puts `lock_timeout` on the URL, asks the server
  what it applied, and only then spawns drizzle-kit. Migration DDL needs
  `ACCESS EXCLUSIVE`, and a QUEUED `ACCESS EXCLUSIVE` blocks every later reader
  as well as every writer, so the risk is the WAIT rather than the DDL.

  **The URL is the channel because nothing else is.** drizzle-kit, given a
  `url`, does `new Pool({ connectionString: url, max: 1 })` and treats that
  string as opaque; `pg` copies every search param onto its config and sends
  `lock_timeout` in the startup packet, the same way it already sends
  `statement_timeout` for the runtime pool. Setting it in `render.yaml` would
  reach nothing, because that blueprint has never synced; setting it in the
  Render dashboard would be invisible here. Building it in `drizzle.config.ts`
  would work and would also change `generate` and `push`.

  Four things about it will bite. **`pg` sends
  `String(parseInt(value, 10))`**, so `5s` arrives as five MILLISECONDS and
  every migration fails instantly: the constant is integer milliseconds and
  `buildMigrateUrl` refuses anything else. **The readback reads `pg_settings`,
  never `SHOW`**, because Postgres renders a millisecond setting in the largest
  exact unit and `SHOW lock_timeout` answers `5s` for a setting of 5000.
  **`MIGRATE_LOCK_TIMEOUT_PREFLIGHT=off` is what keeps the local stack
  working**, since PGlite accepts the startup parameter and reports it back as
  `0`; it is loud when used and must never be set on a deployed environment.
  And **the bound is per lock ACQUISITION, not per deploy**: drizzle runs every
  pending migration in one transaction, so a migration taking several locks can
  wait that long several times over while holding what it already took.

- **Drizzle picks migrations by timestamp, never by hash.** [Full entry](docs/GOTCHAS.md#drizzle-picks-migrations-by-timestamp)

- **The frontend has its own `vitest.config.ts`, and that split is load-bearing.**
  `artifacts/site-readiness/vite.config.ts` throws at module load without `PORT`
  and `BASE_PATH`. Tests need neither, and vitest resolves `vitest.config.*`
  ahead of `vite.config.*` and ignores the latter once it exists, so the throw
  never runs. Moving the `test` block into `vite.config.ts` would make
  `pnpm run test` require a populated `.env` for everyone and fail in CI, where
  neither variable is set. The cost is that the `@` alias and the React plugin
  are declared twice; add to both.

- **Frontend components are tested against a stubbed `fetch`, not a mocked
  client.** `artifacts/site-readiness/src/test/utils.tsx` is the harness to copy:
  `renderWithClient` plus `stubFetch`. Do not `vi.mock` the generated
  `@workspace/api-client-react` instead. The generated hooks are thin wrappers
  over `useQuery` and `customFetch`, so mocking the module turns loading, error
  and success into props you set rather than states the component reaches, and a
  "Retry refetches" assertion against a mocked hook only proves a stub was
  called. Stubbing fetch keeps it honest: a real second request has to arrive.

- **Every write of the report detail cache goes through `useCommitOwnWrite`, and
  the report page must keep its `OwnWriteProvider`.** An open editor freezes the
  report's revision, so any write refuses its next save, including one the same
  project manager just made elsewhere on the page. The commit helper announces
  the write so open editors can advance; `advanceOnOwnWrite` then refuses unless
  the gap between the frozen report and the arriving one is exactly that one
  write. Seeding the cache directly instead compiles, passes its own tests, and
  silently restores the refusal, so `own-write-sites.test.ts` asserts the
  population in BOTH directions: nothing else may call `setQueryData` on that
  key, and the number of call sites is pinned so deleting one is a failure. The
  hook THROWS without a provider, which is why the provider belongs in each test
  file's own harness and never in `src/test/utils.tsx`: putting it there would
  make a tree that forgot it pass every component test.

- **A save anywhere on the page can make another editor's reload report a failure it did not have.** [Full entry](docs/GOTCHAS.md#a-save-cancels-another-editors-reload-and-a-cancelled-refetch-resolves)

- **Anything that renders a report editor uses the signed-in render helper, not
  the bare one.** The draft stash keys on the signed-in person, and these
  components are rendered without the auth gate above them, so with no session
  in the query cache the stash holds no key and every operation is a no-op. The
  tests asserting a draft SURVIVES then go red, which is loud and fine. Every
  test asserting an ABSENCE, no unsaved-work badge, the stored value rather than
  the draft, goes GREEN BECAUSE THE FEATURE WAS SWITCHED OFF. Both helpers live
  in `src/test/utils.tsx` and the signed-in one carries the same warning; two
  files were already exercising all four editors with the stash inert before
  anybody noticed. A source rule in `report-editors.test.tsx` pins the pairing
  it can see (one restore per stash, one success-path clear per stash), but it
  cannot see which render helper another file chose.

- **A side effect that must survive its component going away belongs in the
  hook's `mutation.onSuccess`, never in `mutate(_, {onSuccess})`.** React Query
  drops per-call callbacks when the observing component unmounts, and both sign
  in and sign out are reachable in that state: each screen redirects itself the
  moment the session probe answers, and that probe refetches on window focus and
  on reconnect. The observable failure is a server that destroyed or created a
  session while nothing on the client cleared the cache or the stashed drafts.
  `src/lib/mutation-callback-survival.test.tsx` pins the library behaviour, with
  a control, because the first probe of it reported that NEITHER callback fired.
  A callback that only paints the form it lives in is fine on the call.

- **Every test file is typechecked now, in all three packages, and one guard keeps it that way.** [Full entry](docs/GOTCHAS.md#every-test-file-is-typechecked)

- **jsdom shims live in `src/test/setup.ts`, and only proven ones belong there.**
  Currently four: `ResizeObserver` (Radix Popover throws without it),
  `Element.prototype.scrollIntoView` (cmdk calls it), and
  `hasPointerCapture`/`releasePointerCapture` (Radix Select throws the moment
  its trigger is clicked). Each carries the error it fixes. A speculative shim
  papers over the next real incompatibility instead of surfacing it.

- **Both test packages set `testTimeout` and `hookTimeout` to 20000, and 20s
  means hung rather than slow.** Vitest's 5s/10s defaults assume a test does
  almost nothing; these do not, and the symptom was a _different_ test timing
  out on each run of the root `pnpm run test`, in whichever package lost the CPU
  race. That reads as a broken feature and is really the budget. If a test needs
  more than a couple of seconds on an idle machine, fix the test rather than the
  number, and note that `scripts` is deliberately left on the defaults, and
  that what justifies it is the PER-TEST figure rather than the total: it now
  runs over seven hundred tests in twenty to thirty seconds, and the slowest
  single one is still under 2s against the 5s default, because the long ones
  spawn a subprocess rather than wait on anything. Two fixes were measured and did NOT work, so do
  not spend the afternoon on them again: `userEvent.setup({ delay: null })` and
  `pnpm --workspace-concurrency=1`. Three separate budgets are in play and
  raising one moves the failure into the next, which is exactly what happened
  here: `testTimeout`, `hookTimeout`, and testing-library's own
  `asyncUtilTimeout`, which bounds each `waitFor` and is still at its 1s
  default on purpose. `timeout-minutes` on the CI job is what bounds a hang now.

- **Do not use fake timers to test a debounce here.** They freeze the promise
  resolution the generated hooks' `fetch` depends on, so the component never
  re-renders and the test times out. Use real timers plus `waitFor`, and assert
  `toHaveBeenCalledTimes(1)` so a per-keystroke implementation that lands on the
  right final value still fails.

- **Query parameters are validated against the generated zod, and three traps
  come with it** (`artifacts/api-server/src/middlewares/validate-query.ts`).
  One: you cannot write the parsed result back to `req.query`. Express 5
  installs it as a getter with no setter and this package bundles as ESM, so
  the assignment throws and the route 500s (in sloppy CommonJS it is a silent
  no-op, which is worse). It goes on `req.validatedQuery` instead, the same way
  `require-auth.ts` attaches `req.user`. Two: `coerce.query` in
  `orval.config.ts` includes `'string'`, so a REPEATED parameter does not fail;
  `?search=a&search=b` parses happily as `"a,b"`. The middleware rejects any
  non-string query value before the schema sees it. Three: `z.coerce.number()`
  is `Number()`, which accepts `0x10`, `1e2`, `3.5` and `Infinity`; the
  `integerParams` option requires those keys to be plain decimals, and
  `validate-query.test.ts` asserts the list has not drifted from the schema.

- **`artifacts/site-readiness/scripts/mobile-gate.mjs` is the real-browser check, and it is manual on purpose.** [Full entry](docs/GOTCHAS.md#the-mobile-gate-is-manual)

- **The hover/press feedback on `Button` is a `@utility` in `src/index.css`, and four things about it are load-bearing.** [Full entry](docs/GOTCHAS.md#button-feedback-is-a-utility)

- **The 44px touch floor lives on the shared primitives, and five things about it are load-bearing.** [Full entry](docs/GOTCHAS.md#the-44px-touch-floor)

- **An arbitrary Tailwind value that names a custom property must wrap it, and getting this wrong is completely silent.** [Full entry](docs/GOTCHAS.md#tailwind-values-naming-a-custom-property)

- **The toast dismiss control and the toast's right padding are one decision in
  two files.** `ToastClose` is absolutely positioned 8px from the right edge and
  is a 44px target, so it spans the rightmost 52px, and the only thing keeping
  it off the message text is the 56px right padding on the toast root. Nothing
  connects them: no type, no lint rule, and lowering the padding back to what
  upstream ships passes every other test in the repo while putting the button
  across the words. `src/components/toast-dismiss.test.tsx` asserts the
  arithmetic, and the browser gate measures the real overlap.

  The control is also **always visible, deliberately**, where upstream keeps it
  transparent until hover. Hover never fires on a phone, which is the device
  this product is used on, so the upstream default is not a small button but an
  absent one. Making it hover-only again is a decision to re-open, not a
  cleanup.

- **`artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs` is the only thing that executes the Dropbox sweeper's SQL, and it is manual for the same reason the mobile gate is.** [Full entry](docs/GOTCHAS.md#the-dropbox-sweeper-sql-gate)

- **Three things reclaim disk, they run on different triggers, and the newest one deletes client media.** [Full entry](docs/GOTCHAS.md#three-things-reclaim-disk)

- **The pool bounds every statement, and that bound is what stops a report hanging for ever.** [Full entry](docs/GOTCHAS.md#the-statement-timeout-and-the-pool)

- **A failure the runner cannot NAME is now retried rather than ended, and the cap is what bounds it.** [Full entry](docs/GOTCHAS.md#an-unnamed-runner-failure-is-retried)

- **`db.execute()` returns every date and timestamp as a STRING, not a `Date`, and a cast will not save you.** [Full entry](docs/GOTCHAS.md#db-execute-returns-strings)

- **`/api/healthz` decides whether a RESTART would help, not whether the database is up.** [Full entry](docs/GOTCHAS.md#the-health-check-asks-two-questions)

- **No age threshold can be right for the Dropbox queue, so the watchdog measures whether it MOVES.** [Full entry](docs/GOTCHAS.md#no-age-threshold-can-be-right-for-the-dropbox-queue-so-the-watchdog-measures-whether-it-moves)

- **A renderer improvement reaches Dropbox through a fence, and the fence is a database row.** [Full entry](docs/GOTCHAS.md#a-renderer-improvement-reaches-dropbox-through-a-fence-and-the-fence-is-a-database-row)

- **The retention purge is the only code in the product that DELETES from the
  client's Dropbox, and it addresses files by id rather than by path.** A
  recorded path is up to a year old, `render.yaml` says in as many words that
  these folders are the client's to reorganise, and the archive's filenames are
  deterministic in the report and project ids, so a jobsite folder renamed aside
  and recreated puts a different file at the same name. `files/delete_v2` is
  also recursive on a folder. `walkthrough_archives` therefore records
  `dropbox_id`, `dropbox_rev` and `dropbox_path_root` at upload time, and the
  purge refuses any row missing one.

  Four things about it are load-bearing. **The namespace is recorded, not just
  the id:** an `id:` delete against the wrong root of a team account answers
  `path_lookup/not_found`, which is what a deleted file answers, and the pass
  heals not_found by marking the row purged, so without the recorded root one
  bad resolution marks the whole population purged with every file untouched.
  **`parent_rev` is required, and refused when empty**, because every other
  guard tests it for null and an empty `parent_rev` is the same request as none.
  **Every refusal that can be known from a row lives in the SQL `WHERE`**, since
  the window is ordered and limited and a row refused after it is drawn returns
  at the head of that window on every tick for ever; what cannot be expressed in
  SQL (path containment, which needs NFC and case folding) is why the READ limit
  is far wider than the DELETE limit. And **a row's own failure continues the
  pass while an account-wide one stops it**, which is why `deleteFile`
  classifies rather than reusing `classifyDropboxFailure`: that returns
  `transient` on every branch, so one `path_lookup/not_folder` would otherwise
  wedge the pass at its oldest row for ever.

  It ships disarmed, like `ORPHAN_SWEEP_DELETE`: without
  `WALKTHROUGH_PURGE_DELETE` set to exactly `true` it names what it would remove
  and removes nothing. An armed pass also refuses a retention below 30 days,
  while a disarmed one accepts any value, which is what makes the rehearsal
  exercisable without waiting a year.

- **Gemini wants `video/mov`, not `video/quicktime`**, for `.mov` uploads
  (`gemini.ts` `resolveVideoMimeType`).

- **An upload is judged by its type label, and by its FILE NAME when the phone
  supplied no label.** One rule in `lib/video-upload`, read by three places that
  must agree: the picker gate in `home.tsx`, the multer `fileFilter` in
  `reports.ts`, and `resolveVideoMimeType`, which reads the name to decide what
  the analysis is told the file is. Two consequences that are invisible from any
  one of them. `report_jobs.original_filename` is NOT cosmetic any more:
  truncating or normalising that column changes what is declared to Gemini for a
  file whose phone labelled nothing. And `VIDEO_EXTENSION_MIME_TYPES` must stay a
  subset of `SUPPORTED_VIDEO_MIME_TYPES`, which lives in a different package;
  `video-upload.test.ts` fails if it drifts, and that closure is what keeps
  `.mkv` out rather than mapped to a container it is not.

  **The `accept` attribute half is UNVERIFIED on Android** and is written up in
  that module: the wildcard is first so the attribute can never be narrower than
  before, but whether the extension tokens make an unlabelled file selectable in
  the picker needs one run on a real handset.

- **The video upload is bounded only by the SDK, and nothing in CI checks that.**
  `gemini.ts` hands `ai.files.upload` the file _path_ rather than bytes, because
  `@google/genai` 2.6.0 chunk-reads a string path (`fs.open` + 8MB
  `FileHandle.read`). `gemini.test.ts` cannot protect the SDK's own behaviour: it
  `vi.mock`s `@google/genai` outright, so the streaming tests stay green no
  matter what the real uploader does. A bump that normalises a path into a Blob
  restores the roughly 1GB-per-report OOM (ADR 0001 R3).
  **What stands in for a test is a version pin:** the dependency is ranged
  `^2.6.0`, and `gemini.test.ts` asserts the installed manifest is exactly
  `2.6.0`, so any bump of the verified uploader goes red instead of shipping
  quietly. Re-read `dist/node`'s uploader, then raise the pin. Raising it to
  clear a red suite, without that read, throws the guarantee away. Passing `mimeType` explicitly is also
  required, not defensive: multer's `dest:` writes extensionless filenames, so
  the SDK's inference returns undefined and the upload throws.

- **A finished walkthrough is filed in Dropbox by the JOB, not by a sweeper, and
  that is a decision rather than an oversight.** `job-runner.ts` deletes the
  video the instant a job records `succeeded`, so `archiveWalkthrough` runs one
  statement before that unlink: it is the only moment the footage is both
  finished and still present. A queue was designed and rejected, because it
  would mean the local file outliving the job, a fourth class in
  `sweepOrphanedVideos`'s keep set, a pending population on the 10GB disk, and
  an old image mid-deploy still deleting what the new one meant to keep. The
  cost of the shape that shipped is that a walkthrough filmed while Dropbox is
  unreachable is not archived and is not retried; the full argument is in
  `walkthrough-archive.ts`'s own docblock, and it is the thing to read before
  turning this into a sweeper.

  Two consequences worth knowing on their own. The archive is awaited inside a
  queue whose concurrency is 1, so it holds the next report for up to
  `ARCHIVE_DEADLINE_MS`. And `WALKTHROUGH_ARCHIVE` ships UNSET on purpose:
  merging deploys the code and arms nothing, the way `ORPHAN_SWEEP_DELETE` does,
  because the first write of 500MB of client media into the client's own storage
  should be a decision rather than a side effect of a merge.

- **The walkthrough is filed in the SAME jobsite folder as its report, so three things now hang off `DROPBOX_ROOT_FOLDER`.** [Full entry](docs/GOTCHAS.md#the-walkthrough-shares-its-reports-folder)

- **The API's 500s are generic on purpose** — a JSON error-contract middleware
  plus per-route fixed messages, so `err.message` never crosses the wire.

## Deploys

Merging to `main` deploys production automatically, through
`.github/workflows/deploy.yml`. That workflow is the only thing that should
deploy. It can also be run by hand from the Actions tab to redeploy `main`
without a new commit; it refuses to run on any other ref, because a manual run
picks its own branch and would otherwise ship a feature branch to production.

**A deploy is pinned to the commit its RUN was created for, not to whatever is
on `main` when it executes**, and one step exists because of it. Pressing
"Re-run jobs" on an older run would otherwise ship that run's commit: production
rolls back and that commit's migration runs again, with nothing warning and
nothing refusing. `scripts/deploy-commit-guard.mjs` runs immediately before the
first call that changes the hosting service and refuses when the run's commit is
no longer the tip. Three things about it are worth knowing before you read a red
run:

- **It asks about reachability, not equality**, and the two answers differ.
  A commit merely BEHIND the branch is deployed for an ordinary merge and
  refused for a re-run or a manual dispatch: on a merge a newer run ships the
  newer commit, or the newer commit changed only paths this workflow ignores,
  while on a re-run somebody asked for that older commit specifically. A commit
  that has DIVERGED, meaning the branch was force-pushed or reset out from under
  it, is refused however the run was created, because nothing will ever deploy
  over it. Equality would have refused the merge case, and a documentation-only
  merge landing during a deploy is exactly that shape: it creates no run of its
  own, so refusing the code deploy in flight would ship nothing at all.
- **A commit the branch does not contain AT ALL is refused, however the run was
  created.** If the comparison answers `ahead`, this commit carries commits
  `main` does not, which is what `main` being reset back to an earlier commit
  looks like, and deploying would undo that reset and re-run the removed
  migration. The other cause is a stale read, so if the branch really is at that
  commit, running the workflow by hand on `main` is the recovery.
- **It cannot protect a run that already existed.** A re-run executes the
  workflow file as it was at that run's commit, so runs created before the guard
  merged carry no guard. They stop being re-runnable after 30 days.
- **When it cannot decide, what happens depends on the run.** A re-run or a
  dispatch is blocked (exit 2), because either could be asking for an older
  commit on purpose. A first attempt of a push deploys with a loud warning,
  because before this guard existed that deploy went ahead with nothing checked,
  and making the guard the reason production cannot be updated during a GitHub
  API incident would be a worse failure than the one it fixes. It always says
  which kind of failure it hit: a missing token fails on every run, a 503 does
  not.

A manual run on the current tip still deploys, which is what makes it the
recovery for a refusal. It is not free: that path is a full production deploy
with its migration.

**A refusal leaves the `tag` job GREEN, and that is not the release being
named.** `tag` is `always() && needs.deploy.result != 'skipped'`, and a refusal
is a failure rather than a skip, so the job runs, asks `GET /api/version` what
production is serving, finds it is not this commit, reports that there is
nothing to name and exits 0. The pair to read is deploy red, tag green, nothing
shipped.

**"Deploy red, tag green" now has a SECOND meaning, and they need opposite
responses.** The pairing above assumes the deploy failed before it changed
anything. Since `/api/healthz` became a real check it can also fail at the very
last step, the smoke check, with both services already live: the API is up,
answering, and reporting that it cannot reach the database. `tag` then finds
this commit IS serving and names the release, so the run reads red-then-green
while production is fully updated. Re-running that job would redeploy
production and re-run its migration for a fault that is not in the deploy. The
smoke check tells the two apart in its own output and says which one it hit, so
read the step before reaching for a button.

- **Order is load-bearing: API first, static site second.** The API deploy also
  runs the schema migration (Render's `preDeployCommand`), and the API is the
  side that answers requests. Shipping the front end first points a new client
  at an old server. The workflow waits for the API to reach `live` before it
  starts the static site.
- **Both services have Render's own auto-deploy turned OFF.** Render's per-service
  toggle cannot express "after", so ordering lives in the workflow instead. If
  someone re-enables the toggle, that service starts racing the workflow. Render
  defaults it to ON, so it is stated explicitly in `render.yaml` for both, as
  `autoDeployTrigger: "off"` plus the deprecated `autoDeploy: false`. Both
  spellings are there on purpose: the trigger wins where both appear, and the
  live services carry both. `check:render-config` requires
  `autoDeployTrigger: "off"` on every service and does not read the deprecated
  field at all, so a service carrying only `autoDeploy: false` fails the gate.
  The value is quoted because bare `off` is a boolean in YAML 1.1 and a string
  in YAML 1.2, and Render wants the string.
- **A red deploy run does not mean nothing shipped.** `scripts/render-deploy.sh`
  watches a deploy, it does not own one. Render carries on regardless of whether
  anyone is polling. Check the dashboard before assuming production is untouched.
- **Editing `render.yaml` changes nothing on Render by itself.** It is the source
  of truth for Render _configuration_; this workflow is the source of truth for
  _deploys_ and their order. Applying the file is a manual act from the Render
  dashboard, and the file's own header carries the runbook. Auto-sync is OFF as
  of 2026-08-11 (`autoSync: false`, `status: paused`), because Render applies a
  blueprint by redeploying every affected service at once, in its own order,
  which is the race this workflow exists to prevent. Read the blueprint through
  `GET /v1/blueprints`, not `GET /v1/blueprints/{id}`: the second returns 500
  for a paused blueprint.
  Read that header before changing anything in the file, and read
  [docs/adr/0001-deployment-architecture.md](./docs/adr/0001-deployment-architecture.md)
  for why. The blueprint has never synced successfully, so **nothing in it has
  ever been applied**; until a sync succeeds, verify against the running service
  rather than the file.
- The workflow needs the `RENDER_API_KEY` repository secret. It re-runs
  `typecheck` and `test` before deploying, because a direct push to `main`
  bypasses the required PR check.
- **Docs-only merges do not deploy** (`paths-ignore` on the deploy workflow).
  That filter is deliberately absent from `ci.yml`: `verify` is a required
  status check, and a required check skipped by a path filter never reports,
  which leaves the PR unmergeable rather than green.
- **A merge can produce ZERO workflow runs, and something watches for that.**
  It happened: one merge's push event was never delivered, so no CI, no Deploy,
  and nothing red while production stayed behind. `deploy-watch.yml` runs on a
  schedule (and on demand from the Actions tab) and fails when production is
  not serving the tip of `main` for a gap the deploy filter would have deployed
  for; a gap of only ignored paths stays green. It reads the filter from
  `deploy.yml` itself, stands down while a Deploy run is in flight, and only
  ever reports — the recovery is running the Deploy workflow by hand. The
  checker's own header (`scripts/src/check-deploy-freshness.ts`) carries the
  full contract, including its exit codes and test seams.

**Migrations run before the new image goes live**, so every deploy has a window
of a few minutes where the old code runs against the new schema. Prefer
expand/contract (add nullable + backfill in one deploy, tighten in the next).
Render's rollback button does **not** revert schema, so a migration that drops a
column must carry its restore SQL in a comment.

## Versioning

Three separate things, and conflating them is the mistake this section exists to
prevent. The full reasoning is in
[docs/adr/0002-versioning-and-release-identity.md](./docs/adr/0002-versioning-and-release-identity.md).

| Question                  | Answer                            | Written by                         | Today |
| ------------------------- | --------------------------------- | ---------------------------------- | ----- |
| What is a release called? | a dated tag, `vYYYY.MM.DD[.N]`    | the `tag` job in `deploy.yml`      | live  |
| What is running?          | the commit, at `GET /api/version` | the host, already                  | live  |
| What changed?             | `CHANGELOG.md`                    | `git-cliff`, run in a pull request | live  |

**A tag means the commit SERVED production, and nothing more.** The `tag` job
asks `GET /api/version` whether the commit being deployed is the one answering,
and names it only if so. That is a stronger claim than a deploy step exiting
zero, and it survives a re-run, where a dependent job can be handed a previous
attempt's outputs.

**It does NOT mean the schema is unchanged.** The migration runs before the new
image goes live, so a deploy can migrate the database and then fail to start,
which `render-deploy.sh` reports as a failure. Production is changed and no tag
is written. No gating choice available closes that, and the migration window is
the entry under Deploys, not this one.

**A tagged name is never reused, and numbering is one above the highest**, never
the lowest free slot. If `.2` were deleted while `.3` survived, lowest-free would
hand `.2` back out: a name that already meant a different commit, now pointing at
a later one, and created after `.3`, so the names would stop sorting in deploy
order. `scripts/src/release-tag.test.ts` pins this.

**A commit that shipped may still carry no tag.** Actions concurrency keeps at
most one pending run, so a third rapid merge cancels the pending one and its code
ships inside a later run. "Tagged" implies "reached production"; the converse is
false. A host-side redeploy or a blueprint apply also changes production without
producing a tag.

**If the tag job goes red, which button is safe depends on whether the deploy
job is red too**, and an earlier version of this paragraph got that backwards.
"Re-run failed jobs" re-runs the failed jobs and their DEPENDENTS. The deploy job
is the tag job's prerequisite, not its dependent, so when only the tagging failed
that button re-runs the tagging alone and redeploys nothing. The script is
idempotent, so it is safe to run twice.

If the deploy job is ALSO red, the same button does re-run it, and re-running it
is a production deploy with its schema migration. Since the commit guard landed
there is a second outcome: if `main` has moved on since that run was created, the
re-run now refuses at the guard and deploys nothing, which is a red job rather
than a rollback. Deploy the current tip by running the workflow by hand on
`main`, which creates a run for it. Name the release by hand in
that case; the job prints the commands. That button is also reported to hand a
dependent job the previous attempt's outputs, which is a second reason not to
reach for it while the deploy is red.

**The permission split in `deploy.yml` is load-bearing and gated.** The job that
holds the hosting key is `contents: read`; a separate job holds exactly
`contents: write` and no other secret, waits on the deploy, states its own
branch guard, checks out without persisting credentials, runs the release script
and installs nothing, because installing runs dependency lifecycle scripts in the
one job that can write to this repository.
`pnpm --filter @workspace/scripts run check:deploy-workflow` fails on each of
those, and it runs in CI.

**What that gate does NOT check**, because an earlier version of this paragraph
claimed more than the file enforced: it reads the workflow only. Whether an
organisation owner permits the write scope at all, and whether the live
repository settings match, are answered from the settings rather than from here.

Measured once, at the settings level rather than in the file: the repository
default is `read` and carries no tag ruleset, so a job-level block elevating to
write is permitted and nothing will refuse `refs/tags/v*`. The remaining ceiling
is an organisation-level restriction on the workflow token, which this account
cannot read. If one exists, the first real run fails with a 403 and the job
prints the manual commands.
Its condition rules compare normalised expressions against the exact expected
spelling rather than searching for a substring, because
`github.ref != 'refs/heads/main'` contains `refs/heads/main` and would otherwise
satisfy the check that exists to require the guard.

**No SemVer for releases.** Nothing consumes this as a dependency, so a
major/minor/patch decision would carry no information. `openapi.yaml` keeps its
own `info.version` because that describes the API document, which does have
consumers, and it is still bumped by hand when the contract changes.

**Regenerate the changelog with `git-cliff --config cliff.toml -o CHANGELOG.md`,
in a pull request.** Nothing in CI writes it: a changelog committed by CI after a
deploy would force the release tag to point either at a tree that lacks its own
changelog or at a commit that was never deployed. git-cliff is not a repository
dependency; install it separately, matching the version pinned in `cliff.toml`.

Two things about that file are load-bearing and `changelog-gate.test.ts` fails if
either is undone. It renders **the first line** of each commit message, not
`commit.message` bare: that field is only a subject for commits that parse as
conventional, so rendering it whole emitted the prototype's trailers, agent
session ids and signed third-party storage URLs into the document.

And nothing is dropped: an unrecognised commit lands visibly under "Other"
instead of vanishing. The mechanism there is the `.*` catch-all parser plus
`filter_unconventional = false`; `filter_commits = false` is belt-and-braces,
because the catch-all already means no commit goes unmatched.

`CHANGELOG.md` is in `.prettierignore` for the reason that section states: a
generator rewrites it wholesale, and prettier disagrees with git-cliff about the
doubled blank line before each heading and the trailing blanks. It is NOT exempt from `check:docs-hygiene`, which
reads it like any other tracked file. Worth knowing before that ever fires: the
per-line ignore comment that gate documents cannot help here, because the next
regeneration deletes it. If a commit subject ever trips a rule, fix the subject
convention going forward rather than reaching for a marker that will not survive.

## Pointers

- [ARCHITECTURE.md](./ARCHITECTURE.md) — architecture decisions and their reasons.
- [docs/adr/](./docs/adr/) - the deployment architecture record, why
  `render.yaml` is applied by hand rather than automatically, and how releases,
  builds and the change record are identified.
- [CHANGELOG.md](./CHANGELOG.md) — what has shipped, generated from commit history.

Both of those are tracked, and that is now enforced rather than assumed:
`check:docs-hygiene` fails on a relative link that resolves to nothing in the
repository. This file used to point twice at `plans/README.md`, which had never
been tracked, so a fresh clone followed a dead link out of the first document
anyone opens. The queued pre-work it described was finished and shipped; what
remains of that programme lives in the pull requests that delivered it.
