/**
 * The video MIME rules, in their own module because `gemini.ts` cannot be
 * imported without a provider key.
 *
 * `gemini.ts` throws at module load when `GEMINI_API_KEY` is unset, which is
 * right for the client and wrong for a pure string function the runner also
 * needs: the runner records the label it sent when a walkthrough is refused,
 * and importing the client to get it would make the whole job runner refuse to
 * load without a key. Re-exported from `gemini.ts`, so every existing import
 * site still resolves.
 */
import {
  normalizeMimeType,
  videoMimeTypeForFilename,
} from "@workspace/video-upload";
import { logger } from "./logger";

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
