import { GoogleGenAI } from "@google/genai";
import type { FileStatus } from "@google/genai";
import path from "path";
import { z } from "zod/v4";
import { logger } from "./logger";
import { SITE_STATUSES } from "./status-vocabulary";
import {
  normalizeMimeType,
  videoMimeTypeForFilename,
} from "@workspace/video-upload";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  throw new Error("GEMINI_API_KEY environment variable is required");
}

// Exported so proofread.ts shares this client rather than constructing a second
// one. Two clients would work, being stateless wrappers over HTTP, but they
// would also mean two copies of the API-key check above, and a second place to
// forget when it changes.
export const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// The finished report goes to the general contractor as the list of what has to
// happen before equipment can be installed. A PM narrating a walkthrough also
// says things that describe no site condition at all: a meeting booked for
// Tuesday, a call they mean to make. Those are worth keeping as context in the
// summary, but as rows in the GC's punch list they dilute the items the GC has
// to act on. A real production run produced nine genuine findings and one of
// these ("A meeting on the panic alarm is scheduled for Tuesday").
//
// The danger in writing this rule is losing real findings, which is far worse
// than keeping one stray note. Adversarial review of an earlier draft flagged
// three that a narrow reading of "physical condition" would have dropped, so
// each is now named explicitly rather than left to inference:
//
//   - work under way ("hoods are being hung today") is a partial state, not
//     scheduling chatter;
//   - an absent component the PM phrases as logistics ("deliver the floor
//     grates") is still a missing part of the install;
//   - a prerequisite ("need finished floors before the counters go in") is a
//     condition even though it is spoken as a requirement;
//   - a physical requirement to be confirmed on site is not paperwork.
const SYSTEM_PROMPT = `You are a construction site readiness inspector for a commercial food-service equipment installer. Analyze this narrated walkthrough video. The project manager narrates as they film, pointing at areas and describing what must happen (e.g. 'sheetrock here, needs tape and float', 'no code base on this wall', 'parking lot not finished', 'electrical not tied in'). Treat narration as the primary signal and confirm with what is visible on screen. Look for standard commercial construction readiness items: wall sheetrock/tape/float/code base, flooring poured/sealed/grouted/level, parking lot and delivery access, electrical and plumbing rough-in and final connections, walk-in pit dimensions and clearances, overlapping trades and debris. Create a finding wherever the PM identifies something about the physical state of the site that stands between it and equipment installation. That includes work already under way, which is a real partial state; a required component or material that is absent, even when the PM phrases it as a delivery or an order; a prerequisite another trade is waiting on, phrased as needing one thing before another; and a physical requirement the PM says still has to be confirmed on site. Do not create a finding for talk that describes no site condition at all, such as a meeting being arranged or a phone call the PM intends to make; mention that in the summary only where it bears on readiness. For every qualifying condition the PM calls out, create one finding using the single clearest timestamp where that item appears on screen. Only report what is stated or clearly visible. Do not estimate exact measurements or counts; if a measurement is spoken aloud, quote it as stated.`;

// Exported for the test that pins project_name out of it. The Zod validator
// stripping a volunteered project_name is not the same guarantee as never asking
// for one, and only this object controls what is asked.
export const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    // No project_name. The model used to guess the site name from the narration
    // and the PM's typed value overwrote it. The client rejected that outright:
    // several distinct jobsites are called "Perry's", and only the person
    // standing in one knows which. The project is now chosen from a list before
    // upload, so asking the model for a name it cannot know produces a field
    // nobody reads and a trap for whoever edits this schema next.
    walkthrough_date: { type: "string", nullable: true },
    summary: { type: "string" },
    // One vocabulary for the report and for every finding. These used to
    // differ: a finding could be NEEDS ATTENTION while the report it belonged
    // to was PARTIALLY READY, which is the same amber state under two names.
    // The client agreed on exactly these three and declined any further flags,
    // so the model is now asked for the same set in both places.
    //
    // Spread from SITE_STATUSES rather than written out, here and in the
    // validator below, so the schema sent to the model and the schema that
    // checks its answer cannot drift apart by editing one of them.
    overall_status: { type: "string", enum: [...SITE_STATUSES] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          timestamp: { type: "string" },
          title: { type: "string" },
          location: { type: "string" },
          description: { type: "string" },
          status: { type: "string", enum: [...SITE_STATUSES] },
          trade: { type: "string", nullable: true },
        },
        required: [
          "id",
          "timestamp",
          "title",
          "location",
          "description",
          "status",
        ],
      },
    },
    action_items_for_gc: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["summary", "overall_status", "findings", "action_items_for_gc"],
};

// Runtime validation for what Gemini actually returns. RESPONSE_SCHEMA above
// tells the model what to produce; this checks that the response really matches
// before it flows into notNull database columns. The two describe the same
// contract from opposite sides and MUST be edited together.
//
// walkthrough_date and trade are not in RESPONSE_SCHEMA's `required` lists, so
// the model may omit them entirely. `.default(null)` accepts both an explicit
// null and an absent key, normalizing both to null — without it a
// legitimately-shaped response would be rejected.
//
// There is no project_name here either. A model that has not been asked for the
// field can still volunteer it, and Zod strips unknown keys by default, so an
// extra key is dropped rather than flowing into the report.
// Exported so pdf-generator's colour map can be asserted against the exact set a
// finding can carry, rather than against a second hand-written list.
export const GeminiFindingSchema = z.object({
  id: z.number().int(),
  timestamp: z.string(),
  title: z.string(),
  location: z.string(),
  description: z.string(),
  status: z.enum(SITE_STATUSES),
  trade: z.string().nullable().default(null),
});

export const GeminiReportResultSchema = z.object({
  walkthrough_date: z.string().nullable().default(null),
  summary: z.string(),
  overall_status: z.enum(SITE_STATUSES),
  findings: z.array(GeminiFindingSchema),
  action_items_for_gc: z.array(z.string()),
});

// Types are derived from the schemas so the validator and the type can never
// drift apart. The exported names are unchanged, so downstream imports (e.g.
// pdf-generator.ts) are untouched.
export type GeminiFinding = z.infer<typeof GeminiFindingSchema>;
export type GeminiReportResult = z.infer<typeof GeminiReportResultSchema>;

const sleep = (ms: number) =>
  new Promise((resolve) => {
    // UNREF'd for the same reason the analysis deadline is. When the deadline
    // wins the race against this sleep, nothing clears this handle, so a refed
    // 3 second timer would survive the abort and hold a shutting-down process
    // open, which is precisely the invariant the deadline's own unref claims.
    setTimeout(resolve, ms).unref?.();
  });

/**
 * How long the WHOLE analysis may take: the upload, the wait for PROCESSING to
 * become ACTIVE, and the analysis call, sharing one budget. `POLL_INTERVAL_MS`
 * is how often the middle phase asks.
 *
 * **It was `POLL_TIMEOUT_MS` and it bounded the poll alone.** The other two
 * phases took no deadline at all, so either one hanging held a report in the
 * analysing stage for ever, with job concurrency at 1 and everything queued
 * waiting behind it. ONE budget rather than three, because ten minutes was
 * always meant to be the wait for a video to be processed: three independent
 * caps would silently make the real worst case the sum of them, and nothing on
 * the PM's screen would say the promised ten minutes had become twenty.
 *
 * The trade that buys, stated rather than glossed: a slow upload now eats into
 * what is left for the analysis, where a per-phase cap would have handed the
 * poll a fresh budget however long the upload took.
 *
 * **Why 600000 is still the right number, measured rather than kept by
 * inertia.** Seven complete runs in production on 2026-08-23, over footage from
 * 13.7MB/20s to 301MB/4m10s. Worst TOTAL was 110.4s (upload 8.8, poll 43.6,
 * analysis 58.0), so the budget is 5.4x the worst real run, and the upload is
 * 8% of it. The 500MB ceiling in `routes/reports.ts` is 1.66x the largest
 * sample, which extrapolates that upload to roughly 14.6s.
 *
 * **What that sample cannot tell you**, so that nobody reads 5.4x as more
 * certainty than it is: seven runs, one afternoon, one instance, and every one
 * of them a deliberate field test rather than PM traffic. Phase durations have
 * only been logged since `dda3816` and the PM rollout has not happened, so
 * waiting does not grow this sample; generating more walkthroughs does. The
 * headroom and the retry classification in `job-runner.ts` are what cover the
 * gap, not the sample size.
 *
 * Exported so `gemini.test.ts` can DERIVE its fake-clock advance from the
 * budget instead of restating it. That coupling is the point: with the number
 * written out in both places, lowering the cap passes the suite, and a one
 * minute cap abandons every walkthrough Gemini needs longer than a minute to
 * process. Because a derived test passes for ANY value, the value itself is
 * pinned by a separate assertion. ADR 0001 records the cap as well, and that
 * copy is prose rather than a second source of truth.
 */
export const ANALYSIS_TIMEOUT_MS = 10 * 60 * 1000;
export const POLL_INTERVAL_MS = 3000;

// Re-exported so existing importers of this module are unchanged. It LIVES in
// gemini-errors.ts, which imports no SDK, because `job-runner.ts` reads it
// under test factories that mock this module away. See that file.
export { GeminiDeadlineError, GeminiFileRejectedError } from "./gemini-errors";
import {
  GeminiDeadlineError,
  GeminiFileRejectedError,
  type GeminiPhase,
} from "./gemini-errors";

/**
 * The deadline on the best-effort cleanup DELETE, and it is a liveness bound
 * rather than a nicety. The SDK installs an AbortController only when a
 * timeout or a signal is supplied, and this client is built with neither, so
 * without this the call is a single unbounded `fetch`. Cleanup now runs on
 * every failure exit, `job-runner.ts` has no per-job timeout, and job
 * concurrency is 1, so one stalled DELETE would hold the whole report queue
 * behind it while a PM watches the analysing stage. Ten seconds is generous
 * for deleting a name the server already knows, and an abort lands in the
 * catch this code already has.
 *
 * A SIGNAL, NOT `httpOptions.timeout`, and the two are not interchangeable.
 * The signal branch builds a per-call AbortController and stops there. The
 * timeout branch also reaches into undici's GLOBAL dispatcher and raises its
 * header and body timeouts for the whole process, which would silently change
 * the timeout behaviour of `dropbox-client.ts`, a hand-rolled REST client over
 * the same global fetch whose sweeper runs on a 30 second tick in production.
 * Nothing in this repository sets `httpOptions` today. Do not "simplify" this
 * into the SDK-native spelling.
 */
export const CLEANUP_TIMEOUT_MS = 10_000;

// The exact video MIME strings the Gemini API documents as supported, verbatim.
// Source: https://ai.google.dev/gemini-api/docs/video-understanding (checked
// 2026-07-24). Note Gemini uses "video/mov", not "video/quicktime", and does not
// list MKV. This will still drift — correct it from real upload logs when field
// testing (86bb0vkrm) runs.
// Exported so video-upload.test.ts can assert that EVERY value of the shared
// extension map is a member of this set. That closure is what stops the obvious
// `.mkv -> video/x-matroska` mapping, which would newly declare a type Gemini
// does not document for files that work today.
export const SUPPORTED_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/mpeg",
  "video/mov",
  "video/avi",
  "video/x-flv",
  "video/mpg",
  "video/webm",
  "video/wmv",
  "video/3gpp",
]);

// Browsers report container types with strings Gemini does not use: an iPhone
// .mov arrives as "video/quicktime", an .avi as "video/x-msvideo". Map those to
// Gemini's documented spelling before the supported-set check. The iPhone case
// (quicktime -> mov) is the whole point of this fix — PMs film on phones.
const MIME_ALIASES: Record<string, string> = {
  "video/quicktime": "video/mov",
  "video/x-quicktime": "video/mov",
  "video/x-msvideo": "video/avi",
  "video/x-ms-wmv": "video/wmv",
};

const FALLBACK_VIDEO_MIME_TYPE = "video/mp4";

/**
 * Resolve a browser-supplied video MIME type to one the Gemini API documents as
 * supported. Normalizes known browser aliases to Gemini's spelling; anything
 * unrecognized falls back to video/mp4 rather than failing an upload that works
 * today. The browser value is a hint about intent, not content, so this never
 * throws — if it ever gates a security decision it must be replaced with content
 * sniffing (see plans/004).
 *
 * `originalFilename` is REQUIRED rather than optional, and that is deliberate.
 * Since the upload gates accept a video whose phone attached no label, this
 * function is the third place the label is read: without the name, a blank
 * labelled .mov would be DECLARED to Gemini as mp4, which just moves the failure
 * from the upload to the analysis. An optional parameter would also have left
 * the two single-argument tests below green while pinning a call shape
 * production no longer makes. Required compile-forces the one call site.
 *
 * ORDER IS THE CONTRACT: alias, then the supported set, then the extension, then
 * the mp4 fallback. A label Gemini recognizes still WINS, so an mp4-labelled
 * .mov is unchanged.
 *
 * The extension is consulted whenever the label does not resolve, not only when
 * it is blank. An earlier version gated it on the label being generic, which
 * left the table sitting unused in the one case it is most obviously right: a
 * `.wmv` reported as `video/x-ms-asf`, or a `.avi` as the registered
 * `video/vnd.avi`, both pass the upload gate on their `video/` prefix, resolve
 * to nothing here, and were declared mp4 while their real container sat in the
 * map. Guessing mp4 is strictly worse than reading the name.
 */
export function resolveVideoMimeType(
  received: string,
  originalFilename: string,
): string {
  // Drop any parameter suffix (e.g. "video/webm; codecs=vp9") — browsers may
  // send one, and it would otherwise miss the supported-set match and fall back.
  // Shared with the upload gates: two normalizers that can drift would let a
  // file in at the door and mislabel it here.
  const normalized = normalizeMimeType(received);
  const resolved = MIME_ALIASES[normalized] ?? normalized;
  if (SUPPORTED_VIDEO_MIME_TYPES.has(resolved)) {
    return resolved;
  }
  const fromName = videoMimeTypeForFilename(originalFilename);
  if (fromName !== null) {
    return fromName;
  }
  logger.warn(
    { receivedMimeType: received },
    "Unrecognized video MIME type, falling back to video/mp4",
  );
  return FALLBACK_VIDEO_MIME_TYPE;
}

// THE PROVIDER IS NEVER TOLD THE UPLOADER'S FILENAME, and that is a privacy
// boundary rather than a tidy-up.
//
// It used to receive it, clamped to 255 characters, as the file's display name.
// A jobsite name and a date travel in that filename, and a provider is free to
// quote a name it was given back inside its own error text, which this module
// now carries into the server log and into the thrown message that reaches
// monitoring. The first version of that change redacted the name back out of
// the provider's text by exact substring. Two independent reviews took the same
// shape apart: a name echoed with different casing, different Unicode
// normalization, re-escaped punctuation, a dropped extension, or quoted in part
// defeats an exact match silently, and no amount of normalizing closes the set,
// because the provider decides what it echoes.
//
// So the name is not sent. What is sent instead is the basename of the file on
// our own disk, which is a random identifier this process generated, is already
// on the wire as the SDK's own upload header, and is worth more than a constant
// because it ties a file on the provider's side to a job on ours.
//
// The uploader's filename is still READ here: it decides the declared MIME type
// for a video its phone did not label. Precisely what is claimed, because a
// wider claim would be false: the name is stored in `report_jobs` on purpose
// and it travels with the archived walkthrough. What it no longer does is reach
// the ANALYSIS PROVIDER, which is the one party that can hand it back to us
// inside text this module reports.
function toProviderFileName(videoPath: string): string {
  return path.basename(videoPath);
}

// Gemini's own reason for rejecting a file, made safe to carry in an error
// message. Three decisions, none of them readable from the code.
//
// TWO BOUNDS, NOT ONE, AND THEY BOUND DIFFERENT THINGS. The provider controls
// this text and nothing here has seen its size: MAX_PROVIDER_TEXT bounds the
// WORK, so a pathological response cannot make a whitespace pass allocate
// hundreds of megabytes on a request path where job concurrency is one.
// MAX_REJECTION_REASON_LENGTH bounds the OUTPUT, which is a different question
// and a different number. Collapsing runs first because the bound should be
// spent on words rather than on the newlines of a stack trace.
//
// COLLAPSING IS NOT ONLY FOR READING. This string is written to a structured
// log and a newline inside provider text is how a forged record gets into a
// log that a person greps.
//
// THE ABSENCE IS SPELLED OUT, and it distinguishes two absences. `error` is
// optional on a FAILED file and every field inside it is optional again, so
// "no reason given" and "a reason arrived in a shape this does not read" are
// different facts. `details` is deliberately not rendered: it is an unbounded
// array of untyped objects, and counting it says where to look without putting
// a serialized blob of provider structure into an error message.
const MAX_PROVIDER_TEXT = 4096;
const MAX_REJECTION_REASON_LENGTH = 200;

/**
 * The provider's numeric verdict, or undefined when it sent something that is
 * not one. Read by `describeFileRejection` for the human sentence and by the
 * thrown error for the runner's retry policy, so that the two can never
 * disagree about whether a code arrived.
 */
export function rejectionStatusCode(
  status: FileStatus | undefined,
): number | undefined {
  return typeof status?.code === "number" ? status.code : undefined;
}

export function describeFileRejection(status: FileStatus | undefined): string {
  const code = rejectionStatusCode(status);
  const raw = typeof status?.message === "string" ? status.message : "";
  let message = raw.slice(0, MAX_PROVIDER_TEXT).replace(/\s+/g, " ").trim();
  if (message.length > MAX_REJECTION_REASON_LENGTH) {
    message = `${message.slice(0, MAX_REJECTION_REASON_LENGTH)}...`;
  }

  const details = Array.isArray(status?.details) ? status.details.length : 0;
  const absent =
    details === 0
      ? "no message"
      : `no message, ${details} detail ${details === 1 ? "entry" : "entries"}`;

  if (code === undefined) {
    return message || (details === 0 ? "no reason given" : absent);
  }
  return `status ${code}, ${message || absent}`;
}

export interface AnalyzeVideoInput {
  /** Absolute path to the uploaded video on local disk. */
  videoPath: string;
  /** MIME type as reported by the upload, e.g. "video/quicktime". */
  mimeType: string;
  /**
   * The uploader's original filename. Read for ONE thing now: since the upload
   * gates accept a video its phone did not label, it decides the MIME type
   * declared above. Truncating or normalizing this value changes what is
   * declared for a blank-labelled file.
   *
   * It is not sent anywhere. It used to be the provider's display name as
   * well; `toProviderFileName` above has why that stopped.
   */
  displayName: string;
}

export async function analyzeVideo(
  input: AnalyzeVideoInput,
): Promise<GeminiReportResult> {
  const resolvedMimeType = resolveVideoMimeType(
    input.mimeType,
    input.displayName,
  );
  const providerFileName = toProviderFileName(input.videoPath);
  logger.info(
    { videoPath: input.videoPath, mimeType: resolvedMimeType },
    "Uploading video to Gemini Files API",
  );

  // ONE deadline for the whole call, armed before the first byte moves.
  //
  // EVERY PHASE IS RACED against `expired`, and it is worth being exact about
  // what that buys, because an earlier version of this comment was not and got
  // it backwards.
  //
  // Where the race is the ONLY bound: `files.upload`, whose signal is inert
  // (see the reading below), and the `sleep` between polls, which no signal
  // reaches at all. Where the SDK really would cancel on its own: `files.get`
  // and `generateContent`. So the race is not a backstop on two of the four
  // awaits, it is the whole mechanism.
  //
  // What the race also does is make one hazard UNREACHABLE rather than merely
  // unlikely, and the distinction matters because the hazard is real in the
  // SDK. `includeExtraHttpOptionsToRequestInit` in 2.6.0 does
  // `abortSignal.addEventListener('abort', ...)` and never reads
  // `abortSignal.aborted`, so a signal handed over AFTER the deadline passed
  // wires an internal controller nobody will ever abort and that request goes
  // out unbounded. No phase here can be entered in that state, because every
  // await between phases goes through `race`: an abort during the sleep
  // rejects out of the poll block, and the only code between the last raced
  // await and the next SDK call is synchronous, which a macrotask timer cannot
  // interleave with. Add one unraced await between phases and that guarantee
  // is gone with nothing to say so.
  //
  // The signal still goes to the SDK, and what it buys DIFFERS BY PHASE. Read
  // in 2.6.0's `dist/node` rather than assumed, because the wrong summary here
  // is what makes the race look like belt and braces:
  //
  //   files.get        `getInternal` forwards `config.abortSignal` to the
  //                    request. Cancelled for real.
  //   generateContent  `generateContentInternal` forwards it. Cancelled for
  //                    real.
  //   files.upload     `uploadFile(file, config)` reads `mimeType`, `name` and
  //                    `displayName`, hands `config.httpOptions` to
  //                    `fetchUploadUrl`, and then calls
  //                    `uploader.upload(file, uploadUrl, this)` with NO config
  //                    at all. The signal is never read. INERT.
  //
  // So on the upload the race is not merely the guarantee, it is the ONLY
  // thing that happens: we stop waiting, and the chunked transfer carries on
  // holding its file handle and its socket until it finishes by itself. That
  // is a real cost and it is why the attempt cap matters, but it is bounded by
  // MAX_REPORT_JOB_ATTEMPTS rather than unbounded, and the alternative is a
  // report that hangs for ever. Passing the signal anyway is deliberate: it is
  // part of the documented `UploadFileConfig`, it costs nothing, and it starts
  // working the day the SDK forwards it. `gemini.test.ts` pins the installed
  // version at exactly 2.6.0, so that day arrives as a red test.
  //
  // NOT fixable with `httpOptions.timeout` here: that reaches only
  // `fetchUploadUrl`, not the chunk uploader, and it mutates undici's GLOBAL
  // dispatcher, which would silently change the timeout behaviour of
  // `dropbox-client.ts`. See CLEANUP_TIMEOUT_MS for that trap in full.
  //
  // Separately, and true of all three: the SDK documents the signal as "a
  // client-only operation. Using it to cancel an operation will not cancel the
  // request in the service. You will still be charged usage for any applicable
  // operations." An expired budget stops us waiting; it does not stop Gemini
  // working or billing.
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), ANALYSIS_TIMEOUT_MS);
  // A hung job must not hold a shutting-down process open. Same reason the
  // drain retry in `job-runner.ts` is unref'd. Optional call because the handle
  // is typed as the DOM's `number` in some configurations while Node returns a
  // `Timeout`; measured present on both the real handle and the one vitest's
  // fake timers hand back.
  deadlineTimer.unref?.();

  // ONE listener of OURS, created once rather than per phase or per request.
  // This does not make the signal listener-free: the SDK adds its own listener
  // per request and never removes it, so a full budget retains one per poll
  // request until the call ends, ANALYSIS_TIMEOUT_MS divided by
  // POLL_INTERVAL_MS of them. Racing this one pending promise also retains a
  // reaction record per `race()` call, which is a SECOND growth term the
  // listener count on its own does not describe.
  //
  // Measured rather than assumed to be a problem, on Node 22.22.3 with
  // --expose-gc: 210 B per SDK listener and 313 B per race, and a full budget
  // is about 201 listeners plus about 400 races, so roughly 167 KB held for
  // the duration of ONE call. It is released when the call returns: fifty
  // sequential calls retained 71.9 KB in total afterwards, which is noise
  // rather than fifty times the per-call graph. Node also emits no listener
  // warning for an AbortSignal (probed at 200), so nothing would have told us.
  // Giving every request a child controller to unsubscribe would be complexity
  // bought with nothing.
  //
  // `phase` is read at REJECTION time, not at construction, so this single
  // promise reports whichever phase was running when the budget expired.
  //
  // AND THE ERROR IS BUILT ONCE, at abort, then delivered to every later
  // `race()`. So the phase it carries is right only because no phase can be
  // entered after the abort, which holds solely because every await between
  // phases is raced. That is the same invariant the block above rests on, and
  // it is why `race` is a helper rather than three hand-written races: with
  // the shape written out per site, the day somebody adds a fourth phase the
  // missing race is invisible, and the first symptom is a deadline reporting
  // the PREVIOUS phase's label on the runner's log line.
  let phase: GeminiPhase = "upload";
  const expired = new Promise<never>((_, reject) => {
    deadline.signal.addEventListener(
      "abort",
      () => reject(new GeminiDeadlineError(phase)),
      { once: true },
    );
  });
  // Every SDK call and every sleep goes through here. A helper rather than
  // three hand-written races: with the shape written out three times, the day
  // somebody adds a fourth phase the missing race is invisible, and "is every
  // phase bounded" stops being answerable by reading one line.
  const race = <T>(work: Promise<T>): Promise<T> =>
    Promise.race([work, expired]);

  // The PATH, not the bytes. `UploadFileParameters.file` is `string | Blob`.
  //
  // This used to be `fs.readFileSync` into a Buffer and then `new Blob([buf])`,
  // which copies rather than wraps. multer accepts up to 500MB
  // (`routes/reports.ts`), so a single walkthrough could hold roughly a gigabyte
  // resident on the Standard 2GB instance that is also the web server and the
  // thing answering Render's health check. ADR 0001 predicted it as R3 and it
  // stayed in the code through the async rewrite, because moving the work into a
  // background job changed WHEN it ran, not how much memory it took. It was also
  // a SYNCHRONOUS 500MB read, so it blocked the event loop while it happened.
  //
  // Compression (card 86bb0vkgf) does not remove this: a smaller video read
  // whole is still read whole. Only not reading it does.
  //
  // **Verified against @google/genai 2.6.0, and this is the load-bearing claim
  // no test in this repo can hold.** A string path goes through `fs.open` plus
  // chunked `FileHandle.read` at MAX_CHUNK_SIZE (8MB, and each chunk allocates a
  // Uint8Array plus a Blob COPY of it, so 16MB live per chunk), never a
  // whole-file read. Note 16MB is the per-chunk allocation and NOT the process
  // cost: see ADR 0001 R3 for the measured figure, which is far higher. The Blob branch
  // in the same uploader slices a Blob that is already entirely in memory. The
  // dependency is ranged `^2.6.0`, so a version bump arrives on any install: if
  // a future version normalises a path into a Blob first, the ~1GB regression
  // returns and no test here would catch it, because gemini.test.ts mocks this
  // SDK outright.
  //
  // What stands in for that is a version pin in gemini.test.ts, asserting the
  // installed manifest is exactly 2.6.0, so the bump goes red instead of quiet.
  // Re-read `dist/node`'s uploader, then raise the pin.
  //
  // mimeType stays explicit, and it is not optional. multer's `dest:` writes a
  // random extensionless filename, so the SDK's extension inference yields
  // undefined and `files.upload` throws "Can not determine mimeType". The
  // video/quicktime hazard lives in resolveVideoMimeType, not here.
  //
  // One thing the path branch adds on the wire: the SDK derives an
  // `X-Goog-Upload-File-Name` header from the basename, which the Blob branch
  // omitted. Harmless only because that basename is multer's random hex. Do not
  // give VIDEOS_DIR human-readable filenames without revisiting this.
  //
  // TWO THINGS DEPEND ON THAT NOW, not one. `toProviderFileName` sends the same
  // basename as the display name, so a readable name here would reach the
  // provider twice over and could come back inside the rejection text this
  // module logs and throws. The two producers are multer's `dest:` storage and
  // the manual retry's `randomUUID()`, and `jobs.test.ts` pins the second.
  // BOUNDED BY THE RACE ALONE, and the one exit this whole function cannot
  // clean up after. The `abortSignal` below is inert on this specific call in
  // 2.6.0; the block at the top of this function has the reading that proves
  // it and says why the argument stays anyway.
  //
  // An abort here rejects before `uploadedFile.name` exists, so the `finally`
  // below never runs and the file, if Gemini committed one, is orphaned. That
  // is the same orphan the cleanup block already documents as out of reach,
  // except a deadline makes it reachable on purpose rather than only on a
  // network failure. Two separate reasons the server may finish an upload we
  // walked away from: the transfer is never actually cancelled, and the SDK's
  // own note says cancelling "will not cancel the request in the service"
  // regardless. Deliberately not fixed here: deleting it needs a name we
  // never received, and the resumable upload's session URL, which the SDK does
  // not surface. Gemini expires uploads on its own, so the cost is quota for a
  // while rather than a leak that grows without bound.
  const uploadStartedAt = Date.now();
  let uploadedFile;
  try {
    uploadedFile = await race(
      ai.files.upload({
        file: input.videoPath,
        config: {
          mimeType: resolvedMimeType,
          displayName: providerFileName,
          abortSignal: deadline.signal,
        },
      }),
    );
  } catch (err) {
    // The ONE exit that reaches neither the cleanup block below nor its
    // `clearTimeout`, because that block begins after this await resolves. Not
    // clearing here leaks an armed timer holding this closure for the rest of
    // the budget on every failed upload. It is unref'd, so it cannot hold a
    // shutting-down process open, which is exactly why the leak would never
    // announce itself.
    clearTimeout(deadlineTimer);
    throw err;
  }

  // EVERYTHING THAT CAN THROW WHILE THE UPLOAD EXISTS GOES INSIDE THIS TRY.
  //
  // Four exits sit between the upload and the delete, and none of them used to
  // delete anything: the file reports FAILED, the poll passes its budget, a
  // poll request errors, and `generateContent` errors. The old cleanup sat
  // after `generateContent` and before the response was parsed, so the only
  // covered exits were the parse throws below, under a comment claiming it ran
  // "before any throw below".
  //
  // The `finally` is what makes this exhaustive rather than a list of the exits
  // somebody remembered. It begins the moment the upload RESOLVES, which is the
  // earliest point at which a name exists to delete: an upload that rejects
  // after the server already committed the file is the one orphan this cannot
  // reach, because the name never arrives here. Moving the upload inside the
  // try does not fix that and is not harmless. Measured rather than assumed:
  // the caller's error does survive, because the undefined dereference happens
  // inside the delete's own try and its catch absorbs the TypeError. What you
  // get is a cleanup attempt for a file that was never created and a logged
  // TypeError on every failed upload, with an error handler written for API
  // failures quietly covering a logic mistake.
  //
  // NOTHING INSIDE THE FINALLY MAY THROW, AND NOTHING MAY HANG. A `finally`
  // that throws replaces the error being propagated, and one that never settles
  // means the error is never delivered at all; either way the cause is gone
  // before `job-runner.ts` can log it and send it to Sentry, and the PM-facing
  // message is one fixed sentence regardless. That is why the delete is
  // wrapped, why its own logging is wrapped, and why it carries a deadline.
  //
  // What this does NOT promise is that the file is gone. A delete the API
  // rejects, or one that outruns its deadline, is logged and abandoned, because
  // there is no retry budget here and Gemini expires uploads on its own. The
  // guarantee is that the call is always made and always waited for, not that
  // it always succeeds.
  //
  // The response is read and logged inside the try so that the delete still
  // happens at exactly the point it used to on the success path: after the
  // model answers, before anything parses that answer.
  let text: string | undefined;
  try {
    // INSIDE the try, like everything else that can throw while the upload
    // exists. A logger whose destination has been torn down throws, and out
    // here that would orphan a file on Gemini that nothing will ever delete.
    logger.info(
      { fileName: uploadedFile.name, uploadMs: Date.now() - uploadStartedAt },
      "Video uploaded, polling for ACTIVE state",
    );

    // THE BUDGET IS A TIMER, NOT AN ELAPSED CHECK, AND THE RACE IS WHAT
    // ENFORCES IT.
    //
    // This used to compare `Date.now() - startTime` at the top of the loop,
    // which is a statement about the LOOP rather than about the work. It is
    // evaluated only when control comes back round, so one `files.get` that
    // never settles suspends the await for ever: the comparison never runs,
    // the ten minutes never apply, and because job concurrency is 1 and
    // `job-runner.ts` has no per-job timeout, every queued report waits behind
    // it with the PM watching the analysing stage and no error anywhere.
    //
    // The controller, the timer and the reason the SDK's own signal is not
    // enough now live at the top of this function, because the budget is
    // shared with the upload and the analysis call. The sleep is raced too, or
    // the deadline overshoots by up to one interval.
    phase = "poll";
    const pollStartedAt = Date.now();

    let fileInfo;
    {
      const pollOnce = () =>
        race(
          ai.files.get({
            name: uploadedFile.name!,
            config: { abortSignal: deadline.signal },
          }),
        );

      fileInfo = await pollOnce();

      while (fileInfo.state !== "ACTIVE") {
        if (fileInfo.state === "FAILED") {
          const reason = describeFileRejection(fileInfo.error);
          // LOGGED HERE AS WELL AS THROWN, and the duplication is the point.
          // The runner reports a failure only on the attempt that spends the
          // cap, so without this line the four attempts before it leave no
          // record at all, and a rejection that cleared on a later attempt
          // leaves none ever. `fileInfo.name` is the provider's own generated
          // handle, not ours.
          try {
            logger.error(
              { fileName: uploadedFile.name, reason },
              "Gemini rejected the walkthrough",
            );
          } catch {
            // A logger whose destination has been torn down throws, and an
            // error escaping from here would REPLACE the one below: the run
            // would be reported as a logging failure and the reason this line
            // exists to record would be the thing lost. The cleanup block
            // further down guards its own logging for the same reason.
          }
          throw new GeminiFileRejectedError(
            reason,
            rejectionStatusCode(fileInfo.error),
          );
        }
        await race(sleep(POLL_INTERVAL_MS));
        fileInfo = await pollOnce();
        try {
          logger.info({ state: fileInfo.state }, "File state");
        } catch {
          // Guarded for the same reason as the FAILED branch above, and it is
          // the same failure one poll earlier: this line runs BEFORE the loop
          // re-tests the state it just read, so on the poll that returns FAILED
          // a throwing logger would propagate itself in place of the rejection,
          // and the reason would never be built.
        }
      }
      // NO catch, and that is a result rather than an omission. An earlier
      // version translated an SDK-raised abort into the typed error here, and
      // a mutation battery showed the branch was unreachable: deleting it and
      // widening it both left every test green. The race is why. Our abort
      // listener is registered when `expired` is constructed, before the first
      // request exists, so on abort it rejects ahead of anything the SDK's own
      // cancellation can produce, and the typed error is always what
      // propagates. A branch no test can reach is worse than no branch, because
      // it reads as a guarantee.
      //
      // NO `finally` clearing a timer here either, and that is the change the
      // shared budget makes. The poll used to own a timer that had to be
      // cleared the moment this phase ended, precisely because
      // `generateContent` was unbounded and could legitimately run for
      // minutes. It is bounded now, by this same deadline, so the timer stays
      // armed through it and is cleared once for the whole call in the cleanup
      // block below.
    }

    // Phase durations. These chose the budget above rather than justifying a
    // deferral: with all three bounded, they are what a future re-derivation
    // reads.
    logger.info(
      { pollMs: Date.now() - pollStartedAt },
      "File is ACTIVE, generating content",
    );

    // BOUNDED by whatever is left of the budget. Unlike the upload, this call
    // really does honour the signal (`generateContentInternal` forwards it), so
    // the race here is uniformity rather than the sole bound: it keeps "every
    // await goes through `race`" true, which is the invariant that makes the
    // already-aborted-signal state unreachable and keeps the phase label
    // honest. The reading behind both claims is at the top of this function.
    phase = "analysis";
    const generateStartedAt = Date.now();
    const response = await race(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [
          {
            role: "user",
            parts: [
              {
                fileData: {
                  fileUri: fileInfo.uri!,
                  mimeType: resolvedMimeType,
                },
              },
              { text: SYSTEM_PROMPT },
            ],
          },
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          abortSignal: deadline.signal,
        },
      }),
    );

    text = response.text;
    logger.info(
      { textLength: text?.length, generateMs: Date.now() - generateStartedAt },
      "Received response from Gemini",
    );
  } finally {
    // NOTHING IN HERE MAY THROW, including the logging. The delete's own catch
    // is not sufficient on its own: a logger whose destination has been torn
    // down throws from inside that catch, and the escaping error would be the
    // one the caller sees instead of the real cause.
    //
    // FIRST, and before the delete, because the delete is AWAITED and can take
    // up to CLEANUP_TIMEOUT_MS.
    //
    // The reason is NOT that an armed deadline would abort the delete: the
    // delete carries `AbortSignal.timeout(CLEANUP_TIMEOUT_MS)`, a different
    // signal entirely, so it cannot. An earlier version of this comment said
    // it could, which is the kind of plausible-but-false reason that survives
    // review because nobody re-reads the line below it. The real reason is
    // narrower: clearing after the await leaves the timer armed for the
    // duration of the cleanup, holding this whole closure, and `unref` means
    // that leak can never announce itself.
    //
    // TOGETHER WITH the `clearTimeout` in the upload's catch above, this is
    // the entire guarantee that no timer outlives this call, and the two sites
    // are an ENUMERATION rather than a structure. Verified exhaustive today by
    // walking every exit; the standing hazard is that anything added between
    // the upload's catch and this `try` which can throw or await would leak an
    // armed timer, silently. A single `try { ...whole body... } finally` would
    // make it unfalsifiable instead, and is worth doing the next time this
    // function is opened for another reason.
    //
    // `clearTimeout` cannot throw, so the contract on this block is untouched.
    clearTimeout(deadlineTimer);
    try {
      await ai.files.delete({
        name: uploadedFile.name!,
        config: { abortSignal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
      });
    } catch (err) {
      try {
        logger.warn({ err }, "Failed to delete uploaded Gemini file");
      } catch {
        // A logger that cannot write is not worth losing the caller's error
        // over, and there is nowhere left to report it to.
      }
    }
  }

  if (!text) {
    throw new Error("Empty response from Gemini");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // Do NOT log `err` directly: a JSON.parse SyntaxError message embeds a
    // snippet of the invalid input, which here is raw model output. Log only
    // the error name and the length — enough to diagnose, nothing leaked.
    logger.error(
      {
        errorName: err instanceof Error ? err.name : typeof err,
        textLength: text.length,
      },
      "Gemini returned non-JSON output",
    );
    throw new Error("Gemini returned a malformed response");
  }

  // safeParse (not parse) so the specific failing paths are logged before we
  // throw. The thrown messages are deliberately generic and free of raw model
  // output, and the reason is NOT that they reach the client: this function is
  // only ever called from `report-pipeline.ts`, under `job-runner.ts`, which
  // replaces the message with one fixed sentence before a PM sees it. It logs
  // the real error and sends it to Sentry, though, so a message carrying model
  // output would land in both.
  const validation = GeminiReportResultSchema.safeParse(parsed);
  if (!validation.success) {
    logger.error(
      { issues: validation.error.issues },
      "Gemini response failed schema validation",
    );
    throw new Error("Gemini returned a response in an unexpected shape");
  }

  return validation.data;
}
