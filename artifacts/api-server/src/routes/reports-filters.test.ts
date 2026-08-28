import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the query GET /api/reports builds from its four
// filter parameters, and the 400s that keep a malformed request from becoming a
// wrong answer.
//
// It needs its own harness rather than reusing reports-ownership.test.ts,
// because that one records which COLUMNS a condition compares and never the
// values bound to them. Column names alone cannot tell `project_id = 3` from
// `project_id = "3"`, and that distinction is the entire product of this
// change: the whole reason for validating against the generated zod schema is
// that it coerces, so a test blind to the bound value would pass just as
// happily against a middleware that validated and threw the result away.
//
// Every filter failure here is silent in production. A dropped WHERE returns
// 200 with too many rows. A filter applied to the wrong column returns 200 with
// the wrong rows. Neither raises anything a log would show.

let queryResults: unknown[][] = [];
let queryIndex = 0;
// Every builder call, tagged with its table and a full rendering of its
// condition including bound values.
const builderCalls: string[] = [];

// Renders a drizzle condition as readable text, values included.
//
// Shapes confirmed by probing drizzle 0.45.2 directly rather than assumed:
// eq() returns an SQL object whose queryChunks interleave StringChunks holding
// the operator text (objects with a `value` array), the operands, and the
// mock's tagged columns. A bound value arrives as a bare primitive, which is
// what makes it distinguishable from both.
const describeCondition = (condition: unknown): string => {
  const chunks = (condition as { queryChunks?: unknown[] } | undefined)
    ?.queryChunks;
  if (!Array.isArray(chunks)) return "";
  return chunks
    .map((chunk) => {
      if (chunk !== null && typeof chunk === "object") {
        const col = (chunk as { __col?: unknown }).__col;
        if (typeof col === "string") return col;
        // A StringChunk: the literal SQL between operands (" = ", " ilike ",
        // " is null", " desc").
        const value = (chunk as { value?: unknown }).value;
        if (Array.isArray(value)) return value.join("");
        // A nested SQL object, which is what and() produces.
        return describeCondition(chunk);
      }
      // A bound value. The type is carried into the tag deliberately: a number
      // renders as 3 and a string as '3', so a regression from coerced to raw
      // is visible in the assertion rather than requiring a separate check.
      //
      // Quoted by hand rather than with JSON.stringify, which would escape
      // backslashes and put a second layer of them into every LIKE-escaping
      // assertion below. Those tests are ABOUT backslashes; rendering them
      // doubled makes the expected value unreadable and unreviewable.
      return typeof chunk === "string" ? `'${chunk}'` : String(chunk);
    })
    .join("")
    .trim();
};

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
vi.mock("../lib/frame-extractor", () => ({
  getVideoDuration: vi.fn(),
  // Returns null: "the file carried no date", which is the pre-card
  // behaviour and keeps these tests asserting what they were written for.
  getVideoCreationDate: vi.fn(async () => null),
  extractFrame: vi.fn(),
}));
// Resolves the renderer's real shape, not `undefined`. These four files do
// NOT mock ensure-fresh-pdf, so the real one runs and reads
// `outcome.omittedPhotos`. A bare `vi.fn()` resolves undefined, that read
// throws, the render catch swallows it, and the test passes on the
// stale-file fallback instead of the path it means to exercise. Nothing
// typechecks a mock factory, so nothing would have said so.
vi.mock("../lib/pdf-generator", () => ({
  generatePdf: vi.fn(async () => ({ omittedPhotos: [] })),
}));

vi.mock("@workspace/db", async () => {
  // The two constants below come from the REAL schema rather than a copy.
  // `@workspace/db` itself throws without a database and opens a pool, which
  // is why this factory exists; its `./schema` subpath does neither, so the
  // values can be imported instead of retyped. A literal here cannot be
  // checked by anything: nothing typechecks a mock factory, and a stale copy
  // does not crash, it just makes every test in this file agree with itself
  // about a threshold the product no longer uses.
  const schema = await import("@workspace/db/schema");
  const fakeTable = (table: string, columns: string[]) =>
    Object.fromEntries([
      ["__table", table],
      ...columns.map((c) => [c, { __col: `${table}.${c}` }]),
    ]) as Record<string, never>;

  const reportsTable = fakeTable("reports", [
    "id",
    "createdBy",
    "projectId",
    "createdAt",
    "overallStatus",
    "pdfPath",
  ]);
  const findingsTable = fakeTable("findings", ["id", "reportId"]);
  const usersTable = fakeTable("users", ["id", "name"]);
  const projectsTable = fakeTable("projects", ["id", "name"]);
  const reportJobsTable = fakeTable("report_jobs", ["id", "status"]);

  const BUILDER_METHODS = [
    "select",
    "selectDistinct",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "limit",
    "groupBy",
    "orderBy",
    "set",
    "update",
    "insert",
  ];

  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of BUILDER_METHODS) {
    c[m] = (...args: unknown[]) => {
      const target = (args[0] as { __table?: string } | undefined)?.__table;
      let tag = m;
      if (target) tag += `:${target}`;
      // A join puts its condition second; where/orderBy put theirs first.
      // orderBy takes several, so every argument is rendered, which is what
      // makes the id tiebreaker assertable rather than invisible.
      const conditions = (target ? args.slice(1) : args)
        .map(describeCondition)
        .filter((text) => text !== "");
      if (conditions.length > 0) tag += `:${conditions.join(",")}`;
      // .where(undefined) is how "no filters at all" reaches drizzle, and it
      // has to stay distinguishable from a where that was never called.
      else if (m === "where") tag += ":<none>";
      builderCalls.push(tag);
      return c;
    };
  }
  c.then = (resolve: (v: unknown) => void) =>
    resolve(queryResults[queryIndex++] ?? []);

  return {
    // The route reads a finding's alternate frames alongside its findings, so a
    // fake without this table makes eq()/inArray() compare undefined and every
    // detail request 500s. Columns only: no test here asserts on frames, and
    // the availability logic is pinned in frame-availability.test.ts against
    // the real function rather than through a fake that would answer whatever
    // its fixture invented.
    findingFrameCandidatesTable: fakeTable("finding_frame_candidates", [
      "findingId",
      "expiresAt",
    ]),
    db: {
      select: (...args: unknown[]) => c.select(...args),
      selectDistinct: (...args: unknown[]) => c.selectDistinct(...args),
      insert: (...args: unknown[]) => c.insert(...args),
      update: (...args: unknown[]) => c.update(...args),
      transaction: async (fn: (tx: unknown) => unknown) => fn(c),
    },
    reportsTable,
    findingsTable,
    usersTable,
    projectsTable,
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", ["reportId"]),
    // Added when the report read path gained the Dropbox delivery status. The
    // route imports this table, so a mock without it makes eq() compare
    // undefined and every detail request 500s.
    //
    // The cap mirrors the schema's own MAX_PERMANENT_SYNC_FAILURES. No test in
    // this file reaches it: they queue no sync row, so the state derives from a
    // null and the cap is never compared. Its real coverage is
    // dropbox-sync-state.test.ts, which imports the constant rather than
    // repeating it.
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
    reportJobsTable,
  };
});

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "filters-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    };
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls.length = 0;
});

/** The single condition the list query filtered on, as rendered text. */
const listWhere = () =>
  builderCalls
    .find((call) => call.startsWith("where:"))
    ?.slice("where:".length);

/** How the list query was ordered, as rendered text. */
const listOrder = () =>
  builderCalls
    .find((call) => call.startsWith("orderBy:"))
    ?.slice("orderBy:".length);

describe("the harness's grip on drizzle internals", () => {
  it("can still read a condition's column and bound value out of drizzle", async () => {
    // describeCondition reads `queryChunks` and `StringChunk.value`, which are
    // drizzle internals and not public API. The catalog allows ^0.45.2, so an
    // upgrade can change that shape. Without this, the first symptom would be
    // every filter assertion in this file failing with "expected
    // reports.projectId = 3, received <none>", which reads like the route broke
    // rather than like the harness went blind.
    await request(app).get("/?project_id=3");

    expect(listWhere()).toBe("reports.projectId = 3");
  });
});

describe("GET /api/reports, filtering", () => {
  it("applies no WHERE at all when no parameter is sent", async () => {
    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    // Not merely "no project_id in the where": drizzle's and() collapses an
    // all-undefined list to undefined, and this asserts the filter set really
    // did collapse rather than becoming some condition that happens to match
    // everything today.
    expect(listWhere()).toBe("<none>");
  });

  it("filters by project with the id COERCED TO A NUMBER, not the raw string", async () => {
    const res = await request(app).get("/?project_id=3");

    expect(res.status).toBe(200);
    // `3` and not `"3"`. This is the assertion that fails if the middleware
    // stops attaching its parsed output and the handler falls back to reading
    // raw query strings, which is otherwise a completely silent regression:
    // Postgres would coerce the string itself and every row would still be
    // correct.
    expect(listWhere()).toBe("reports.projectId = 3");
  });

  it("matches the project name case-insensitively for a search", async () => {
    const res = await request(app).get("/?search=cypress");

    expect(res.status).toBe(200);
    expect(listWhere()).toBe("projects.name ilike '%cypress%'");
  });

  it("treats an empty search as no filter rather than as a match-everything pattern", async () => {
    // '%%' matches every row, so a carelessly cleared search box would look
    // like it worked while quietly disabling nothing.
    const res = await request(app).get("/?search=");

    expect(res.status).toBe(200);
    expect(listWhere()).toBe("<none>");
  });

  it("escapes LIKE wildcards so a name containing % does not match everything", async () => {
    const res = await request(app).get("/?search=" + encodeURIComponent("50%"));

    expect(res.status).toBe(200);
    // The % the PM typed is escaped; the two framing % stay wildcards.
    expect(listWhere()).toBe(String.raw`projects.name ilike '%50\%%'`);
  });

  it("escapes the single-character wildcard too, not only the multi-character one", async () => {
    // _ matches exactly one character in LIKE. A jobsite written "Bldg_3" would
    // otherwise also match "Bldg 3" and "Bldg-3", which reads as the search
    // being fuzzy rather than as the underscore being interpreted.
    const res = await request(app).get(
      "/?search=" + encodeURIComponent("Bldg_3"),
    );

    expect(res.status).toBe(200);
    expect(listWhere()).toBe(String.raw`projects.name ilike '%Bldg\_3%'`);
  });

  it("escapes the backslash BEFORE the wildcards, not after", async () => {
    // Order matters and is invisible in the common case. Escaping % first and
    // then \ would turn the escape character this function just added into a
    // literal, so the % would go back to being a wildcard. Input `a\%b` must
    // end up with the backslash doubled and the percent escaped separately.
    const res = await request(app).get(
      "/?search=" + encodeURIComponent("a\\%b"),
    );

    expect(res.status).toBe(200);
    // Input a\%b becomes a\\\%b: the backslash doubled FIRST, then the
    // percent escaped with a fresh one. Escaping in the other order would
    // give a\\%b, where the doubled backslash swallows the escape and the
    // percent goes back to being a wildcard.
    expect(listWhere()).toBe(String.raw`projects.name ilike '%a\\\%b%'`);
  });

  it("selects only unowned reports for owner=none", async () => {
    const res = await request(app).get("/?owner=none");

    expect(res.status).toBe(200);
    expect(listWhere()).toBe("reports.createdBy is null");
  });

  it("selects one owner's reports for a numeric owner, coerced to a number", async () => {
    const res = await request(app).get("/?owner=5");

    expect(res.status).toBe(200);
    expect(listWhere()).toBe("reports.createdBy = 5");
  });

  it("orders newest first by default, with id breaking ties", async () => {
    const res = await request(app).get("/");

    expect(res.status).toBe(200);
    // Both keys, both descending. Without the id the order of two reports
    // written in the same second is undefined, and the list would reshuffle
    // between identical requests.
    expect(listOrder()).toBe("reports.createdAt desc,reports.id desc");
  });

  it("reverses BOTH sort keys for sort=oldest", async () => {
    const res = await request(app).get("/?sort=oldest");

    expect(res.status).toBe(200);
    // Reversing only the date would leave ties ordered newest-first inside an
    // oldest-first list.
    expect(listOrder()).toBe("reports.createdAt asc,reports.id asc");
  });

  it("accepts a search of exactly the documented limit", async () => {
    // The other half of the 121-character rejection below. Pinned on one side
    // only, a lowered maxLength would silently reject names the search box's
    // own maxLength invites a PM to type.
    const res = await request(app).get("/?search=" + "a".repeat(120));

    expect(res.status).toBe(200);
    expect(listWhere()).toBe(`projects.name ilike '%${"a".repeat(120)}%'`);
  });

  it("combines every filter with AND, which is the card's whole point", async () => {
    const res = await request(app).get(
      "/?project_id=3&search=cypress&owner=5&sort=oldest",
    );

    expect(res.status).toBe(200);
    const where = listWhere();
    // Asserted as one whole string rather than three toContain checks: with
    // toContain, a query that dropped the AND and applied only the last filter
    // would still contain each fragment and still pass.
    expect(where).toBe(
      "(reports.projectId = 3 and projects.name ilike '%cypress%' and reports.createdBy = 5)",
    );
    expect(listOrder()).toBe("reports.createdAt asc,reports.id asc");
  });

  it("keeps the users join LEFT even when filtering by owner", async () => {
    // The tempting shortcut is to inner-join users when an owner is selected.
    // It returns identical rows for that case and silently drops every unowned
    // report from the UNFILTERED list, which is 5 of the 6 reports in
    // production.
    await request(app).get("/?owner=5");

    expect(builderCalls).toContain(
      "leftJoin:users:reports.createdBy = users.id",
    );
    expect(builderCalls).not.toContain(
      "innerJoin:users:reports.createdBy = users.id",
    );
  });

  it("keeps the projects join INNER even when filtering by project name", async () => {
    await request(app).get("/?search=cypress");

    expect(builderCalls).toContain(
      "innerJoin:projects:reports.projectId = projects.id",
    );
  });
});

describe("GET /api/reports, rejecting input instead of guessing at it", () => {
  const badRequests: Array<[string, string]> = [
    ["an unknown sort direction", "/?sort=sideways"],
    ["a non-numeric project id", "/?project_id=abc"],
    ["a project id of zero", "/?project_id=0"],
    ["a negative project id", "/?project_id=-1"],
    ["an owner that is neither a number nor 'none'", "/?owner=everyone"],
    ["an owner of zero", "/?owner=0"],
    ["an empty sort", "/?sort="],
    ["a search over the 120 character limit", "/?search=" + "a".repeat(121)],
    // Number() accepts all three, so without the canonical-spelling guard each
    // would silently become a different, entirely valid id: 0x10 is 16, 1e2 is
    // 100, and the spec says integer while the generated schema says number.
    // The integer guard deliberately skips empty values, so these have to be
    // rejected by the schema behind it. Number("") is 0, which fails minimum 1.
    ["an empty project id", "/?project_id="],
    ["an empty owner", "/?owner="],
    ["a hexadecimal project id", "/?project_id=0x10"],
    // Number("Infinity") is a number, just not a finite one. The first version
    // of the guard tested Number.isFinite and so skipped these entirely: they
    // reached zod (which rejects only NaN), then Postgres, which cannot put
    // "Infinity" in an int4, turning a bad parameter into a 500.
    ["an infinite project id", "/?project_id=Infinity"],
    ["a signed infinite owner", "/?owner=%2BInfinity"],
    ["an overflowing exponent", "/?project_id=1e400"],
    // Spec-conformant only until it reaches an int4 column, hence maximum.
    ["a project id past the int4 ceiling", "/?project_id=3000000000"],
    ["an exponent-notation owner", "/?owner=1e2"],
    ["a fractional project id", "/?project_id=3.5"],
  ];

  it.each(badRequests)("answers 400 for %s", async (_label, url) => {
    const res = await request(app).get(url);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid query parameters" });
  });

  it.each(badRequests)(
    "never runs a query when it rejects %s",
    async (_label, url) => {
      await request(app).get(url);

      // A 400 that still hit the database would mean the validation ran after the
      // work, which is the difference between rejecting a request and merely
      // discarding its answer. Run over EVERY rejection rather than one of them:
      // covering only `sort` left a route free to query first and reject later
      // for any of the other seven.
      expect(builderCalls).toEqual([]);
    },
  );

  it("answers 400 for a REPEATED search rather than silently joining it", async () => {
    // The one case the generated schema does not catch on its own, and the
    // reason validateQuery guards before it rather than after. `search` is
    // z.coerce.string(), so Express's ["a","b"] parses successfully as the
    // string "a,b" and the PM gets results for a jobsite name nobody typed.
    const res = await request(app).get("/?search=a&search=b");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid query parameters" });
  });

  it("answers 400 for a repeated parameter the schema does not even know about", async () => {
    // The generated zod object is not strict, so an unknown key is stripped
    // rather than rejected. Guarding only the four known parameters would let
    // this one through while rejecting the others, which is a rule nobody could
    // predict from the outside.
    const res = await request(app).get("/?utm_source=a&utm_source=b");

    expect(res.status).toBe(400);
  });

  it("accepts an unknown parameter that is sent only once", async () => {
    // Rejecting repeats is about ambiguity, not about strictness. A single
    // unknown key carries no ambiguity, and 400ing on it would break every link
    // that picked up a tracking parameter.
    const res = await request(app).get("/?utm_source=email");

    expect(res.status).toBe(200);
    expect(listWhere()).toBe("<none>");
  });
});

describe("GET /api/reports/owners", () => {
  it("returns the distinct owners and reports that unowned reports exist", async () => {
    queryResults = [
      [
        { id: 2, name: "Ana Reyes" },
        { id: 7, name: "Ryan Williamson" },
      ],
      [{ id: 41 }],
    ];

    const res = await request(app).get("/owners");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      owners: [
        { id: 2, name: "Ana Reyes" },
        { id: 7, name: "Ryan Williamson" },
      ],
      has_unowned: true,
    });
  });

  it("reports has_unowned false when every report has an owner", async () => {
    queryResults = [[{ id: 2, name: "Ana Reyes" }], []];

    const res = await request(app).get("/owners");

    expect(res.status).toBe(200);
    expect(res.body.has_unowned).toBe(false);
    // The mock hands back the queued empty result whatever the query asked, so
    // the assertion above alone would survive the route dropping its WHERE
    // entirely and reporting has_unowned false for a database full of unowned
    // reports. The probe has to be asserted, not just its answer.
    expect(builderCalls).toContain("where:reports.createdBy is null");
  });

  it("INNER joins users, the opposite of the list route, and orders by name", async () => {
    queryResults = [[], []];

    await request(app).get("/owners");

    // Copying the list route's leftJoin here would produce a phantom owner with
    // a null id for every unowned report, which is most of them in production.
    expect(builderCalls).toContain(
      "innerJoin:users:reports.createdBy = users.id",
    );
    expect(builderCalls).not.toContain(
      "leftJoin:users:reports.createdBy = users.id",
    );
    expect(builderCalls).toContain("selectDistinct");
    // Both keys. Name is not unique, so without the id two PMs sharing a
    // display name swap places between identical requests and the dropdown
    // reshuffles under the finger. Asserted as the whole ordering rather than
    // toContain, or dropping the tiebreak would still pass.
    expect(builderCalls).toContain("orderBy:users.name asc,users.id asc");
  });

  it("is not shadowed by the /:reportId route", async () => {
    queryResults = [[], []];

    const res = await request(app).get("/owners");

    // Registration order is the only thing stopping Express from reading
    // "owners" as a report id. If this ever fails it will fail as a confusing
    // 400 or 404 from the detail route rather than as anything naming the
    // cause.
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("owners");
  });
});
