// The three values findings and reports are both graded against, agreed with the
// client, who explicitly declined any further flags.
//
// This module is deliberately free of imports. It is consumed by gemini.ts and
// pdf-generator.ts, neither of which opens a database connection, and pulling
// `@workspace/db` in here would drag a Postgres pool into both of them and into
// their tests. The query that audits stored values lives in
// status-vocabulary-audit.ts for exactly that reason.
export const SITE_STATUSES = [
  "NOT READY",
  "PARTIALLY READY",
  "COMPLETE",
] as const;

export type SiteStatus = (typeof SITE_STATUSES)[number];
