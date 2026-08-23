import { GoogleGenAI } from "@google/genai";
import { z } from "zod/v4";
import { logger } from "./logger";
import { SITE_STATUSES } from "./status-vocabulary";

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long a freshly uploaded video may stay in PROCESSING, and how often to
 * ask. Exported so `gemini.test.ts` can DERIVE its fake-clock advance from the
 * budget instead of restating it. That coupling is the point: with the number
 * written out in both places, lowering the cap passes the suite, and a one
 * minute cap abandons every walkthrough Gemini needs longer than a minute to
 * process, which is the large-video case this budget exists for. ADR 0001
 * records the cap as well, and that copy is prose rather than a second source
 * of truth.
 */
export const POLL_TIMEOUT_MS = 10 * 60 * 1000;
export const POLL_INTERVAL_MS = 3000;

// Re-exported so existing importers of this module are unchanged. It LIVES in
// gemini-errors.ts, which imports no SDK, because `job-runner.ts` reads it
// under test factories that mock this module away. See that file.
export { GeminiPollTimeoutError } from "./gemini-errors";
import { GeminiPollTimeoutError } from "./gemini-errors";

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
const SUPPORTED_VIDEO_MIME_TYPES = new Set([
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
 */
export function resolveVideoMimeType(received: string): string {
  // Drop any parameter suffix (e.g. "video/webm; codecs=vp9") — browsers may
  // send one, and it would otherwise miss the supported-set match and fall back.
  const normalized = received.split(";")[0].trim().toLowerCase();
  const resolved = MIME_ALIASES[normalized] ?? normalized;
  if (SUPPORTED_VIDEO_MIME_TYPES.has(resolved)) {
    return resolved;
  }
  logger.warn(
    { receivedMimeType: received },
    "Unrecognized video MIME type, falling back to video/mp4",
  );
  return FALLBACK_VIDEO_MIME_TYPE;
}

// Gemini's file displayName is capacity-limited and the uploader's original
// filename is browser-controlled and unbounded, so clamp it (and cover an empty
// name) before it reaches the API.
const MAX_DISPLAY_NAME_LENGTH = 255;

export function toDisplayName(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) {
    return "walkthrough-video";
  }
  return trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

export interface AnalyzeVideoInput {
  /** Absolute path to the uploaded video on local disk. */
  videoPath: string;
  /** MIME type as reported by the upload, e.g. "video/quicktime". */
  mimeType: string;
  /** The uploader's original filename, used only as a Gemini display name. */
  displayName: string;
}

export async function analyzeVideo(
  input: AnalyzeVideoInput,
): Promise<GeminiReportResult> {
  const resolvedMimeType = resolveVideoMimeType(input.mimeType);
  logger.info(
    { videoPath: input.videoPath, mimeType: resolvedMimeType },
    "Uploading video to Gemini Files API",
  );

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
  const uploadStartedAt = Date.now();
  const uploadedFile = await ai.files.upload({
    file: input.videoPath,
    config: {
      mimeType: resolvedMimeType,
      displayName: toDisplayName(input.displayName),
    },
  });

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
    // Handing the SDK an `abortSignal` is necessary but NOT sufficient, and
    // the gap is the whole reason this is a race. Read
    // `includeExtraHttpOptionsToRequestInit` in @google/genai 2.6.0: it does
    // `abortSignal.addEventListener('abort', ...)` and never reads
    // `abortSignal.aborted`. A listener added to a signal that has ALREADY
    // aborted never fires, so a signal handed over after the deadline passed
    // wires an internal controller nobody will ever abort and the request goes
    // out unbounded. The deadline would then fail to fire in exactly the case
    // this exists for: it expires during the three second sleep, and the very
    // next request is the poisoned one.
    //
    // So the signal still goes to the SDK, because that is what cancels a live
    // request and frees its socket, and the race is what guarantees OUR
    // liveness whatever the SDK does with it. The sleep is raced too, or the
    // deadline overshoots by up to one interval.
    //
    // ONE listener of OURS, created once outside the loop rather than per
    // iteration. Note this does not make the signal listener-free: the SDK adds
    // its own listener per request and never removes it, so a full budget
    // retains one per request until the phase ends, so POLL_TIMEOUT_MS divided
    // by POLL_INTERVAL_MS of them. Measured rather
    // than assumed to be a problem: Node emits no listener warning for an
    // AbortSignal, and the controllers are released with the phase, so giving
    // every request a child controller to unsubscribe would be complexity
    // bought with nothing.
    const pollStartedAt = Date.now();
    const pollDeadline = new AbortController();
    const pollTimer = setTimeout(() => pollDeadline.abort(), POLL_TIMEOUT_MS);
    // A hung job must not hold a shutting-down process open. Same reason the
    // drain retry in `job-runner.ts` is unref'd. Optional call because the
    // handle is typed as the DOM's `number` in some configurations while Node
    // returns a `Timeout`; measured present on both the real handle and the
    // one vitest's fake timers hand back.
    pollTimer.unref?.();

    let fileInfo;
    try {
      const pollExpired = new Promise<never>((_, reject) => {
        pollDeadline.signal.addEventListener(
          "abort",
          () => reject(new GeminiPollTimeoutError()),
          { once: true },
        );
      });
      const pollOnce = () =>
        Promise.race([
          ai.files.get({
            name: uploadedFile.name!,
            config: { abortSignal: pollDeadline.signal },
          }),
          pollExpired,
        ]);

      fileInfo = await pollOnce();

      while (fileInfo.state !== "ACTIVE") {
        if (fileInfo.state === "FAILED") {
          throw new Error("Gemini file processing failed");
        }
        await Promise.race([sleep(POLL_INTERVAL_MS), pollExpired]);
        fileInfo = await pollOnce();
        logger.info({ state: fileInfo.state }, "File state");
      }
      // NO catch, and that is a result rather than an omission. An earlier
      // version translated an SDK-raised abort into the typed error here, and
      // a mutation battery showed the branch was unreachable: deleting it and
      // widening it both left every test green. The race is why. Our abort
      // listener is registered when `pollExpired` is constructed, before the
      // first request exists, so on abort it rejects ahead of anything the
      // SDK's own cancellation can produce, and the typed error is always what
      // propagates. A branch no test can reach is worse than no branch, because
      // it reads as a guarantee.
    } finally {
      // Cleared the moment the poll phase ends, NOT in the cleanup `finally`
      // below: left armed it would still be counting during
      // `generateContent`, which is unbounded and can legitimately run for
      // minutes. `clearTimeout` cannot throw, so the contract on that block is
      // untouched. Nothing else goes in here, and the duration is logged on
      // the success path below rather than here, because a logger that cannot
      // write would otherwise replace the typed error and the runner would
      // read a retryable timeout as a terminal failure and delete the video.
      clearTimeout(pollTimer);
    }

    // Phase durations, so the bounds still missing from `files.upload` and
    // `generateContent` can be chosen from production data rather than
    // guessed. Deferring those bounds is only defensible while this exists.
    logger.info(
      { pollMs: Date.now() - pollStartedAt },
      "File is ACTIVE, generating content",
    );

    const generateStartedAt = Date.now();
    const response = await ai.models.generateContent({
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
      },
    });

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
