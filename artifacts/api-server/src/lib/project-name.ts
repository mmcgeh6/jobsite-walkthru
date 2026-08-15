/**
 * The one place a jobsite name is measured and normalised.
 *
 * Hoisted out of `routes/reports.ts`, which had the only copy while creating a
 * jobsite during an upload was the only way to name one. `PATCH /projects/:id`
 * is a second way, and two copies of a length bound drift: the upload's would
 * stay at 120 while the rename's became whatever the person writing it
 * remembered, and nothing would fail.
 */

/**
 * A jobsite name has to fit in a filename. `report-filenames.ts` slugifies it
 * into `report-<id>-<slug>-site-readiness.pdf`, and most filesystems cap a
 * single name at 255 bytes. 120 leaves room for the id and the suffix while
 * being far longer than any real name ("Perry's - Cypress Wood - Bldg 2" is
 * 31).
 */
export const MAX_PROJECT_NAME_LENGTH = 120;

export type ProjectNameResult =
  | { ok: true; name: string }
  | { ok: false; error: string };

/**
 * Normalise and check a jobsite name, returning the value to STORE.
 *
 * Trimming happens before measuring and the trimmed value is what callers
 * persist. Both halves are load-bearing:
 *
 *  - measuring the raw string would let 120 leading spaces through as a name,
 *  - storing the raw string would then feed `slugifyProjectName` a value whose
 *    surrounding whitespace collapses, so the row and the filename would
 *    disagree about what the jobsite is called.
 *
 * A name that is empty or whitespace only is refused rather than accepted and
 * rendered as "Unnamed Project" by the PDF: that fallback exists for rows that
 * predate this check, not as a thing a PM can deliberately create.
 */
export function normaliseProjectName(raw: unknown): ProjectNameResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "Project name is required" };
  }
  const name = raw.trim();
  if (name.length === 0) {
    return { ok: false, error: "Project name is required" };
  }
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    return {
      ok: false,
      error: `Project name must be ${MAX_PROJECT_NAME_LENGTH} characters or fewer`,
    };
  }
  // Control characters. This function is the single gate for a value that
  // reaches the PDF cover, a filename slug, the picker, and the log line the
  // rename designates as the only record of the old name, and it validated
  // LENGTH only.
  //
  // The two that matter are measured rather than imagined. A NUL byte reaches
  // Postgres, which refuses it in text, so a 400-class input becomes a 500:
  // confirmed against production, where a name carrying one answered
  // "500 Failed to rename project" before this check existed. A newline forges
  // lines in the log under a pretty printer.
  //
  // Tested on the TRIMMED value on purpose: a name that is only a tab already
  // reads as empty above, so what is left to catch is a control character in
  // the MIDDLE, which trimming never reaches.
  //
  // Written with escapes rather than literal bytes, deliberately. An earlier
  // attempt at this check was silently dropped by the editing tooling, which
  // strips control characters from a patch, and it shipped in a commit that
  // claimed it existed. Production is what caught that.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return {
      ok: false,
      error: "Project name cannot contain control characters",
    };
  }
  return { ok: true, name };
}
