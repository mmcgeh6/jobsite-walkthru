/**
 * What counts as a walkthrough video, decided in ONE place because both ends of
 * the upload have to agree and they share nothing else.
 *
 * The front end (`home.tsx`) and the API (`reports.ts` multer fileFilter) both
 * used to read the type label the phone attached to the file, and nothing else.
 * Several Android pickers and some desktop browsers hand over a `.mov` with the
 * label blank or set to `application/octet-stream`, so a real walkthrough was
 * refused and the PM was told their video is not a video.
 *
 * This module runs in a BROWSER as well as in Node, so it imports nothing. In
 * particular not `node:path`: `path.extname(".mov")` returns "" by the dotfile
 * rule while a naive slice returns "mov", and the two ends must not disagree
 * about a case that obscure.
 */

/**
 * Strip a parameter suffix and normalise case, e.g. `video/webm; codecs=vp9` to
 * `video/webm` and `VIDEO/MP4` to `video/mp4`.
 *
 * `video-mime.ts` does this too, and calls THIS function rather than repeating it.
 * Two normalisers that can drift is exactly the duplication the single list
 * exists to prevent: if the gate accepted a parameterised label the resolver did
 * not recognise, a file would be taken at the door and mislabelled at analysis.
 *
 * `toLowerCase`, never `toLocaleLowerCase`: under a Turkish locale the latter
 * maps `I` to a dotless `ı`, so `VIDEO/MP4` would stop matching.
 */
export function normalizeMimeType(received: string): string {
  return received.split(";")[0].trim().toLowerCase();
}

/**
 * Labels that mean "this phone did not tell us", as opposed to a label that is
 * positively wrong. Only these fall through to the extension.
 *
 * The empty string is reachable only on the FRONT END, where `File.type` really
 * is "" for a file the OS could not classify. It cannot reach the API: a browser
 * substitutes `application/octet-stream` for a blank-typed File in FormData, and
 * busboy defaults a part carrying no Content-Type header to `text/plain`
 * (`busboy/lib/types/multipart.js:293`, overwritten at :326 only when the header
 * is present).
 *
 * `text/plain` is deliberately NOT here, so a part with no Content-Type header
 * is still refused. No browser produces that shape, so it costs a PM nothing,
 * and treating a positively declared text type as "missing" would throw away the
 * one signal there is. Decided rather than inherited.
 */
export const GENERIC_MIME_TYPES: ReadonlySet<string> = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
]);

/**
 * The containers a PM's phone or desktop produces, and the MIME type each one
 * should be DECLARED as when the label is missing.
 *
 * Every value here must be a member of `SUPPORTED_VIDEO_MIME_TYPES` in
 * `video-mime.ts`, and `video-upload.test.ts` fails if one is not. That closure is
 * load-bearing rather than tidy: this map feeds `resolveVideoMimeType`, so a
 * value outside the supported set would change what is declared for files that
 * work today.
 *
 * The rule that decides membership: an extension may only map to its OWN
 * container, written in Gemini's vocabulary. That vocabulary is not the
 * registered type, and the difference matters when reading this list. A .mov is
 * registered `video/quicktime` and Gemini calls the same container `video/mov`;
 * `MIME_ALIASES` in video-mime.ts exists precisely to translate between them. So
 * `mov: "video/mov"` is the same container under another name, which is allowed,
 * while `mkv: "video/mp4"` would be a DIFFERENT container, which is not.
 *
 * `.mkv` and `.3g2` are therefore ABSENT: Gemini documents no matroska type and
 * no 3GPP2 type, so the only way to include them would be to declare matroska as
 * mp4 and 3GPP2 as 3GPP, both different containers. Those files are refused
 * at the door with a clear message instead, because accepting a file we can only
 * mislabel is precisely the "move the failure downstream" this card exists to
 * stop: it was refused before, and queuing it to fail after a 500MB upload and
 * an analysis attempt is a worse answer than refusing it.
 *
 * A LABELLED `.mkv` still behaves exactly as it does today, accepted and sent as
 * mp4 by the resolver's fallback. That asymmetry is pre-existing, not introduced
 * here, and is carded separately.
 */
export const VIDEO_EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/mov",
  qt: "video/mov",
  avi: "video/avi",
  webm: "video/webm",
  mpg: "video/mpg",
  mpeg: "video/mpeg",
  wmv: "video/wmv",
  flv: "video/x-flv",
  "3gp": "video/3gpp",
};

/**
 * At least one character before the final dot, so a name that is ONLY an
 * extension (".mov") is refused rather than read as a video called nothing.
 * A trailing dot ("walk.mov.") is refused for the same reason: there is no
 * extension after it.
 *
 * No `s` and no `m` flag, both load-bearing: `.` must not cross a newline and
 * `$` must mean end of input. One consequence is a known and deliberate
 * disagreement between the ends. A browser percent-encodes CR and LF in the
 * multipart filename while busboy decodes only `filename*`, so a name carrying
 * a newline is refused here and would arrive at the API as the encoded text.
 * It fails CLOSED, on a name no camera produces, so it is recorded rather than
 * handled.
 */
const EXTENSION_PATTERN = /^.+\.([A-Za-z0-9]+)$/;

/**
 * The largest walkthrough this product accepts, in bytes.
 *
 * ONE CONSTANT FOR TWO GATES THAT MUST AGREE. The multer `fileSize` limit in
 * `routes/reports.ts` refuses an upload above this, and the Dropbox archiver
 * refuses to send one above it. Written as a literal in the route until the
 * archiver needed the same number, at which point two copies would have drifted
 * the first time either was tuned: an upload ceiling raised without the archive
 * ceiling means the footage a PM successfully uploads is silently never
 * archived, which is the direction nothing would report.
 *
 * It lives here rather than in the API package because this module is already
 * the one place that answers "what counts as an uploadable walkthrough", and
 * both ends read it.
 *
 * 500MB against a 10GB disk: see `storage-paths.ts` for what else shares that
 * volume, and `failed-video-retention.ts` for what happens when it fills.
 */
export const MAX_WALKTHROUGH_BYTES = 500 * 1024 * 1024;

/**
 * A byte count as a person reads it: whole mebibytes, suffixed "MB".
 *
 * A FUNCTION rather than the expression inlined at its one call site, and that
 * is deliberate. `Math.round` here is not cosmetic, and a module-level constant
 * cannot be driven with an input, so with the arithmetic inlined the rounding
 * was untestable: at today's ceiling the division is exact, rounded and
 * unrounded produce the identical "500MB", and a mutation run confirmed that
 * deleting the round left the whole suite green under a docblock asserting it
 * mattered. Given an input, the round dies with its own test.
 *
 * The unit is MEBIbytes, matching `error-handler.ts`'s photo ceiling, so a
 * ceiling authored in decimal renders about 5% below what a phone's file
 * browser reports. Author ceilings in MiB and the two agree.
 */
export function mibLabel(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))}MB`;
}

/**
 * The upload ceiling as a person reads it, so a screen cannot disagree with the
 * gate that enforces it.
 *
 * Three surfaces state this number to a project manager and all three typed it
 * by hand, which meant the ceiling could be retuned while every one of them
 * kept saying the old number, including the copy a PM reads at the exact moment
 * the upload was refused.
 *
 * TWO of the three derive from this, not three: the dropzone hint and the API's
 * refusal message. The How To page still writes the number as a literal,
 * because the guide's label scan matches on text a screen paints and a template
 * expression paints no literal to match. It is not unprotected: `how-to.test.tsx`
 * compares that quote against this constant, so a retune sends the guide red
 * rather than leaving it lying. Different mechanism, same guarantee.
 */
export const MAX_WALKTHROUGH_LABEL = mibLabel(MAX_WALKTHROUGH_BYTES);

/**
 * A byte count rounded UP to whole mebibytes, for a file that was REFUSED.
 *
 * Not a duplicate of `mibLabel`, and the difference is the point. `mibLabel`
 * rounds, which is right for a ceiling: 500MB is what the product calls the
 * limit everywhere. Applied to the offending file it lies in the one band
 * where the recovery is easiest. Any refused file under 500.5 MiB rounds to
 * "500MB", so the refusal reads "exceeds the 500MB upload limit. This one is
 * 500MB", which tells a project manager their file is both over the limit and
 * exactly at it.
 *
 * Rounding up, every refused file above the boundary reports a number strictly
 * greater than the limit's label. The literal boundary byte still reports 500
 * against 500 and is left alone: no camera produces a file of exactly
 * MAX_WALKTHROUGH_BYTES, and rewording the API's refusal for one unreachable
 * byte is churn.
 *
 * MEBIbytes, like `mibLabel`, so the two numbers in one sentence share a unit.
 * That is about 5% below what a phone's own file browser reports for the same
 * file, and it is the right trade here: the number exists to be compared
 * against this product's ceiling, not against iOS Files.
 */
export function ceilMibLabel(bytes: number): string {
  return `${Math.ceil(bytes / (1024 * 1024))}MB`;
}

/**
 * What a project manager is told when their walkthrough is too big, written
 * once because two packages have to say it.
 *
 * The API returns this from `error-handler.ts` when multer raises
 * LIMIT_FILE_SIZE, and the upload screen shows it when it refuses a file
 * before sending. They were the same sentence typed twice until this constant
 * existed, which held only until the ceiling was next retuned or the wording
 * softened, with nothing going red in between.
 *
 * NO TRAILING PERIOD, deliberately, and `video-upload.test.ts` fails if one
 * appears. The screen writes a second sentence after this one and supplies the
 * separator itself; a period added here would render as two.
 *
 * Rejected: sharing a structured code and the number instead, letting each
 * surface write its own prose. That is the right shape for a product with more
 * than one language or a per-account limit. This one has neither, and the
 * seam would cost the property the shared string exists to give.
 */
export const OVERSIZED_WALKTHROUGH_MESSAGE = `Video exceeds the ${MAX_WALKTHROUGH_LABEL} upload limit`;

/**
 * Whether an upload is too big to send, asked the way the SERVER asks it.
 *
 * `>`, and matching the server exactly is the whole reason this is a named
 * function rather than an inline comparison. multer 2.3 hands busboy
 * `fileSize + 1` (`lib/make-middleware.js`), and busboy emits `limit` when a
 * part's running total reaches that, so the server accepts a file whose length
 * is exactly the ceiling and refuses one byte over. multer 2.2 passed the
 * limit through unchanged, which is why this was `>=` until then.
 *
 * A client that disagrees in one direction refuses a file the server would
 * take; in the other it lets a file upload in full over jobsite cellular and
 * be refused on arrival, the exact failure the client-side check exists to
 * remove. `reports-video-upload-gate.test.ts` drives a real multer at a tiny
 * limit and is the only instrument that goes red if a dependency bump moves
 * that comparison.
 *
 * Deliberately NOT part of `isAcceptableVideoUpload`. That predicate answers
 * "is this a video", it is shared with the API's fileFilter, and
 * `compression-lab.tsx` calls it to accept exactly the oversized walkthroughs
 * it exists to measure. Folding size in there looks like tidying and would
 * disable the instrument.
 */
export function isOversizedWalkthrough(bytes: number): boolean {
  return bytes > MAX_WALKTHROUGH_BYTES;
}

/** The lowercased extension of a filename, or null when it has none we accept. */
export function videoExtensionOf(filename: string): string | null {
  const match = EXTENSION_PATTERN.exec(filename.trim());
  if (!match) {
    return null;
  }
  const extension = match[1].toLowerCase();
  // Object.hasOwn, never `in`: every object inherits "constructor", "toString"
  // and the rest, so `"constructor" in map` is true and a file called
  // walkthrough.constructor would be accepted, with videoMimeTypeForFilename
  // then handing a FUNCTION to the Gemini call as its MIME type.
  return Object.hasOwn(VIDEO_EXTENSION_MIME_TYPES, extension)
    ? extension
    : null;
}

/** The MIME type a filename's extension implies, or null when it implies none. */
export function videoMimeTypeForFilename(filename: string): string | null {
  const extension = videoExtensionOf(filename);
  return extension === null ? null : VIDEO_EXTENSION_MIME_TYPES[extension];
}

/**
 * Both gates ask this, and only this.
 *
 * A label that says `video/` is accepted exactly as before. A label that says
 * nothing falls through to the extension. A label that says something else is
 * refused whatever the name, because a wrong label is not a missing one.
 *
 * This is NOT a content check and never was: the label is a client-supplied
 * multipart header, so a text file renamed `walkthrough.mov` is accepted here,
 * as it already is today when a caller declares it `video/mp4`. The gate refuses
 * the file a person picked by mistake. What protects the pipeline is that it
 * fails safely on bytes it cannot read.
 *
 * Takes an object rather than two positional strings on purpose: both arguments
 * are strings, so a swapped call would compile and run, and only a test would
 * catch it.
 */
export function isAcceptableVideoUpload({
  filename,
  mimeType,
}: {
  filename: string;
  mimeType: string;
}): boolean {
  const normalized = normalizeMimeType(mimeType);
  if (normalized.startsWith("video/")) {
    return true;
  }
  if (!GENERIC_MIME_TYPES.has(normalized)) {
    return false;
  }
  return videoExtensionOf(filename) !== null;
}

/**
 * The `accept` attribute for the file input, built from the same list.
 *
 * `video/*` stays FIRST, and the extensions are added after it rather than
 * instead of it. That ordering is the floor: whatever a given picker does with
 * the rest, this is never narrower than the attribute the input carried before.
 *
 * WHAT IS NOT KNOWN, and must not be read as known. `accept` is a filter the OS
 * dialog offers rather than a rule it enforces, and the reason for listing
 * extensions is that on Android the dialog also HIDES: it filters on the OS's
 * own type determination, which is the determination failing for exactly the
 * files this module exists to accept. Whether the extension tokens change that
 * is UNVERIFIED. Chromium resolves each `.ext` through Android's MimeTypeMap
 * into the chooser intent, so they may resolve to types `video/*` already
 * covers and change nothing, and there is a long-standing report that only the
 * first entry filters at all. Nothing in this repository can measure it: it
 * needs one run on a real handset. Until that happens, treat the picker half of
 * this card as unproven and the two gates below as the part that is known to
 * work (they are what the drag-and-drop and desktop paths use, and what every
 * test drives).
 */
export const VIDEO_ACCEPT_ATTRIBUTE = [
  "video/*",
  ...Object.keys(VIDEO_EXTENSION_MIME_TYPES).map((ext) => `.${ext}`),
].join(",");
