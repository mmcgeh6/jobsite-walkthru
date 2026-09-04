# ADR 0003: An interrupted walkthrough upload restarts, until the field says otherwise

- **Status:** Accepted (TACL, 2026-09-04). Decision owner: Bruno (technical lead).
  **Verified in production 2026-09-04:** a 301MB upload stopped at 30 percent
  produced an aborted event with quarter 1 and the partial count on the log
  line; a connection dropped at 100MB of 300MB did the same; two complete
  uploads produced received events with quarter 4 and a count equal to the
  declared length; and a 60MB body throttled to take 381 seconds, above the
  old five minute default, was received. The host's proxy passes bodies
  through unbuffered and un-chunked, and the raised bound reaches the API.
  The trigger query returned zero with the QA account excluded and two
  without it.
- **Scope:** what happens when a walkthrough upload dies part way, which
  mechanism will change that, and the measurement that decides when.

## Context

A walkthrough is sent as one multipart request. If the link drops at 80
percent, the project manager taps Generate again and the whole body is sent
again. Since the resend fence landed, a resend returns the report the first
attempt already made, so a drop costs time and data, never a duplicate
report. The question this record answers is whether that time is worth
engineering away now.

**What the time is.** At the 500MiB cap (524,288,000 bytes) and a drop at 80
percent:

| Link                                   | Full upload | Wasted by one drop at 80% |
| -------------------------------------- | ----------- | ------------------------- |
| 100 Mbit/s, the one link ever measured | 42s         | 34s                       |
| 20 Mbit/s, a good LTE uplink           | 3m30s       | 2m48s                     |
| 5 Mbit/s, a weak jobsite uplink        | 14m         | 11m12s                    |

**What has been observed.** Read on 2026-09-04:

| Measure                                                | Value                                                     |
| ------------------------------------------------------ | --------------------------------------------------------- |
| Upload attempts recorded by the upload screen, 30 days | 3, all from the QA account during its own verification    |
| Of which a dropped link                                | 0                                                         |
| End-to-end uploads measured by a person                | 1: 301MB in 24 seconds, an iPhone on Wi-Fi, not a jobsite |
| Report jobs, all time                                  | 9, of which 1 from a client employee                      |
| Client accounts that have never signed in              | 8 of 10                                                   |

Nobody has restarted an upload, because almost nobody has uploaded. This is
the third change proposed for this screen on the strength of a field
condition; the two before it were built on "minutes of waiting" and
"resending is the common case", and both were measured false afterwards.

**What the browser can and cannot see.** The upload screen reports one event
per settled attempt, carrying the bytes sent, the percent reached, the
elapsed time and the failure kind. A link that drops while the tab is alive
produces a failure with the percent it reached. A tab that dies, a phone
that locks the page away, or a deliberate stop produce nothing, and on a
jobsite that is the ordinary way a transfer ends: the PM taps Generate,
pockets the phone and walks to the truck. A browser-side count of zero is a
floor on the dropped-link case and blind to the rest, so a decision keyed on
it could stay at "not needed" while the tool failed in the field.

**What the server sees.** Every request whose body ends before it is fully
read is classified as a client abort by the API's error handler, whichever
of the three ways the connection died, with the signed-in person already
attached. A dropped link, a dead tab, a locked phone and a deliberate stop
all arrive there. That is the vantage point the count below is taken from.

## Options considered

Each is stated as what it requires, what it costs the client or the project
manager, and whether it can be undone with a code change.

**1. Presigned multipart upload to object storage.** The browser sends parts
to a bucket; the API then downloads the whole object onto its own disk,
because frame extraction runs ffmpeg on a local file and the analysis
provider is handed a path so the upload streams. Requires a new vendor
account and credential, CORS, presign endpoints, a bucket lifecycle rule for
abandoned uploads, and a second 500MiB transfer into the host before the
report can start. Puts client media in a third store the client has not
agreed to and spends money on their behalf. Not undone by a code change. The
deployment record anticipates object storage only after a web and worker
split, which has not happened and has no current reason to.

**2. The client's Dropbox as ingestion.** The PM drops the video into a
folder from the Dropbox app, which resumes natively and in the background;
the API polls, downloads and runs the job. Requires list and download calls
on the hand-rolled client, a wider token scope, a poller, and the jobsite
binding from folder naming, because a dropped file carries no form. Changes
what the PM does and where their footage goes, which is the client's to
accept rather than ours to decide. It is also the only option that survives
a tab death, because nothing running in the browser can: Safari does not
implement the Background Fetch API. So it stays on the table for the client
conversation rather than being closed here.

**3. An upload queued on the phone until connectivity returns.** Without a
resumable transfer it only automates the restart from byte zero, and the
browser cannot run it once the tab is gone. Delivers nothing on its own.

**4. Compressing on the phone before upload.** Measured viable in its own
investigation. It shortens exposure and shrinks every retry, and it does
not change what a drop costs as a fraction of the transfer. Tabled by the
account lead on the 24-second measurement; re-opening it is theirs.

**5. Resumable chunked upload to the existing API.** The conventional shape
for a server that must hold the file anyway: the tus protocol (create a
session, append at an offset, ask where to resume), which exists both as a
reference server library with a file store and as a small hand-rolled
surface. This record pins the protocol shape and the constraint that the
file ends on this disk; whether the library or a hand-rolled implementation
is used is decided when it is built, the way the Dropbox client was decided
on per-call cancellation.

The shape: a session row in Postgres (owner, jobsite binding, resend key,
declared length, fingerprint, state, last activity) with the bytes appended
to a partial file on the existing disk; the file size on disk is the
authoritative offset after a crash, the row's offset is a cache. Create a
session, enforcing the cap and disk headroom; answer the offset on request;
append one 8MiB chunk at an exact offset or answer 409 with the real one,
with writes serialized per session so a second tab is refused; finish only
at the exact declared length, rename the partial file into the videos
directory and run today's handler over it, so the job, the resend fence and
Dropbox filing are untouched. The fingerprint is the size plus SHA-256 of
1MiB samples from the start, middle and end; the browser keeps it with the
session id and, after a tab death, re-picks the file, recomputes and asks
where to continue. The video sweeper gains a partial-file population kept
for 72 hours since last activity, row and file reclaimed together.

The invariants any implementation has to carry, whichever is chosen:
authenticated ownership of a session; offsets durable across a restart;
concurrent appends locked per session; partial files expire; the cap and
disk headroom enforced at create and at append; finalization checks the
declared length and hands off exactly once into the existing resend fence;
the host's proxy must pass PATCH bodies through unbuffered. It requires no
money, no new store and no change to what the PM does, and it is undone by
a code change. What it does not give is horizontal scaling without shared
storage, which the mounted disk already rules out.

## Decision

**An interrupted upload keeps restarting from the first byte. Option 5 is
the mechanism that will change that, and it is built when the field
produces the number below, not before.**

The order the reasoning runs in:

1. The problem is unmeasured rather than measured at zero: three recorded
   attempts, all from the QA account, one real upload from one real user on
   a link no jobsite has, and a rollout to the PM team that has not
   happened. Adoption is the binding constraint, and it is not a code
   problem. Every option above costs more than an unmeasured problem
   justifies.
2. Options 1 and 2 cannot be undone by a code change. Neither is walked
   through on an unmeasured premise.
3. Options 3 and 4 do not make an upload resume.
4. Option 5 is the only reversible option that does, and it is the standard
   mechanism when the file has to end on this disk. So it answers "how",
   and the measurement answers "whether".

### The instrument

One thing ships with this record so the trigger can be run at all. The API
emits an event when a walkthrough body has been fully received and stored,
before the handler validates anything, so a full body the handler then
refuses still counts as a body that arrived; and an event when the client
goes away before the body finishes. Each carries the opaque id of the
signed-in person (an integer; the scrub reduces the user field to that id
and nothing else about the person travels), an indexed `walkthrough.quarter`
tag for the quarter of the declared body that arrived, the byte counts, and
the time since the route started reading. A received body reads 4 because
the count equals the declared length; a received body with no quarter, or
one below 4, means the host's proxy re-chunked or altered the body. A
received body is one multer stored a file from: a multipart request with no
video part, or a body multer refused for its type or size, is in neither
count, and a client that hangs up while the API drains a body it has
already refused is not an interrupted walkthrough either.
The bytes are counted on the request as they arrive, in the same unit as
Content-Length, because the host's proxy carries many requests over one
upstream connection and a socket-level count would include other people's
uploads. The same fields ride on the API's own info log line, so the count
is reproducible from the host's logs; the monitoring project the events
land in belongs to the consultancy today, and the queries below are written
against it.

What the instrument cannot see, so a reader does not mistake a zero:

- An abort during the session lookup, before the route starts reading, is
  not seen; that is the first fraction of a second of a request.
- A stall killed by the host's idle timeout or the API's own 15 minute
  response timeout arrives as an abort. The elapsed time on the event is
  how a cluster at that timeout is told apart from a link that dropped.
- Node also bounds the time to receive an entire request, body included,
  and its default is five minutes, checked every thirty seconds. Measured
  locally on Node 22: a body still arriving is answered 408 at that mark.
  Behind the host's proxy that would have ended every full-size walkthrough
  on a link under about 14 Mbit/s, silently, and the count would have read
  each one as the field dropping the link; the production uploads on record
  all finished well inside five minutes, so it has not been seen there. The
  API now sets that bound from the upload cap and a 2 Mbit/s floor, so a
  full-size walkthrough has about 36 minutes to arrive, and a body that bound
  ends is tagged `walkthrough.timed_out` so the query below can exclude it:
  a cluster of those is the floor being too high for the site. The bound is
  process-wide, so every route's body has the same window, including the
  unauthenticated ones; a client trickling a small body can now hold a
  connection for about 36 minutes instead of 5, which is accepted for a tool with
  one client behind a proxy and is written here so it is not rediscovered.
  Whether the proxy carries its own ceiling, or buffers bodies, is what the
  production check below measures.
- A body the server failed to store (a system error with a code, a full
  disk) is not counted when the client then hangs up during the drain.
- A multipart request that is not a form, or has no boundary, is answered
  400 before multer rather than reaching a 500 with its body unread.
- Quarter 0 also carries a server fault raised after the client had already
  left, which is why the query below excludes it.
- The count is of attempts, not of walkthroughs: a link that drops twice
  before succeeding is two aborted bodies and one received. The resend key
  is sent after the file, so it is not available on an abort and cannot
  group them.
- A deliberate stop ends the body the same way a dropped link does, so the
  count includes stops. The QA account is excluded by id, and a PM stopping
  three times in a month is itself worth a look.
- The monitoring transport drops events when its buffer overflows, so the
  count is a floor.

**If the host's proxy buffers request bodies, none of this exists.** A proxy
that reads the whole body before forwarding it would mean a phone that dies
mid-transfer never reaches the API at all, and the aborted count could
never rise. The production verification of this record is therefore a
falsification test: a large upload stopped part way must produce an aborted
event with a quarter below 4, and a received body must carry quarter 4 (a
proxy that re-chunks upstream would leave every received body without a
quarter, and the query below would read zero for ever). The outcome of that verification is
recorded on the Status line of this record once it has run.

### The trigger, as a query

Run in Discover over a 30-day range, never on the Issues page: every
aborted body shares one message and groups into one issue, so Issues cannot
count by tag. Tags are strings, so the quarter clause is the list form. The
QA account's id is read from the users table by its address. Read the
aborted count alongside the received count and the number of distinct
users, because "reliable" and "unused" produce the same zero. Build option
5 when either:

- `message:"walkthrough body aborted" walkthrough.quarter:[1,2,3] !walkthrough.timed_out:true !user.id:<qa id>`
  counts three or more events in thirty days, or two from the same
  `user.id` in seven days: one PM restarting twice in a week is the unit
  the client feels; or
- among attempts from client accounts (`walkthrough body received` plus
  `walkthrough body aborted`, same exclusion), the aborted share is five
  percent or more after at least fifty of them; or
- a project manager reports a restarted upload, which reaches the team
  through the account lead. This clause fires first in practice.

And re-read the number thirty days after the PM team rollout regardless,
because zero over a population of one is a floor.

The numbers are a starting calibration rather than a tolerance anyone has
stated. An aborted body with no quarter (no declared length) does not
count.

## Consequences

- A PM on a weak link who loses the connection at 80 percent still pays the
  whole transfer again, by decision, and the persistent failure panel still
  tells them how far it got.
- The trigger can be evaluated by anyone with access to the monitoring
  project or the host's logs and this record; before this record it could
  not be evaluated by anyone, and the browser-side count alone would have
  stayed at zero through every tab death in the field.
- Each interrupted or completed walkthrough body is one info event on the
  monitoring quota, producible only by a signed-in person.
- Options 2 and 4 are not closed. Option 2 is the only design that survives
  a tab death, and whether the client would accept dropping a walkthrough
  into the jobsite folder instead of the web form is a question for the
  client, carried by the account lead. Option 4 is the account lead's to
  re-open. This record is the input to those conversations, not a
  substitute for them.
