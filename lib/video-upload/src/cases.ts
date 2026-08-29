/**
 * The upload cases both gates are driven through, WRITTEN OUT BY HAND.
 *
 * Shared because the front end and the API live in different vitest projects and
 * cannot import one another. Each end iterates this table through its own real
 * seam, so relaxing one end alone turns the OTHER package's suite red. That is
 * the acceptance criterion "the two ends agree, proven by a test that would fail
 * if only one of them were changed".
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
];
