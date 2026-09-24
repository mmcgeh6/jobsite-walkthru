# Gotchas

The long entries from `CLAUDE.md`, moved here rather than shortened. Every word is
the same; what changed is where it lives.

`CLAUDE.md` is read in full at the start of every working session, so what earns a
place in it is what a reader needs BEFORE touching the code. Eleven of these ran
long enough to be essays rather than rules, and together they were 65% of that
file. The rule now stays there, one line, and links here for the reasoning.

Each heading below is the rule as it was already written. The anchors are explicit
so a link from `CLAUDE.md` cannot rot on a heading reword.

<a id="drizzle-picks-migrations-by-timestamp"></a>

## Drizzle picks migrations by timestamp, never by hash.

**Drizzle picks migrations by timestamp, never by hash.** It applies a file only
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

<a id="every-test-file-is-typechecked"></a>

## Every test file is typechecked now, in both packages, and one guard keeps it that way.

**Every test file is typechecked now, in both packages, and one guard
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

<a id="the-mobile-gate-is-manual"></a>

## `artifacts/site-readiness/scripts/mobile-gate.mjs` is the real-browser check, and it is manual on purpose.

**`artifacts/site-readiness/scripts/mobile-gate.mjs` is the real-browser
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

<a id="button-feedback-is-a-utility"></a>

## The hover/press feedback on `Button` is a `@utility` in `src/index.css`, and four things about it are load-bearing.

**The hover/press feedback on `Button` is a `@utility` in `src/index.css`, and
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

<a id="the-44px-touch-floor"></a>

## The 44px touch floor lives on the shared primitives, and five things about it are load-bearing.

**The 44px touch floor lives on the shared primitives, and five things about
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

<a id="tailwind-values-naming-a-custom-property"></a>

## An arbitrary Tailwind value that names a custom property must wrap it, and getting this wrong is completely silent.

**An arbitrary Tailwind value that names a custom property must wrap it, and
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

<a id="the-dropbox-sweeper-sql-gate"></a>

## `artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs` is the only thing that executes the Dropbox sweeper's SQL, and it is manual for the same reason the mobile gate is.

**`artifacts/api-server/scripts/dropbox-sync-sql-gate.mjs` is the only thing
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

**It is also the only thing that executes a CHECK constraint.** A constraint is
declared on the drizzle table and installed by a migration, and neither of those
is the database keeping the rule: the suite runs against a fake that refuses
nothing, and `report-job-constraint.test.ts` renders the predicate and reads the
migration off disk without a database, which proves they agree and not that
anything enforces them. Section 15 is what actually asks Postgres, and it is
written the way section 12 is: by constraint NAME, because this table has two
foreign keys and four NOT NULL columns that can raise from a careless fixture,
and on the driver's own `constraint` FIELD rather than the message text, because
the field is what the runner routes on and nothing else in the repository ever
executes that; and with every legal combination as a control, because the
mistake available here is a constraint that refuses too MUCH. It uses both
shapes deliberately: INSERT to enumerate which states may exist, UPDATE for the
two transitions the product actually performs, since nothing in this product
ever inserts a failed row. Measured: a predicate written as a
biconditional rather than an implication does not fail its own section, it kills
section 14's fixture first, because `running` with no report is the ordinary
state of every job in the product.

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

<a id="three-things-reclaim-disk"></a>

## Three things reclaim disk, they run on different triggers, and the newest one deletes client media.

**Three things reclaim disk, they run on different triggers, and the newest
one deletes client media.** `sweepOrphanedVideos` runs at boot after the
reconcile AND hourly after that (`video-sweep-boot.ts`);
`sweepStripDirectories` runs hourly; `sweepOrphanArtifacts`
(`orphan-artifact-sweep.ts`) runs at boot AND every six hours, and it is the
one that removes screenshot directories, stored PDFs and staged photos. A
screenshot cannot be regenerated once its walkthrough video is gone, so
everything below is load-bearing rather than defensive.

**A FOURTH DELETE RIDES ON THE FIRST, and it is the one that takes a
walkthrough a project manager filmed.** `enforceFailedVideoRetention`
(`failed-video-retention.ts`) is not a sweep of its own: it runs hourly inside
the video sweep and again inline after any job records `failed`, and what it
returns IS the keep set `sweepOrphanedVideos` protects. Omission from that set
is a delete order rather than neutrality, so everything this pass declines to
name is unlinked seconds later. It answers two populations out of two separate
byte budgets. A retryable failure is kept newest-first inside
`FAILED_VIDEO_BUDGET_BYTES`, with a floor of one file so the Retry control
always has something to run. A walkthrough the provider REFUSED is held
instead, for `REFUSED_WALKTHROUGH_HOLD_MS`, inside
`REFUSED_WALKTHROUGH_HOLD_BYTES` and with no floor, and is purged when either
bound runs out; the purge logs one line naming the file, because that line is
the only record of which piece of irreplaceable footage went. The hold exists
because a refusal can be wrong, and the runner writes what was sent (size,
filename, supplied and resolved mime) before the pass that can delete it.

Two things about the hold's budget are load-bearing. It is decided LAST, from
what the retryable population actually kept rather than from the nominal
budget, because reserving the nominal figure leaves the hold inert at any free
space under 3GiB, which is the steady state here. And it is bounded by bytes
as well as by days: seven days of 500MB refusals with no byte bound is half
this volume held beyond every reclaim path, which is the disk-fill the byte
budget exists to prevent.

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

<a id="the-statement-timeout-and-the-pool"></a>

## The pool bounds every statement, and that bound is what stops a report hanging for ever.

**The pool bounds every statement, and that bound is what stops a report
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

**Two neighbouring bounds were considered here, one is still rejected and one
is now SET, and that is the most useful part of this entry.** Both were
rejected originally on one argument: a failure this runner could not RECOGNISE
was terminal, and terminal deletes the walkthrough, so a bound whose failure
carries no code was worse than the hang it replaced. That argument has since
weakened for one of them and not the other.

`idle_in_transaction_session_timeout` would bound the gap between two
statements of one transaction. Three routes in `reports.ts` do filesystem and
sharp work in that gap while holding `FOR UPDATE`: turning a screenshot,
restoring the original, adopting a chosen frame. Measured, that work is
15.7ms and 78.2ms, so a 30 second bound has nothing to catch. Against that,
when it fires Postgres TERMINATES the session, and that used to kill the
process: a checked-out pool client had no `error` listener attached, so
`emit("error")` threw with no `uncaughtException` handler anywhere in the
api-server, taking every in-flight request with it. That half is fixed now
(see below), so what remains against this bound is simply that it has nothing
to catch, which is reason enough to leave it off.

`keepAlive` WAS the second rejected bound and it is SET now, so what follows
is the correction rather than the rejection. Two of the three reasons for
leaving it off expired: an unrecognised failure is no longer terminal on the
attempt it fires, and the managed failover that motivated the caution cannot
happen on an instance with no high availability and no replicas. The third,
that the hole was answered by `db-health.ts` and the host's restart, was
simply false, and that file says so itself: it reaps a wedged INSTANCE and
cannot see one poisoned connection in a pool that still hands out working
ones.

**What was right in the rejection, and is now the scope rather than the
objection.** Probes do not run while data is unacknowledged, so keepalive says
nothing about bytes we sent that never arrived. It does not need to: those are
already bounded by TCP retransmission, and a black-holed connect by SYN
retries. The uncovered case was the one where our query WAS acknowledged and
the answer never comes, which is the state with nothing outstanding to
retransmit and therefore no timer of any kind. That is the hang this closes.

**Detection is about forty seconds, and the arithmetic is not the kernel's.**
libuv pins `TCP_KEEPINTVL` to one second and `TCP_KEEPCNT` to ten whenever
keepalive is enabled, so only `TCP_KEEPIDLE` comes from
`DB_KEEPALIVE_INITIAL_DELAY_MS`. A derivation resting on the usual 75s x 9
defaults would be out by more than an order of magnitude, and this repository
wrote that number down wrongly once before catching it. Forty seconds lands
inside `HEARTBEAT_STALE_AFTER_MS`, so the run fails and requeues itself before
the watchdog would call its row ownerless, and `database-bounds.test.ts` pins
that relationship.

**It only works because a checked-out client can now survive its socket
dying.** `pg` emits `error` on the client when a socket dies and pg-pool
strips its idle listener while a client is checked out, so `pool.connect()`,
which is what the query builder uses for every transaction, left the emit with
no listener. An `error` emit with no listener throws, out of a socket handler,
where nothing catches it. Enabling detection without that would have traded a
hang for the instance going down. `lib/db/src/index.ts` arms a listener on
`acquire` and disarms it on `release`, exactly the window pg-pool leaves open,
and `db-keepalive.test.ts` kills a real connection under a real driver both
ways production kills one: a reset, which is the shape keepalive produces, and
a clean FIN, which is what a database restart sends to every connection at
once and which was already able to take the process down before this card.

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

**That truthiness sentence is exact for the pool above and NOT for a value
that arrives on a URL**, which is worth knowing before it is copied. The pool
passes JavaScript numbers, so a zero really is falsy and really is dropped. A
URL's search params are STRINGS, and measured through `pg`'s own
`getStartupConf()`: `"0"` is truthy and IS transmitted, disabling the bound;
`abc` becomes the string `"NaN"`, is transmitted, and the server refuses the
handshake loudly; the one silently falsy shape is an EMPTY value.

**The migrate connection now carries one of these bounds, and this entry used
to say it carried none.** `drizzle-kit migrate` still opens its own connection
from `drizzle.config.ts`, so `statement_timeout` and the keepalive above still
do not reach it, which is what keeps a long migration legal. What reaches it is
`lock_timeout`, put there by `lib/db/src/migrate.ts`, which is what the
`migrate` script runs. Read that file's own docblocks before changing anything
about it: the URL is the only channel into drizzle-kit's pool, `SHOW` answers
`5s` where `pg_settings` answers `5000`, and the local stack has to switch the
refusal off because PGlite reports `0`.

<a id="an-unnamed-runner-failure-is-retried"></a>

## A failure the runner cannot NAME is now retried rather than ended, and the cap is what bounds it.

**A failure the runner cannot NAME is now retried rather than ended, and the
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
[docs/adr/0001-deployment-architecture.md](./adr/0001-deployment-architecture.md)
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

<a id="db-execute-returns-strings"></a>

## `db.execute()` returns every date and timestamp as a STRING, not a `Date`, and a cast will not save you.

**`db.execute()` returns every date and timestamp as a STRING, not a `Date`,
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

<a id="the-health-check-asks-two-questions"></a>

## `/api/healthz` decides whether a RESTART would help, not whether the database is up.

**`/api/healthz` decides whether a RESTART would help, not whether the database
is up, and the difference is the whole design.** The host polls this route and
restarts an instance after 60 seconds of consecutive failures, so answering
"the database is down" would turn any database outage into a service that
restarts every minute for the length of it, on a single instance that also runs
the job runner, the Dropbox poller and the disk sweeps in process. The restarts
would fix nothing and would interrupt whatever report was running.

**Two signals answer it and neither is sufficient alone.** How it failed: a
refusal comes back immediately and would refuse a fresh process too, so it is
`degraded` and answers 200. Silence means this process cannot make progress on
sockets a fresh one would not inherit, so it is `wedged`. But failure speed is
only a PROXY for "process-local" and it is wrong in both directions, which is
why the second signal exists. A network path that DROPS packets rather than
refusing them hangs the connect and reads as a wedge while a restart cannot
possibly help; and `53300`, too many connections, arrives fast while a restart
is exactly the fix when this process is the one holding them. So `53300` is
classified as a wedge, and a wedge is only worth a 503 once this process has
been up longer than `RESTART_GRACE_MS`. A process younger than that has just
been restarted and it did not work.

**The probe goes through the SHARED pool, and sees an exhausted one rather than
a poisoned one.** `pool.query` queues behind a pool with every client checked
out, which is the case worth restarting for. It does not see partial poisoning:
pg-pool opens a new client whenever it is below `max` with nothing idle, so nine
dead connections and one free slot answers `ok`. That is the right threshold and
not a limitation worked around, because while the pool can still hand out a
working client every request is still being served.

**The check must not become the outage it detects.** `pg` cannot cancel a query,
so a probe the bound gave up on keeps its slot in the pool's pending queue.
Probing again on the next request would start a fresh one every bound-plus-cache
and ten of those occupy every client in a pool of ten. While an abandoned query
is outstanding the answer is already known and no new one is issued, so a wedge
costs exactly one. The route is also public, so the answer is cached for a
second and concurrent callers share one probe.

**The bound is bracketed at both ends by something real**, which is the reason
to trust it: above the longest blocking burst the render caps allow, and below
the host's own five second per-request timeout. That leaves about 2.1 seconds
over the worst burst those caps allow, and it is deliberately not the thing
carrying the guarantee. What prevents a false restart
is that the host needs 60 seconds of CONSECUTIVE failures, so one probe landing
inside a render burst costs nothing.

## No age threshold can be right for the Dropbox queue, so the watchdog measures whether it MOVES.

The obvious way to notice that the client has stopped receiving documents is to
alarm when the oldest undelivered report passes some age. That cannot be made to
work here, and the reason is worth keeping, because the derivation looks sound
right up until it is measured against the real constants.

Three independent paths let a report age without anything being wrong:

- **The transient ladder has no end.** `transientBackoffMs` doubles from a
  minute to a thirty minute ceiling and stays there, and NOTHING caps the number
  of transient failures. `SYNC_FAILURES_BEFORE_NOT_RECOVERING` is 6 and the
  schema says it "caps NOTHING, it decides only what the panel SAYS", so it is a
  label on a project manager's screen and not a stop. A report retrying exactly
  per policy passes an hour at around minute 66 and keeps going.
- **There is a second ladder.** `recordPermanentFailure` spaces its own retries
  by `5 * (permanent_failures + 1)` minutes, so 5 + 10 + 15 + 20 minutes elapse
  before a row even reaches the cap. A report failing normally, and destined to
  be dead-lettered normally, is 55 to 62 minutes old when it gets there.
- **Drain rate is one report per tick.** `endsTheTick` returns true on `synced`,
  so a backlog past about 120 reports puts its own tail beyond an hour with
  nothing wrong anywhere. That is what the queue looks like the moment a long
  Dropbox outage clears.

An invariant of the form `THRESHOLD > SYNC_CEILING_MS + BACKOFF_CEILING_MS` was
written and is worse than a bare literal, because it reads like a derivation
while being blind to two of the three paths: raising
`MAX_PERMANENT_SYNC_FAILURES` from 5 to 6 grows the second ladder by 25 minutes
and that assertion stays green.

**So the watchdog asks whether the head of the queue CHANGES.** It reads the
sweeper's own population through `sweeperMayServe`, the fragment `listCandidates`
interpolates too, so a report waiting correctly behind a backoff or a lease is
never counted as stalled and no ladder enters the arithmetic. A draining queue
serves oldest-first and therefore changes its head. Queue depth cannot trip it
either, because a deep queue that is draining still moves.

**The head's identity is `(report id, synced_at)`, not the id**, and neither
half is optional. The id alone calls a queue that IS delivering stalled: a
report delivered between two readings and edited again keeps its id, which is
the ordinary shape of one project manager working one report. The ANCHOR cannot
stand in for `synced_at`, and that is the trap: `recordNothingToSend` clears
`behind_since` and the next tick re-stamps it, so a report looping through
mark, nothing-to-send, mark presents a fresh anchor on every reading while the
client receives nothing. `synced_at` is written by `recordSuccess` and by
nothing else.

**THERE ARE TWO ALARMS, because one of them is structurally blind to the
likeliest incident.** A revoked token or a Dropbox outage classifies as
TRANSIENT, the transient path raises no Sentry event anywhere in the runner, and
the backoff parks every report for up to thirty minutes at a time with no cap on
attempts. `sweeperMayServe` then excludes the whole queue and the serviceable
head reads null, which the first rule correctly calls an empty queue: a healthy
report, in the middle of a total delivery outage. So a second head is measured
over the UNFILTERED population, where only a real delivery moves anything, on a
window that clears `BACKOFF_CEILING_MS` rather than the ceiling. An earlier
version of this entry claimed the first rule caught "starvation on any cause",
and that was false.

**The detection window counts GAPS, not readings.** N readings are separated by
N-1 gaps, so three readings five minutes apart span ten minutes, not fifteen.
The first version of the invariant multiplied by N and asserted a margin that
did not exist, which is worse than no assertion because it reads as a
derivation. The bound also has to clear the ceiling PLUS one tick, because the
ceiling makes a report eligible and the sweeper takes it on the next tick.

Two things about it are load-bearing beyond that:

**The ordering needs `r.id ASC` and it is not defensive.** `markReportsBehind`
stamps one `now()` for its whole statement, so every report it marks in a tick
carries a byte-identical `behind_since` and ties are the common case rather than
the edge. Without the tiebreak Postgres may return either row on either
execution, the head appears to flap between two healthy reports, and the alarm
fires on every check for ever. `NULLS LAST` matters for a different reason: a
null anchor is NORMAL for up to one tick after any delivery, because
`recordSuccess` and `recordNothingToSend` both clear it and leave the row, so
sorting nulls first would put an ordinary report at the head. It also matches
the only index on the table, which is a default btree and cannot serve
`NULLS FIRST` from an ordered scan.

**The second alarm is not tidiness.** `syncOne` dead-letters an oversized PDF
with a `logger.error` and no `captureJobError`, so pino carries it and Sentry
never does: a report the client will never receive could leave the queue with
nothing raised anywhere. The terminal count is the only thing that reports it,
and it needs no threshold because nothing in the sweeper moves a row back out of
the permanent cap.

**The payload is ids, epoch milliseconds and counts, and that is a rule.**
`observability.ts` states the contract these events live under: jobsite media
and Dropbox credentials must not ride an error event. The three columns a later
"make the alarm more useful" edit would reach for are all disqualified.
`projects.name` is a client's jobsite, `dropbox_path` names a folder in their own
storage, and `last_error` holds Dropbox response bodies, which is why
`sanitiseStoredError` exists before it is written. A report id is enough to look
any of them up on a machine that is allowed to.

## A renderer improvement reaches Dropbox through a fence, and the fence is a database row.

`reportIsBehind` in `dropbox-sync-sql.ts` has a fourth clause: a delivered
report whose stored PDF was drawn by a renderer other than the ACTIVE one is
behind, so the sweeper rebuilds and re-delivers it without anyone opening the
report. The active renderer is the single row of `dropbox_active_renderer`,
upserted at boot by `dropbox-sync-boot.ts` with the booting build's own
`PDF_LAYOUT_VERSION`, last successful boot wins.

**Why the clause needs the fence at all.** The obvious form, comparing the
stored digest against the running build's constant with no row to agree on,
was written, reviewed and pulled once already: during a deploy two builds
overlap for minutes, each considers the other's rendering stale, and they
alternate a full render and a full overwrite of the general contractor's file
every thirty seconds. A digest of source cannot be ordered, so no process can
tell an improvement from a revert. The clause therefore requires the reader's
own BOUND constant to equal the active row, so at most one of two overlapping
builds ever sees renderer-only work, and the loser learns it on a live read
the moment the winner boots. What remains accepted is bounded: a candidate
listed before the fence flipped costs at most one extra overwrite, the same
acceptance the synced-versus-stored clause already carries for download-path
renders.

**Three sub-conditions, each load-bearing, each with a mutation-killed check.**
The fence equality is what stops the two-build fight. The
`pdf_layout_version IS NOT NULL` scope keeps legacy files out: null is
"cannot tell", not "improvable", and without the scope a null-layout report
whose rebuild declines re-uploads every thirty seconds for ever, because the
decline stamp is only reachable when the drawn version is known. The
`declined_layout_version` settle is what makes a declined rebuild cost one
render per renderer version instead of one per tick: `syncOne` stamps it when
the render came back with a file drawn by anything other than the running
build, and `recordSuccess` clears it when a delivery carried the build's own
rendering (a standing stamp would suppress a rollback's re-delivery for ever)
and sets it when the delivery carried older bytes.

**The predicate has FOUR embedding sites, and all four carry the fence.** The
marking statement's two arms, `listCandidates`, and the watchdog's
`readQueueHealth`. The last one is easy to miss and expensive to skip: the
watchdog monitors exactly the population the sweeper can serve, and a fence
present in three sites out of four makes the starvation alarm blind on
precisely the renderer axis. The SQL gate's drift list pins all of it, and
section 17 executes the fence with two different build constants against one
fixture.

**What last-boot-wins costs, deliberately.** A new instance that writes the
row and then fails its health check, or an old instance restarting during the
overlap, parks the proactive clause until the next successful deploy: nobody
matches the row, nothing renderer-only is marked, and reactive delivery
(content, rename) is untouched because those clauses never read the fence. A
transient render fault is stamped identically to a deliberate decline, because
the runner cannot tell them apart; the report then waits for the next renderer
version or for a download to render it, which moves `pdf_layout_version` and
delivers through the second clause. Both are bounded and visible (the settle
logs `rendererDeclined: true`), and the alternative in each case was a loop
into the client's own storage. On a ROLLBACK the rolled-back build becomes
active at boot and re-delivers its own rendering: coherence with the running
app wins, ordering being impossible.

**Two operational notes, measured against the bounds rather than feared.** A
renderer deploy wakes every delivered report at once, and the walk pays up to
three renders per thirty-second tick until that population drains: at today's
scale that is one or two ticks, but it grows linearly with the report count,
and each new renderer version also re-offers every previously DECLINED report
exactly once. And a fence flip can remove a report from the behind population
with its `behind_since` anchor still set (build A marks it, build B boots and
B's constant matches the stored file), so that report's NEXT real behind-life
starts with an ancient anchor and the ceiling delivers it on the first tick,
skipping the quiet period once. That exit-without-a-write class predates the
fence (a rename and a rename-back does the same), is bounded to one early
upload, and self-heals on delivery; it is recorded here rather than fixed
because the fix is an anchor-reconcile statement with its own race surface.

## A save cancels another editor's reload, and a cancelled refetch resolves.

`useCommitOwnWrite` cancels the report's query key before it seeds, so an
in-flight fetch cannot land on top of the value it just wrote. `cancelQueries`
is scoped to the KEY, not to the caller, and all four section editors plus the
add-finding form share that key. So a successful save anywhere on the page kills
a reload another editor has in flight, and a cancelled refetch RESOLVES rather
than rejects: the waiting editor saw its `dataUpdateCount` unmoved, concluded
nothing arrived, and reported "Could not load the latest version" while the
report on the page was in fact fresher than it had been at the tap. On a jobsite
that is an ordinary sequence, a project manager correcting several sections with
one refused and the next one saved while the reload is still going out.

**It is not what the card describing it said**, which was two reloads failing
each other. That does not reproduce: `cancelRefetch: false` makes a second tap
JOIN the one request rather than start another, measured with a held-open GET,
so two taps always get the same answer.

`refetchReport` now treats "nothing arrived" as several outcomes rather than
one. `errorUpdateCount` names a real server failure and reports it at once.
Offline reports the signal and keeps the cancel, because React Query parks a
paused fetch rather than dropping it and it would otherwise resume minutes later
and write the other person's report under a message saying the reload did not
land. Anything else online is a cancellation, and the answer is to WAIT for the
write on a deadline and send nothing.

**Four things about that wait are load-bearing.**

A live request is waited out for as long as it takes, not for a fixed number of
deadlines. The commit helper's other branch invalidates instead of seeding, which
the contract documents for a 204 from straightening a photo and from choosing a
frame, and an invalidation is a fresh GET rather than a cache write. "A report
does not arrive in a tenth of a second" is equally true of two tenths, so a
counted re-arm is the same false failure with a longer fuse.

Which cause to name is read at the GIVE-UP, not at the tap, because up to a
deadline separates them and a phone that drops in between would otherwise be
told to try again in a moment.

The cache subscription hears EVERY query's events, not just this key's, and the
arrival check is the only thing scoping it. The product fires cross-key events
inside exactly that window, because deleting a finding invalidates the report
list right after its own write.

The arrival check requires the data to be PRESENT as well as the count to have
moved. A query dropped from the cache reports no state at all, so the count
reads zero and any non-zero baseline compares unequal: an eviction would
otherwise look exactly like an arrival and resolve with nothing.

**Two fixes do not work, and both were tried.** Comparing the report before and
after cannot see the seeding write, because the give-up check runs first. And
asking again spends a GET on a metered connection to fetch what was already
arriving: `refetchQueries` never reads the cache, it always fetches an active
query, and the cancelled refetch's continuation runs before the commit helper's
own continuation after `await cancelQueries`, measured against query-core
5.100.9.

**Every test of this drives TWO editors on one page** through `bothEditors` in
`report-editors.test.tsx`, because one editor cannot interfere with itself. Each
asserts the VERDICT the panel writes rather than the absence of the failure
message, and that is not a style preference: `waitFor` runs its callback before
it starts polling, so an absence that is already true resolves in the first
tick, before a deadline can paint anything. A mutation battery deleted the whole
waiting mechanism and every one of those tests stayed green.

## The walkthrough shares its report's folder

There is no separate video folder. `DROPBOX_ROOT_FOLDER` is the destination for
PDF delivery, the destination for walkthrough archiving, and the containment
anchor the retention purge compares recorded paths against.

That single value is deliberate. Both would be typed by hand into the Render
dashboard, because the blueprint has never synced, and two hand-typed values
that have to agree eventually will not: one mistyped character would file
footage into a different tree with every layer reporting success, which is
exactly the failure `ensureFolder` plus a 200 from `finish` cannot show you.
Deriving one from the other removes the divergence instead of guarding it.

The price is that changing it does three things, and only one of them is loud.
PDF delivery relocates to the new tree on the next tick, by design. Archiving
follows. And every walkthrough already archived under the old name is now
outside the configured folder: if EVERY expired row is, the pass deletes nothing
and logs that the folder has moved; if only SOME are, those are skipped and
named and the rest are still purged. Either way the files under the old name
need moving with it or removing by hand, because nothing will find them again.
`render.yaml` carries this on the key itself.

### The guard that was deleted, and what actually replaced it

`describeFolderCollision` refused to arm the archiver when the video folder
equalled `DROPBOX_ROOT_FOLDER`, sat inside it, or contained it. Its stated
reason was that a general contractor reads the reports folder. Marcus retired
that premise on 2026-09-01: the video and the report were always meant to land
together, and nobody sends the folder link to the GC.

**The evidence for that is not the absence of share links, and reaching for that
one is a measurement of the wrong object.** `dropbox-folder-link.ts` and the
delivery panel ship a live feature that asks Dropbox for a link to that very
folder, on demand, for every report that was ever delivered. Links there are not
absent; the product mints them.

What holds is the other half: every link this product creates passes
`settings: { audience: "team", access: "viewer" }`, and the account has no
external members, so a minted link cannot reach a general contractor. Both
halves of that are a Dropbox configuration the client administers, not a code
guard, and nothing here would notice an admin adding an external member.

### `isWalkthroughFilename` is the boundary that replaced it

Deleting the collision guard cost the purge its second, independent reason to
believe a row was safe to act on. "Inside the configured folder" used to mean a
report PDF was unreachable; it no longer excludes anything within that tree, so
the id fence would have been carrying the whole load. `walkthrough_archives` has
no foreign keys, so "the pass only reads that table" is provenance, not a
boundary.

So the check moved to the axis a folder change cannot move.
`walkthroughRelativePath` always ends `-walkthrough`, plus an extension only
when `videoExtensionOf` recognised one, so BOTH the extensionless and the
`.mov`/`.mp4` forms are real output. `dropboxRelativePdfPath` always ends
`.pdf`, and `pdf` is not a key of `VIDEO_EXTENSION_MIME_TYPES`.

Three things about it are load-bearing:

- **It is asked BESIDE containment, never instead of it.** Neither implies the
  other: `/Elsewhere/site-4/site-report-7-walkthrough.mp4` has a perfect
  filename and points nowhere near the configured folder.
- **Its failures are counted separately from `strays`.** A stray means the
  configuration moved and sends a reader to a dashboard value; a malformed row
  means the row is wrong and sends them to the database. One message covering
  both would send half the readers to the wrong place. `folderMismatch` is still
  decided on containment alone, before the filename filter runs, so a population
  that is entirely inside the right folder and entirely corrupt cannot report
  that the folder moved.
- **It lives in JavaScript rather than in `expiredArchiveQuery`**, against this
  module's own rule that a refusal knowable from a row belongs in the SQL. A
  Postgres spelling of the extension set would be a second hand-written rule
  that has to agree with the first, and this repository has already had such a
  pair disagree: `btrim` strips spaces, `trim` strips tabs and unicode spaces,
  and a tab-only revision passed one and was refused by the other. What makes
  the JavaScript placement affordable is the gap the module already relies on
  for strays, `MAX_ROWS_READ_PER_PASS` of 5000 against `MAX_DELETES_PER_PASS` of
  500, so rows refused after selection do not starve the valid rows behind them.

It is a corruption tripwire, not proof of provenance. It says the path was never
shaped by the archiver; only `dropbox_id` plus `parent_rev` says the object at
that id is still the file the row meant.

### Two things co-location does NOT survive

**A report moved to another jobsite leaves its walkthrough behind.**
`PATCH /reports/:reportId/project` deletes the `report_dropbox_syncs` row so the
PDF is re-delivered into the new folder, and updates `reports.project_id` and
`report_jobs.project_id`. It never touches `walkthrough_archives`. Co-location
is therefore a property of where a report was BUILT, not of where it currently
belongs. Re-filing would need a Dropbox move, which is a network call that
cannot happen inside that route's transaction.

**Archiving can be on while PDF delivery is off.** `startDropboxSync` refuses on
a missing or invalid `DROPBOX_SYNC_EPOCH`, and `index.ts` discards that result
before starting the archiver, so a walkthrough can land in a jobsite folder that
is receiving no PDFs. Accepted rather than prevented: the PDF arrives in that
same folder once the epoch is fixed, so co-location is reached late rather than
lost, and making the archiver depend on the sweeper boot would let one mistyped
epoch silently disable archiving too.

**A project renamed in the five minutes after a report is built splits the two
apart.** The walkthrough path is computed at job finalise. The PDF path is
computed and frozen at FIRST DELIVERY, which is at least `SYNC_QUIET_PERIOD_MS`
later, from `projects.name` as it reads then. `PATCH /projects/:projectId`
updates the name and touches nothing else. So a project manager fixing a typo in
the jobsite name while reading the report they just generated puts the video
under the old slug and the PDF under the new one. Every guard passes: both are
inside the configured folder, both have well-formed filenames, and
`walkthrough_archives.dropbox_path` is frozen. Nothing logs it.

This is the same class as the move route above, and more likely, because the
window is exactly when a PM is looking at the report. It is not closed here. The
real fix is one frozen folder segment that both writers read, rather than one
computed twice at two different times, and that needs the archive to reach a row
the delivery sweeper has not created yet. Worth knowing when verifying by hand:
a check that generates one report and looks at the folder immediately cannot see
this, so do not rename a project between generating a test report and its
delivery.

## The guide quotes the app's own button names, and one test keeps that true.

`artifacts/site-readiness/src/pages/how-to.tsx` is the project manager's guide,
and every on-screen name it quotes is wrapped in a small local component. Its
test reads the page's own source, extracts those names, and fails unless each
one is painted somewhere else under `src/`. A guide that says "tap Upload" when
the button says "Generate Report" is worse than no guide, because the reader
concludes the app is broken rather than the guide, and no other test in the
package can see both the guide and the screen it describes.

Four things about that test are load-bearing, and each one is there because the
weaker version passed while the guarantee was already gone.

**It compares against RENDERED strings, not source text.** The first version
joined whole files and used a substring match, so identifiers and comments
satisfied labels: `Edit` occurs over a hundred times under `src/`, so renaming
the visible word on the button left the test green on `onEdit` and `isEditing`
alone. Each file is parsed now, and only JSX text and string literals are kept.

**It compares by EQUALITY.** Substring matching passed on the accessible name
built from a template, which contains the visible word but is not the word a
project manager reads on the control.

**A templated label needs BOTH its halves in ONE file.** A label the app
composes at runtime has no literal to match, so the template's source form and
its prop value are matched instead. Spread across two files they pass while the
control they describe no longer exists.

**The floor counts UNIQUE labels.** Counting occurrences let two thirds of the
quotes be deleted while the floor still held, because several labels are named
in more than one section.

A red run here is not a broken test. It means a control was renamed and the
guide now lies about it: fix the guide, or restore the name.

## The PR hygiene gate reads the event, so a re-run cannot see an edited body

`check:pr-hygiene` runs the docs rules over the surfaces a file scan cannot
reach: every commit message on the branch, the pull request title and body, and
the branch name. It is in `verify`, so it blocks the merge, and it takes the
same per-line escape a file does.

**Correcting a flagged body and pressing re-run fails again on the old text.**
`ci.yml` passes `PR_BODY: ${{ github.event.pull_request.body }}`, and re-running
a job replays the payload its run was created with. Editing the body changes
what the API returns and changes nothing about that payload. Push a commit
instead: `synchronize` raises a fresh event carrying the current body.

**The squash body is built from the COMMIT MESSAGES here, not the PR body.**
This repository sets `squash_merge_commit_message = COMMIT_MESSAGES`, which is
not GitHub's default, so the usual advice that a squash merge copies the pull
request body is wrong for this repo. The body still matters, because the pull
request page keeps it and that setting is one click from changing, but the
commit messages are the surface that actually lands in `main`. A merge can pass
an explicit body to override what is assembled.

To run it locally you have to supply the three surfaces CI takes from the event,
or the gate reports clean having read only the commit messages:

```
PR_TITLE="$(gh pr view <n> --json title -q .title)" \
PR_BODY="$(gh pr view <n> --json body -q .body)" \
PR_BRANCH="$(git branch --show-current)" \
  pnpm --filter @workspace/scripts run check:pr-hygiene
```

## The retention purge addresses files by id, never by path

**The retention purge is the only code in the product that DELETES from the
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

<a id="size-is-judged-separately-from-type"></a>

## Size is judged separately from type, and the comparison is `>`

`isOversizedWalkthrough` lives in `lib/video-upload` beside the type rule but is
NOT part of `isAcceptableVideoUpload`, because that predicate is also what the
API's `fileFilter` and `compression-lab.tsx` ask, and the lab exists to measure
exactly the oversized walkthroughs the upload screen refuses. Folding size in
looks like tidying and would disable the instrument.

It compares `>`, and the reason is on the far end: multer (since 2.3) hands busboy
`fileSize + 1`, and busboy emits `limit` when a part's running total reaches
that, so the server accepts a file of exactly the ceiling and refuses one byte
over. multer 2.2 passed the limit through unchanged, and the comparison was
`>=` until the bump. Disagree in one direction and the browser refuses a file
the server takes; in the other a file uploads in full over jobsite cellular and
is refused on arrival, which is the whole failure the client-side check
removes. busboy is transitive, so the boundary is proved rather than
documented: the size cases in `reports-video-upload-gate.test.ts` drive a real
multer at an eight-byte limit, for the walkthrough and the photo alike, and are
the only thing that goes red if a bump moves it.

If only the API is rolled back to multer 2.2, a file of exactly the ceiling
passes the browser and is refused by the server with the ordinary oversized
message. That is the one byte of disagreement a partial rollback costs.

<a id="multer-is-pinned-to-2-4-x"></a>

## multer is pinned to 2.4.x, and lifting the tilde is a decision

`multer` is declared `~2.4.0`, and a test in
`reports-video-upload-gate.test.ts` fails if either the declared range or the
installed version moves. Everything this repository assumes about the upload
parser was read at 2.4: the `fileSize + 1` boundary above, the abort cleanup
that `client-abort.test.ts` measures through the descriptor table and through
an upload interrupted while its file is still being named, the `fields` cap
and its "Too many fields" refusal, and the `fieldArrayIndexLimit` both uploads
set to 0. Since 2.3 multer decodes `%0A`,
`%0D` and `%22` in the file name, so an unlabelled upload whose name carries a
newline is refused at both ends, and the resend check compares the decoded
name; 2.4 decodes field names the same way. 2.4 also refuses, when the upload
is built, any limit that is not a non-negative integer or `Infinity`, so a fractional
limit throws at startup instead of silently switching the limit off. A caret
would take the next minor's changes on install with nothing going red. Read
its diff, run the upload tests, then raise the pin.

`fieldArrayIndexLimit` is opt-in: without it multer still accepts any array
index in a field name. No form here sends a bracketed name, so both uploads
refuse an index above zero (`a[0]` passes; the comparison is `>`). The refusal,
and the other new codes (`INVALID_FIELD_NAME`, `STREAM_DESTROYED`), are
`MulterError`s, so `error-handler.ts` answers 400 with multer's own sentence and
none of them reaches Sentry. Since 2.4 a size or unexpected-file refusal also
carries the uploader's file name as `err.filename`, so it is in the logged
error (our own log already records it, see `job-runner.ts`), and the
unexpected-file sentence reads "Unexpected file field".

`pnpm audit` cannot see the libheif that decodes HEIC photos: it is compiled
into `libheif-js`, which `heic-convert` pulls in. Its version is answered by
`pnpm --filter @workspace/api-server why libheif-js`, not by the audit.

The ceiling is now also a client-side REFUSAL rather than only a hint, and that
adds one deploy-order consequence. `deploy.yml` ships the API first and the
static site second, so if the ceiling is ever RAISED there is a window where the
new API accepts a larger file and a still-cached bundle refuses it. It fails
closed and heals itself when the bundle updates, so it is a note rather than a
defect, but before this the client had no ceiling of its own and could not
disagree in that direction.

## The walkthrough upload is the one request that does not use fetch

`fetch` cannot report how much of a request body has been sent. Streaming a
request body needs `duplex: "half"` over HTTP/2 and is Chromium-only, so there
is no cross-browser way to count bytes leaving a phone. `XMLHttpRequest.upload`
is the only universal one, so `src/lib/upload-walkthrough.ts` exists and
everything else in the product stays on `customFetch`.

**Five things about it are load-bearing.**

**The body-sent latch comes from the `load` event on `xhr.upload`, never from
the last progress sample.** A browser is not obliged to deliver a final sample
at `loaded === total`, so inferring completion from progress can report a fully
sent body as a partial one. That direction is the dangerous one: a partial body
cannot have created a job, so retrying is safe, while a full body may have, and
retrying then puts a second report in the general contractor's Dropbox. Nothing
in the app can undo it, because `dismissReportJob` accepts only a FAILED job. It
fails closed: unknown is treated as possibly received.

**`percentOf` floors, and the classification never reads it.** Rounding shows
100% at 99.6% of the body, and 100 is the number a person reads as "it all
went". The display is also throttled to whole percent, so it is doubly wrong as
an input to a decision; the discriminator reads raw byte counts from a ref.

**The abort check is by NAME, never `instanceof Error`.** A cancellation rejects
with a `DOMException`, and `DOMException` is not an instance of `Error` in jsdom
while it IS one in a browser (measured on jsdom 30). An `instanceof` guard
therefore passes in one and fails in the other, and what it does when it fails
is paint the failure panel for an upload somebody stopped on purpose.

**The mutation sets `networkMode: "always"`, and no component test can see it.**
jsdom reports `navigator.onLine` true for ever. Under React Query's default
`"online"`, a mutation is PAUSED while the browser believes itself offline: the
screen shows an upload running, no XHR exists, Stop aborts a controller nothing
is listening to, and reconnecting fires the upload later on its own. The options
are exported so a test can read them, the same way `login.tsx` does.

**The uploader is pinned to the generated client by
`upload-walkthrough-contract.test.ts`.** It compares the multipart field names
as a MULTISET, because the server rejects a repeated field with a 400 and a set
comparison cannot see one appended twice. It also fails if anything under `src/`
imports or calls the generated `useGenerateReport`, which still exists, still
compiles, and has no progress, no stop and no failure panel.

## A cancelled upload is classified by a typed error, not by a message

multer raises three different plain `Error`s for a request that ends early:
`Request error`, `Request aborted` and `Request closed`, and which one you get
depends on how the connection died. A socket destroy gives the second; a body
cut short at a proxy can give either of the others. So `tagClientAbort` in
`error-handler.ts` converts a failure on a request that is destroyed AND whose
body never finished arriving into a `ClientAbortError`, and both the Sentry
decision and the log level key on the class.

**Both surfaces, not one.** `isClientFaultError` gates only Sentry; the
`req.log.error({ err }, "Unhandled error")` line runs for every error either
way, so the log level is a separate branch. Without both, pressing Stop is an
ERROR-level line and a Sentry 500 apiece, which is the alert-flood this file
already fought once for oversized videos.

**The tag is narrow on purpose.** It requires the body to be incomplete as well
as the socket gone. A destroyed-but-complete request is an ordinary
response-side failure and stays loud; without that condition this would be a way
for any client to make a class of server error invisible by hanging up.

## The browser gate cannot see upload progress, so /lab/upload exists

`mobile-gate.mjs` stubs the API by intercepting routes, and an intercepted route
produces **no** `xhr.upload` progress events. Measured: an 8MB POST through a
fulfilled route fired zero, against one on a real connection to a local server,
with that control proving the probe itself worked.

So a gate check that waited for a determinate progress bar on the real screen
would sit on an element that never rendered and report a clean pass. `/lab/upload`
renders every visual state from local state instead, unlinked and lazy like
`/lab/compression` and `/lab/crash`. The gate measures there what only a browser
can answer (contrast, computed text size, touch targets, 320px layout); which
state follows which belongs to the component tests, where bytes can be emitted.

## The vendored Progress did not forward its value

`components/ui/progress.tsx` destructured `value` out and used it only for the
indicator's transform, so the Radix root fell back to its indeterminate state:
the bar moved correctly and rendered `data-state="indeterminate"` with no
`aria-valuenow` at all. Visually right, silent to a screen reader. Upstream
shadcn has the same gap. It is fixed here, and since this directory is a
vendored fork whose comments a re-vendor deletes, the assertion in
`home-upload-progress.test.tsx` is what will say so if it regresses.

## Three paths free the resend fence, and all three are ordinary

`report_jobs` carries `UNIQUE (created_by, idempotency_key)`, and that
constraint is the whole guarantee behind "sending the same walkthrough twice
does not queue a second report". The pair it lives on is not permanent:

- `DELETE /api/jobs/:jobId` dismisses a **failed** row. It is a soft delete: the
  row stays and the key is set to NULL, and NULLs are distinct under a unique
  constraint, so the pair is freed without the row going anywhere. The row has
  to stay, because it is the only thing that names the walkthrough on disk and
  a refused one is held for seven days.
- `POST /api/jobs/:jobId/retry` inserts a replacement and **deletes** the row it
  replaces. The replacement deliberately inherits no key, because a retry is a
  new submission rather than a replay of the lost one.
- Deleting a **report** cascades through `report_jobs.report_id`.

So the fence covers a submission for as long as its job row still carries the
key, and every one of those three is a deliberate act meaning "run this again". That is the
accepted shape rather than an oversight, and it is why the confirm step on the
uncertain-receipt panel stays, and why its copy says the resend will not create
a second report **for the same jobsite** rather than making an absolute claim.

Two consequences worth knowing before changing anything here.

**A "copy every column" refactor of the retry insert breaks every retry.** That
insert enumerates its columns today. Copying the old row wholesale would hand
the replacement the key of the row it replaces, they would collide on the unique
constraint, and the retry would fail with nothing explaining why.
`jobs.test.ts` asserts the replacement carries no key, and
`idempotency-fence-gate.mjs` refuses to run if that stops being true.

**The route must stay at READ COMMITTED.** The conflict path does an INSERT and
then a SELECT for the row it conflicted with. At READ COMMITTED the SELECT takes
a fresh snapshot and sees the committed row the conflict waited on. Under
`repeatable read`, which `buildReportResponse` uses twenty lines away in the
same file, it provably cannot, and EVERY replay would fall through to the
"conflicted and then gone" branch. Do not tidy those two statements into a
shared transaction.

## The resend fence is invisible to every route test

`POST /reports/generate` conflicts on `(created_by, idempotency_key)`, and no
test under `pnpm test` can show that it works. The route tests in api-server run
against a recording fake whose select resolves to a per-test array: it renders
no SQL and enforces no constraint, so "the same key twice made one job row" is
asserting what the fixture was told to return.

Three instruments, three different questions, and each one is needed:

| Instrument                           | Question                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| `reports-idempotency.test.ts`        | what the route DOES with each answer the database can give it                         |
| `reports-idempotency-sql.test.ts`    | whether the rendered conflict target names both columns, and is not a bare do-nothing |
| `scripts/idempotency-fence-gate.mjs` | whether the constraint EXISTS on the migrated schema and behaves                      |

The dangerous mutant is the middle one. A bare `.onConflictDoNothing()` with no
target swallows conflicts on every constraint including the primary key, so an
ordinary insert that collides on anything returns zero rows and falls into the
replay branch. It renders as `on conflict do nothing`, which is why that test
asserts the absence of that exact spelling rather than only the presence of the
right one.

Related trap, already paid for once: the recording fakes list the builder
methods they understand. A route that calls a method the chain does not have
throws into the route's catch and answers **500**, and the file then reads as
proof that the upload was rejected. Adding a builder call to a route means
adding it to those lists.

### The sharp version: Retry frees the key while its replacement is still alive

Worth its own paragraph because adversarial review found it and the copy above
exists to answer it. `POST /jobs/:id/retry` inserts a replacement row and then
deletes the row that held the key, so:

1. Upload dies with the answer lost. Job J1 exists, the client still holds key K.
2. J1 fails. The project manager presses **Retry** in Uploads: J2 is created with
   no key, J1 is deleted, and **K is now free**.
3. The failure panel is still on screen. They press Send It Again, which sends K.
   Nothing holds K, so a third job is created.
4. J2 and J3 both analyse the same walkthrough. **Two reports.**

Preserving the key on the replacement row does NOT fix it: the retry inserts
before it deletes, inside one transaction, so the replacement would collide with
the row it replaces and every retry would fail.

What answers it is the second tap, and therefore what that tap SAYS. The
confirming note names this condition out loud rather than promising safety
flatly, because a flat promise is false on exactly the path a PM is most likely
to be on. Closing it properly needs a submission identity that outlives the job
row, which is a different piece of work.

Two related losses of the same shape, both accepted and both stated in the
product's copy rather than defended in code:

- **A second tab or a second device holds no key.** The stash is per-tab
  sessionStorage, deliberately, so reopening the app somewhere else mints a
  fresh key and the fence does not apply.
- **A tab still running an older bundle sends no key at all**, indefinitely, and
  nothing in the frontend checks the deployed version. The field is optional for
  the deploy window and nothing ends that window. The log line on the keyless
  path is the only instrument that would ever say so.

**One premise here is unverified on Android.** The client reuses a key only when
the file's name, size and lastModified all match. If any Android picker reports
no modification time, Chrome substitutes the current time, every re-pick of one
video mints a new key, and the fence is inert on exactly the Remove File and
choose again recovery it was built for. One run on a real handset settles it;
nothing in the code can.

## The upload counter is parameterized, and that is what keeps it counting

`reportUploadOutcome` in `artifacts/site-readiness/src/lib/observability.ts` is
the product's only instrument for the walkthrough upload. It exists because
`report_jobs` gets a row only after the video is stored, so an upload that fails
leaves no trace in any table, log or screen.

It sends its message through `Sentry.parameterize`, and that is load bearing
rather than stylistic. Sentry's browser defaults include the Dedupe integration
and `initSentry` passes no `integrations`, so Dedupe is on in production. It
drops an event whose `message`, `fingerprint` and stack frames match the
previously KEPT event, and it reads neither tags nor extra, which is exactly the
shape of a counter with a constant message and the varying data beside it. Its
`previousEvent` only advances on a keep, so a RUN of identical outcomes ships
one: three retries of a single failing upload would count as one failure, in the
direction that makes the product look healthier than it is.

`_isSameMessageEvent` returns false the moment both events lack `event.message`,
and a parameterized string populates `logentry` instead, so these events are
never candidates. A per-event fingerprint would also work and would scatter every
upload into an issue of its own. Dropping Dedupe would weaken the error stream to
fix a counter.

**Two tests hold this up and neither is sufficient alone.**
`lib/upload-telemetry-dedupe.test.ts` runs a REAL Sentry client with a recording
transport and proves a parameterized message survives the real integration; it
carries a positive control that an unparameterized twin IS dropped, because
otherwise it would pass just as well against a chain with no Dedupe in it. And
`observability.test.ts` asserts `initSentry` ships no `integrations` override,
which is what puts Dedupe in the production chain at all. Pinning an explicit
integration list would make the first test true and irrelevant at the same time.

A spy on `captureMessage` proves none of this: it sees every call and passes
against the version that shipped one event in three.

## What the upload numbers do and do not support

The instrument answers how long uploads take, how far they get, and which
failures happen. It does **not** answer an attempt failure rate, and a reader
deciding whether to build resumable uploads off a ratio would be reading
something that is not there.

Both sides are incomplete, in different ways. A failure that kills the tab, the
browser closing, the phone dying, sends nothing, so the failure count is a floor.
A deliberate Stop is excluded by design, because counting it would make the
number a measure of how often somebody changed their mind. So the ratio can move
without either real quantity moving.

Two things were done to stop it being worse than that. The emission sits OUTSIDE
the hook's attempt fence, deliberately, so a success that lands after the person
picked a different video is still counted: the fence exists to stop a stale
attempt painting the screen, and telemetry paints nothing. And `duplicate` rides
on the success event, so a resend that replayed an existing report is not
counted as a second walkthrough.

`elapsed_ms` and `body_sent_ms` are separate on purpose. One timer from start to
settle spans the transfer AND the server storing several hundred megabytes, so
a slow API reads as a slow jobsite link, which inverts the diagnosis the
instrument exists to support. `body_sent_ms` is stamped at the transport's
`finishing` transition; without the split there is no throughput figure at all.

`bytes_sent` is recorded from the `finishing` sample as well as the `sending`
ones, because a browser is not obliged to deliver a progress sample at
`loaded === total`; reading only the last `sending` sample reports a fully sent
body as a short one. It is NULL rather than 0 when the transport delivered no
sample at all, which a successful upload can do: a hard zero on a fully sent
body contradicts `body_fully_sent` on the same event and would be averaged in as
though it had been measured. This repo already has a documented environment that
emits zero progress events, which is why `/lab/upload` exists.

## Upload metrics belong to the attempt, never to the hook

`use-walkthrough-upload.ts` carries the byte counts, the clock and
`bodyFullySent` on the mutation's own variables (`UploadAttempt`), not in refs on
the hook. A ref is one slot written by whichever attempt ran most recently, and
React Query genuinely delivers a superseded attempt's callbacks: an attempt that
failed at 62% followed by one refused before any progress event would report the
first attempt's 6200 bytes for a request that sent nothing.

That also fixed the fence itself. It used to compare `inFlightAttemptRef`, a
slot, against `attemptRef`, a counter, so after a stop and a restart a stale
callback could pass the fence and paint `stopped` over a live upload. The attempt
id now travels with the mutation that owns it, and the id is allocated in
`start()` rather than re-read inside `mutationFn`, which React Query may run a
tick later.

`home-upload-telemetry.test.tsx` pins the cross-attempt case directly: a failure
at 62%, then a 401 with no progress, asserting the second event reports zero.

## An upload is judged by its type label, and by its file name

**An upload is judged by its type label, and by its FILE NAME when the phone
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

**Size is judged separately from that rule, and the comparison is `>`.** [Full entry](#size-is-judged-separately-from-type)

**The `accept` attribute half is UNVERIFIED on Android** and is written up in
that module: the wildcard is first so the attribute can never be narrower than
before, but whether the extension tokens make an unlabelled file selectable in
the picker needs one run on a real handset.

## The breadcrumb scrub truncates rather than parses, and that is deliberate

`stripAttributeValues` in `artifacts/site-readiness/src/lib/observability.ts`
removes attribute VALUES from the CSS selector Sentry uses as a DOM breadcrumb's
message. It exists because the file picker puts the walkthrough filename in a
`title` so the truncated label has a tooltip, and every event this app sends
carries its breadcrumb ring, so a click on the file card put the filename in
Sentry through a path with nothing to do with the upload.

**The first version was a regex and it was wrong in two ways, both measured
rather than argued.**

It leaked. The SDK writes `[name="value"]` with NO escaping, so a value holding
a quote makes the string genuinely ambiguous: there is no parse that separates
the closing delimiter from a character somebody typed. Real shapes that got
through: a person's name and email in one `title` came back with the email still
attached, and `p[title="take "2" [final].mov"]` came back as `p[title].mov"]`.

And it was quadratic, on the browser MAIN thread, inside `beforeBreadcrumb`,
which this module's header records the SDK as feeding untruncated. Measured:
3.85s at 192k characters and 30.8s at 262k. That is the same defect class, the
same code position, and within one percent of the same wall time as the v1
incident the module header already describes. The scan that replaced it is 2.4ms
at 262k and 4.4ms at 512k.

The cost is paid more than once per breadcrumb, which is what makes linear time
non negotiable here: the scrub runs at capture through `beforeBreadcrumb` AND
again over every retained breadcrumb when an event is sent, and nothing sets
`maxBreadcrumbs`, so the SDK's default ring of 100 applies. One hostile
breadcrumb would re-pay the cost on every event sent while it sat in that ring.

**So it truncates.** Everything up to the first quoted attribute value survives,
including the tag, the id, the classes and any valueless attribute; from the
first value onward the message is dropped. A click trail is worth less than a
guarantee.

Two things about it that look like details and are not:

- **An unquoted `=` inside brackets is left alone**, because the SDK always
  writes `="`, so an unquoted one is a Tailwind arbitrary value inside a class
  token. This app has twenty of them, including on the upload dropzone, and
  truncating there would chop the trail on ordinary elements for no safety.
- **The `#id` and `.class` tokens are not scrubbed at all.** Nothing leaks today
  because the dynamic ids are `useId()` output and the classes are Tailwind, but
  a single `id={`report-${report.id}`}` would reopen the channel silently, with
  the fix and all its tests still green.

`event.tags` now has a scrub step of its own. It had none, which was fine while
nothing set tags and stopped being fine when the upload telemetry did.

**What the scrub does NOT cover, and should be known before trusting it:**
`stripUrl` removes a query string and keeps the PATH, and this app's ids live in
paths (`/reports/:id`). Those travel in xhr and navigation breadcrumbs and in
`event.request.url`. Before the upload telemetry, Sentry fired only on an error;
an event per upload attempt makes that routine. Narrowing id-shaped path
segments is its own piece of work.

## The analysis provider is never told the uploader's filename

`gemini.ts` sends the basename of the video on our own disk as the file's
display name, not `originalFilename`. That looks like an omission and is a
boundary.

The reason a rejected file gives is now carried into the server log and into
the thrown message, which is what reaches monitoring. A jobsite name and a
date travel in the uploader's filename, and a provider that was given a name
can quote it back inside that text. The first version of the change redacted
the name out again by exact substring. Two independent reviews took the same
shape apart: a name echoed with different casing, different Unicode
normalization, re-escaped punctuation, a dropped extension, or quoted in part
defeats an exact match silently, and normalizing does not close the set,
because the provider decides what it echoes. A name of four characters or
fewer was passed through by design, which a jobsite code fits inside.

So the name is not sent, and there is nothing to redact. **Two producers keep
that true and both are pinned by tests:** multer's `dest:` storage names the
first upload with 16 random bytes, and the manual retry links the file under
`randomUUID()`. Give `VIDEOS_DIR` human-readable filenames and the name
reaches the provider twice over, once as the display name and once in the
SDK's own `X-Goog-Upload-File-Name` header, with the product working
perfectly.

The filename is still READ, and the claim is deliberately narrow. It decides
the MIME type declared for a walkthrough whose phone attached no label, it is
stored in `report_jobs`, and it travels with the archived walkthrough. What it
no longer does is reach the one party that can hand it back to us.

Two smaller things in the same function, each with a test that fails without
it. `describeFileRejection` bounds the WORK before it touches the provider's
text and the OUTPUT afterwards, which are different questions and different
numbers. And the two log calls on the rejection path are wrapped, because an
error escaping either would replace the rejection it was describing: the state
log runs immediately BEFORE the loop re-tests the state it just read.

## Node bounds the whole request at five minutes

**Node bounds the time to receive a WHOLE request, body included, and its
default is five minutes.** `server.requestTimeout` is 300 seconds, checked on
a 30 second interval (`connectionsCheckingInterval`), and a body that is
still actively arriving is not spared: Node answers 408 and drops the socket.
Measured locally on Node 22 with a probe; the first probe missed it because
it waited less than one check interval, which is the trap for anyone
re-measuring. Behind the host's proxy that would have ended a 500MiB
walkthrough on a link under about 14 Mbit/s, silently; every production
upload on record finished well inside five minutes, so it was never seen.
`artifacts/api-server/src/lib/server-timeouts.ts` now owns the listen:
`startServer` applies a bound derived from the upload cap and a 2 Mbit/s
floor (about 36 minutes for the cap, a minute of it margin) inside the call that creates the server, so
`index.ts` cannot listen without it, and `server-timeouts.test.ts` pins the
value on a real server plus, with comments stripped, that `index.ts` calls
nothing else. The 15 minute `res.setTimeout` in `app.ts` is the socket IDLE
bound and does not cover this. The bound is process-wide, which widens how
long a trickled small body can hold a connection; ADR 0003 records why that
is accepted. Whether the proxy carries its own ceiling is what the ADR's
production check measures.

## An interrupted walkthrough is counted at the server

**An interrupted walkthrough is counted at the server, not on the upload
screen.** The screen's event cannot see a tab death or a locked phone; the
API's error handler already classifies every body that ends early as a
client abort, with the person attached. `walkthrough-body.ts` marks a
multipart request on the walkthrough route immediately before multer and
counts its body bytes on the request (not the socket: the host's proxy
carries many requests over one upstream connection); the receipt fires
immediately after multer stored a file, before the handler validates
anything; the error handler's client-abort branch reports the rest, except
when the abort's cause is a refusal multer had already raised or a system
error the server hit first. A multipart request that is not a form, or has
no boundary, is answered 400 before multer, because busboy throws on both
and that used to reach the generic 500 with the body unread. The pair's
placement around `upload.single` is load-bearing and the docblock says why.
What the count can and cannot see, and the trigger it feeds, are in
[ADR 0003](adr/0003-an-interrupted-upload-restarts-until-measured.md).

<a id="the-origin-fence"></a>

## The origin fence and the places a hostname lives

**A state-changing request is refused unless its `Origin` is a host the app
is served from**, and the allowlist is a committed constant in
`artifacts/api-server/src/middlewares/require-known-origin.ts`. It is a
constant rather than an environment variable so that merging arms it, where a
variable would leave production open until somebody typed it into a dashboard.

Four things follow. A new hostname for the front end touches more places than
anyone remembers: the blueprint's `domains:`, this allowlist, the README
production paragraph, the `Domain` row in
[OPERATIONS.md](OPERATIONS.md), the pinned expectation in
`scripts/src/render-domain-docs.test.ts`, and `PASSWORD_RESET_LINK_BASE` in
the dashboard. Two gates check subsets of that:
`render-domain-docs.test.ts` ties the blueprint to the README and the runbook,
and `require-known-origin.test.ts` reads the allowlist back out of the
blueprint. What neither can see is a domain attached in the Render dashboard
WITHOUT a blueprint edit, which is how `app.tmeco.com` itself was attached and
how the blueprint has never once synced. That path trips no test and produces
exactly the live 403 on every write that these gates exist to prevent, so
after attaching a domain, add it here by hand.

`NODE_ENV=development` turns the fence off, and NODE_ENV UNSET leaves it
armed, which is exactly what running the api package directly does: a local
browser POST then answers a generic 403. The API logs one line at boot on
both branches saying which one it is in.

And a request carrying NEITHER `Origin` nor `Referer` is allowed,
deliberately. A browser sends `Origin` on every state-changing request,
same-site and cross-site alike, so no browser path arrives without one;
refusing would only ever refuse a non-browser client, and would refuse the
whole product if the hosting rewrite ever stopped forwarding the header. The
first such request is logged once per process, and nothing reports the steady
state after that, so a fence that never sees an `Origin` looks exactly like
one that is working. The fence is mounted before the body parsers, so a
refused request costs no 10MB buffer and no parse. It does NOT save the
ingress: Node reads and discards the body of an unconsumed request when the
response finishes, so the bytes still arrive.

Reads are exempt. No GET creates, mutates or destroys a row on the caller's
behalf; the writes a GET does reach (the PDF re-render's stamp, the derived
media files, the expired-session sweep) are idempotent materialisations of
something the caller is already entitled to. A GET that mutates on the
caller's behalf must not be added while GET is exempt.

<a id="the-session-cookie-is-host-prefixed"></a>

## The session cookie is `__Host-sid` in production and `sid` in development

**A sibling host under `tmeco.com` cannot plant a session cookie that
`app.tmeco.com` reads, because the name carries the `__Host-` prefix.** The
browser refuses to store a cookie of that name unless it is Secure, has no
`Domain` and has `Path=/`, so a `Set-Cookie` from `other.tmeco.com` naming the
parent domain is dropped, and one it sets host-only stays on its own host.
Without the prefix, `SameSite=Lax` is no boundary at all: `tmeco.com` is ONE
site, and a lone planted `sid` at the parent domain authenticated as the sole
cookie presented. That is why the earlier recovery (refuse two cookies, clear
the domain-scoped one at every path) is gone: the prefix prevents what it
tried to repair after the fact.

The prefix demands Secure, and plain http local development cannot send it, so
`SESSION_COOKIE` and the `secure` attribute both read ONE flag,
`NODE_ENV !== "development"`. Keep them together: a prefixed name with a
non-Secure cookie is stored by nobody, and the symptom is that sign-in answers
200 and the next request answers 401, with nothing red on the server.

`readCookie` still answers null for two cookies of the name, so a client that
is not a browser and sends two is refused before any lookup rather than
guessed at. Sign out ends every session the request presents, in ONE
statement, with values filtered by token shape before anything is hashed.

<a id="the-migrate-script-bounds-lock-timeout"></a>

## The migrate script bounds lock_timeout and statement_timeout through the URL

**The `migrate` script is not `drizzle-kit` any more, and the reason is the
only lever this repository has over that connection.** It runs
`lib/db/src/migrate.ts`, which puts `lock_timeout` and `statement_timeout` on
the URL, asks the server what it applied, and only then spawns drizzle-kit.
Migration DDL needs `ACCESS EXCLUSIVE`, and a QUEUED `ACCESS EXCLUSIVE` blocks
every later reader as well as every writer, so the first risk is the WAIT; the
second bound, below, is for the statement that gets its lock and then runs.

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
**`MIGRATE_TIMEOUT_PREFLIGHT=off` is what keeps the local stack
working**, since PGlite accepts both startup parameters and reports each back
as `0`; it is loud when used and must never be set on a deployed environment.
And **the bound is per lock ACQUISITION, not per deploy**: drizzle runs every
pending migration in one transaction, so a migration taking several locks can
wait that long several times over while holding what it already took.

**The connection carries a second bound, and it answers the question the first
one cannot.** `lock_timeout` bounds the WAIT; `statement_timeout` bounds the
whole statement, waiting included, so it is the one that ends a statement that
got its lock and then ran for ever. It is 30000, the budget a project manager's
own request already lives under. It is a copy of the runtime pool's
`STATEMENT_TIMEOUT_MS`, and a test requires the two to be equal, so changing
one fails the suite until the other follows. It is NOT the sum of the two: Postgres measures it from when the
command arrives, so a statement that waits the full five seconds has
twenty-five left rather than thirty. Neither bounds how long a lock is HELD,
which is decided by what the statement does and is what the migration SQL gate
reads the SQL for. A migration that genuinely needs longer raises it in its own
file with a `SET LOCAL` and hands it back, the way `0021` does for
`lock_timeout`, because the transaction is shared with every migration applied
after it in the same run.
