import { describe, expect, it } from "vitest";

import {
  candidateBatchNow,
  instantFromEpochMs,
  mapCandidateRow,
  nullableInstantFromEpochMs,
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
    // quiet period is 120000ms, so it would not break the feature and would
    // make the boundary tests here unreproducible.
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
    ).toThrow(/not a finite number/);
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
    expect(() => instantFromEpochMs("not a number", "db_now")).toThrow(
      /not a finite number/,
    );
    expect(() => instantFromEpochMs(Infinity, "db_now")).toThrow(
      /not a finite number/,
    );
  });
});

describe("nullableInstantFromEpochMs", () => {
  it("passes null through, because a missing anchor is a real answer", () => {
    expect(nullableInstantFromEpochMs(null, "behind_since")).toBeNull();
    expect(nullableInstantFromEpochMs(undefined, "behind_since")).toBeNull();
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
    project_name: "Willow Bend",
    permanent_failures: 0,
    transient_failures: 0,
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
    const mapped = mapCandidateRow(row);
    expect(typeof mapped.reportUpdatedAt.getTime()).toBe("number");
    expect(typeof mapped.behindSince?.getTime()).toBe("number");
  });

  it("carries the rest of the row through unchanged", () => {
    expect(mapCandidateRow(row)).toMatchObject({
      reportId: 11,
      reportRevision: 13,
      projectId: 8,
      dropboxPath: null,
      projectName: "Willow Bend",
      permanentFailures: 0,
      transientFailures: 0,
    });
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
