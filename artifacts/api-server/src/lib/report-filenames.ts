/**
 * Filename helpers for generated report PDFs.
 *
 * There are three distinct names in play and they are deliberately different.
 * The third, the path inside the client's Dropbox, lives with the sweeper in
 * `dropbox-sync-runner.ts` (`dropboxRelativePdfPath`) because it is frozen into
 * a database column and carries the project id, which is a concern of that
 * feature rather than of this module. It reuses `slugifyProjectName` below.
 *
 *  - the STORAGE key (what the file is called on disk / in a bucket) must be
 *    unique per report, because two reports for the same project would otherwise
 *    resolve to the same path and the second would silently overwrite the first.
 *  - the DOWNLOAD name (what the browser saves the file as) stays pretty and
 *    project-based, because that is what the person downloading the report sees.
 *
 * The database's `pdfPath` remains the source of truth for where a file lives;
 * these helpers only decide what to name it. Keeping them pure and free of any
 * database or filesystem access is what makes them unit-testable.
 */

/**
 * Slugify a project name for use in a filename. Returns an empty string when the
 * input has no characters that survive sanitization — callers must handle that
 * case rather than interpolating the result directly.
 *
 * The sanitization rules match the original inline logic exactly (strip anything
 * outside `[a-zA-Z0-9-_ ]`, collapse whitespace runs to `-`, lowercase) so that
 * existing names slugify identically. The only addition is trimming leading and
 * trailing `-`, so a name like `"— 136 30th"` yields `136-30th`, not `-136-30th`.
 */
export function slugifyProjectName(projectName: string | null): string {
  return (projectName ?? "")
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .replace(/\s+/g, "-")
    .toLowerCase()
    .replace(/^-+|-+$/g, "");
}

/**
 * Storage filename for a report's PDF. Always unique per report id, even when
 * two reports share a project name or the name sanitizes to nothing. Leading
 * with the id guarantees uniqueness regardless of what the name does, and keeps
 * the file greppable by report.
 */
export function pdfStorageFilename(
  reportId: number,
  projectName: string | null,
): string {
  const slug = slugifyProjectName(projectName);
  return slug
    ? `report-${reportId}-${slug}-site-readiness.pdf`
    : `report-${reportId}-site-readiness.pdf`;
}

/**
 * Human-facing filename offered to the browser on download. Falls back to the
 * report id when the project name has no usable characters. This preserves
 * today's pretty download name for the normal case.
 */
export function pdfDownloadFilename(
  reportId: number,
  projectName: string | null,
): string {
  const slug = slugifyProjectName(projectName);
  return slug
    ? `${slug}-site-readiness.pdf`
    : `report-${reportId}-site-readiness.pdf`;
}

/**
 * The longest a jobsite name may contribute to one Dropbox path segment.
 *
 * Dropbox caps a path component at 255 characters and nothing upstream bounds
 * the name: `new_project_name` in `openapi.yaml` is a bare string with no
 * maxLength, the route does not check it, and `projects.name` is `text`. A PM
 * pasting a 600 character name would otherwise freeze a permanently invalid
 * path into a stored column, which stays broken even after somebody shortens
 * the name, because nothing recomputes.
 *
 * IT LIVES BESIDE `slugifyProjectName` BECAUSE TWO CALLERS MUST AGREE. A
 * report's PDF folder and its walkthrough's folder are both
 * `<slug>-<projectId>`, built in different modules, and they are read side by
 * side by whoever goes looking in the client's account for the footage behind a
 * report. Two copies of this number would drift the first time either was
 * tuned, and the drift is silent: the two folders simply stop matching.
 */
export const MAX_SLUG_SEGMENT = 100;
