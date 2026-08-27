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

## [Unreleased]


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
- Say what build is running, and what has shipped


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
- Make the build-stamp guards fail when they should
- Make the version guards falsifiable, and stop claiming a tag that does not exist
- Keep our tooling out of the deliverable, and make the security group reachable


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


