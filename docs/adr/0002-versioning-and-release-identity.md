# ADR 0002 — Versioning and release identity

- **Status:** Accepted (TACL, 2026-08-18). Decision owner: Bruno (technical lead).
- **Scope:** how a release is named, how a running build is identified, and where
  the record of what changed comes from.

## Context

This repository had no version of any kind: no tags, no changelog, and no way to
ask the running application what code it was. The question "what is deployed right
now" could only be answered by reading deploy history in a browser, which is the
wrong place to look during an incident and is unavailable to whoever inherits the
repository afterwards.

Two constraints shape the answer.

**Nothing consumes this application as a dependency.** It is a product, not a
library. There is no downstream caller for whom a compatibility promise means
anything.

**More than one agent works in this repository at a time.** That makes the cost of
a shared, hand-maintained file higher than usual. The dangerous failure is not a
merge conflict, which is loud; it is a conflict RESOLUTION that silently drops
somebody's entry, which is not.

## Decision

**Three identities, kept apart.**

| Question                     | Answer                                   | Written by                                |
| ---------------------------- | ---------------------------------------- | ----------------------------------------- |
| What is this release called? | a dated annotated tag, `vYYYY.MM.DD[.N]` | the deploy workflow, once the API is live |
| What is running right now?   | the commit SHA, at `GET /api/version`    | the host, already                         |
| What changed?                | `CHANGELOG.md`                           | a generator, run in a pull request        |

### No SemVer for the release

A major/minor/patch decision communicates compatibility to a consumer. There is no
consumer. Choosing between a minor and a patch here would be a judgement call with
nobody to serve, which is how version numbers become decoration. Dates carry the
one fact that is always true and always useful: when it went out.

This is not a rejection of SemVer generally. `openapi.yaml` keeps a hand-maintained
`info.version`, because that number describes the API _document_, which does have
consumers: the generated clients, and the notes in that file recording breaking
contract revisions. It is a different question with a different answer.

### The tag is created after the API is live, not on merge

> **Implementation status: BUILT.** The `tag` job in `.github/workflows/deploy.yml`
> creates it, from `scripts/release-tag.mjs`.

A tag means "this commit reached production". Merging is not deploying: a
documentation-only merge is filtered out of the deploy, and a deploy can be
superseded before it runs.

**The tag is written on evidence rather than on a step's exit code.** The job
asks `GET /api/version` which commit production is serving, and names it only if
that is the commit being deployed. A job output would have been the obvious
mechanism and was rejected for two reasons: a dependent job can be handed a
PREVIOUS attempt's outputs on a re-run, so a carried flag can be a lie about the
attempt actually running; and "a deploy step exited zero" is a weaker claim than
"this commit answered a request".

**An earlier draft of this record claimed the tag anchors the SCHEMA. It does
not, and the correction matters more than the original claim.** The reasoning was
that the migration runs first, so once the API deploy starts, the schema has
moved and needs a name. That does not survive contact with `render-deploy.sh`,
which exits non-zero on `update_failed`: precisely the state where the migration
SUCCEEDED and the image then failed to start. So the schema can change while no
tag is written, and no gating choice available here closes that. A tag means the
commit served production. The migration window is documented separately and a tag
does not narrow it.

The tag does not wait for the static site. If that deploy fails after the API is
live, production is still changed and still needs an anchor.

Consequences worth stating plainly, because each is a thing a reader will
otherwise assume:

- **A shipped commit may carry no tag.** Actions concurrency keeps at most one
  pending run, so a third rapid merge cancels the pending one; its code still ships
  inside a later run. "Tagged" implies "reached production"; the converse is false.
- **A tag names a commit, not a deploy event.** Re-deploying the same commit does
  not mint a second tag. Deploy events are recorded by Actions run ids and by
  Render.
- **This workflow is not the only route to production.** A Render-side redeploy or
  a blueprint sync changes production without producing a tag.
- **The date is UTC**, computed once per run. It is therefore not the client's
  calendar day; a late-evening deploy in Houston is tagged with the next date.

### The build stamp reports the API, and says only what it knows

`GET /api/version` returns a commit and a process start time, without a session.
It is public for the same reason the health check is: needing a credential to ask
"what is deployed" defeats the purpose at the moment it matters. The disclosure is
bounded to those two fields for the same reason.

Three deliberate absences:

- **No version number**, per the decision above.
- **No release tag.** The tag is created after the process starts, so the process
  cannot know it. A field that is only sometimes correct is worse than no field.
- **Nothing about the environment.** The commit is validated as hex rather than
  echoed, so an unauthenticated endpoint cannot mirror host configuration.

`started_at` is when the PROCESS started. A deploy restarts it, but so does a
restart, and the name has to say which it measures.

**That timestamp is a restart oracle, and it is accepted knowingly rather than by
omission.** Unhandled rejections run in `strict` mode, so an escaped one kills the
process and the host restarts it. Before this endpoint existed, an anonymous
caller could only notice a restart by polling the health check THROUGH the outage.
Now a single request reveals the exact instant, after the fact: somebody probing
for a crash-inducing payload can send it, come back later, and read whether it
landed. It also publishes deploy cadence and any crash loop.

It is kept because the cost is reconnaissance quality rather than confidentiality,
the attacker still has to find a crash payload first, and knowing whether the
process is fresh or has been up for days is worth real money during an incident.
If that trade ever stops being worth it, the fix is to put this endpoint behind
the session gate, not to blur the number.

The commit is resolved in one module that both the endpoint and the error tracker
import, so the two cannot report different builds. When the host supplies nothing,
both say `unknown` rather than a plausible-looking `dev`.

### The change record is generated, never authored

`CHANGELOG.md` is produced by git-cliff from commit history and regenerated in a
pull request like any other tracked file. Nothing in CI writes it.

That last point is a correctness requirement, not a preference. If CI generated and
committed it after a deploy, the tag would have to point either at the deployed
tree, which does not contain its own changelog, or at a commit that was never
deployed. Neither is honest.

Two properties follow:

- **A conflict cannot silently lose an entry.** Two agents regenerating on two
  branches do conflict, but the file is a pure function of history, so the
  resolution is "regenerate", which is authoritative and needs no judgement. That
  is the real concurrency claim, and it is narrower than "derived files never
  conflict".
- **The template renders subjects only.** `commit.message` is not reliably a
  subject: an unparsed commit keeps its whole raw message. Measured here, rendering
  it bare emitted agent session ids, checkpoint event ids and signed third-party
  storage URLs from the prototype's commit bodies into a file that ships with the
  repository. Bodies carry bookkeeping; subjects carry the change.

Nothing is filtered out. Unrecognised commits land visibly under "Other",
including the six prototype commits that predate this work, because a record that
quietly drops commits is worth less than no record.

## Alternatives rejected

**SemVer for releases.** Rejected above: no consumer, so no meaning.

**Changesets, or any per-change release-note file.** This is the usual answer for
many concurrent contributors, and its per-PR files genuinely do not collide. It is
rejected here because our commit subjects already carry the reviewed intent
(conventional commits are enforced by a hook, PR titles are linted), so a second
authored surface would be a second place to say the same thing and the two would
drift. It would also cover only the JavaScript half of the sibling projects.

**Tagging on merge rather than on deploy.** Simpler, and wrong: it would name
commits that never reached production, including documentation-only merges that are
deliberately excluded from deploying.

**A `deployed_at` field on the build stamp.** The process cannot distinguish a
deploy from a restart, so the field would be wrong after any restart.

## Consequences

- Rolling back has an anchor. Previously the only way to identify the previously
  live commit was deploy history in a dashboard.
- **History rewriting gets harder, deliberately.** Once deployed commits carry
  tags, a force-push no longer removes them: the tag keeps the object reachable.
  This repository already treats history as its one irreversible surface; after
  this, removing something means removing tags too.
- The first changelog is a single unreleased block covering the whole history,
  because there are no tags yet. It gains release headings once tagging lands and a
  deploy follows.
- The commit that records a release is necessarily created after that release, so
  it is never contained in the release it documents. That is inherent to a
  committed changelog and is not worth engineering around.

## Related

- [0001 — Deployment architecture](./0001-deployment-architecture.md) for why the
  API deploys before the static site, and why the blueprint is applied by hand.
