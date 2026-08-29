/**
 * The upload cases both gates are driven through, WRITTEN OUT BY HAND.
 *
 * Shared because the front end and the API live in different vitest projects and
 * cannot import one another. Each end iterates this table through its own real
 * seam, so each end is independently pinned to the shared rule: relaxing one
 * consumer turns that consumer's own suite red, and relaxing the shared rule
 * turns both red. One table drives both, which is what makes "the two ends
 * agree" a measured property rather than a hope.
 *
 * DO NOT GENERATE THIS FROM `VIDEO_EXTENSION_MIME_TYPES`. A table built by
 * mapping over the allowlist dies with the allowlist: add `.exe` to the map and
 * every case stays green, because the table would have grown a matching case. A
 * hand-written table is the only kind that can disagree with the code it checks,
 * and disagreeing is the whole job.
 */
export interface VideoUploadCase {
  /** What the file is called. */
  readonly filename: string;
  /** The type label the phone or browser attached, "" when it attached none. */
  readonly label: string;
  /** Whether this file must be taken. */
  readonly accept: boolean;
  /** Why this case is in the table. */
  readonly why: string;
}

export const VIDEO_UPLOAD_CASES: readonly VideoUploadCase[] = [
  {
    filename: "walkthrough.mp4",
    label: "video/mp4",
    accept: true,
    why: "the ordinary case, a labelled video, must keep working",
  },
  {
    filename: "walkthrough.mov",
    label: "video/quicktime",
    accept: true,
    why: "an iPhone walkthrough, labelled, must keep working",
  },
  {
    filename: "walkthrough.mov",
    label: "",
    accept: true,
    why: "the card: an Android picker that filled in no label at all",
  },
  {
    filename: "walkthrough.mov",
    label: "application/octet-stream",
    accept: true,
    why: "the same file once a browser has put it in FormData",
  },
  {
    filename: "walkthrough.mp4",
    label: "binary/octet-stream",
    accept: true,
    why: "the other generic spelling some pickers use",
  },
  {
    filename: "walkthrough.mov",
    label: "application/octet-stream; charset=binary",
    accept: true,
    why: "a parameter suffix must not defeat the generic-label lookup",
  },
  {
    filename: "WALKTHROUGH.MOV",
    label: "application/octet-stream",
    accept: true,
    why: "phones shout their filenames; the extension match is case-insensitive",
  },
  {
    filename: "site walk 2026.08.28.mov",
    label: "",
    accept: true,
    why: "a dotted date must not be read as the extension; the LAST dot wins",
  },
  {
    filename: "прогулка.mov",
    label: "",
    accept: true,
    why: "a non-ascii name is a name, not a problem",
  },
  {
    filename: "walkthrough.3gp",
    label: "",
    accept: true,
    why: "an older Android handset, the fleet's oldest device is the one at risk",
  },
  {
    filename: "notes.txt",
    label: "text/plain",
    accept: false,
    why: "the file a PM picks by mistake is still refused, before the upload",
  },
  {
    filename: "notes.txt",
    label: "",
    accept: false,
    why: "a missing label does not make a text file a video",
  },
  {
    filename: "walkthrough.mov",
    label: "text/plain",
    accept: false,
    why: "busboy's default for a header-less part; refused deliberately, see index.ts",
  },
  {
    filename: "site.zip",
    label: "application/octet-stream",
    accept: false,
    why: "generic label plus an extension we do not take is still a refusal",
  },
  {
    filename: "walkthrough",
    label: "",
    accept: false,
    why: "no label and no extension leaves nothing to judge on",
  },
  {
    filename: "walkthrough.mov.",
    label: "",
    accept: false,
    why: "a trailing dot means there is no extension after it",
  },
  {
    filename: ".mov",
    label: "",
    accept: false,
    why: "a name that is only an extension is not a video called nothing",
  },
  {
    filename: "walkthrough.exe",
    label: "application/octet-stream",
    accept: false,
    why: "the allowlist is an allowlist; this case dies if it is ever generated",
  },
  {
    filename: "walkthrough.constructor",
    label: "application/octet-stream",
    accept: false,
    why: "every object inherits it, so `in` would take this and hand on a function",
  },
  {
    filename: "walkthrough.mkv",
    label: "application/octet-stream",
    accept: false,
    why: "Gemini documents no matroska type; refuse rather than declare a false one",
  },
  {
    filename: "walkthrough.3g2",
    label: "",
    accept: false,
    why: "3GPP2 is not 3GPP; same rule as mkv",
  },
  {
    filename: "walkthrough.mkv",
    label: "video/x-matroska",
    accept: true,
    why: "a LABELLED mkv is untouched by this change; pins the asymmetry we chose",
  },
  {
    filename: "notes.txt",
    label: "videotape/x",
    accept: false,
    why: "the prefix test is video/ and not video, or videotape would pass",
  },
];

/**
 * The labels that mean "this phone did not tell us", written out by hand and
 * asserted to equal `GENERIC_MIME_TYPES` exactly.
 *
 * Iterating the production set only catches a DELETION, and even that by luck.
 * An ADDITION is caught by nothing, which matters because membership here is a
 * decision the module argues for at length: `text/plain` is deliberately out.
 * Same reasoning as the extension pin below, which is why it is repeated.
 */
export const EXPECTED_GENERIC_MIME_TYPES: readonly string[] = [
  "",
  "application/octet-stream",
  "binary/octet-stream",
];

/**
 * The exact `accept` attribute the file input must carry, written out by hand.
 *
 * Both existing assertions compare the attribute to the constant that produced
 * it, so they prove the wiring and never the content: changing the separator or
 * dropping an entry leaves them green.
 */
export const EXPECTED_ACCEPT_ATTRIBUTE =
  "video/*,.mp4,.m4v,.mov,.qt,.avi,.webm,.mpg,.mpeg,.wmv,.flv,.3gp";

/**
 * Every extension the product takes, and the MIME type it must resolve to,
 * WRITTEN OUT BY HAND and asserted to equal `VIDEO_EXTENSION_MIME_TYPES`
 * exactly, in both directions.
 *
 * Without this the coverage is circular: an assertion that iterates the
 * production map and checks each value against itself stays green when an
 * extension is deleted from the map, and green when one is repointed at a
 * different-but-still-supported type. This table is the only thing in the
 * repository that can disagree with that map.
 *
 * Each value here is the container's TRUE type, not merely one Gemini accepts.
 * That is why `.mkv` and `.3g2` are absent rather than mapped to a near neighbour.
 */
export const EXPECTED_EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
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
