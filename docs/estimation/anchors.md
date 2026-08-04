# Estimation anchors

Calibration for the `/card-estimate` method on this repo. Fibonacci story points
(1, 2, 3, 5, 8, 13). Points size **effort**, never time; delivery time is
forecast in aggregate from flow, and no card carries a time estimate. The only
legitimate time value anywhere is a spike's timebox.

Every anchor below is a card that actually shipped, with the number it carried
at the end rather than the one it was created with. That distinction is the
whole point of the file: see "What this project has learned" first.

## What this project has learned about its own estimates

**A description-only estimate runs low here, by one to two Fibonacci steps,
whenever the card crosses layers.** This is measured, not a feeling. Four cards
have been re-estimated after reading the code:

| Card | Was | Became | What the code showed that the description did not |
| --- | --- | --- | --- |
| `86bb0vk3r` search/filter/sort | 3 | **5** | Assumed frontend-only. Filtering is server-side, so it spans openapi + codegen + route + page. |
| `86bb0vk6y` editable fields | 5 | **8** | Six layers, the product's first write path, and a migration. |
| `86bb0vk99` manual finding + photo | 3 | **8** | New route, migration, codegen, PDF renderer, and an image format problem nobody had looked for. |
| `86bb0vkrm` field testing | 5 | **2** | The opposite direction: the substance had already left the card into two others, leaving re-execution and a verdict. |

Three of four moved up. The one that moved down did so because work had been
split out, not because the estimate was generous.

Practical consequence: **prefer code-inspected mode on anything that smells like
more than one layer.** A `desc-only` card that sizes 5 or more must go to a
developer before it is committed.

The reason the drift is structural rather than careless: this repo makes a
contract change fan out. Touching `lib/api-spec/openapi.yaml` regenerates
`lib/api-zod` and `lib/api-client-react`, and CI gates the result, so "add a
field" is never one file. A card that touches the API contract is at minimum a
3, and with a migration attached it is rarely below 5.

## Reference stories

Match a new card to the nearest of these and round to nearest, not up. If the
new card is riskier than its nearest anchor, take the higher candidate rather
than adding a step.

### 2 points

**`86bb0vkrm` Field testing with real footage** (U=2 C=1 V=1). Re-run a pipeline
that already works against new input and collect a human verdict. No building.
The uncertainty is in someone else's judgement, not in the code.

Shape: one command or one flow, run and observed. No contract change, no
migration, no new UI.

### 3 points

**`86bb0vk50` Unify statuses** (U=1 C=1 V=3, though see the caveat). Mechanical
work across many files: DB enum, Gemini response schema, `openapi.yaml`, UI
badges, PDF badges, plus a data migration for existing rows. Every individual
change is obvious; there are just a lot of them and they must not disagree.

Caveat, recorded rather than hidden: this card's body says 3 and its ClickUp
Story Points field says 5. They were never reconciled. Given what it actually
touched, 5 is the more honest number, and it is listed here as a 3 only because
that is what its sizing line claims. **Do not treat this anchor as settled**;
prefer `86bb0vk3r` when sizing something in this range.

Shape: high volume, low complexity, no open question.

### 5 points

**`86bb0vk3r` Search, filter, sort + owner views** (U=1 C=2 V=3). Three layers:
`openapi.yaml` plus regenerated clients, an API route with query validation and
its tests, and a page with its tests. No migration, no write path. The design
choices were real (one unified Owner control, a separate `/owners` endpoint) but
none of them were unknowns.

Shape: crosses the contract, adds a read path, one page of UI.

### 8 points

**`86bb0vjzr` Projects data model + mandatory dropdown** (U=2 C=3 V=3). New
table, migration, contract change, codegen, and a flow the PM cannot skip.

**`86bb0vk6y` Editable report fields** (U=2 C=3 V=3). Six layers, the first
write path in the product, a migration, optimistic locking, and PDF regeneration
on download.

**`86bb0vk99` Manual finding with photo** (U=3 C=3 V=3). New multipart route,
migration, codegen, PDF renderer changes, and server-side image normalisation.

**`86bb0vkhw` Async report generation** (U=2 C=3 V=3). New job table, background
execution and its lifecycle, a polling endpoint, contract change, and progress
UI.

Shape: a migration plus a contract change plus a write path. If a card has all
three, it is an 8 until proven otherwise.

### 13 points

No card has shipped at 13 here. Treat a 13 as a signal to split rather than as a
size to commit. Anything above 13 is auto-blocked and must be broken down.

## Security-sensitive areas

Work touching any of these is **Complexity 2 minimum and Confidence Medium at
best**, in both quick and code-inspected mode. "It is only a small change" does
not apply in this list.

- `artifacts/api-server/src/routes/auth.ts` and
  `artifacts/api-server/src/middlewares/require-auth.ts`: sessions, password
  hashing, and the gate every other route sits behind.
- **Any migration** under `lib/db/drizzle/`. Render runs them in `preDeploy`,
  before the new image is live, so every deploy has a window where old code runs
  against new schema. Rollback does not revert schema.
- The screenshot and PDF serving paths in
  `artifacts/api-server/src/routes/reports.ts`. The
  `SERVABLE_SCREENSHOT_FILENAME` gate is what stops an arbitrary file from being
  served off the mounted disk.
- Upload handling (the multer instances in the same file). A 500MB limit on a
  10GB disk is a disk-fill vector, and every rejection path has to delete what
  was already written.
- Anything reading `GEMINI_API_KEY`, `DATABASE_URL`, `SESSION_SECRET` or
  `RENDER_API_KEY`. Never log a value, never put one in a card.
- Dropbox OAuth, once Epic 6 is wired. Not yet code.

## ClickUp coordinates

Workspace `90141348055` · Space `90146554492` (Texas Metal Equip) · Folder
`901410827022` (Site Visit Application Project).

| List | ID |
| --- | --- |
| Epic 0: Code Health | `901418410099` |
| Epic 3: Projects & Organization | `901418300639` |
| Epic 4: Report Editing & Autocorrect | `901418300642` |
| Epic 5: Video Pipeline | `901418300646` |
| Epic 6: Dropbox Integration | `901418300647` |
| Epic 7: Branding & Mobile UI | `901418300650` |
| Epic 8: Testing & Rollout | `901418300651` |
| Open Items & Client Deliverables | `901418199991` |

**Story Points** custom field: `13f5999e-c195-4a2c-bbda-be04a0b83414` (number).

Never set ClickUp's native Time Estimate field, on any card, of any type.

## House rules that override the generic method

- Everything written into ClickUp is in **English**: titles, descriptions,
  comments, acceptance criteria.
- Spikes and unplanned bugs carry **no** Story Points. A spike carries a
  timebox, in its body, and that is the only time value on any card.
- `@Name` in a ClickUp comment is dead text and notifies nobody. Use the
  comment's assignee field.
- A card that is blocked says so in its body, names who unblocks it, and states
  the decision needed. "Blocked" with no named decision is a card nobody can
  act on.
