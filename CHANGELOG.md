# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Releases here are **dated** (`vYYYY.MM.DD`) rather than semantically versioned.
Nothing consumes this application as a dependency, so a major/minor/patch decision
would carry no information for anyone. What a release is called, what is running,
and what changed are three separate things; see
[docs/adr/0002-versioning-and-release-identity.md](docs/adr/0002-versioning-and-release-identity.md).

The six entries under "Other", from May and June 2026, are the prototype this
application grew out of, before the current work began. They are kept rather than
trimmed: a record that quietly drops commits is worth less than no record.

## [2026.09.12.4] - 2026-09-12


### Fixed

- Say the list was out of date when a dismiss finds the row gone (#198)

## [2026.09.12.3] - 2026-09-12


### Fixed

- Say which failed uploads a jobsite removal takes with it (#197)

## [2026.09.12.2] - 2026-09-12


### Fixed

- Say a jobsite folder is gone instead of offering a doomed Retry (#196)

## [2026.09.12] - 2026-09-12


### Fixed

- Keep a dismissed refusal's walkthrough for the rest of its hold (#195)

## [2026.09.11.6] - 2026-09-11


### Fixed

- Keep an in-flight walkthrough and the Uploads list with their owner (#194)

## [2026.09.11.5] - 2026-09-11


### Internal

- Derive the refused vocabulary at run time instead of spelling it (#193)

## [2026.09.11.4] - 2026-09-11


### Fixed

- Stop one project manager's upload outcome reaching the next (#192)

## [2026.09.11.3] - 2026-09-11


### Fixed

- Hold a refused walkthrough for a week before purging it (#191)

## [2026.09.11.2] - 2026-09-11


### Fixed

- Keep a retryable walkthrough over one the provider refused (#190)

## [2026.09.11] - 2026-09-11


### Fixed

- Stop the upload screen claiming a report is building after it settled (#189)

## [2026.09.09.2] - 2026-09-09


### Fixed

- Stop the upload screen reporting a state it cannot know (#188)

## [2026.09.09] - 2026-09-09


### Fixed

- Stop offering Retry on a walkthrough the provider refused (#187)

## [2026.09.05] - 2026-09-05


### Fixed

- Stop retrying a walkthrough the provider has already refused (#186)

## [2026.09.04.8] - 2026-09-04


### Fixed

- Keep the duplicate-report confirmation reachable in one tap only (#185)

## [2026.09.04.7] - 2026-09-04


### Added

- Survive leaving the upload screen (#184)


### Internal

- Record the production check of the walkthrough body count (#183)

## [2026.09.04.6] - 2026-09-04


### Added

- Count an interrupted walkthrough where the server sees it (#182)

## [2026.09.04.5] - 2026-09-04


### Fixed

- Say why a walkthrough was refused, and stop sending its filename (#181)

## [2026.09.04.4] - 2026-09-04


### Added

- Measure whether a walkthrough upload actually succeeds (#180)

## [2026.09.04.3] - 2026-09-04


### Added

- Make a resend return the report it already made (#179)

## [2026.09.04.2] - 2026-09-04


### Fixed

- Point an uncertain upload at Uploads, not at finished reports (#178)

## [2026.09.04] - 2026-09-03


### Added

- Show the upload, let it be stopped, and make a resend safe (#177)

## [2026.09.03.6] - 2026-09-03


### Added

- Refuse an oversized walkthrough before it is sent, and say what to do (#176)


### Internal

- Regenerate the change record, and stop it losing its own exemptions (#175)

## [2026.09.03.5] - 2026-09-03


### Fixed

- Stop promising a link on a screen that says it cannot send one (#174)

## [2026.09.03.4] - 2026-09-03


### Added

- Reset a forgotten password, and refuse a session the old one minted (#173)

## [2026.09.03.3] - 2026-09-03


### Added

- Catch a failed screen and offer a way back, instead of a blank page (#172)

## [2026.09.03.2] - 2026-09-03


### Added

- Say on the upload screen that the report is built from narration (#171)

## [2026.09.03] - 2026-09-03


### Fixed

- Correct five sentences the live app disagreed with

## [2026.09.02.6] - 2026-09-02


### Added

- A How To page for project managers, one tap from every screen

## [2026.09.02.5] - 2026-09-02


### Fixed

- Benchmark the shape the encode targets, not a square (#168)

## [2026.09.02.4] - 2026-09-02


### Fixed

- Let a slow decode cost the file numbers, not the whole answer (#167)

## [2026.09.02.3] - 2026-09-02


### Added

- Measure whether a phone can usefully compress a walkthrough (#166)

## [2026.09.02.2] - 2026-09-02


### Fixed

- Send a PM back to the report their session ended on (#165)

## [2026.09.02] - 2026-09-02


### Fixed

- Let a draft on a deleted finding become a new finding (#164)

## [2026.09.01.4] - 2026-09-01


### Added

- File the walkthrough in the same jobsite folder as its report (#163)

## [2026.09.01.3] - 2026-09-01


### Fixed

- Stop a save on the page reporting a failed reload elsewhere (#162)

## [2026.09.01.2] - 2026-09-01


### Fixed

- Bound how long the preDeploy migration waits for its lock (#161)

## [2026.09.01] - 2026-09-01


### Fixed

- Write the database clock one way, so delivery reads what edits wrote (#160)

## [2026.08.31.5] - 2026-08-31


### Fixed

- Say at boot whether retention is running and what it will do (#158)

## [2026.08.31.4] - 2026-08-31


### Added

- Remove an archived walkthrough once its retention is up (#156)

## [2026.08.31.3] - 2026-08-31


### Added

- Keep the walkthrough by filing it in the client's Dropbox (#155)

## [2026.08.31.2] - 2026-08-31


### Fixed

- Stop an open editor being refused after the PM's own write (#154)

## [2026.08.31] - 2026-08-31


### Added

- Re-file a report Dropbox already has, and name the copy left behind (#153)

## [2026.08.30.5] - 2026-08-30


### Added

- Let a PM re-file a walkthrough under the right jobsite (#152)


### Internal

- Runtime diagrams, verified-revision stamp, interactive map (#151)

## [2026.08.30.4] - 2026-08-30


### Fixed

- Tell the folder link's controls apart, and say the failure out loud (#150)

## [2026.08.30.3] - 2026-08-30


### Fixed

- Read a delivery record only the writer of that delivery wrote (#149)

## [2026.08.30.2] - 2026-08-30


### Fixed

- Bound the delivery read where it allocates, not a lookup earlier (#148)

## [2026.08.30] - 2026-08-30


### Fixed

- Refuse a stored report PDF that is not a plain file in its own directory (#147)

## [2026.08.29.7] - 2026-08-29


### Added

- Let a PM retry a failed report instead of filming the site again (#146)

## [2026.08.29.6] - 2026-08-29


### Fixed

- Reap a silently dead connection instead of hanging the report queue (#145)

## [2026.08.29.5] - 2026-08-29


### Fixed

- Deliver a renderer improvement without waiting for a download (#144)


### Internal

- Keep the generated summary off the pull request description (#143)

## [2026.08.29.4] - 2026-08-29


### Fixed

- Watch whether the delivery queue is draining (#142)

## [2026.08.29.3] - 2026-08-29


### Internal

- Gate effort sizing and reviewer counts (#141)

## [2026.08.29.2] - 2026-08-29


### Fixed

- Accept a walkthrough whose phone did not label it as video (#140)

## [2026.08.29] - 2026-08-29


### Fixed

- Let the health check fail when this instance cannot reach the database (#139)

## [2026.08.28.6] - 2026-08-28


### Fixed

- Let the database refuse a report job recorded as failed while it holds a report (#138)

## [2026.08.28.5] - 2026-08-28


### Fixed

- Say when a report's delivery has stopped recovering (#137)

## [2026.08.28.4] - 2026-08-28


### Fixed

- Keep a report's screenshots when its save outcome is unknown (#136)

## [2026.08.28.3] - 2026-08-28


### Fixed

- Make a temporary password typable, and close four silent credential failures (#135)

## [2026.08.28.2] - 2026-08-28


### Fixed

- Deliver a report to Dropbox while somebody is downloading PDFs (#134)

## [2026.08.28] - 2026-08-28


### Internal

- Notice from outside the push event when production is not the tip (#133)

## [2026.08.27.7] - 2026-08-27


### Internal

- Move the long gotchas out of the file every session reads (#132)

## [2026.08.27.6] - 2026-08-27


### Internal

- Close the Windows path hole, and five more rules that cost nothing (#130)
- Gate the review credit, and keep it out of the renderer digest (#131)

## [2026.08.27.5] - 2026-08-27


### Internal

- Read the surfaces the file scan says it cannot (#129)

## [2026.08.27.4] - 2026-08-27


### Fixed

- Record a run that committed its report as succeeded, not failed (#128)

## [2026.08.27.3] - 2026-08-27


### Fixed

- Settle a report for five minutes before Dropbox, not two (#127)

## [2026.08.27.2] - 2026-08-27


### Internal

- Pin the retry clamp's direction, not just its range (#126)

## [2026.08.27] - 2026-08-27


### Fixed

- Give a retried report a window that outlives a short outage (#125)

## [2026.08.26.6] - 2026-08-26


### Fixed

- Retry a failure we cannot name, and bound the file it keeps (#124)

## [2026.08.26.5] - 2026-08-26


### Fixed

- Bound every statement, so a stalled run cannot hold the queue (#123)

## [2026.08.26.4] - 2026-08-26


### Added

- Reclaim the screenshots, PDFs and staged photos no row can reach (#122)

## [2026.08.26.3] - 2026-08-26


### Fixed

- Reclaim a report job whose run stopped reporting in (#121)

## [2026.08.26.2] - 2026-08-26


### Fixed

- Bound how long a retried report waits behind new uploads (#120)

## [2026.08.26] - 2026-08-26


### Fixed

- One inert report no longer costs a whole Dropbox tick (#119)

## [2026.08.25.4] - 2026-08-25


### Fixed

- Typecheck the front end's test files, and keep them checked (#118)

## [2026.08.25.3] - 2026-08-25


### Fixed

- Carry a jobsite rename into the copy already in the client's Dropbox (#117)

## [2026.08.25.2] - 2026-08-25


### Fixed

- Deliver a report when its file was redrawn, not only when the content moved (#116)

## [2026.08.25] - 2026-08-25


### Fixed

- Refuse a half-written screenshot, and decide a rebuild on the render (#115)

## [2026.08.24.5] - 2026-08-24


### Fixed

- Bound a turned preview in container units, not per cent (#114)

## [2026.08.24.4] - 2026-08-24


### Fixed

- Carry a finding's turn through the frame picker (#113)

## [2026.08.24.3] - 2026-08-24


### Fixed

- Size a finding's picture by its shape, not by one box (#112)

## [2026.08.24.2] - 2026-08-24


### Added

- Let a project manager turn a sideways screenshot the right way up (#111)

## [2026.08.24] - 2026-08-24


### Fixed

- Bound the Gemini upload and analysis call on one shared budget (#110)

## [2026.08.23.5] - 2026-08-23


### Internal

- Say which ffmpeg the thumbnail figures were measured with (#109)

## [2026.08.23.4] - 2026-08-23


### Changed

- Cap a strip thumbnail on its longer edge, not on its height (#108)

## [2026.08.23.3] - 2026-08-23


### Internal

- Record what five real walkthroughs measured about the frame windows (#107)

## [2026.08.23.2] - 2026-08-23


### Fixed

- Bind the ten minute video budget to the request, not the loop (#106)

## [2026.08.23] - 2026-08-23


### Fixed

- Keep a finding's editor on screen while somebody is typing in it

## [2026.08.22.4] - 2026-08-22


### Fixed

- Delete the Gemini upload on every exit, not just the successful one (#104)

## [2026.08.22.3] - 2026-08-22


### Changed

- Size the strip thumbnails to the tile that displays them (#103)

## [2026.08.22.2] - 2026-08-22


### Added

- Let a PM swap a finding's screenshot for a better moment (#102)

## [2026.08.22] - 2026-08-22


### Added

- Capture and keep the alternate frames a picker will need (#101)

## [2026.08.21.2] - 2026-08-21


### Internal

- Measure the browser check against a local typeface snapshot (#100)

## [2026.08.21] - 2026-08-21


### Fixed

- Refuse to deploy a commit the branch no longer contains (#99)

## [2026.08.20.4] - 2026-08-20


### Fixed

- Stop a stashed draft outliving the session that wrote it (#98)

## [2026.08.20.3] - 2026-08-20


### Internal

- Name the two variables the build refuses to start without (#97)

## [2026.08.20.2] - 2026-08-20


### Fixed

- Keep the recovery control out of the place the push button just left (#96)

## [2026.08.20] - 2026-08-20


### Added

- Let a PM open the Dropbox folder the contractor reads (#95)

## [2026.08.19] - 2026-08-19


### Added

- Scaffold Render deployment (Blueprint, Docker, migrations) (#9)
- Add email/password authentication with cookie sessions (#24)
- Keep scheduling talk out of the GC readiness findings (#26)
- Stop blocking the event loop on ffmpeg (#27)
- Record which PM generated each report (#28)
- Make every report belong to a jobsite (#29)
- Build reports in the background instead of holding the request (#31)
- Unify findings and reports on one three-value taxonomy (#33)
- Search, filter and sort the reports list server-side (#36)
- Let a PM correct any AI-generated field, and rebuild the PDF on download (#37)
- Let a PM add a finding by hand, with a photo the PDF can actually embed (#38)
- Push report PDFs to the client's Dropbox on a sweeper (#40)
- The REST client the sweeper calls through its port (#42)
- Let an operator reset an existing account's password (#43)
- Order findings by readiness in the app and the PDF (#47)
- Wire Sentry into the API and the frontend (#48)
- Port the scrub contract v2 to both artifacts (#50)
- Let a PM confirm each spelling fix before a finding saves (#52)
- Give a GC dates they can trust, in the jobsite's timezone (#53)
- Let a PM remove a bad finding, and filter the list (#54)
- Rebuild a stored PDF when the renderer changes, not just the content (#56)
- Pick the sharpest frame in a window, not the narrated one (#57)
- Put Texas Metal's mark on the app and the PDF, and remove Replit's (#64)
- Show a PM whether the contractor has this report, and let them resend (#66)
- Start the sweeper, so reports reach the client's folder on their own (#67)
- Let a PM remove a report, and take its files with it (#74)
- Let a PM correct a jobsite name, and remove one nothing is filed under (#75)
- Tell a PM who really was signed out why, and nobody else (#83)
- Say what build is running, and what has shipped (#93)
- Name every production release, and keep the deploy key away from write access (#94)


### Fixed

- Bump multer to ^2.2.0 for GHSA-72gw-mp4g-v24j (#4)
- Drop `corepack enable` from static build command (#10)
- Forward the uploaded video's real MIME type to Gemini (#12)
- Return ErrorResponse JSON for unhandled route errors (#14)
- Make generated PDF paths unique per report (#15)
- Scope screenshot serving to the owning report (#17)
- Validate the Gemini response with Zod instead of casting (#16)
- Write report and findings atomically (#18)
- Fail loudly when ffmpeg is missing instead of photo-less reports (#19)
- Return a generic 500 from /generate instead of leaking err.message (#20)
- Order the two Render deploys instead of racing them (#30)
- Stop the suite failing a different test on every run (#41)
- Stream the walkthrough to Gemini instead of buffering it in memory (#39)
- Every PDF had twice the pages, and a photo rejection the PM could not act on (#45)
- Stop a finding's LOCATION label landing on a page of its own (#46)
- Stop a wrapped finding title being printed under its own badge (#49)
- Scrub empty-host urls; lowercase verbs in span descriptions (#51)
- Close the three follow-ups the delete card left open (#55)
- Restore the hover and press feedback the vendored primitives lost (#60)
- Make render.yaml true, and gate it so it stays that way (#61)
- Put the shared primitives on the 44px touch floor (#63)
- Write into TME's team space, and refuse when the destination is not there (#65)
- Make the upload dropzone operable, the toast dismissable, and 23 dead CSS rules live (#68)
- Deliver reports at all, by converting timestamps instead of casting them (#69)
- Measure the retry backoff from the write, not from the start of the pass (#70)
- Let one success un-park the queue, and bound a failure that cannot be recorded (#71)
- Stop the frame picker reaching past the moment it was aimed at (#72)
- Reject control characters in a jobsite name, which production answered 500 to (#76)
- Measure the surfaces the browser check never visited, and fix what it found (#77)
- Make two instruments report what they are named after (#78)
- One error box for two screens, and stop retrying an answered request (#79)
- Announce the jobsite removal, and tell two same-named jobsites apart (#80)
- Keep a report on screen when its refresh fails, and fix the photo refusal (#81)
- Stop a dropped packet from signing a PM out of the field (#82)
- Stop controls taking a PM's place away, and stop a skipped gate reading as a pass (#84)
- The check written to stop false blame was itself blaming the product (#85)
- Stop five scripts reporting success without running (#88)
- Stop a failed reload showing a PM their own words as somebody else's (#89)
- Say so when their edit was somewhere else, instead of showing a PM their own words (#90)
- Stop a save from silently overwriting somebody else's edit (#91)
- Stop a restored draft overwriting an edit, and stop a refused findin... (#92)


### Internal

- Add contributor guide, PR template, and CODEOWNERS (#1)
- Local dev environment to run off Replit (#3)
- Add vitest harness, seed tests, and CI workflow (#2)
- Record Render + Supabase + Dropbox deployment architecture (#5)
- Re-validate deployment cost against live pricing (#6)
- Confirm Render compute prices from render.com/pricing (#7)
- Correct ADR 0001 to Render-only (Postgres on Render, no Supabase) (#8)
- Correct cost to actuals + record live deployment (#11)
- Ignore a local agent tooling directory (#13)
- Hygiene batch — untrack client media, drop dead deps, fix rel typo, inArray (#21)
- Add CLAUDE.md/AGENTS.md and correct stale replit.md facts (#22)
- Enforce Conventional Commits via commitlint, husky and PR-title CI (#23)
- Prove the auth gate lets a logged-in user reach screenshots (#25)
- Configure CodeRabbit, skip docs-only deploys, untrack plans (#32) <!-- docs-hygiene-ignore: names the committed .coderabbit.yaml this repo carries, not a finding -->
- Gate the two generated artifacts CI never checked (#34)
- Give the frontend a vitest runner and cover the project picker (#35)
- Tune CodeRabbit — quiet profile, local knowledge base (#44) <!-- docs-hygiene-ignore: names the committed .coderabbit.yaml this repo carries, not a finding -->
- Exempt generated files from prettier and sweep the drift (#58)
- Run format:check inside verify, and keep it a gate (#59)
- Auto-sync is off now, so say that instead (#62)
- Run the whole stack locally, with the real database driver on it (#73)
- Fail the build on a doc nobody else can follow (#86)


### Other

- Initial commit
- Add site readiness report API and UI components
- Add site readiness report generation and viewing capabilities
- Update video upload process to correctly send file data
- Improve PDF generation by buffering pages and flushing them before ending
- Published your App


