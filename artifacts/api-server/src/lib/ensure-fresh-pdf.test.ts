import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// What this file protects: the decision to rebuild a PDF on download rather
// than on edit, and the three things that decision made load-bearing.
//
//  - Freshness. Three independent conditions decide it and none implies
//    another. Getting any of them wrong hands a general contractor a document
//    that disagrees with the app, with nothing raised anywhere.
//  - Atomicity. pdfkit streams over seconds. Rendering onto the live path means
//    a download during that window gets however many bytes have landed.
//  - The stale fallback. Before this feature the download route served whatever
//    was on disk and never failed for content reasons; turning a render problem
//    into a 404 would be a real availability regression for a client
//    deliverable.
//
// The database is faked as a tiny mutable store rather than a queue of canned
// results, deliberately: this module is ABOUT state transitions, and a
// positional queue cannot express "another request finished the render while
// this one was waiting", which is the case the double-check inside the lock
// exists for.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-pdf-"));
process.env.DATA_DIR = tempDir;

interface Store {
  pdfPath: string | null;
  pdfRevision: number | null;
  revision: number;
  projectName: string;
}

let store: Store | null = null;
const updates: Array<Record<string, unknown>> = [];

vi.mock("@workspace/db", () => {
  const chain: Record<string, unknown> = {};
  const c = chain as {
    [k: string]: (...args: unknown[]) => unknown;
    then: (resolve: (v: unknown) => void) => void;
  };
  for (const m of ["select", "from", "innerJoin", "where", "update"]) {
    c[m] = () => c;
  }
  c.set = (values: unknown) => {
    updates.push(values as Record<string, unknown>);
    // Apply it, so a second read inside the same test sees what the module
    // wrote. Without this the double-check inside the lock could never observe
    // a completed render and the single-flight test would prove nothing.
    if (store) Object.assign(store, values as Partial<Store>);
    return c;
  };
  c.then = (resolve: (v: unknown) => void) => resolve(store ? [store] : []);
  return {
    db: {
      select: (...args: unknown[]) => c.select(...args),
      update: (...args: unknown[]) => c.update(...args),
    },
    reportsTable: {},
    projectsTable: {},
  };
});

const documentFor = (revision: number) => ({
  reportId: 5,
  projectName: "Perry's - Katy",
  walkthroughDate: null,
  summary: "summary",
  overallStatus: "NOT READY" as const,
  actionItemsForGc: [],
  findings: [],
  revision,
  updatedAt: new Date("2026-02-01T00:00:00Z"),
});

let documentRevision = 1;
let documentExists = true;

vi.mock("./report-document", () => ({
  loadReportDocument: vi.fn(async () =>
    documentExists ? documentFor(documentRevision) : null,
  ),
}));

/** Paths generatePdf was asked to write, in order. */
let renderTargets: string[] = [];
let renderBehaviour: "ok" | "throw" = "ok";
/** Set to gate a render so two callers can overlap. */
let renderGate: Promise<void> | null = null;

vi.mock("./pdf-generator", () => ({
  generatePdf: vi.fn(async (_doc: unknown, outputPath: string) => {
    renderTargets.push(outputPath);
    if (renderGate) await renderGate;
    if (renderBehaviour === "throw") throw new Error("pdfkit fell over");
    fs.writeFileSync(outputPath, "%PDF-1.4 rendered");
  }),
}));

const { ensureFreshPdf } = await import("./ensure-fresh-pdf");
const { generatePdf } = await import("./pdf-generator");

const storedPath = path.join(tempDir, "report-5.pdf");

beforeEach(() => {
  updates.length = 0;
  renderTargets = [];
  renderBehaviour = "ok";
  renderGate = null;
  documentRevision = 1;
  documentExists = true;
  vi.mocked(generatePdf).mockClear();
  for (const entry of fs.readdirSync(tempDir)) {
    const full = path.join(tempDir, entry);
    if (fs.statSync(full).isFile()) fs.unlinkSync(full);
  }
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("deciding whether the stored file is still the right answer", () => {
  it("serves the stored file untouched when the revisions match", async () => {
    fs.writeFileSync(storedPath, "%PDF existing");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      revision: 3,
      projectName: "Perry's - Katy",
    };

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).not.toHaveBeenCalled();
    // The common case by far. Rendering here would put a multi-second pdfkit
    // run on every single download of every report.
    expect(updates).toHaveLength(0);
  });

  it("rebuilds when an edit has moved the revision past the rendered one", async () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      revision: 4,
      projectName: "Perry's - Katy",
    };
    documentRevision = 4;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF-1.4 rendered");
    expect(updates[0]).toEqual({ pdfPath: storedPath, pdfRevision: 4 });
  });

  it("rebuilds when the revisions match but the file is gone from disk", async () => {
    // Not implied by the revision check, and reachable: a report generated
    // before the mounted disk existed, or a manual cleanup. Without this the
    // route would hand back a path to nothing and the stream would fail.
    store = {
      pdfPath: storedPath,
      pdfRevision: 3,
      revision: 3,
      projectName: "Perry's - Katy",
    };
    documentRevision = 3;

    const result = await ensureFreshPdf(5);

    expect(result).toBe(storedPath);
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("builds one for a report whose PDF write failed at generation time", async () => {
    // pdfPath null used to be a permanent 404: the pipeline is the only thing
    // that ever set it and it never runs twice for the same report.
    store = {
      pdfPath: null,
      pdfRevision: null,
      revision: 1,
      projectName: "Perry's - Katy",
    };

    const result = await ensureFreshPdf(5);

    expect(result).not.toBeNull();
    expect(path.dirname(result as string)).toBe(
      path.join(tempDir, "uploads", "pdfs"),
    );
    expect(updates[0]?.pdfRevision).toBe(1);
  });

  it("returns null for a report that does not exist", async () => {
    store = null;

    expect(await ensureFreshPdf(5)).toBeNull();
    expect(generatePdf).not.toHaveBeenCalled();
  });
});

describe("never writing onto the file someone might be downloading", () => {
  it("renders to a temporary path and renames it into place", async () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    await ensureFreshPdf(5);

    expect(renderTargets).toHaveLength(1);
    // Rendering straight onto the live path is the bug. pdfkit streams, so a
    // download landing mid-render would get a truncated document.
    expect(renderTargets[0]).not.toBe(storedPath);
    // Same directory, or the rename is a cross-device copy and stops being
    // atomic (and on Render would fail outright with EXDEV).
    expect(path.dirname(renderTargets[0])).toBe(path.dirname(storedPath));
  });

  it("leaves no temporary file behind after a successful render", async () => {
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    await ensureFreshPdf(5);

    expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("cleans up the temporary file when the render throws", async () => {
    // Otherwise every failed render leaves another orphan on a 10GB disk that
    // nothing will ever reference or remove.
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    await ensureFreshPdf(5);

    expect(fs.readdirSync(tempDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("records the new revision only after the rename, never before", async () => {
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    await ensureFreshPdf(5);

    // A failed render must not leave the report marked as freshly rendered:
    // that is the one state the pdf_revision column exists to make
    // unreachable, because nothing would ever try again.
    expect(updates).toHaveLength(0);
  });
});

describe("two people downloading the same stale report at once", () => {
  it("renders once and hands both callers the same file", async () => {
    fs.writeFileSync(storedPath, "%PDF stale");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;

    let release!: () => void;
    renderGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = ensureFreshPdf(5);
    const second = ensureFreshPdf(5);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(a).toBe(storedPath);
    expect(b).toBe(storedPath);
    // Two renders would race onto one path. The rename keeps the file itself
    // intact either way, but the second render is pure waste on a request
    // someone is waiting on.
    expect(generatePdf).toHaveBeenCalledTimes(1);
  });

  it("lets a later download render again rather than reusing a settled promise", async () => {
    // The in-flight entry has to be removed when the work finishes. Leaving it
    // would pin the first result for ever, so the next edit would never reach
    // the file.
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    documentRevision = 2;
    await ensureFreshPdf(5);

    store.revision = 3;
    documentRevision = 3;
    await ensureFreshPdf(5);

    expect(generatePdf).toHaveBeenCalledTimes(2);
    expect(updates.at(-1)).toEqual({ pdfPath: storedPath, pdfRevision: 3 });
  });
});

describe("when the render cannot be done at all", () => {
  it("serves the stale file rather than failing the download", async () => {
    fs.writeFileSync(storedPath, "%PDF stale but real");
    store = {
      pdfPath: storedPath,
      pdfRevision: 1,
      revision: 2,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    const result = await ensureFreshPdf(5);

    // The revision printed on that file tells the reader which revision it is,
    // which is what makes serving it honest rather than merely convenient.
    expect(result).toBe(storedPath);
    expect(fs.readFileSync(storedPath, "utf8")).toBe("%PDF stale but real");
  });

  it("returns null when the render fails and there is nothing to fall back to", async () => {
    store = {
      pdfPath: null,
      pdfRevision: null,
      revision: 1,
      projectName: "Perry's - Katy",
    };
    renderBehaviour = "throw";

    expect(await ensureFreshPdf(5)).toBeNull();
  });

  it("returns null when the report's rows have gone missing mid-render", async () => {
    store = {
      pdfPath: null,
      pdfRevision: null,
      revision: 1,
      projectName: "Perry's - Katy",
    };
    documentExists = false;

    expect(await ensureFreshPdf(5)).toBeNull();
    expect(generatePdf).not.toHaveBeenCalled();
  });
});
