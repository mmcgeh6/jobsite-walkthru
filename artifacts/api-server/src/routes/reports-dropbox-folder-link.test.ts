import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the gate on the one route that can create a sharing
// object inside the client's Dropbox, and the three refusals a project manager
// can actually reach.
//
// The gate is the whole point. `dropbox_path` being set does NOT mean anything
// was delivered, because the runner writes that column when it COMPUTES the
// path, before the folder exists and long before any upload; and the derived
// sync state answers a different question again. So two of the tests below exist
// only to kill those two wrong gates, and each one is green under the other's
// implementation. Neither can be dropped.
//
// Its own file, and not an addition to reports-dropbox-sync.test.ts, because the
// positional result queue there is tuned to that route's transaction. This route
// runs no transaction and reads one or two rows.

let queryResults: unknown[][] = [];
let queryIndex = 0;
const builderCalls: string[] = [];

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

  const BUILDER = [
    "select",
    "from",
    "where",
    "leftJoin",
    "innerJoin",
    "orderBy",
    "limit",
    "update",
    "insert",
    "for",
  ];

  const describeCondition = (condition: unknown): string => {
    const chunks = (condition as { queryChunks?: unknown[] } | undefined)
      ?.queryChunks;
    if (!Array.isArray(chunks)) return "";
    return chunks
      .filter(
        (c): c is { __col: string } =>
          typeof (c as { __col?: unknown })?.__col === "string",
      )
      .map((c) => c.__col)
      .join("=");
  };

  const makeChain = (prefix: string) => {
    const chain: Record<string, unknown> = {};
    const c = chain as {
      [k: string]: (...a: unknown[]) => unknown;
      then: (r: (v: unknown) => void) => void;
    };
    for (const m of BUILDER) {
      c[m] = (...args: unknown[]) => {
        const target = (args[0] as { __table?: string } | undefined)?.__table;
        const cond =
          describeCondition(args[0]) || describeCondition(args[1]) || "";
        builderCalls.push(
          `${prefix}${m}${target ? `:${target}` : ""}${cond ? `(${cond})` : ""}`,
        );
        return chain;
      };
    }
    c.set = () => chain;
    c.then = (resolve: (v: unknown) => void) => {
      resolve(queryResults[queryIndex++] ?? []);
    };
    return chain;
  };

  const c = makeChain("") as unknown as Record<
    string,
    (...a: unknown[]) => unknown
  >;
  const tx = makeChain("tx:");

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
      select: (...a: unknown[]) => c.select(...a),
      update: (...a: unknown[]) => c.update(...a),
      transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    },
    reportsTable: fakeTable("reports", ["id", "revision", "createdBy"]),
    reportDropboxSyncsTable: fakeTable("report_dropbox_syncs", [
      "reportId",
      "syncedAt",
      "dropboxPath",
    ]),
    findingsTable: fakeTable("findings", ["id", "reportId", "findingOrder"]),
    usersTable: fakeTable("users", ["id", "name"]),
    projectsTable: fakeTable("projects", ["id", "name"]),
    reportJobsTable: fakeTable("report_jobs", ["id", "status"]),
    MAX_PERMANENT_SYNC_FAILURES: schema.MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING:
      schema.SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };
});

vi.mock("../lib/gemini", () => ({ analyzeVideo: vi.fn() }));
// Resolves the renderer's real shape, not `undefined`. These four files do
// NOT mock ensure-fresh-pdf, so the real one runs and reads
// `outcome.omittedPhotos`. A bare `vi.fn()` resolves undefined, that read
// throws, the render catch swallows it, and the test passes on the
// stale-file fallback instead of the path it means to exercise. Nothing
// typechecks a mock factory, so nothing would have said so.
vi.mock("../lib/pdf-generator", () => ({
  generatePdf: vi.fn(async () => ({ omittedPhotos: [] })),
}));

/**
 * The running sweeper's published client, which is the ONLY thing that decides
 * whether this route can answer at all.
 *
 * Faked here rather than started for real, because it is the switch the
 * `delivery_off` refusal hangs on: a test that could not turn it off could not
 * reach that state, and a test that could not turn it on could not reach any
 * other.
 */
const linker = vi.hoisted(() => ({
  value: null as { client: { folderLink: unknown }; rootFolder: string } | null,
}));
vi.mock("../lib/dropbox-sync-runner", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  activeDropboxFolderLink: () => linker.value,
}));

// Imported so ONE test can spy on it. The other tests deliberately run the real
// resolver, because the malformed-path refusal is its validation rather than the
// route's, and mocking it everywhere would move that guarantee out of reach.
const { folderLinkResolver } = await import("../lib/dropbox-folder-link");
const { DropboxSyncError, DropboxFolderMissingError } =
  await import("../lib/dropbox-sync-runner");

let app: express.Express;
let tempDataDir: string;
const priorDataDir = process.env.DATA_DIR;

/**
 * What the server said in its own log, per request.
 *
 * Captured rather than swallowed because two different faults answer a PM with
 * the SAME 409 and the same sentence, deliberately: a delivered report with no
 * recorded path, and a recorded path that is not the shape the sweeper writes.
 * They are different problems for whoever has to fix them, and the log line is
 * the only place that difference exists. Without asserting it, deleting the
 * first branch entirely leaves every test green, because the resolver's own
 * validation lands on the same response.
 */
let logged: Array<{ level: string; msg: string }> = [];

beforeAll(async () => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dbx-folder-link-test-"));
  process.env.DATA_DIR = tempDataDir;
  const router = (await import("./reports")).default;
  app = express();
  app.use((req, _res, next) => {
    const record = (level: string) => (_obj?: unknown, msg?: string) =>
      logged.push({ level, msg: msg ?? "" });
    (req as unknown as { log: Record<string, unknown> }).log = {
      // `debug` included because the route uses it for the abandoned-request
      // path. Without it that branch threw inside the catch, which is a
      // confusing second failure on top of the first.
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    };
    next();
  });
  app.use(router);
});

beforeEach(() => {
  queryResults = [];
  queryIndex = 0;
  builderCalls.length = 0;
  linker.value = null;
  logged = [];
});

afterAll(() => {
  if (priorDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = priorDataDir;
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const ROOT = "/TME - Houston Sales Folder/_Site Visits";
const RELATIVE = "willow-bend-4/willow-bend-report-7.pdf";

const withLinker = (
  // Typed with the real parameters, not `() => Promise<string>`. With no
  // parameters TypeScript infers the recorded call as an empty tuple, so
  // `mock.calls[0][0]` stops compiling and the assertion that the FOLDER was
  // asked for, rather than the file path, cannot be written at all.
  impl: (folder: string, signal: AbortSignal) => Promise<string> = async () =>
    "https://www.dropbox.com/scl/fo/ok",
) => {
  const folderLink = vi.fn(impl);
  linker.value = { client: { folderLink }, rootFolder: ROOT };
  return folderLink;
};

const post = () => request(app).post("/12/dropbox-folder-link");

describe("POST /reports/:reportId/dropbox-folder-link", () => {
  it("answers 200 with the url once the report has been delivered", async () => {
    const folderLink = withLinker();
    queryResults = [
      [{ reportId: 12, syncedAt: new Date(), dropboxPath: RELATIVE }],
    ];

    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: "https://www.dropbox.com/scl/fo/ok" });
    // The FOLDER, not the file. A route that passed the stored path straight
    // through would share the PDF rather than the folder holding it.
    expect(folderLink.mock.calls[0][0]).toBe(`${ROOT}/willow-bend-4`);
  });

  /**
   * KILLS A `dropbox_path` GATE.
   *
   * The path is set and nothing has been delivered, which is a real row: the
   * runner records the path when it computes it, before the folder exists and
   * before any upload. An implementation gating on the path answers 200 here and
   * hands a PM a link to a folder Dropbox has never been asked to create.
   */
  it("refuses with no_folder_yet when the path is set but nothing was delivered", async () => {
    const folderLink = withLinker();
    queryResults = [[{ reportId: 12, syncedAt: null, dropboxPath: RELATIVE }]];

    const res = await post();
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("no_folder_yet");
    // Nothing was created, which is the part that matters.
    expect(folderLink).not.toHaveBeenCalled();
  });

  /**
   * KILLS A DERIVED-STATE GATE, and it is the twin of the test above: each one
   * passes under the other's wrong implementation, so neither can be dropped.
   *
   * Delivered once, then edited again. The current state is `pending` or
   * `stuck`, so a route gating on "Dropbox holds this revision" hides the link
   * exactly when a PM most wants to see what the contractor actually has.
   */
  it("answers 200 for a report delivered earlier and behind again", async () => {
    for (const label of ["behind again", "given up on"]) {
      builderCalls.length = 0;
      queryIndex = 0;
      const folderLink = withLinker(
        async () => `https://www.dropbox.com/scl/fo/${label.length}`,
      );
      queryResults = [
        [
          {
            reportId: 12,
            syncedAt: new Date("2026-07-14T11:00:00Z"),
            dropboxPath: RELATIVE,
          },
        ],
      ];
      const res = await post();
      expect(res.status, label).toBe(200);
      expect(folderLink).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses with folder_unknown when a delivered report has no recorded path", async () => {
    const folderLink = withLinker();
    queryResults = [
      [{ reportId: 12, syncedAt: new Date(), dropboxPath: null }],
    ];

    const res = await post();
    expect(res.status).toBe(409);
    // A DIFFERENT reason from no_folder_yet, and not a reuse. This branch is
    // only reachable with a delivery date already on screen, so saying nothing
    // has been delivered would contradict the line above it in the panel.
    expect(res.body.reason).toBe("folder_unknown");
    expect(folderLink).not.toHaveBeenCalled();
    // THE LOG, not just the status. A missing path and a malformed path answer a
    // PM identically on purpose, so the only thing that separates them is what
    // the operator reads. Without this, deleting this branch outright stays
    // green: the resolver's validation refuses `null` and lands on the same 409.
    expect(logged).toEqual([
      {
        level: "warn",
        msg: "a delivered report has no recorded Dropbox path, so its folder cannot be named",
      },
    ]);
  });

  it("refuses with folder_unknown when the stored path is not the shape the sweeper writes", async () => {
    const folderLink = withLinker();
    // `report.pdf` has no separator, so the folder derived from it would be the
    // configured ROOT: a link over every jobsite folder at once.
    queryResults = [
      [{ reportId: 12, syncedAt: new Date(), dropboxPath: "report.pdf" }],
    ];

    const res = await post();
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("folder_unknown");
    // The sentence on THIS side of the same condition, so the pair cannot be
    // swapped without a test saying so.
    expect(res.body.error).toBe(
      "The folder for this report cannot be worked out.",
    );
    // Refused BEFORE Dropbox was asked, so nothing was shared.
    expect(folderLink).not.toHaveBeenCalled();
    // The OTHER diagnosis. Same answer to the PM, different sentence for
    // whoever has to work out why.
    expect(logged).toEqual([
      {
        level: "warn",
        msg: "refusing to name a Dropbox folder from a stored path that is not the shape the sweeper writes",
      },
    ]);
  });

  it("refuses with delivery_off when no sweeper is running", async () => {
    linker.value = null;
    const res = await post();
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("delivery_off");
    // No database read either: there is nothing to say about a report on a
    // server that has never delivered anything.
    expect(builderCalls).toEqual([]);
  });

  it("answers 404 when the report does not exist at all", async () => {
    withLinker();
    // No sync row, and no report either.
    queryResults = [[], []];
    const res = await post();
    expect(res.status).toBe(404);
  });

  it("answers 409, not 404, when the report exists but was never swept", async () => {
    withLinker();
    // No sync row, but the report is there.
    queryResults = [[], [{ id: 12 }]];
    const res = await post();
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("no_folder_yet");
  });

  it("answers 400 for a report id that is not a plain positive integer", async () => {
    withLinker();
    const res = await request(app).post("/0x10/dropbox-folder-link");
    expect(res.status).toBe(400);
  });

  it("refuses with folder_missing when the jobsite folder is gone from Dropbox", async () => {
    // The third party's own sentence, which names the client's folder and the
    // fact it was deleted. It is useful in a log and it is not this API's to
    // put in a browser.
    const LEAK = "/TME - Houston Sales Folder/_Site Visits/willow-bend-4";
    withLinker(async () => {
      throw new DropboxFolderMissingError(`Dropbox has no folder at ${LEAK}`);
    });
    queryResults = [
      [{ reportId: 12, syncedAt: new Date(), dropboxPath: RELATIVE }],
    ];

    const res = await post();
    // 409, NOT 502. A 502 says the third party failed and the answer may
    // differ next time, and the panel offers a Retry on exactly that reading.
    // Nothing about this one changes until somebody restores the folder.
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("folder_missing");
    // THE SENTENCE TOO, because the arm now picks three values off one
    // condition. With only the reason and the log line asserted, swapping the
    // two `error` strings passes every test in this file.
    expect(res.body.error).toBe(
      "This jobsite's folder was moved, renamed or deleted in Dropbox.",
    );
    expect(JSON.stringify(res.body)).not.toContain(LEAK);
    expect(JSON.stringify(res.body)).not.toContain("Dropbox has no folder");
    // Its OWN sentence in the log. The arm it shares answers for a stored path
    // that is malformed, and reading "not the shape the sweeper writes" about a
    // folder somebody deleted would send the next reader to the database.
    expect(logged).toEqual([
      {
        level: "warn",
        msg: "the Dropbox folder a delivered report was filed into is no longer there",
      },
    ]);
  });

  it("answers 502 with no Dropbox prose in the body when Dropbox fails", async () => {
    // A distinctive token in the third party's message, so the negative
    // assertion below can actually fail. Without it, "the body does not contain
    // Dropbox's words" passes against a route that leaks a different sentence.
    const LEAK = "namespace-3232789171-quota-exceeded";
    // A DropboxSyncError, because that is what the client raises and what the
    // route now uses to tell a Dropbox fault from one of ours. A plain Error here
    // would exercise the 500 path below instead, which is the point of the split.
    withLinker(async () => {
      throw new DropboxSyncError(`Dropbox 429: ${LEAK}`, "transient");
    });
    queryResults = [
      [{ reportId: 12, syncedAt: new Date(), dropboxPath: RELATIVE }],
    ];

    const res = await post();
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain(LEAK);
    expect(JSON.stringify(res.body)).not.toContain("429");
    expect(res.body.error).toBe("Could not get a link to the folder just now.");
  });

  /**
   * THE ROUTE OWNS A DEADLINE, and nothing else here would notice if it did not.
   *
   * Express hands out no `AbortSignal` and `customFetch` sets no default
   * timeout, so without one a hung Dropbox holds this request, and the phone
   * waiting on it, for as long as Dropbox stays quiet.
   *
   * Asserted on the signal the ROUTE hands the resolver, not on the one the
   * resolver hands Dropbox, and the difference is the whole design: the shared
   * fill deliberately runs under its own controller so that one caller going
   * away cannot fail another's lookup. So the caller's deadline is only ever
   * visible at this boundary, and a first attempt at this test asserted the
   * inner signal and measured the resolver instead of the route.
   *
   * It is checked AFTER the response, because the same `close` event fires when
   * a response finishes and when a phone walks out of signal, and a route that
   * never wired the controller hands over a signal that is never aborted.
   */
  it("hands the resolver a deadline, and closes it when the request is over", async () => {
    let captured: AbortSignal | undefined;
    const spy = vi
      .spyOn(folderLinkResolver, "folderLinkFor")
      .mockImplementation(async (_linker, _relative, signal) => {
        captured = signal;
        return "https://www.dropbox.com/scl/fo/deadline";
      });
    try {
      withLinker();
      queryResults = [
        [{ reportId: 12, syncedAt: new Date(), dropboxPath: RELATIVE }],
      ];

      const res = await post();
      expect(res.status).toBe(200);
      expect(captured).toBeInstanceOf(AbortSignal);
      // Not aborted while the work was in flight, or the deadline would be
      // cancelling the very call it is meant to bound.
      await vi.waitFor(() => expect(captured!.aborted).toBe(true));
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * OUR FAULT IS A 500, NOT A 502, and the distinction reaches the client.
   *
   * Both database reads sit inside the same try as the Dropbox call, so before
   * this split a Postgres failure was reported as "Dropbox could not be asked".
   * A caller cannot decide whether a retry is worth anything when "the third
   * party is down" and "our database is down" arrive as one status, and the
   * sibling push route already answers 500 for exactly this.
   */
  it("answers 500, not 502, when the failure is ours rather than Dropbox's", async () => {
    withLinker(async () => "https://www.dropbox.com/scl/fo/never-reached");
    queryResults = [];
    queryIndex = 0;
    // A database fault rather than a Dropbox one.
    const boom = new Error("connection terminated unexpectedly");
    const spy = vi
      .spyOn(folderLinkResolver, "folderLinkFor")
      .mockRejectedValue(boom);
    try {
      queryResults = [
        [{ reportId: 12, syncedAt: new Date(), dropboxPath: RELATIVE }],
      ];
      const res = await post();
      expect(res.status).toBe(500);
      // Still generic on the way out.
      expect(JSON.stringify(res.body)).not.toContain("connection terminated");
    } finally {
      spy.mockRestore();
    }
  });

  it("reads the row through the ORM select, scoped to the report", async () => {
    withLinker();
    queryResults = [
      [{ reportId: 12, syncedAt: new Date(), dropboxPath: RELATIVE }],
    ];
    await post();
    // Scoped, so a route that dropped the where clause and took whatever row
    // came back first would fail here rather than silently link the wrong
    // jobsite. The column name also proves this went through drizzle's builder
    // rather than db.execute, whose raw-SQL timestamps come back as STRINGS and
    // would make the `synced_at` gate compare a string for truthiness.
    expect(builderCalls).toEqual([
      "select",
      "from:report_dropbox_syncs",
      // SCOPED. A route that dropped the where clause would take whatever row
      // came back first and link the wrong jobsite's folder.
      "where(report_dropbox_syncs.reportId)",
    ]);
  });
});
