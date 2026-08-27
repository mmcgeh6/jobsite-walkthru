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

| Command                                                      | What it does                                                                                   | Needs .env                                            |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `pnpm run typecheck`                                         | Typecheck libs (`tsc --build`) + all artifacts/scripts                                         | no                                                    |
| `pnpm run test`                                              | Run vitest across every package that defines a test                                            | no                                                    |
| `pnpm run build`                                             | Typecheck, then build every package (esbuild ESM bundle for the API, Vite for the frontend)    | no, but see below: `PORT` and `BASE_PATH` must be SET |
| `pnpm run format:check`                                      | Prettier check (runs in CI; required to merge)                                                 | no                                                    |
| `pnpm -w run format`                                         | Fix formatting. The `-w` is load-bearing, see the rule below                                   | no                                                    |
| `./scripts/dev-api.sh`                                       | Build + run the API locally                                                                    | yes                                                   |
| `./scripts/dev-web.sh`                                       | Run the Vite dev server                                                                        | yes                                                   |
| `./scripts/db-push.sh`                                       | `drizzle-kit push` — diff schema into a live DB (fast local iteration)                         | yes                                                   |
| `./scripts/db-migrate.sh`                                    | `drizzle-kit migrate` — apply versioned SQL migrations                                         | yes                                                   |
| `pnpm --filter @workspace/db run generate`                   | Generate a new SQL migration from schema changes                                               | yes (`drizzle.config.ts` reads `DATABASE_URL`)        |
| `pnpm --filter @workspace/api-spec run codegen`              | Regenerate api-zod + api-client-react from openapi.yaml                                        | no                                                    |
| `pnpm --filter @workspace/scripts run check:migrations`      | Check migration order/immutability against `origin/main` (override with `MIGRATION_BASE_REF`)  | no                                                    |
| `pnpm --filter @workspace/scripts run check:render-config`   | Structural checks on `render.yaml` (route order, value ownership, deploy triggers)             | no                                                    |
| `pnpm --filter @workspace/scripts run check:docs-hygiene`    | Machine-specific paths, dead relative links and authoring scaffolding, over every tracked file | no                                                    |
| `pnpm --filter @workspace/scripts run check:deploy-workflow` | The deploy workflow's permission split: the job with the hosting key cannot write to the repo  | no                                                    |
| `pnpm --filter @workspace/scripts run check:env-example`     | Every variable the product's own code reads has a line in `.env.example`                       | no                                                    |

**Manual gates, not in CI.** Some checks cannot run under `pnpm run test`, each
because it needs something deliberately absent from the repo. They are easy to
miss precisely because nothing reminds you, so they are listed here rather than
only in the gotchas below.

| Gate                                                              | What it proves                                                                            | What it needs                                       | Exit when it cannot run |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------- |
| `node artifacts/site-readiness/scripts/mobile-gate.mjs`           | Touch targets, layout and interaction feedback in a real browser                          | `PLAYWRIGHT_PACKAGE_ROOT` + `MOBILE_GATE_FONT_ROOT` | `2` (see below)         |
| `node artifacts/site-readiness/scripts/capture-font-snapshot.mjs` | Captures the typeface snapshot the browser check measures against, ONLINE and by hand     | `PLAYWRIGHT_PACKAGE_ROOT` + `MOBILE_GATE_FONT_ROOT` | `1`                     |
| `node artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs`     | The Dropbox sweeper's SQL, the schema's delete rules and the frame picker's claim execute | `PGLITE_PATH`                                       | `2`                     |
| `node artifacts/api-server/scripts/projects-live-harness.mjs`     | The project routes, through the REAL `pg` driver. **Flaky by instrument, see below**      | `PGLITE_PATH` + `PGLITE_SOCKET_PATH`                | `2`                     |
| `node artifacts/api-server/scripts/frame-strip-ffmpeg-gate.mjs`   | The alternate-frame extraction against a REAL ffmpeg, counting the files it wrote         | a runnable ffmpeg, see below                        | `2`                     |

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

\*\*All four gates exit `2` for "nothing was checked", so a skip is never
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
every PR, then six gates for artifacts a compiler cannot check: the committed
API clients must match `openapi.yaml`, migrations must be ordered and immutable,
`render.yaml` must be structurally sound, committed documentation must be
readable off the machine that wrote it (no path into somebody's home directory,
no relative link that resolves to nothing tracked), the deploy workflow must
keep the job holding the hosting key separate from the one that can write to
this repository, and every environment variable the product reads must have a
line in `.env.example`.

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
fix, so they stay a reading job before you open a PR.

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
  codegen and fails if the result differs from what is committed. Nothing about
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
  `pnpm-workspace.yaml`, the vendored `components/ui`, `mockup-sandbox`, and
  `CHANGELOG.md`.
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
  hand-rolled REST on purpose: both `DropboxUploader` methods take an
  `AbortSignal`, the runner's whole liveness argument rests on that deadline, and
  the SDK's generated methods take no per-call request options. The sweeper that
  uses it runs in production on a 30 second tick, started from `index.ts` through
  `dropbox-sync-boot.ts`, so a change here writes into the client's own storage.
  This bullet said "not yet wired into `index.ts`" for a day after it was, which
  is how a change to that path gets sized as touching nothing live.

## Gotchas

- **`ffmpeg` / `ffprobe` may be missing locally.** Without `ffmpeg`, reports still
  generate but every finding comes out with no screenshot. Missing _only_ `ffprobe`
  still extracts frames — it just skips the timestamp bounds check. A startup
  preflight logs loudly (`frame-extractor.ts`). The Render image installs both.
- **Schema changes go through migrations now.** Edit `lib/db/src/schema`, run
  `db generate` to produce a `.sql` file under `lib/db/drizzle/`, and `db migrate`
  to apply it. Render runs `migrate` as its preDeploy step. `db push` is for fast
  local iteration only, not the versioned path.
- **Drizzle picks migrations by timestamp, never by hash.** It applies a file only
  when that file's `when` is above the newest `when` already applied, and the
  `hash` column in `__drizzle_migrations` is written but never compared. Two
  consequences, both silent — no error, no ledger row, no warning:
  - A migration landing with a `when` _below_ one already applied is skipped for
    ever. The column simply never exists and the app fails at runtime.
  - Editing an already-applied `.sql` does nothing on the next deploy. The edit
    reaches only databases that have never run it.

  A third way, loud rather than silent: raising an already-applied entry's `when`
  makes drizzle offer that `.sql` for execution a second time, which fails the
  deploy on anything not idempotent. A journal timestamp is a record, not a
  value to edit.

  **A rebase that reorders migrations needs the `when` values regenerated** —
  delete the migration and re-run `db generate` after rebasing. Renumbering the
  files or hand-merging the journal into ascending order looks correct and is
  not: if the other branch's higher timestamp already merged, yours is now below
  the high-water mark and will never run. `pnpm --filter @workspace/scripts run
check:migrations` catches all of this and runs in CI.

  **The CI gate compares against the base branch as it was when the check ran**,
  so a stale green would let two PRs that each add a migration land out of order.
  What stops that is a branch protection setting rather than anything in this
  repo: `main` requires branches to be up to date before merging (`strict`), so
  the second PR has to rebase and CI re-runs against the new `main`. If someone
  turns that off, this gate quietly goes back to being advisory.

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

- **Every test file is typechecked now, in all three packages, and one guard
  keeps it that way.** This entry used to say the opposite, at length, and the
  reason it is written out again rather than deleted is that the hole was
  reopenable from two different directions and neither is obvious.

  The api-server was always covered: `artifacts/api-server/tsconfig.json` has
  no `exclude` at all and its `include: ["src"]` pulls in every `.test.ts`.
  Both front-end packages used to list `**/*.test.ts` in `exclude`; that
  pattern does not match `.test.tsx`, so component tests were checked and
  library tests were not. `artifacts/site-readiness` was also holed a second
  way, through an `include` covering `src` alone while two test files sit in
  `scripts/`.

  **What that cost, measured rather than argued.** Closing it surfaced 23
  errors across six files. One was a fixture annotated as the generated
  `Finding` type and three required fields short: it had drifted across at
  least seven tagged releases and no instrument could see it. Six more were
  real call-signature mismatches in the font snapshot's tests. One was a
  suppression whose own comment named this gap as the reason it was needed.

  **`scripts/src/frontend-typecheck-coverage.test.ts` is the guard**, and it
  asks the compiler rather than reading the config: a narrowed `include`, a new
  pattern, a moved directory or a renamed extension all reopen this with the
  old text still in place. It asserts two separate things, because they are
  separate: that no test file is outside its project's resolved program, and
  that no test file exempts itself once inside. Membership is not checking, and
  the first version of that guard conflated them: `@ts-nocheck` on one line
  leaves `typecheck` green over a deliberate type error while the file is still
  listed in the program.

  **`allowJs` is on in site-readiness, and it reaches further than the two
  files it was added for.** Those two are `scripts/font-snapshot.mjs` and
  `scripts/serve-dist.mjs`, which the tests beside them import; inferring them
  beats hand-written declarations, which is not a preference but a measurement,
  since inference is what caught the six mismatches above. `checkJs` is off, so
  nothing compares those files' JSDoc to their own bodies and an unannotated
  parameter is inferred `any` with `noImplicitAny` silent at the call site.
  Both carry annotations for that reason. It also means a `.js`, `.mjs` or
  `.cjs` file placed under `src/` joins the program unchecked.

  **Do not import `mobile-gate.mjs` from anything typechecked.** The scripts
  include is extension-qualified (`scripts/**/*.ts`) deliberately: widening it
  to `scripts/**/*` globs all five `.mjs` at once. Measured, a single
  typechecked file importing the gate takes the program from 780 to 6,462 lines
  of JavaScript and check time from 7.3s to 11.2s, and `typecheck` is inside
  the required CI check. Import an extracted pure module instead, which is what
  `serve-dist.mjs` and `font-snapshot.mjs` already are.

  A consequence that is specific to site-readiness: jest-dom must be imported as
  `@testing-library/jest-dom/vitest`, not `/matchers` plus a manual
  `expect.extend`, because only the former ships the type augmentation. With the
  wrong one the suite passes and typecheck fails on every matcher.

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

- **`artifacts/site-readiness/scripts/mobile-gate.mjs` is the real-browser
  check, and it is manual on purpose.** jsdom implements no layout, so the
  vitest suite can prove a class is present but never that a control is 44px or
  fits on screen. Build first, then `node
artifacts/site-readiness/scripts/mobile-gate.mjs`; set `TARGET_BASE` to point
  the same assertions at the deployed bundle. It is not in `pnpm test` and not
  in CI because playwright is not a repo dependency; point
  `PLAYWRIGHT_PACKAGE_ROOT` at a directory whose `package.json` can resolve one,
  and the gate skips loudly when it finds none. Let playwright choose its own
  browser via `chromium.executablePath()` rather than globbing the cache: this
  machine holds several builds and launching a mismatched one segfaults.

  **It measures glyphs, so it needs the app's own typeface, and it gets it from
  a snapshot resolved from `MOBILE_GATE_FONT_ROOT`.** `src/index.css` line 1
  imports two families from a third party and Vite keeps that import in the
  built stylesheet, so every glyph measurement used to depend on somebody
  else's font server. The flake measurement is recorded in the gate itself, next
  to the asset collector, and is deliberately not restated here: two copies of
  one count is how they end up disagreeing. Capture a snapshot with
  `capture-font-snapshot.mjs`, into a directory OUTSIDE this repository, and the
  gate exits `2` without one.

  Five things about that arrangement are load-bearing, each measured rather than
  reasoned:
  - **Blocking the request and measuring the fallback is not an option.** With
    the face absent, `destructive` pressed-label contrast falls 4.954 to 3.155
    and `secondary` 10.564 to 4.327, both through the 4.5 floor, while all ten
    press and hover tint numbers are byte identical because those sample the
    button fill rather than the glyph. This gate asserts absolute floors, not a
    golden image, so a floor measured against a face nobody is served is a floor
    that has quietly changed meaning.
  - **The faces are not committed, and the argument for committing is already
    false.** The set is 18 files and 215.6 KB, both families are OFL 1.1 so the
    licence text has to travel with them, and this repository is a deliverable.
    The one thing committing would buy is "the gate runs on a fresh clone",
    which it does not: it needs a machine-resolved playwright either way. What
    IS committed is `font-snapshot.trusted.json`, the digest of the snapshot
    manifest's CONTENT, because hashes stored inside the snapshot only prove it
    agrees with itself. It is REQUIRED, not optional: an earlier version skipped
    the comparison when the file was absent, so deleting one tracked file
    disarmed the only external check while every other validation still passed.
    The digest deliberately excludes `capturedAt` and the chromium version,
    because hashing a timestamp would pin a capture instant rather than a set of
    bytes, so a re-capture of identical fonts would churn a committed file and a
    fresh checkout would be told its own snapshot is wrong. It pins
    reproducibility, not authenticity.
  - **The capture must launch the browser exactly as the gate does.** The
    stylesheet response is User-Agent negotiated behind a byte-identical url:
    this Chromium's UA gets 18 woff2 files split by unicode-range at 215.6 KB, a
    bare fetch with no UA override gets 9 TTF files with no subsetting at
    844.9 KB. And passing `executablePath` to `chromium.launch` CHANGES the
    reported User-Agent on the same binary. Both scripts go through
    `resolve-playwright.mjs` for that reason, and the gate refuses a snapshot
    captured with a different UA.
  - **Both harnesses take the stylesheet inline, not through a `<link>`.** With
    a link, the harness request never reached the route at all: thirteen
    requests were intercepted and rewritten on that page, none from the harness
    document, and the harness ended up with the original stylesheet from the
    browser's own cache, asked a third party for the typeface, and painted the
    fallback while every counter still read clean. The inline copy is the same
    prepared body the route serves, so it is still the shipped bytes.
  - **The painted face is asserted per node, and `document.fonts.check` cannot
    do it.** That API was measured returning `true` with the typeface entirely
    absent. The gate reads Chromium's platform-font report instead, and requires
    EVERY record on a sampled node to be a custom face in an expected family:
    probed, a complete face reports one custom record, no face reports one
    fallback record, and an INCOMPLETE face reports two, so `.some(isCustomFont)`
    passes the case a partial snapshot produces. Weight is deliberately not
    asserted, because Chivo arrives as one variable file and a 400 node and a
    700 node both report "Chivo Medium". A dropped weight is covered by the
    committed manifest digest, not by any check inside the gate, and an earlier
    version of this bullet credited a face-count validation that does not
    exist.

  **Everything off-origin is blocked AND fails the run, unless its host is named
  in `MOBILE_GATE_ALLOWED_OFF_ORIGIN`.** Closed by default. An earlier version
  decided by playwright's resource type, failing only a `font` or a `stylesheet`,
  which is a claim about the transport rather than about what the bytes become: a
  face fetched with `fetch` and installed through `FontFace` reports as `fetch`.
  The escape hatch exists because `TARGET_BASE` points these assertions at the
  deployed bundle, which initialises error monitoring when its DSN is configured,
  and `render.yaml` does set `VITE_SENTRY_DSN` on the static site. Naming that
  host is a visible act; a category the code picks for itself is not.

  The pure parts live in `scripts/font-snapshot.mjs` so vitest can reach them,
  the same reason `serve-dist.mjs` sits next door. What vitest cannot reach is
  whether the mechanism was actually installed on every context, so the gate
  counts stylesheets rewritten against stylesheets the browser saw, from two
  independent recorders, and carries a live negative control node in a family
  that does not exist.

  Its interaction-feedback section reads **pixels**, not computed styles, and
  that is the point: the rejected first design for that feature changed the
  computed style by two steps in 255, which a `!==` assertion calls a pass and
  no human can see. It decodes a 1x1 PNG with `zlib` rather than adding an image
  library. It also runs a **second, non-mobile context**, because "hover does
  nothing on a touch screen" passes identically when the styles were never
  written; the desktop context asserting hover _is_ there is what gives the
  mobile assertion meaning.

- **The hover/press feedback on `Button` is a `@utility` in `src/index.css`, and
  four things about it are load-bearing.** `src/components/interaction-feedback.test.ts`
  compiles the real stylesheet in process and fails if any of them is undone.
  - `--elevate-1`/`--elevate-2` are **opacities, not colours**, despite arriving
    from Replit's fork as `rgba()`. Fed to `opacity` a colour is invalid and the
    overlay silently stays at zero. Their values are pinned by measurement, not
    taste: `destructive` is the weakest case on two floors at once (the press
    must reach 1.20 contrast, the label must stay above 4.50), and the gate
    prints both. Changing either number without re-running the gate is how one
    of those floors gets crossed quietly.
  - The tint is `currentColor`, so it lightens a dark control and darkens a
    light one with no per-variant colours. A fixed colour cannot work here: this
    theme's primary button is near-black **in the light theme**, and black at
    any opacity is invisible on it.
  - **Do not write it as `color-mix(in srgb, currentColor …)`.** That cannot be
    resolved at build time, so the CSS pipeline emits a runtime fallback, and
    the fallback it generates is `linear-gradient(currentColor, currentColor)`
    at full opacity: a browser without `color-mix` paints the whole button in
    its own text colour and the label vanishes. Declaring a safe fallback first
    does not help, it gets replaced. Invisible in source, only present after a
    build, and asserted against in both directions.
  - **Tailwind sorts custom utilities alphabetically**, so `active-elevate-2` is
    emitted before `hover-elevate`. Both write the same property on the same
    pseudo-element at the same specificity, and a mouse press matches `:hover`
    and `:active` at once, so hover wins a press unless it carries
    `:not(:active)`. Any probe that hand-writes the two rules will order them
    the way its author thought of them and miss this.

- **The 44px touch floor lives on the shared primitives, and five things about
  it are load-bearing.** Every `Button` size plus `Input`, `SelectTrigger`,
  `SelectItem`, `CommandInput`, `CommandItem` and the select scroll buttons
  carry it. This is written here rather than only in the components because
  `components/ui` is a vendored shadcn fork and a re-vendor resets every comment
  in it.
  - **It is `min-h-11` / `min-w-11`, never `h-11` or `size-11`.** `cn` is
    `twMerge`, which resolves same-group conflicts before the cascade ever sees
    them, and heights and minimums are different groups. A minimum survives a
    call site's own height; a fixed height loses to it silently, and a fixed
    square makes the documented opt-out inert. `interaction-feedback.test.ts`
    fails on any size that pins a fixed box.
  - **The width floor is not symmetry.** An icon-only `sm` is padding around a
    16px glyph, so 40px wide, and a call site carrying `p-0` removes that
    padding entirely and leaves the control the width of its icon. Both shapes
    exist in this app.
  - **To opt out, a call site adds `min-h-0 min-w-0`.** Nothing does today; it
    is the protocol, not an exercised precedent.
  - **Roughly 35 call sites still carry a redundant `min-h-11`. That is
    deliberate.** The primitives are vendored, so those lines are what holds the
    floor the day someone re-vendors. Do not sweep them.
  - **Height alone does not stop an adjacent mis-tap, pitch does.** Dropdown
    rows get 8px of separation, on the container and targeted at a row that
    follows a row. A direct-child rule looks equivalent and is not: a group
    wrapper sits between the container and its rows, so it spaces the groups and
    leaves the rows touching. Every select in this product is ungrouped, so that
    version measures green on every screen while the exported primitive is
    wrong.

  Two instrument notes, both measured, both easy to get backwards. **A
  synthesised tap cannot measure a touch target**: Chromium snaps one onto a
  16x16 control from 24px away, so a tap-based assertion passes on a control a
  third of the required size. Assert geometry. And **Tailwind v4 scans source
  files as plain text, comments included**, so a class name quoted in a comment
  becomes a real rule in the shipped stylesheet. Describe class names in prose
  rather than quoting them, or a rejected rule ships.

- **An arbitrary Tailwind value that names a custom property must wrap it, and
  getting this wrong is completely silent.** Tailwind v3.3 accepted a bare
  custom property inside square brackets as shorthand for a `var()` reference.
  v4, which this project is on, removed that shorthand in favour of a
  parenthesised form, and the old spelling did not become an error: it compiles
  to a declaration whose value is the bare property name. That is not a value,
  so the browser drops the declaration and the rule does nothing. No build
  error, no warning, and the class is still in the markup.

  Twenty-three of them were sitting in the vendored components, across nine
  files, and only one had ever been noticed: a popover with no height cap that
  could grow off the bottom of a phone. **A re-vendor of `components/ui` brings
  every one of them back at once**, which is why the guard is a source scan
  rather than a note. `src/components/custom-property-syntax.test.ts` fails on
  any occurrence in a `.ts`, `.tsx` or `.css` file under `src/`, names the file
  and line, and also compiles both spellings with the real Tailwind so the scan
  cannot outlive the reason for it. That extension list is narrower than what
  Tailwind itself scans, which is every non-ignored file in the package, so a
  `.js`, `.mjs` or `.html` file added under `src/` would ship the broken form
  unseen. Widen the walker if one ever appears. Writing the broken form as a plain string literal anywhere under `src/`
  would emit it into the shipped stylesheet, so that file assembles its
  examples at run time; keep it that way.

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

- **`artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs` is the only thing
  that executes the Dropbox sweeper's SQL, and it is manual for the same reason
  the mobile gate is.** `pnpm test` has no Postgres, so not one line of
  `dropbox-sync-store.ts` is reachable by the suite; the sweeper's rules were
  deliberately put in `dropbox-sync-runner.ts` behind injected dependencies
  precisely because of that. What is left in SQL is still real: the eligibility
  predicate that decides what reaches the general contractor, the marking
  statement's anchor, the epoch filter, the claim's exclusion, the ordering. The
  gate applies every committed migration to PGlite and then runs those
  statements. It also greps **both** `dropbox-sync-store.ts` and
  `dropbox-sync-sql.ts` for the load-bearing fragments of the statements it
  copied, so lowering the failure cap, dropping the `LIMIT` or deleting the
  `ON CONFLICT` guard fails the gate instead of silently testing a stale copy.
  Fragments, not whole statements: a clause outside that list can still drift,
  which is why the list is long and why adding a clause to **either** file means
  adding a fragment to the gate.

  **That drift scan will MASK a hole in the executed checks, and it did.** The
  two halves are in one script, so a mutation of the predicate fails the
  fragment comparison first and the run goes red for a reason that says nothing
  about whether anything below actually exercised the change. Two of five
  mutations of the rename clause were killed only by the fragment. To measure
  the executed checks, mutate the product AND the gate's copied fragment in
  lockstep, then read which check fires. Doing that found `IS DISTINCT FROM`
  rewritten as `<>` surviving all 149 other checks, which is the entire
  already-delivered population on the deploy that adds a nullable column.

  **`retry_after` is written by four different mechanisms, and nothing in the
  row says which one wrote it.** The transient backoff, the permanent backoff,
  the render-race nudge, and `claim`, which stores the LEASE there. Their ranges
  overlap: measured against a real Postgres, a 300 second transient backoff and
  a 300 second lease came back 299.998s and 299.999s out. `claim` also does not
  reset `transient_failures`, so a row under a live lease can carry a non-zero
  counter, which rules out the obvious discriminator too. Any statement that
  wants to act on "rows in backoff" therefore has to separate them
  arithmetically: a lease is written as `now + leaseSeconds` and only gets
  closer, so anything strictly further out cannot be one.
  `clearDeepTransientBackoff` is the only such statement today and section 9 of
  the gate is the only thing that executes it. **Test that boundary inside one
  transaction.** `now()` is the transaction timestamp, so a fixture seeded in
  one call and cleared in the next is already past the boundary by the time it
  is compared, and relaxing the `>` to `>=` measures green: the check passes on
  elapsed time rather than on the operator. That mutation survived until the
  seed and the statement were put in the same `BEGIN`.

  **Anything that needs no database belongs in vitest instead, and several
  guards now live there.** `dropbox-sync-sql.ts` holds the SQL fragments the suite
  has to be able to render: every expression about time (`DB_NOW_NAIVE`,
  `DB_NOW_EPOCH_MS`, `epochMs`, `retryAfterFromDbNow`) and `reportIsBehind`,
  which is not a time expression but is the one predicate deciding what reaches
  the client and appears in three statements; `dropbox-sync-sql.test.ts` renders each one
  through drizzle's real `PgDialect` and pins the exact statement text and
  parameters. `dropbox-sync-store-sql-shape.test.ts` is a source scan proving
  the store never assigns `retry_after` from a value this process computed, in
  object-literal form or in raw SQL. That second one exists because the hole is
  real and was measured: restoring `retryAfter: new Date(Date.now() + ms)` in
  the store passes `typecheck` and the entire api-server suite, and only the
  manual gate caught it.

  **One writer of `retry_after` deliberately stays hand-rolled.**
  `recordPermanentFailure` spaces its retries by a multiple of a column
  (`5 * (permanent_failures + 1)` minutes), so there is no JS number for
  `retryAfterFromDbNow` to take. It uses `DB_NOW_NAIVE` inline, which is the
  same anchor, and both the gate and the source scan accept that spelling on
  purpose. Do not "fix" it into the helper.

  **It cannot see the driver, and that is where the sweeper actually broke.**
  The gate talks to PGlite through PGlite's own client, so it measures what
  Postgres computes and never what `pg` under drizzle hands back. Its section 7
  is titled "the timezone boundary, which is where the driver bites" and still
  passed throughout the day production delivered nothing. That layer is covered
  by `src/lib/drizzle-raw-sql-types.test.ts` in the normal suite instead. When
  adding a guarantee here, ask first whether it needs a database at all: a check
  that does not is worth far more in vitest than in a gate nobody runs.

  **Its section 3 does not prove the concurrency case**, and says so in its own
  comment. PGlite is a single embedded backend, so the interleaving that the
  `ON CONFLICT` guard defends against is out of reach; only the clause is
  isolated. An earlier version of that section claimed to reproduce the race and
  was running a hand-written stand-in to do it.

  **It also carries the guarantees that have nothing to do with Dropbox**, in
  sections 10, 11 and 14, and they are here for the same reason everything else
  is: this is the only file in the repository that runs SQL against the real
  schema.

  Section 14 is the orphan sweep's keep set, and it is the only thing that runs
  those three statements against Postgres. `orphan-artifact-sweep-sql.test.ts`
  pins their TEXT through the real dialect and needs no database, which is where
  most of that value lives; what only this section can answer is what
  `regexp_replace` RETURNS, and what the cascade does. Deleting a report is what
  removes the rows whose paths were the only pointers to a directory, and
  nothing under `pnpm test` can watch that happen. It carries a control that
  drops the pattern's `$` anchor, because an unanchored version strips the
  first path segment instead of the last: every keep-set entry then collapses
  towards the root, the next pass finds nothing in it, and every live report
  directory is reclaimed. Its fixture also stores a candidate's thumbnail in a
  DIFFERENT directory from its full frame, which nothing in the product does;
  with both under one directory the thumbnail assertion passes on a statement
  that selected `path` twice.

  Section 11 is the frame picker's claim, its row lock and its two stamps. A
  joined multi-table statement with `FOR UPDATE` and a conditional update is the
  exact shape that has gone wrong here three times through a green suite, and a
  recording fake can only ever say which statement was asked for. Its drift
  fragments are searched in `frame-candidates.ts` ALONE rather than in the
  shared haystack the Dropbox fragments use, and that is not tidiness: the
  report-scope expression it checks also appears six times in `reports.ts`,
  so against the shared pile, deleting the scope clause that carries the
  picker's whole authorization left the section green. Deleting a
  report removes its findings, its job row and its Dropbox tracking row entirely
  through foreign keys, so `DELETE /reports/:id` issues one DELETE and that
  statement names only `reports`. It reads `findings` separately beforehand, for
  the screenshot paths, and never names `report_jobs` or `report_dropbox_syncs`
  at all. Nothing under `pnpm test` can observe the cascade. The
  same section pins the opposite rule in the other direction: `reports.project_id`
  is RESTRICT, so deleting a PROJECT that still has reports is refused rather
  than cascaded, and the check reads the constraint NAME out of the error,
  because `report_jobs.project_id` is RESTRICT too and a refusal from that one
  would look identical.

  PGlite is deliberately not a repo dependency, because `pnpm add` rewrites
  `pnpm-workspace.yaml` wholesale. **Do not `npm install` it here** either: the
  root `preinstall` hook blocks npm and deletes lockfiles first. Install it
  somewhere else on the machine and point the gate at it:

  ```
  PGLITE_PATH=/path/to/node_modules/@electric-sql/pglite/dist/index.js \
    node artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs
  ```

  It exits 2 with a loud message when it cannot find one. Run it under
  `TZ=America/Chicago` as well as the default: the client is in Houston, and
  section 7 exercises the hazard that survives, which is a SQL-side one.
  `EXTRACT(EPOCH FROM ...)` on a naive `timestamp` reads it in the SESSION
  timezone, so the `AT TIME ZONE 'UTC'` cast inside the extraction is what
  makes the number an instant rather than a wall clock reading. Under UTC the
  uncast version measures identical and the section says so and skips.

  That section used to be justified by node-postgres parsing a naive
  `timestamp` with the process timezone. True of pg-types in isolation, and not
  what happens on this path: see the `db.execute()` entry below.

- **Three things reclaim disk, they run on different triggers, and the newest
  one deletes client media.** `sweepOrphanedVideos` runs at boot after the
  reconcile AND hourly after that (`video-sweep-boot.ts`);
  `sweepStripDirectories` runs hourly; `sweepOrphanArtifacts`
  (`orphan-artifact-sweep.ts`) runs at boot AND every six hours, and it is the
  one that removes screenshot directories, stored PDFs and staged photos. A
  screenshot cannot be regenerated once its walkthrough video is gone, so
  everything below is load-bearing rather than defensive.

  **The keep set spans THREE tables and dropping any one of them deletes live
  pictures.** `findings.screenshot_path`; `finding_frame_candidates` (both
  `path` and `thumb_path`), because a live report's alternate frames sit in
  `strip_<n>` directories INSIDE its report directory, so a keep set built from
  findings alone loses the report directory of any report whose findings all
  have a null screenshot; and the derivable `report_manual_<id>` of every
  surviving report, which is held by the report EXISTING rather than by anything
  pointing into the folder, because deleting one finding deliberately leaves its
  picture behind. The candidate query is deliberately unfiltered by `expires_at`
  and `reclaimed_at`: an expired strip's report directory may still hold live
  screenshots.

  **Two independent guards keep it off a live pipeline, and neither is
  redundant.** `generationInProgress` skips the whole pass while any job is
  `queued` or `running`, which is the same question the strip sweep asks and now
  the same function (`generation-in-progress.ts`) — a second hand-written copy
  would drift silently in the dangerous direction. On top of that every entry
  needs an mtime older than `ORPHAN_GRACE_MS`, one hour, because the busy answer
  is read once at the top of a pass that then does IO. That hour is separately
  load-bearing in two more places: the pipeline writes frames into
  `report_<uuid>` before the transaction that inserts the rows pointing at them,
  and `ensure-fresh-pdf.ts` renames its temp file onto the target and stamps
  `pdf_path` in a LATER statement, so between the two a real PDF exists that no
  row names.

  **Staged photos are decided by age alone, on purpose.** Nothing ever records
  one: multer writes it before the route runs and every exit from that route
  unlinks it, so a process death in between is the only way one survives. Do not
  give that population a database predicate; there is nothing to ask.

  **Free disk space is reported in the LOG, not over the API, and that was a
  decision.** `/api/healthz` is unauthenticated and has no business publishing
  capacity numbers, and an authenticated route would be a contract change plus
  codegen for a number no screen has anywhere to put. The level is the useful
  part: warn under 1GB, error under 500MB, which is the size of one walkthrough.
  The reading is taken before anything is removed and is logged even on a pass
  skipped for generation, which is exactly when the disk is busiest.

  **It is DISARMED by default and rehearses instead.** Without
  `ORPHAN_SWEEP_DELETE` set to exactly `true` it walks all three roots, applies
  the real keep set, logs the paths it would take, and removes nothing. Exactly
  that string, not a truthy test, because `=false` and `=0` both satisfy a
  truthy test and that is how a variable meant to disarm something becomes the
  thing that armed it. The rehearsal gets its own log line and that line never
  says "removed": a line claiming reclamation over bytes still on disk is the
  lie `frame-strip-boot.ts` records paying for. Arming it is a dashboard change
  on the API service, deliberately absent from `render.yaml`, which has never
  synced and would otherwise describe a service it has never configured.

  **THE KEEP SET WAS ONCE COLLAPSED TWICE, and this is the entry that exists so
  it is not done again.** `dirExpr` strips the filename in SQL; the function it
  feeds takes a DIRECTORY and walks up to the direct child of the root. An
  earlier version of that function was written for a full file path and refused
  anything fewer than two segments below the root, so it answered null for every
  finding and the keep set protected only directories that happened to hold an
  alternate frame, which is one level deeper. Sixty-eight tests were green over
  it: the contract tests passed full file paths, the boot tests stub the keep set
  entirely, and gate section 14 asserted the SQL produced a directory and then
  never passed that directory through the contract. Both halves validated their
  own half. The gate now pins the DEPTH each statement returns, and the walk is
  arbitrary-depth in BOTH directions rather than fixed: one level for a finding,
  two for an alternate frame, and three for a thumbnail that sits in its own
  subdirectory. A contract refusing more than two would be the mirror image of
  the defect above and would pass every other check.

  **Containment is `containedIn`, imported, never reimplemented, and it cannot
  refuse anything for this caller.** Be precise about that, because claiming
  otherwise is how the previous card hid an unguarded writer: every candidate is
  `path.join` of the root and a name that came from a `readdir` of that root, so
  it is always a direct child and both sides realpath to the same place. The
  three guards that DO refuse an escape are the name's provenance, the `lstat`
  (not `stat`) type check, which reports a symlink as neither file nor
  directory, and `fs.rm` not following links. The last is a property of the
  primitive rather than of any check here.

  **Test the production wiring, not the fixture's copy of it.** The filesystem
  and database deps live in `orphan-artifact-sweep-boot.ts` and are exported for
  exactly this reason. Measured by review: swapping the real `lstat` for `stat`,
  and the real `fs.rm` for `fs.rmdir`, both left the whole suite green, because
  the tests named for those guarantees got their entries from the fixture's own
  reimplementation. Same for the predicate in `generation-in-progress.ts`:
  rewriting its comparison so one running report reads as idle survived
  everything, since every sweep test injects the answer.

  **A file is re-stated immediately before it is removed, a directory is not.**
  The PDF target path is deterministic and reused, so a stranded file can age
  past the grace and then be replaced by a real render while the pass is still
  walking; removing it on the old reading deletes a live document. A directory
  cannot come back to life that way, because the pipeline mints a fresh
  `report_<uuid>` per run and never reuses one.

  **A stored path outside the swept root is an ERROR in the log, not a silent
  absence.** Contributing nothing to the keep set is the same thing as licensing
  the sweep to delete whatever it finds, and the likely cause is `DATA_DIR`
  respelled to an alias of the same volume: the rows keep the old prefix while
  enumeration through the new alias finds the same live files. The keep set is
  lexical and containment is realpath, so the two cannot be reconciled in code;
  saying so out loud is the fix.

- **The pool bounds every statement, and that bound is what stops a report
  hanging for ever.** `lib/db/src/index.ts` sets `statement_timeout` to 30
  seconds and nothing else, and `pg` puts it in the STARTUP packet, so Postgres
  enforces it for the whole life of every connection rather than a client timer
  expiring while the server works on. It travels in the startup packet, so a
  connection pooler placed in front of Postgres would have to accept it as a
  startup parameter or refuse every connection at handshake.

  **Why it is load-bearing rather than hygiene.** The report runner's
  concurrency is one, and a process waiting on a query is perfectly able to
  write its own heartbeat, so a wedged statement leaves a `running` row that
  looks alive to the watchdog while every report queued behind it waits
  indefinitely. Gemini was already bounded, so before this every remaining
  stall in a run lived in a statement. Four comments across three files
  described that hazard and worked around it rather than fixing it, in
  `job-runner.ts`, `job-watchdog-boot.ts` and `dropbox-sync-runner.ts`. All four
  are corrected now, and a review pass rather than a grep is what found them,
  which is worth knowing before the next change to this pool.

  **The number is derived, and a test pins the derivation rather than a
  comment.** `HEARTBEAT_STALE_AFTER_MS` is 90 seconds, so 30 leaves at most two
  of the six allowed misses spendable by one statement; the heaviest statement
  MEASURED is the orphan sweep's candidate keep set, one DISTINCT scan of the
  largest table, at 3.31ms against real production data, so the bound sits
  thousands of times above legitimate work (the list endpoints are unpaginated
  and are what will actually grow, at 0.25ms today; this bound is not a
  substitute for paginating them); and `FFMPEG_TIMEOUT_MS` answers the same question about a
  subprocess with the same number. `src/lib/database-bounds.test.ts` asserts all
  three, and it lives in the api-server because `@workspace/db` is a dependency
  of that package and cannot import the heartbeat's constants to check itself.

  **A statement the database aborts must not be terminal ON THE ATTEMPT IT
  FIRES, and the cap is still the cap.** Written unqualified first, and a
  reviewer read it as a promise that such a failure never reaches `failed`,
  which would mean retrying a persistent database fault for ever. What it means
  is that the bound must not SKIP the retry: `failed` deletes the walkthrough
  and there is no retry control anywhere in the UI, so treating a bound as an
  ordinary failure trades a hang for a 500MB re-upload from a jobsite. At
  `MAX_REPORT_JOB_ATTEMPTS` it does go terminal, exactly as the Gemini deadline
  does, and it keeps its file there because it is a failure with a name. `retryable-run-failure.ts` recognises SQLSTATE `57014` and the Gemini
  deadline through ONE predicate, because the answer is identical for both:
  requeue, keep the video, spend one attempt. It reads the code
  through `cause`, because **drizzle wraps the driver error** and the top-level
  `code` is undefined; a classifier reading the top level silently deletes the
  video. It walks a bounded depth, since a `cause` chain can be cyclic.

  **Two neighbouring bounds were considered and REJECTED, and that is the most
  useful part of this entry.** A failure this runner cannot RECOGNISE is
  terminal, and terminal deletes the walkthrough, so a bound whose failure
  carries no code is worse than the hang it replaces.

  `idle_in_transaction_session_timeout` would bound the gap between two
  statements of one transaction. Three routes in `reports.ts` do filesystem and
  sharp work in that gap while holding `FOR UPDATE`: turning a screenshot,
  restoring the original, adopting a chosen frame. Measured, that work is
  15.7ms and 78.2ms, so a 30 second bound has nothing to catch. Against that,
  when it fires Postgres TERMINATES the session, and a checked-out pool client
  has no `error` listener attached, so `emit("error")` throws with no
  `uncaughtException` handler anywhere in the api-server: the process dies,
  taking every in-flight request with it.

  `keepAlive` would turn a peer that died mid-query into an error rather than a
  wait. `pg` raises a bare `Error("Connection terminated unexpectedly")` with no
  code there, so the failover becomes an unrecognised failure, which is
  terminal, which deletes the upload. Today it hangs and the upload survives.
  Its stated benefit was also wrong: `keepAliveInitialDelayMillis` maps to
  `TCP_KEEPIDLE` alone, and probes do not run while data is unacknowledged,
  which is exactly that state.

  **The failover hang is therefore still open, deliberately.** Closing it means
  making the terminal path keep the video rather than making the connection
  fail faster, which is a separate change to a behaviour this file does not own.

  **Why `57014` alone is safe, and the reason is specific.** A statement
  timeout aborts the STATEMENT and leaves the session ALIVE. That matters
  because the query builder's `transaction` runs an unguarded `ROLLBACK` in its
  catch: on a dead session that rollback fails and REPLACES the original error
  with a code-less one, destroying the classification and deleting the video.
  With the session alive the rollback succeeds and the SQLSTATE survives.

  **`connectionTimeoutMillis` is deliberately NOT set** for the same reason:
  pg-pool raises a bare `Error` with no code. Note what the rest does not buy:
  the wait for a connection is bounded only TRANSITIVELY, a transaction holds
  its connection across several statements, and `withDbRetry` chains three
  attempts, so a write that hits the bound every time outlives the 90 second
  heartbeat window on its own. That outcome is safe (the row stays `running`
  and the reclaim keeps the video), but the derivation is per statement and is
  not a promise about a chain.

  **PGlite cannot verify any of this.** Connected through the real `pg` driver
  with the bound set, PGlite's socket server accepts the startup parameter and
  then reports `current_setting` as `0`. A gate built on it would call the
  bound absent on correct code, which is a false instrument rather than a
  check. Verify against the running service instead, by reading `pg_settings`
  on the app's own backends.

  Note also that `pg` tests each value for TRUTHINESS before transmitting it, so
  a zero or a NaN is silently not sent and the server keeps its default of no
  limit at all. That is why these are constants rather than environment
  variables: a bound the deployment can unset would fail open and say nothing.
  `drizzle-kit migrate` uses its own connection from `drizzle.config.ts` and is
  not affected by any of this, which is what keeps a long migration legal.

- **A failure the runner cannot NAME is now retried rather than ended, and the
  cap is what bounds it.** The requeue used to require recognising the error,
  and that was the wrong shape rather than the wrong list: Gemini's data
  failures are `new Error("Empty response from Gemini")` and a dead connection
  is `new Error("Connection terminated unexpectedly")`, both plain errors with
  no code. So a blip went terminal on attempt ONE, spending no retry, and
  terminal deletes a 500MB walkthrough with no retry control in the product.

  **NEITHER TERMINAL WRITER OVERWRITES A RUN THAT ALREADY COMMITTED A REPORT**,
  and that clause is what stops the broadening producing duplicates. The
  pipeline stamps `report_id` inside the transaction that inserts the report and
  then keeps working, and a database error after that commit reaches the
  runner's catch with a complete report already on the row. `renderOnce`
  catches everything from the render itself and falls back to the stored file,
  so what is left uncaught is a failed SELECT in `readPdfState`: a narrow
  population, with a consequence that is not. Retrying there would build a
  second report for one walkthrough and charge the analysis twice. It is a
  clause on the update rather than a read, because a separate SELECT is its own
  race.

  Under the cap the requeue refuses the row and the existing miss path leaves it
  `running` for the reconcile to promote. **At the cap there is no requeue, and
  the failure write refuses it too** — but it does NOT leave the row `running`,
  and that difference is the load-bearing part. It writes `succeeded` itself, in
  the same statement pair, because the guard's refusal IS the knowledge that a
  report exists. This is the reconcile's own policy applied about 105 seconds
  earlier by the one process that cannot be wrong about it.

  **Leaving it `running` was built first and was worse, measured rather than
  argued.** `generationInProgress` counts `queued` and `running` and both disk
  reclaimers gate on it, so a stuck row disarms the orphan sweep and the strip
  sweep rather than delaying them; `sweepOrphanedVideos` keeps the same status
  pair, so the row protects its own 500MB walkthrough and
  `KEPT_VIDEO_CEILING_MS` does not bound that case, because that ceiling assumes
  the row has LEFT `queued` and `running`; `ACTIVE_JOB_STATUSES` refuses to
  delete the jobsite; and `DELETE /api/jobs/:jobId` takes only a `failed` row,
  so the PM gets a frozen card they cannot dismiss. The watchdog logs a failed
  pass and does not retry it, so a promotion that never lands makes every one of
  those permanent. One promotion statement answers both ways a failure write can
  miss, because promoting requires the row to be ours AND to carry a report, so
  a run that lost its row falls through to the throw and keeps its walkthrough.

  It is logged at **warn with no Sentry event**, matching the requeue branch
  rather than the finalize catch: the mechanism worked, and an alert firing on
  correct behaviour is how the real `job_finalize` case stops being read.

  **Both terminal WHEREs are pinned WHOLE, through the real dialect, and that is
  a correction rather than a preference.** Three mutations passed a `toMatch`
  pair asserting the null test's presence and direction: `or` in place of `and`,
  which stamps `failed` over every row in the table whose report id is null
  including other PMs' queued uploads; dropping the run guard outright, which
  reopens the deploy race; and collapsing the thrown message. The hole opened
  because both arms once shared ONE `ownedByThisRun(job)` expression, so the
  success write's full-text assertion transitively covered the failure write
  too. Splitting that expression to add one clause left the failure arm pinned
  by nothing. **A shared expression carries its assertions with it; a copy does
  not.**

  **No CHECK constraint enforces the invariant**, so it holds because two
  writers agree rather than because the database refuses. That is a follow-up
  and the sequencing is the reason: a constraint landing before the new image is
  serving would make an old-image write raise instead of succeed, which is the
  migration window under Deploys.

  **The legacy population is EMPTY, measured rather than assumed.** Rows written
  before this guard could carry `failed` beside a real report id, so the obvious
  reading is that a repair has to precede the constraint. Counted against
  production on 2026-08-27: zero such rows, out of seven job rows in total,
  because deleting a report cascades its job row and the QA reports are deleted
  every time. So that follow-up is the constraint alone. Re-count before
  writing the migration rather than trusting this line: it is a dated snapshot,
  and one such row appearing turns one card back into two.

  **The budget is four attempts and the wait between them DOUBLES, and both
  halves of that are load-bearing.** It was two attempts spaced by one flat
  minute, so the whole budget spanned about ninety seconds and a report that met
  a slow database spent all of it inside one incident.

  Be precise about which incident, because the obvious one is not the one that
  bites and it decides what a test has to drive. A database that is GONE cannot
  spend this budget at all: `attempts` is incremented by the CLAIM, which is a
  write, so the claim throws and the row stays `queued`; and the runner's own
  requeue is a write too, so a failed one leaves the row `running` for the
  reclaim to collect once the database is back. One clean outage costs one
  attempt and always did survive. What burns the budget is a database that is UP
  AND SLOW, where statements reach the pool's 30 second bound and the requeue
  write succeeds, and recurrence, where two unrelated blips are two attempts.

  The FIRST wait is still exactly `RETRY_BACKOFF_MS`, which is what the
  abandoned-transfer argument sized, so the analysis-deadline path is untouched.
  One longer flat wait was rejected for charging that common path for a window
  only repeated failure needs, and a second delay chosen by what failed was
  rejected on the same ground as the requeue condition itself: the populations
  are not mechanically distinguishable, so the branch is a guess.

  **Raising the cap is not free, and the growth is what pays for it.** The
  reclaim's requeue argues that a video large enough to exhaust the instance
  gets one process death per attempt, so the cap is also a count of crashes. The
  boots are now spaced one, two and four minutes apart rather than a flat
  minute, so each buys more healthy throughput than the old bound relied on. Three
  costs land elsewhere and are real, and the first two belong on the same clock.
  The WAITS total about seven minutes rather than one, which is NOT the time to
  failure: each start can also burn `ANALYSIS_TIMEOUT_MS`, so a report failing on
  the analysis-deadline path every time takes roughly forty seven minutes to say
  so where it took about twenty one, and up to forty of those minutes occupy the
  single worker rather than releasing it. It can spend four analyses rather than
  two, and each abandoned attempt is still billed. Third, an expired upload keeps
  transferring, so four starts can hold four abandoned transfers instead of two;
  [docs/adr/0001-deployment-architecture.md](./docs/adr/0001-deployment-architecture.md)
  carries the measured bound and why the growth makes each individual overlap
  less likely even as the possible count rises.

  **Both requeue sites ask `retryDelayMs` with the ROW's attempt count, and each
  is pinned separately.** With only a first-attempt case covered, hard-coding a
  `1` at either site measures green, because the base is exactly what a first
  attempt is supposed to get. A fixture built out of `MAX_REPORT_JOB_ATTEMPTS`
  has the same problem in the other direction: it moves with the cap and stops
  measuring the wait it was written for.

  **At the cap the file goes, unless the failure has a name.** A deadline or a
  statement bound keeps its upload, because both are ways the last attempt dies
  unfairly. Anything unnamed is discarded, and the case that decides it is a run
  that failed because the DISK was full: holding its 500MB is exactly wrong
  then. A version that kept the file at the cap regardless was built first and
  was worse on that case.

  That is a claim about this DECISION, not about the file's fate, and there is a
  third outcome the dichotomy does not cover: a run that already committed a
  report is not recorded as failed at the cap at all. Its failure write is
  refused, the promotion above records `succeeded`, and the discard decision is
  reached with the outcome the run actually had.

  **The reclaimer runs hourly now, not only at boot** (`video-sweep-boot.ts`),
  and the claim it replaces was false. A comment promised reclamation "within
  `VIDEO_SWEEP_GRACE_MS`"; the grace only stops a pass deleting a file younger
  than an hour, so with the pass running at boot alone what actually bounded a
  kept video was the next deploy. Read such a bound as interval PLUS grace, and
  check that something schedules the interval.

  **Its keep set is `queued` + `running`, and both directions are pinned now.**
  Adding `failed` makes every kept file permanent; dropping `queued` deletes a
  live upload out from under a waiting job. Measured before the guard existed:
  each mutation passed all 1876 api-server tests, because the sweep's fixtures
  feed the recording fake and never look at the WHERE. The rendered SQL is
  asserted instead.

  **`startVideoSweep` is armed BEFORE the boot chain, and that placement is
  load-bearing.** Inside the reconcile's `.then()` a rejection took the `.catch`
  and the timer was never started, silently restoring boot-only reclamation.
  It is registered in `boot-wiring.test.ts`'s `REQUIRED` list, which is where a
  new background mechanism belongs.

  **That scan strips comments first, and it did not always.** A commented-out
  call read identically to a live one, so `// startVideoSweep();` passed all
  1876 tests and typecheck over a build where the mechanism never started, and
  a commit in this branch's own history shipped exactly that. Deleting the call
  outright WAS caught, which is what made the hole hard to notice.

  **Three client-side bounds have now been built and removed here**, each
  because its failure was worse than the wait: `idle_in_transaction_session_timeout`
  kills the process, `keepAlive` does not fire on a socket with data
  outstanding, and `query_timeout` returns a client with an abandoned in-flight
  query to the shared pool, because the query builder releases a transaction's
  client without an error and pg-pool destroys only on one. The failover hang
  is still open, and closing it means changing how a transaction releases.

- **`db.execute()` returns every date and timestamp as a STRING, not a `Date`,
  and a cast will not save you.** drizzle's node-postgres driver replaces
  `types.getTypeParser` on the config it hands to `pg`, and for `date`,
  `timestamp`, `timestamptz` and `interval` its replacement returns the raw
  text; drizzle's own column mappers convert afterwards, and raw SQL has no
  column mappers. So `row["updated_at"] as Date` compiles, ships, and throws
  `getTime is not a function` on first use. It did: the Dropbox sweeper crashed
  on every tick for a day and delivered nothing, while the type checker, the
  full suite and the PGlite gate were all green, because the failure is in a
  layer none of them touch.

  Two consequences worth carrying:
  - **Send numbers across, not instants.** The sweeper's statements select
    `EXTRACT(EPOCH FROM (col AT TIME ZONE 'UTC')) * 1000` and convert through
    `dropbox-sync-row.ts`, which throws rather than yielding an Invalid Date.
    An Invalid Date is the dangerous outcome here: it answers `getTime()` with
    NaN, every comparison against NaN is false, and the sweeper would then find
    nothing eligible for ever with no error at all. The `AT TIME ZONE 'UTC'`
    inside is still load-bearing, because `EXTRACT` on a naive `timestamp`
    reads it in the session timezone.
  - **Anything a raw statement maps belongs in a module the suite can import.**
    Nothing under `pnpm run test` imports `dropbox-sync-store.ts`, so while the
    mapping lived inside it, restoring the cast left all 900 api-server tests
    green. `src/lib/drizzle-raw-sql-types.test.ts` pins the driver behaviour
    itself against a stub client, so a drizzle bump that changes it goes red.

- **Gemini wants `video/mov`, not `video/quicktime`**, for `.mov` uploads
  (`gemini.ts` `resolveVideoMimeType`).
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
