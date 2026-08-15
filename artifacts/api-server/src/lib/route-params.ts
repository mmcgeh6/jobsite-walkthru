/**
 * Parsing for ids that arrive in a URL path.
 *
 * Hoisted out of `routes/reports.ts` when `routes/projects.ts` grew its own
 * `:projectId` routes. Two copies of this would drift on the bound, and the
 * bound is the part that matters.
 */

/**
 * Turn a path segment into a usable row id, or null.
 *
 * Rejects anything that is not a run of digits, so `1e2`, `+1`, `0x10` and
 * ` 1` are all refused rather than coerced. Express gives a string here, but
 * the parameter is typed `unknown` because `req.params` is only as trustworthy
 * as the route that matched it.
 */
export function parsePathId(raw: unknown): number | null {
  const value = String(raw);
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  // Postgres int4. Beyond this the query is a guaranteed database error, which
  // would surface as a 500 for what is really a malformed request.
  if (parsed < 1 || parsed > 2147483647) return null;
  return parsed;
}
