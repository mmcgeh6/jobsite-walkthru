import { describe, it, expect, vi } from "vitest";

// MOCKED FOR ONE TEST, and it is the only thing that can see the wiring below.
// The hook that makes the sweeper stand aside for a person's render is bound
// here, at the one place both halves are in scope, and handing the poller the
// renderer without it is silent everywhere else: every runner test injects its
// own fake port, so the whole suite stays green while production stops standing
// aside. Measured as a surviving mutation before this test existed.
vi.mock("./ensure-fresh-pdf", () => ({
  ensureFreshPdf: vi.fn(async () => "/var/data/pdfs/report-7.pdf"),
  isRenderInFlight: vi.fn(() => false),
  RENDER_YIELDED: Symbol("render yielded"),
}));

import { startDropboxSync } from "./dropbox-sync-boot";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import { ensureFreshPdf, isRenderInFlight } from "./ensure-fresh-pdf";
import {
  activeDropboxSyncEpoch,
  isDropboxDeliveryRunning,
  MAX_SYNC_PDF_BYTES,
  startDropboxSyncPoller as realStarter,
} from "./dropbox-sync-runner";
import type { startDropboxSyncPoller } from "./dropbox-sync-runner";
import type {
  DropboxClientOptions,
  DropboxCredentials,
} from "./dropbox-client";

// What this file protects: the decision to start writing into a client's own
// Dropbox. Every assertion here is about a REFUSAL, because the expensive
// direction is starting half-configured, not failing to start.

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const FULL = {
  DROPBOX_APP_KEY: "k",
  DROPBOX_APP_SECRET: "s",
  DROPBOX_REFRESH_TOKEN: "r",
  DROPBOX_ROOT_FOLDER: "/TME - Houston Sales Folder/_Site Visits",
  DROPBOX_SYNC_EPOCH: "2026-08-11T00:00:00Z",
} as NodeJS.ProcessEnv;

type StartArgs = Parameters<typeof startDropboxSyncPoller>;

const boot = (
  env: NodeJS.ProcessEnv,
  recordActiveRenderer: (v: string) => Promise<void> = vi.fn(async () => {}),
  // UNDEFINED BY DEFAULT, so every other test in this file still runs the
  // production `?? createDropboxClient` branch. Injecting a fake unconditionally
  // would mean nothing here ever constructs the real client, and a change that
  // broke the default factory, or made the injection required, would leave the
  // whole file green. Only the pairing test below passes one, and it is typed
  // off the real factory's parameters so the options it reads back are checked
  // against the shape the client actually takes rather than collapsing to
  // `never`. Same reasoning as `start`.
  createClient?: ReturnType<
    typeof vi.fn<
      (creds: DropboxCredentials, opts?: DropboxClientOptions) => never
    >
  >,
) => {
  // Typed off the real starter rather than as a bare vi.fn(), so reading
  // `config` back below is checked against the shape the poller actually takes
  // instead of against `any`.
  const start = vi.fn<(...args: StartArgs) => () => void>(() => vi.fn());
  const logger = log();
  // The upsert is ALWAYS injected here, never defaulted: the default is the
  // real store, whose import graph opens a pool this suite must not touch.
  const result = startDropboxSync({
    env,
    start,
    log: logger,
    recordActiveRenderer,
    // Spread rather than passed as undefined, so the deps object a test without
    // a fake hands over is the same shape production hands over.
    ...(createClient ? { createClient } : {}),
  });
  return { result, start, logger, recordActiveRenderer, createClient };
};

describe("startDropboxSync", () => {
  it("calls the poller starter when everything is configured", () => {
    // Named for what it proves. The starter is injected, so this shows the boot
    // decision reached it; that a real timer ticks is the runner\'s own suite.
    const { result, start } = boot(FULL);
    expect(result.started).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(typeof result.stop).toBe("function");
  });

  it("claims the active renderer with this build's own constant", () => {
    // The fence in `reportIsBehind` only opens for the build whose constant
    // matches the recorded row, so a boot that records anything else, or
    // nothing, leaves renderer improvements undeliverable by this process.
    const { recordActiveRenderer } = boot(FULL);
    expect(recordActiveRenderer).toHaveBeenCalledWith(PDF_LAYOUT_VERSION);
  });

  it("does not claim the active renderer when the sweeper stays off", () => {
    // A build that will not deliver must not claim the right to: recording it
    // would park the proactive clause on a process that never ticks.
    const { recordActiveRenderer } = boot({} as NodeJS.ProcessEnv);
    expect(recordActiveRenderer).not.toHaveBeenCalled();
  });

  it("starts the poller even when the active-renderer write rejects", async () => {
    // Delivery of content edits must never depend on this row. The write is
    // fire-and-forget: a rejection is logged, nothing throws out of this
    // synchronous function, and the poller starts.
    const failing = vi.fn(async () => {
      throw new Error("database said no");
    });
    const { result, start, logger } = boot(FULL, failing);
    expect(result.started).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    // The rejection lands asynchronously; give the microtask queue one turn.
    await Promise.resolve();
    await Promise.resolve();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ layoutVersion: PDF_LAYOUT_VERSION }),
      expect.stringContaining("active renderer"),
    );
  });

  it("passes the configured folder and epoch through unchanged", () => {
    // The two values that decide WHERE and WHICH. A test that only checked the
    // poller started would pass against a boot that invented either.
    const { start } = boot(FULL);
    const config = start.mock.calls[0]![0].config;
    expect(config.rootFolder).toBe("/TME - Houston Sales Folder/_Site Visits");
    expect(config.syncEpoch.toISOString()).toBe("2026-08-11T00:00:00.000Z");
  });

  it("hands ONE delivery ceiling to both the client and the poller", () => {
    // THE ONLY PLACE THIS PAIRING IS VISIBLE. The sweeper refuses above the
    // ceiling by name before it opens anything; the client refuses above it on
    // its own descriptor before it allocates. Nothing downstream can compare
    // them: the client keeps its copy in a private field, and every harness in
    // the runner's suite injects a fake uploader, so the ceiling is invisible to
    // that whole file. Passing the number to one side and not the other compiles
    // and leaves the entire suite green.
    const fake = vi.fn(
      (_creds: DropboxCredentials, _opts?: DropboxClientOptions) =>
        ({}) as never,
    );
    const { start } = boot(FULL, undefined, fake);

    const config = start.mock.calls[0]![0].config;
    const clientOpts = fake.mock.calls[0]![1];

    // BY VALUE AND AGAINST THE CONSTANT, not merely that both were called with
    // something. Asserting only that each received a number would pass against a
    // boot that handed out two different ones.
    expect(config.maxPdfBytes).toBe(MAX_SYNC_PDF_BYTES);
    expect(clientOpts?.maxPdfBytes).toBe(MAX_SYNC_PDF_BYTES);
    expect(config.maxPdfBytes).toBe(clientOpts?.maxPdfBytes);
  });

  it("binds the stand-aside hook onto the renderer it hands the poller", async () => {
    // The sweeper renders on a timer nobody is waiting on, so it has to stand
    // aside for a render a person is waiting on. The renderer asks that question
    // itself, at the moment it would take a slot, and this is where the two are
    // joined. Passing the renderer bare compiles, passes every other test, and
    // quietly puts a background render alongside a person's on a cap of two.
    const { start } = boot(FULL);
    const deps = start.mock.calls[0]![0];

    await deps.ensureFreshPdf(7);

    expect(ensureFreshPdf).toHaveBeenCalledWith(7, isRenderInFlight);

    // AND THE ANSWER COMES BACK, which the argument assertion alone does not
    // say. A wrapper that awaits the real renderer and returns null is type
    // correct and passes everything above, while production reads every
    // successful render as "no servable PDF", counts a transient failure and
    // backs the report off. All three outcomes are forwarded, since each one
    // means something different to the sweeper.
    const sentinel = Symbol("render yielded") as never;
    for (const answer of ["/var/data/pdfs/report-7.pdf", null, sentinel]) {
      vi.mocked(ensureFreshPdf).mockResolvedValueOnce(answer as never);
      expect(await deps.ensureFreshPdf(7)).toBe(answer);
    }
  });

  it("stays off, quietly, when no credentials are set", () => {
    // The unconfigured deployment, which is every one before go-live. Not an
    // error: it is the product working as designed with a feature switched off.
    const { result, start, logger } = boot({} as NodeJS.ProcessEnv);
    expect(result.started).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("refuses LOUDLY when the credentials are set and the folder is not", () => {
    // A different failure from the one above, and the volume is the point.
    // Credentials present with no destination is somebody switching this on and
    // missing a variable, not somebody choosing to leave it off.
    const { result, start, logger } = boot({
      ...FULL,
      DROPBOX_ROOT_FOLDER: undefined,
    });
    expect(result.started).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
    expect(result.reason).toContain("DROPBOX_ROOT_FOLDER");
  });

  it("treats a whitespace-only folder as missing", () => {
    // Copy-pasting into an operator dashboard is exactly how a variable ends up
    // holding a single space, and `joinDropboxPath` would then refuse per
    // report, on the transient curve, for ever.
    const { result, start } = boot({ ...FULL, DROPBOX_ROOT_FOLDER: "   " });
    expect(result.started).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses when the epoch is missing", () => {
    const { result, start, logger } = boot({
      ...FULL,
      DROPBOX_SYNC_EPOCH: undefined,
    });
    expect(result.started).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
  });

  it.each([["2026"], ["2026-08"], ["2026-08-11"]])(
    "refuses the loose date %s, which would widen the cutoff",
    (value) => {
      // The dangerous half, and it is not a typo. `new Date("2026")` is a valid
      // date: the first of January. Each of these parses successfully and moves
      // the cutoff EARLIER than whoever typed it meant, which pulls in exactly
      // the history this variable exists to keep out of the client\'s folder.
      const { result, start } = boot({ ...FULL, DROPBOX_SYNC_EPOCH: value });
      expect(result.started).toBe(false);
      expect(start).not.toHaveBeenCalled();
    },
  );

  it("refuses a shape that parses but is not a real date", () => {
    // The pattern and the value are different questions.
    const { result } = boot({
      ...FULL,
      DROPBOX_SYNC_EPOCH: "2026-02-30T00:00:00Z",
    });
    expect(result.started).toBe(false);
  });

  it("accepts an offset, not only Z", () => {
    // The client is in Houston and somebody will reasonably type a local time.
    const { result, start } = boot({
      ...FULL,
      DROPBOX_SYNC_EPOCH: "2026-08-11T00:00:00-05:00",
    });
    expect(result.started).toBe(true);
    expect(start.mock.calls[0]![0].config.syncEpoch.toISOString()).toBe(
      "2026-08-11T05:00:00.000Z",
    );
  });

  it("refuses an epoch that is not a date, rather than running with one", () => {
    // The trap this exists for: `new Date("last tuesday")` is an Invalid Date
    // rather than a throw, and an Invalid Date compares false against
    // everything, so the marking statement would match no report at all. The
    // sweeper would run for ever, find nothing, and report no error.
    const { result, start } = boot({
      ...FULL,
      DROPBOX_SYNC_EPOCH: "last tuesday",
    });
    expect(result.started).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(result.reason).toContain("DROPBOX_SYNC_EPOCH");
  });

  it("does not start on a partial credential set", () => {
    // All three or none. A half-configured client fails at the first upload
    // with an auth error, which reads as a Dropbox outage rather than as a
    // variable somebody forgot.
    for (const missing of [
      "DROPBOX_APP_KEY",
      "DROPBOX_APP_SECRET",
      "DROPBOX_REFRESH_TOKEN",
    ]) {
      const { result, start } = boot({ ...FULL, [missing]: undefined });
      expect(result.started).toBe(false);
      expect(start).not.toHaveBeenCalled();
    }
  });

  it("announces the destination when it does start", () => {
    // Switching this on is the moment a client's documents begin moving. The
    // log line is the only record of which folder and which cutoff were in
    // force, and it is what somebody reads when the first report arrives
    // somewhere unexpected.
    const { logger } = boot(FULL);
    const [context] = logger.warn.mock.calls[0]!;
    expect(context).toMatchObject({
      rootFolder: "/TME - Houston Sales Folder/_Site Visits",
      syncEpoch: "2026-08-11T00:00:00.000Z",
    });
  });
});

describe("what the API is told about the running sweeper", () => {
  // Against the REAL starter, unlike everything above, because the question
  // here is what a running poller reports about itself. An injected stub could
  // not answer it, and the API reads these two to decide what to tell a project
  // manager about a client's document.
  const deps = (epoch: string) => ({
    store: {} as never,
    uploader: {} as never,
    ensureFreshPdf: async () => null,
    isRenderInFlight: () => false,
    pdfSizeBytes: async () => 0,
    config: { rootFolder: "/root", syncEpoch: new Date(epoch) },
  });

  it("reports nothing running before anything starts", () => {
    expect(isDropboxDeliveryRunning()).toBe(false);
    expect(activeDropboxSyncEpoch()).toBeNull();
  });

  it("forgets a stopped poller's cutoff while another is still running", () => {
    // The order that breaks it: start A, start B, stop B. A single slot holds
    // the most recently STARTED config, so the API would go on classifying
    // reports against B's cutoff while A is the sweeper doing the work.
    //
    // A huge interval so no tick ever fires: this is about lifecycle
    // bookkeeping, and a real tick would reach a store that is not there.
    const stopA = realStarter(deps("2026-01-01T00:00:00Z"), 3_600_000);
    const stopB = realStarter(deps("2026-08-01T00:00:00Z"), 3_600_000);
    try {
      expect(isDropboxDeliveryRunning()).toBe(true);
      stopB();
      expect(isDropboxDeliveryRunning()).toBe(true);
      expect(activeDropboxSyncEpoch()?.toISOString()).toBe(
        "2026-01-01T00:00:00.000Z",
      );
    } finally {
      stopA();
      stopB();
    }
    expect(isDropboxDeliveryRunning()).toBe(false);
    expect(activeDropboxSyncEpoch()).toBeNull();
  });

  it("reports the WIDEST cutoff while two are running, not the newest", () => {
    // With both alive, "the last one registered" and "the earliest" give
    // different answers, which is the only arrangement that tells them apart.
    // The earlier cutoff is the widest scope any running sweeper will actually
    // sweep, so reporting it cannot promise a PM a report is excluded when one
    // of them would in fact pick it up.
    const stopA = realStarter(deps("2026-01-01T00:00:00Z"), 3_600_000);
    const stopB = realStarter(deps("2026-08-01T00:00:00Z"), 3_600_000);
    try {
      expect(activeDropboxSyncEpoch()?.toISOString()).toBe(
        "2026-01-01T00:00:00.000Z",
      );
    } finally {
      stopA();
      stopB();
    }
  });

  it("survives a stop called twice without losing a running poller", () => {
    const stopA = realStarter(deps("2026-01-01T00:00:00Z"), 3_600_000);
    const stopB = realStarter(deps("2026-08-01T00:00:00Z"), 3_600_000);
    stopB();
    stopB();
    try {
      // A double stop that decremented twice would report nothing running while
      // A's timer is still ticking, and every report would read as "off".
      expect(isDropboxDeliveryRunning()).toBe(true);
    } finally {
      stopA();
    }
    expect(isDropboxDeliveryRunning()).toBe(false);
  });
});
