import path from "path";

/**
 * Resolve which stored screenshot file a request is allowed to read.
 *
 * Given a report's OWN findings and a requested filename, return the stored
 * `screenshotPath` of the finding that owns that file, or `null` if none does.
 *
 * The authorization property lives in the caller's contract: pass only the
 * findings that belong to the requesting report (a query scoped by reportId).
 * Matching is by basename against each finding's stored path, so a request can
 * never resolve to a file recorded under a different report — even now that
 * screenshots share positional names (`frame_1.jpg`, `frame_2.jpg`, ...) across
 * reports. The previous implementation scanned every report's directory and
 * served the first filename match, which leaked one report's frames to another.
 *
 * Returning the stored path (not a path rebuilt from the untrusted filename) is
 * deliberate: the served path is one this server wrote, never one the client
 * supplied.
 */
export function resolveOwnedScreenshotPath(
  findings: ReadonlyArray<{ screenshotPath: string | null }>,
  filename: string,
): string | null {
  for (const finding of findings) {
    if (
      finding.screenshotPath &&
      path.basename(finding.screenshotPath) === filename
    ) {
      return finding.screenshotPath;
    }
  }
  return null;
}
