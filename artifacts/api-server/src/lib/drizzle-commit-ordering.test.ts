import { describe, it, expect, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";

/**
 * THE LIBRARY BEHAVIOUR `report-pipeline.ts` BETS A CLIENT'S SCREENSHOTS ON.
 *
 * That file decides whether to delete a report's picture directory by asking
 * whether the transaction CALLBACK finished, and treats "the callback finished
 * and the transaction still rejected" as a commit whose outcome is unknown.
 * The whole guarantee rests on three properties of drizzle's `transaction`
 * that are its implementation detail, not its documented API:
 *
 *   1. the callback is invoked EXACTLY ONCE, with no retry loop. A driver that
 *      re-ran the callback on a serialization failure would run the pipeline's
 *      inserts twice and set the state from a run that was then discarded.
 *   2. `commit` is issued only AFTER the callback returns. If it were issued
 *      before, or interleaved, the last statement in the callback would no
 *      longer mean "only the commit is left".
 *   3. a failing `commit` REJECTS the `transaction()` call. If it resolved,
 *      the pipeline would mark the save committed and the bug would be the
 *      other way round: a report recorded as saved that never was.
 *
 * None of the three is visible to `report-pipeline`'s own tests, because those
 * supply a fake `db`. A fake proves the pipeline reacts correctly to a shape;
 * this proves the shape is the one the real library produces. Both are needed,
 * and this is the half that a dependency bump can break silently: drizzle is
 * ranged in this package, so a minor release that added a retry would leave the
 * pipeline suite green and the guarantee gone.
 *
 * The client here is a stub rather than a database because the properties being
 * pinned are about ORDER and COUNT, which a recorder answers exactly and a real
 * connection only answers incidentally.
 */

interface Recorded {
  sql: string;
}

function stubClient(onQuery?: (sql: string) => void) {
  const statements: Recorded[] = [];
  const client = {
    query: vi.fn(async (config: { text?: string } | string) => {
      const sql = typeof config === "string" ? config : (config.text ?? "");
      statements.push({ sql });
      onQuery?.(sql);
      return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
    }),
  };
  return { client, statements };
}

const sqlTexts = (statements: Recorded[]) =>
  statements.map((s) => s.sql.trim().toLowerCase());

describe("drizzle's node-postgres transaction, as report-pipeline.ts relies on it", () => {
  it("runs the callback exactly once and issues commit only after it returns", async () => {
    const { client, statements } = stubClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = drizzle(client as any);

    const callback = vi.fn(async () => {
      // What the callback observed at the moment it ran. Captured rather than
      // asserted afterwards, because afterwards `commit` has been issued and
      // the ordering question is no longer answerable.
      return sqlTexts(statements);
    });

    const seenInsideCallback = await db.transaction(callback);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(seenInsideCallback).toContain("begin");
    expect(seenInsideCallback).not.toContain("commit");
    expect(sqlTexts(statements)).toEqual(["begin", "commit"]);
  });

  it("rejects when the commit fails, rather than resolving", async () => {
    const { client } = stubClient((sql) => {
      if (sql.trim().toLowerCase() === "commit") {
        throw new Error("Connection terminated unexpectedly");
      }
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = drizzle(client as any);

    let callbackFinished = false;
    const call = db.transaction(async () => {
      callbackFinished = true;
      return "value the caller never receives";
    });

    await expect(call).rejects.toThrow();

    // The exact shape the pipeline reads: the callback DID finish, and the
    // transaction still rejected. A state assigned on the callback's last line
    // is set; one assigned after the await is not.
    expect(callbackFinished).toBe(true);
  });

  it("does not re-run the callback when the commit fails", async () => {
    const { client } = stubClient((sql) => {
      if (sql.trim().toLowerCase() === "commit") {
        throw new Error("Connection terminated unexpectedly");
      }
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = drizzle(client as any);

    const callback = vi.fn(async () => undefined);
    await expect(db.transaction(callback)).rejects.toThrow();

    // A retry would run the pipeline's inserts a second time, and the second
    // run's state would be the one the catch reads.
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("does not run the callback at all when begin fails", async () => {
    const { client } = stubClient((sql) => {
      if (sql.trim().toLowerCase() === "begin") {
        throw new Error("Connection terminated unexpectedly");
      }
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = drizzle(client as any);

    const callback = vi.fn(async () => undefined);
    await expect(db.transaction(callback)).rejects.toThrow();

    // Nothing was sent, so nothing landed, and the pipeline's initial state is
    // the correct one to delete on.
    expect(callback).not.toHaveBeenCalled();
  });
});
