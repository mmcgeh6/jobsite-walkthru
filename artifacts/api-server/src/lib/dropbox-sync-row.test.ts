import { describe, expect, it } from "vitest";

import {
  candidateBatchNow,
  instantFromEpochMs,
  mapCandidateRow,
  nullableInstantFromEpochMs,
  mapQueueHealthRow,
} from "./dropbox-sync-row";

describe("instantFromEpochMs", () => {
  it("reads the string pg returns for a numeric column", () => {
    // `pg` hands back `numeric` as a string to avoid losing precision, so the
    // string case is the NORMAL one here rather than a defensive extra.
    expect(instantFromEpochMs("1786567155064", "db_now").toISOString()).toBe(
      "2026-08-12T20:39:15.064Z",
    );
  });

  it("reads the exact shape EXTRACT produces, decimals and all", () => {
    // Measured against a real engine by the PGlite gate, not imagined:
    // `EXTRACT(EPOCH FROM ...)` yields numeric with six decimal places, so the
    // value on the wire is "1786567155064.000000" rather than a bare integer.
    // A parseInt-style conversion would work here and lose the fraction on a
    // clock that has one; Number does not.
    expect(
      instantFromEpochMs("1786567155064.000000", "db_now").toISOString(),
    ).toBe("2026-08-12T20:39:15.064Z");
    expect(
      instantFromEpochMs("1786567155064.789", "db_now").toISOString(),
    ).toBe("2026-08-12T20:39:15.064Z");
  });

  it("reads a plain number too", () => {
    expect(instantFromEpochMs(1786567155064, "db_now").toISOString()).toBe(
      "2026-08-12T20:39:15.064Z",
    );
  });

  it("keeps millisecond precision, which the quiet period is measured in", () => {
    // Truncating to seconds would move every comparison by up to 999ms. The
    // quiet period is minutes, orders of magnitude above that, so it would not
    // break the feature and would make the boundary tests here unreproducible.
    expect(instantFromEpochMs("1786567155064", "db_now").getTime() % 1000).toBe(
      64,
    );
  });

  it("throws on the exact value that took production down", () => {
    // The raw timestamptz text drizzle's parser override returns. Reaching
    // decideSyncEligibility, this produced `input.now.getTime is not a
    // function` every thirty seconds for a day.
    expect(() =>
      instantFromEpochMs("2026-08-12 20:39:15.064+00", "db_now"),
    ).toThrow(/not a plain decimal/);
  });

  it("throws rather than returning an Invalid Date", () => {
    // The whole reason this function exists. An Invalid Date compares false
    // against everything, so returning one would make every report ineligible
    // for ever with no error: silent starvation instead of a loud stop.
    for (const bad of [undefined, null, {}, [], true, new Date()]) {
      expect(() => instantFromEpochMs(bad, "db_now")).toThrow(TypeError);
    }
  });

  it("names the column, so a failure says which statement produced it", () => {
    expect(() => instantFromEpochMs({}, "report_updated_at")).toThrow(
      /report_updated_at/,
    );
  });

  it("refuses a number a Date cannot hold", () => {
    // 8.64e15 is the last representable instant; one more is an Invalid Date.
    expect(() => instantFromEpochMs(8.64e15 + 1, "db_now")).toThrow(
      /outside the range/,
    );
    expect(instantFromEpochMs(8.64e15, "db_now").getTime()).toBe(8.64e15);
  });

  it("refuses NaN and Infinity, which Number() produces from junk", () => {
    // Text is rejected by shape before Number ever sees it; a raw number has
    // no shape to check, so the finite guard is what catches Infinity. Two
    // different guards, asserted separately so neither can be deleted quietly.
    expect(() => instantFromEpochMs("not a number", "db_now")).toThrow(
      /not a plain decimal/,
    );
    expect(() => instantFromEpochMs(Infinity, "db_now")).toThrow(
      /not a finite number/,
    );
    expect(() => instantFromEpochMs(NaN, "db_now")).toThrow(
      /not a finite number/,
    );
  });
});

describe("nullableInstantFromEpochMs", () => {
  it("passes a real SQL NULL through, because a missing anchor is a real answer", () => {
    expect(nullableInstantFromEpochMs(null, "behind_since")).toBeNull();
  });

  it("does NOT treat an absent column as null", () => {
    // pg returns null for a SQL NULL and never undefined, so the two are
    // distinguishable and mean different things: undefined means somebody
    // renamed the alias. Folding it into null would read a typo as "no
    // anchor", the one value the ceiling rule can never fire on, and the
    // report would starve for ever. This test pinned the wrong behaviour
    // until review caught it.
    expect(() => nullableInstantFromEpochMs(undefined, "behind_since")).toThrow(
      /not in the row at all/,
    );
  });

  it("still refuses a bad non-null value", () => {
    // Without this, a null-tolerant column becomes the hole where a bad value
    // is quietly read as "absent" and the ceiling never fires.
    expect(() =>
      nullableInstantFromEpochMs("2026-08-12 20:39:15+00", "behind_since"),
    ).toThrow(TypeError);
  });

  it("converts a present value identically", () => {
    expect(
      nullableInstantFromEpochMs(
        "1786567155064",
        "behind_since",
      )?.toISOString(),
    ).toBe("2026-08-12T20:39:15.064Z");
  });
});

describe("mapCandidateRow", () => {
  /**
   * The row shape a real Postgres actually produces, taken from the PGlite gate
   * rather than invented: numeric arrives as a string with six decimal places,
   * integers arrive as numbers, and the naive columns are already epoch
   * milliseconds because the statement extracted them.
   */
  const row = {
    report_id: 11,
    report_revision: 13,
    project_id: 8,
    report_updated_at_ms: "1786567155064.000000",
    behind_since_ms: "1786567149616.000000",
    dropbox_path: null,
    project_name: "Willow Bend East",
    permanent_failures: 0,
    transient_failures: 0,
    synced_revision: 12,
    synced_layout_version: "renderer-that-drew-the-delivered-file",
    // DIFFERENT from `project_name` above, deliberately, and it is the only
    // reason this fixture can tell a correct mapper from one that read
    // `project_name` into `syncedProjectName`. Equal strings make those two
    // indistinguishable, and the confusion is real enough that the runner and
    // the store each spend a paragraph warning about it. This is also the state
    // the column exists for: the jobsite has been renamed since the delivery.
    synced_project_name: "Willow Bend",
    delivery_description_vouched: true,
  };

  it("converts both timestamps to the instants they name", () => {
    const mapped = mapCandidateRow(row);
    expect(mapped.reportUpdatedAt.toISOString()).toBe(
      "2026-08-12T20:39:15.064Z",
    );
    expect(mapped.behindSince?.toISOString()).toBe("2026-08-12T20:39:09.616Z");
  });

  it("produces values the runner can do arithmetic on", () => {
    // The assertion that was missing. `as Date` satisfies every type check and
    // fails exactly here, which is what production did every thirty seconds.
    //
    // Number.isFinite and an exact value, NOT `typeof x.getTime() === "number"`:
    // an Invalid Date answers getTime() with NaN, whose typeof IS "number", so
    // the weaker spelling passes on the one value that would silently make
    // every report ineligible for ever. Caught in review, not by reading.
    const mapped = mapCandidateRow(row);
    expect(Number.isFinite(mapped.reportUpdatedAt.getTime())).toBe(true);
    expect(mapped.reportUpdatedAt.getTime()).toBe(1786567155064);
    expect(Number.isFinite(mapped.behindSince!.getTime())).toBe(true);
    expect(mapped.behindSince!.getTime()).toBe(1786567149616);
  });

  it("carries the rest of the row through unchanged", () => {
    expect(mapCandidateRow(row)).toMatchObject({
      reportId: 11,
      reportRevision: 13,
      projectId: 8,
      dropboxPath: null,
      projectName: "Willow Bend East",
      permanentFailures: 0,
      transientFailures: 0,
      syncedRevision: 12,
      syncedLayoutVersion: "renderer-that-drew-the-delivered-file",
      // The axis this fixture's two different names exist to separate. Left
      // out, a mapper that read `project_name` into both fields passed every
      // assertion here.
      syncedProjectName: "Willow Bend",
    });
  });

  it("carries a never-delivered set through as nulls, not as undefined", () => {
    // The state every report is in before its first upload, and the state EVERY
    // report was in on the deploy that added these columns. The runner compares
    // this pair against the post-render read to decide there is nothing worth
    // sending, so a null arriving as `undefined` would compare equal to nothing
    // and make every report look like it had something new. `toMatchObject`
    // cannot see this: it passes on a missing key, which is exactly the shape
    // being ruled out here.
    const mapped = mapCandidateRow({
      ...row,
      synced_revision: null,
      synced_layout_version: null,
      synced_project_name: null,
    });
    expect(mapped.syncedRevision).toBe(null);
    expect(mapped.syncedLayoutVersion).toBe(null);
    expect(mapped.syncedProjectName).toBe(null);
    expect("syncedLayoutVersion" in mapped).toBe(true);
    expect("syncedProjectName" in mapped).toBe(true);
  });

  it("refuses a vouched flag the statement stopped selecting", () => {
    // THE WORST FAILURE DIRECTION IN THIS FILE. The runner requires this flag
    // to settle, so anything that makes a dropped alias FALSY makes every
    // candidate read unvouched: nothing ever settles, and the sweeper
    // re-renders and overwrites the general contractor's entire delivered
    // archive every thirty seconds, for ever, under a green suite.
    // `Boolean(undefined)`, `undefined as boolean` and `?? false` all do
    // exactly that.
    const { delivery_description_vouched: _dropped, ...withoutFlag } = row;
    // The SPECIFIC message, not just the column name. Both refusals in this
    // converter name the column, so asserting the name alone cannot tell the
    // dropped-alias guard from the type guard below it, and a battery proved
    // that: deleting the `undefined` branch left this assertion green because
    // the type check threw next and said the column name too. The two states
    // are different faults with different causes, and the message is the only
    // thing that separates them.
    expect(() => mapCandidateRow(withoutFlag)).toThrow(
      /delivery_description_vouched was not in the row at all/,
    );
  });

  it("refuses a NULL vouched flag rather than reading it as not-vouched", () => {
    // Not the usual reflex, and it is deliberate. The expression producing this
    // column is built to be TOTAL: `IS NOT NULL` and `IS NOT DISTINCT FROM` are
    // both two-valued. A null here means somebody rewrote it into a form with
    // three-valued logic, which is a fact about the STATEMENT rather than about
    // this row, so it fails loudly instead of silently disabling every settle.
    expect(() =>
      mapCandidateRow({ ...row, delivery_description_vouched: null }),
    ).toThrow(/delivery_description_vouched should be a boolean, got null/);
  });

  it("refuses the truthy junk a coercing mapper would have accepted", () => {
    // `Boolean("false")` is true, which would vouch for a description nothing
    // vouched for: the exact wrong answer this column was added to prevent,
    // arriving through the mapper.
    for (const bad of ["false", "true", 0, 1, "", "t"]) {
      expect(() =>
        mapCandidateRow({ ...row, delivery_description_vouched: bad }),
      ).toThrow(/delivery_description_vouched/);
    }
  });

  it("carries a real boolean through in both directions", () => {
    // The positive control. Without it every assertion above is satisfied by a
    // converter that throws on everything.
    expect(
      mapCandidateRow({ ...row, delivery_description_vouched: true })
        .deliveryDescriptionVouched,
    ).toBe(true);
    expect(
      mapCandidateRow({ ...row, delivery_description_vouched: false })
        .deliveryDescriptionVouched,
    ).toBe(false);
  });

  it("throws when the statement stops selecting a delivered column", () => {
    // A dropped alias is not a null, and the difference decides what reaches
    // the client. Read as "nothing delivered" it would upload on every tick for
    // ever; read as a throw it stops the tick and says which column went.
    for (const column of [
      "synced_revision",
      "synced_layout_version",
      "synced_project_name",
    ]) {
      // Deleted from a copy rather than destructured out with a computed key,
      // which TypeScript refuses on an object literal with no index signature.
      const withoutColumn: Record<string, unknown> = { ...row };
      delete withoutColumn[column];
      expect(() => mapCandidateRow(withoutColumn)).toThrow(
        new RegExp(`${column} was not in the row at all`),
      );
    }
  });

  it("allows a null anchor, because the runner reports that case", () => {
    expect(mapCandidateRow({ ...row, behind_since_ms: null }).behindSince).toBe(
      null,
    );
  });

  it("throws if the statement ever hands back a raw timestamp again", () => {
    // A regression in the SQL half rather than the JS half: drop the EXTRACT
    // and the column comes back as drizzle's raw string.
    expect(() =>
      mapCandidateRow({
        ...row,
        report_updated_at_ms: "2026-08-12 20:39:15.064+00",
      }),
    ).toThrow(/report_updated_at/);
  });
});

describe("candidateBatchNow", () => {
  it("uses the database clock when there are rows", () => {
    expect(
      candidateBatchNow([{ db_now_ms: "1786567155064.000000" }]).toISOString(),
    ).toBe("2026-08-12T20:39:15.064Z");
  });

  it("falls back to the process clock only when the batch is empty", () => {
    // Honest rather than a guess: an empty batch is the idle path and the
    // runner returns before reading this.
    const before = Date.now();
    const now = candidateBatchNow([]).getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it("throws rather than silently falling back when a row has no clock", () => {
    // The dangerous middle case. Falling back here would compare the database's
    // timestamps against the process clock, which is the skew this whole area
    // exists to keep out.
    expect(() => candidateBatchNow([{ report_id: 11 }])).toThrow(/db_now/);
  });
});

describe("values Number() accepts but a database never sends", () => {
  // Found in review, verified by probe. Number is not a decimal parser: every
  // one of these is finite, so an isFinite-only guard reads them as instants.
  it.each([
    ["", "empty column"],
    ["   ", "whitespace"],
    ["\n", "a newline"],
    ["0x10", "hex"],
    ["1e3", "scientific notation"],
  ])("refuses %o (%s) rather than reading it as 1970", (bad) => {
    expect(() => instantFromEpochMs(bad, "db_now")).toThrow(
      /not a plain decimal/,
    );
  });

  it("names why 1970 would be the dangerous answer, in both directions", () => {
    // Documenting the stake the assertions above protect: an empty db_now
    // makes settledFor hugely negative and nothing is ever eligible again; an
    // empty updated_at makes it hugely positive and the report uploads
    // mid-edit. Neither throws anywhere downstream.
    expect(Number("")).toBe(0);
    expect(new Date(Number("")).getUTCFullYear()).toBe(1970);
  });

  it("still accepts the fraction EXTRACT really emits", () => {
    expect(() =>
      instantFromEpochMs("1786567155064.000000", "db_now"),
    ).not.toThrow();
    expect(() => instantFromEpochMs("-1786567155064", "db_now")).not.toThrow();
  });
});

describe("columns that are not timestamps", () => {
  const row = {
    report_id: 11,
    report_revision: 13,
    project_id: 8,
    report_updated_at_ms: "1786567155064.000000",
    behind_since_ms: "1786567149616.000000",
    dropbox_path: null,
    project_name: "Willow Bend",
    permanent_failures: 0,
    transient_failures: 0,
    synced_revision: null,
    synced_layout_version: null,
    synced_project_name: null,
    delivery_description_vouched: false,
  };

  it("refuses a missing id instead of carrying NaN into the claim", () => {
    // NaN travels: `WHERE report_id = NaN` matches nothing, and the tick
    // reports a lost race rather than a broken statement.
    const { report_id: _omitted, ...withoutId } = row;
    expect(() => mapCandidateRow(withoutId)).toThrow(/report_id/);
  });

  it("refuses a missing project name, which would name a folder 'undefined'", () => {
    // Not cosmetic: the project name is half the Dropbox folder name, so this
    // would create `undefined-8` in the client's own storage and report success.
    const { project_name: _omitted, ...withoutName } = row;
    expect(() => mapCandidateRow(withoutName)).toThrow(/project_name/);
  });

  it("refuses a behind_since column that is absent rather than null", () => {
    // Absent means somebody renamed the alias. Reading it as "no anchor" is
    // the one value the ceiling can never fire on, so the report would starve.
    const { behind_since_ms: _omitted, ...withoutAnchor } = row;
    expect(() => mapCandidateRow(withoutAnchor)).toThrow(/behind_since/);
  });

  it("still accepts a real SQL NULL anchor", () => {
    expect(mapCandidateRow({ ...row, behind_since_ms: null }).behindSince).toBe(
      null,
    );
  });

  it("refuses a dropbox_path that is neither text nor null", () => {
    expect(() => mapCandidateRow({ ...row, dropbox_path: 7 })).toThrow(
      /dropbox_path/,
    );
  });
});

describe("whole-number columns get the same plain-decimal rule", () => {
  const row = {
    report_id: 11,
    report_revision: 13,
    project_id: 8,
    report_updated_at_ms: "1786567155064.000000",
    behind_since_ms: "1786567149616.000000",
    dropbox_path: null,
    project_name: "Willow Bend",
    permanent_failures: 0,
    transient_failures: 0,
    synced_revision: null,
    synced_layout_version: null,
    synced_project_name: null,
    delivery_description_vouched: false,
  };

  it.each(["", "   ", "0x10", "1e3", "1.5"])(
    "refuses report_id %o, which Number() would accept",
    (bad) => {
      // These decide which report is uploaded and which folder it lands in, so
      // the exemption an earlier version of wholeNumber gave itself mattered.
      expect(() => mapCandidateRow({ ...row, report_id: bad })).toThrow(
        /report_id/,
      );
    },
  );

  it("still accepts an integer sent as text, which pg does for bigint", () => {
    expect(mapCandidateRow({ ...row, report_id: "11" }).reportId).toBe(11);
  });
});

describe("mapQueueHealthRow", () => {
  const row = () => ({
    head_report_id: "7",
    head_behind_since_ms: "1787900000000.123",
    head_synced_at_ms: "1787800000000.500",
    oldest_report_id: "7",
    oldest_synced_at_ms: "1787800000000.500",
    behind_count: "6",
    serviceable_count: "4",
    undeliverable_count: "0",
    now_ms: "1787900600000.456",
  });

  it("converts the two counts, which arrive as bigint TEXT", () => {
    // `count(*)` is bigint and `pg` hands bigint over as a string rather than
    // risk losing precision above 2^53. `as number` compiles here, does not
    // throw, and makes `serviceableCount + 1` evaluate to "41": the alarm then
    // reports a queue depth that is a lie, in a shape nothing downstream can
    // catch because it never becomes NaN.
    const mapped = mapQueueHealthRow(row());

    expect(mapped.serviceableCount).toBe(4);
    expect(typeof mapped.serviceableCount).toBe("number");
    expect(mapped.undeliverableCount).toBe(0);
  });

  it("converts the id and the anchor to the values the alarm will report", () => {
    // The converted VALUES, not only their null-preservation. `head_report_id`
    // is typed `number` on the alarm payload and arrives as driver text, and
    // the anchor becomes the operator-facing duration. Asserting only that a
    // null stays null leaves `as number` and `as Date` both alive.
    const mapped = mapQueueHealthRow(row());

    expect(mapped.headReportId).toBe(7);
    expect(typeof mapped.headReportId).toBe("number");
    expect(mapped.headBehindSince?.getTime()).toBe(1787900000000);
    expect(mapped.headSyncedAt?.getTime()).toBe(1787800000000);
    expect(mapped.behindCount).toBe(6);
  });

  it("converts the clock, fraction and all", () => {
    // `EXTRACT(EPOCH FROM now()) * 1000` keeps Postgres's sub-millisecond
    // fraction, so the value is not a whole number. Routing it through the
    // whole-number converter would reject the ordinary case outright.
    expect(mapQueueHealthRow(row()).now.getTime()).toBe(1787900600000);
  });

  it("keeps a NEVER DELIVERED report's last delivery as null, on both heads", () => {
    // The ordinary case for the alarm that matters most: during an outage the
    // oldest report has never been delivered, so `synced_at` is null. A
    // mutation proved this unguarded, because every fixture here supplied a
    // value. Read non-nullably it throws, the watchdog's own catch swallows the
    // throw, and the monitor is dead in exactly the incident it exists for.
    const mapped = mapQueueHealthRow({
      ...row(),
      head_synced_at_ms: null,
      oldest_synced_at_ms: null,
    });

    expect(mapped.headSyncedAt).toBeNull();
    expect(mapped.oldestSyncedAt).toBeNull();
  });

  it("keeps a never-delivered OLDEST report readable when the head has been delivered", () => {
    // The two are independent: the serviceable head can have been delivered
    // while the oldest report in the whole population never has.
    const mapped = mapQueueHealthRow({
      ...row(),
      oldest_report_id: "11",
      oldest_synced_at_ms: null,
    });

    expect(mapped.oldestReportId).toBe(11);
    expect(mapped.oldestSyncedAt).toBeNull();
    expect(mapped.headSyncedAt).not.toBeNull();
  });

  it("keeps a missing anchor as null rather than inventing an instant", () => {
    const mapped = mapQueueHealthRow({
      ...row(),
      head_behind_since_ms: null,
    });

    expect(mapped.headBehindSince).toBeNull();
  });

  it("keeps an empty queue as null, which is the ordinary state", () => {
    const mapped = mapQueueHealthRow({
      ...row(),
      head_report_id: null,
      head_behind_since_ms: null,
    });

    expect(mapped.headReportId).toBeNull();
  });

  it("throws when the statement returns NO row, rather than reporting a healthy queue", () => {
    // The statement is written to return one row always, including when
    // nothing is behind. If it is ever edited into one that can return none,
    // `rows[0]` is undefined and every field reads undefined: the watchdog
    // would then see an empty queue for ever, on a queue it can no longer see.
    // The watchdog swallows its own failures, so this throw is what makes that
    // edit loud instead of silent.
    expect(() => mapQueueHealthRow(undefined)).toThrow(/returned no row/);
  });

  it("throws when a column is dropped from the statement, per column", () => {
    // `undefined` means the alias is gone, which is a different fault from a
    // SQL NULL and must not be folded into one: read as "no anchor" or "empty
    // queue", a renamed alias would look like a healthy queue for ever.
    for (const column of [
      "head_report_id",
      "head_behind_since_ms",
      "head_synced_at_ms",
      "oldest_report_id",
      "oldest_synced_at_ms",
      "behind_count",
      "serviceable_count",
      "undeliverable_count",
      "now_ms",
    ]) {
      const broken: Record<string, unknown> = row();
      delete broken[column];

      expect(() => mapQueueHealthRow(broken)).toThrow();
    }
  });

  it("refuses a count that is not a plain decimal", () => {
    // Same rule the rest of this module enforces. `Number("")` is 0 and
    // `Number("0x10")` is 16, both finite, both wrong.
    expect(() =>
      mapQueueHealthRow({ ...row(), serviceable_count: "" }),
    ).toThrow();
    expect(() =>
      mapQueueHealthRow({ ...row(), undeliverable_count: "0x10" }),
    ).toThrow();
  });
});
