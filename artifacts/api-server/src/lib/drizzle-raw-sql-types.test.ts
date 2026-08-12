import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";

/**
 * What `db.execute()` hands back for a temporal column, measured against the
 * installed drizzle rather than assumed.
 *
 * This is the test that was missing when the Dropbox sweeper shipped. The store
 * read timestamps out of hand written SQL, cast them `as Date`, and the runner
 * called `.getTime()`; drizzle's driver returns them as strings, so the sweeper
 * threw on its first candidate and delivered nothing for a day. The cast is not
 * a conversion, and no type checker or SQL-level gate can see the difference.
 *
 * A characterization test, deliberately: it pins a DEPENDENCY'S behaviour, not
 * ours. Its job is to go red on a drizzle bump that changes the contract
 * `dropbox-sync-row.ts` is written against, whether the change is a fix or a
 * regression. If it fails, read the new behaviour and update both files
 * together; do not delete it to get green.
 *
 * No database. drizzle calls `client.query(config, params)`, so a stub client
 * captures the exact object production's `pg` receives, and the parser is then
 * invoked with the arguments `pg` itself would pass. Constructing the predicate
 * by hand instead would test this file against itself.
 */

const OID = {
  DATE: 1082,
  TIMESTAMP: 1114,
  TIMESTAMPTZ: 1184,
  INTERVAL: 1186,
  NUMERIC: 1700,
} as const;

async function captureQueryConfig(): Promise<{
  types?: { getTypeParser: (oid: number, format: string) => unknown };
}> {
  let captured: Record<string, unknown> | null = null;
  const stubClient = {
    async query(config: Record<string, unknown>) {
      captured = config;
      return { rows: [], fields: [], rowCount: 0 };
    },
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = drizzle(stubClient as any);
  await db.execute(sql`SELECT now() AS db_now`);

  if (!captured) throw new Error("drizzle never called the client");
  return captured;
}

describe("what db.execute() returns for a temporal column", () => {
  it("hands pg its own type parser rather than leaving the default in place", async () => {
    const config = await captureQueryConfig();
    expect(config.types).toBeDefined();
  });

  it.each([
    ["timestamptz, which is what now() returns", OID.TIMESTAMPTZ],
    ["timestamp, which every column in this schema is", OID.TIMESTAMP],
    ["date", OID.DATE],
  ])("returns %s as a string, NOT a Date", async (_label, oid) => {
    const config = await captureQueryConfig();
    const parse = config.types!.getTypeParser(oid, "text") as (
      v: string,
    ) => unknown;

    const parsed = parse("2026-08-12 20:39:15.064+00");

    expect(typeof parsed).toBe("string");
    expect(parsed).not.toBeInstanceOf(Date);
    // The assertion the sweeper needed and nobody wrote. Stated as the
    // capability rather than the type, because it is the missing capability
    // that produced the production error text.
    expect(
      typeof (parsed as { getTime?: unknown })?.getTime === "function",
    ).toBe(false);
  });

  it("reproduces the production error text exactly", async () => {
    const config = await captureQueryConfig();
    const parse = config.types!.getTypeParser(OID.TIMESTAMPTZ, "text") as (
      v: string,
    ) => { getTime: () => number };

    const now = parse("2026-08-12 20:39:15.064+00");

    // "input.now.getTime is not a function", as logged in production every
    // thirty seconds between 2026-08-11 and 2026-08-12.
    expect(() => now.getTime()).toThrow(/getTime is not a function/);
  });

  it("leaves numeric alone, which is why the fix selects epoch milliseconds", async () => {
    const config = await captureQueryConfig();
    const parse = config.types!.getTypeParser(OID.NUMERIC, "text") as (
      v: string,
    ) => unknown;

    // Not overridden by drizzle, so this is pg's own behaviour: numeric comes
    // back as a string to preserve precision, and `Number` is exact well beyond
    // the range milliseconds since 1970 occupies. That is the whole reason the
    // statements now send a number across instead of a formatted instant.
    expect(parse("1786567155064")).toBe("1786567155064");
    expect(Number(parse("1786567155064"))).toBe(1786567155064);
  });

  it("also strings interval, so a future duration read has the same trap", async () => {
    const config = await captureQueryConfig();
    const parse = config.types!.getTypeParser(OID.INTERVAL, "text") as (
      v: string,
    ) => unknown;

    expect(typeof parse("01:00:00")).toBe("string");
  });
});
