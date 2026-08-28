/**
 * Which database an operator script is about to write to.
 *
 * Its own module because BOTH scripts need it and neither should import the
 * other: `seed-users.ts` creates accounts and `set-password.ts` replaces
 * passwords, and the one thing they share is that running either against the
 * wrong database is the mistake worth making loud.
 */
/**
 * Which database this is about to write to, with the credentials stripped.
 *
 * Returns the placeholder unless the URL has a real authority component. That is
 * not defensive padding: `new URL("postgresql:user:pw@host/db")` (a scheme with
 * no `//`) parses as an opaque path, leaving `host` empty and putting the
 * PASSWORD in `pathname`, so returning `${host}${pathname}` would print the
 * database password to stdout, which on Render is captured into log aggregation.
 */
export function describeTarget(databaseUrl: string | undefined): string {
  try {
    const url = new URL(databaseUrl ?? "");
    if (!url.host) return "(unparseable DATABASE_URL)";
    return `${url.host}${url.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}
