import { statSync } from "fs";
import {
  dropboxCredentialsFromEnv,
  createDropboxClient,
} from "./dropbox-client";
import { dropboxSyncStore } from "./dropbox-sync-store";
import {
  MAX_SYNC_PDF_BYTES,
  startDropboxSyncPoller,
} from "./dropbox-sync-runner";
import { ensureFreshPdf, isRenderInFlight } from "./ensure-fresh-pdf";
import { PDF_LAYOUT_VERSION } from "./pdf-layout-version";
import { captureJobError } from "./observability";
import { logger } from "./logger";

/**
 * Decide whether to start the Dropbox sweeper, and start it.
 *
 * A module rather than a block inside `index.ts`, because nothing in the suite
 * reaches `index.ts` and this is the code that decides whether a client's
 * documents start moving. Every reason to refuse is a branch a test can take.
 *
 * REFUSES RATHER THAN GUESSES, on every missing setting. The sweeper writes into
 * the client's own Dropbox, and the failure mode of starting it half-configured
 * is not an error page: it is either nothing happening quietly, or files landing
 * somewhere nobody chose. Both are worse than the API booting without it, which
 * is why every path here logs what is missing and returns null.
 */
export interface DropboxSyncBootDeps {
  env: NodeJS.ProcessEnv;
  /** Injected so a test can prove the poller was or was not started. */
  start: typeof startDropboxSyncPoller;
  log: Pick<typeof logger, "info" | "warn" | "error">;
  /**
   * Injected so a test can prove a REJECTED upsert neither throws out of this
   * synchronous function nor prevents the poller starting. Defaults to the
   * real store method.
   */
  recordActiveRenderer?: (layoutVersion: string) => Promise<void>;
  /**
   * Injected so a test can prove ONE resolved ceiling reaches BOTH the client
   * and the runner's config. Nothing else can see that pairing: the client keeps
   * its ceiling in a private field, and every harness in the runner's own suite
   * injects a fake uploader, so the two halves only ever meet here.
   *
   * Defaults to the real factory.
   */
  createClient?: typeof createDropboxClient;
}

export interface DropboxSyncBootResult {
  started: boolean;
  /** Why not, for the log and for the tests. Null when it started. */
  reason: string | null;
  stop: (() => void) | null;
}

/**
 * The oldest report the sweeper will pick up, as an absolute instant.
 *
 * Required, with no default, and both of the obvious defaults are traps. A
 * constant in the code is a date somebody has to remember to change and cannot
 * be right for two deployments. "Now, at boot" is worse and looks safer: the
 * window would move forward on every restart, so a report edited before the last
 * deploy and never delivered would be excluded for ever, silently, and the only
 * symptom is the general contractor never receiving it.
 *
 * What it is FOR is more specific than "don't do too much work". This product
 * has production reports going back to July, and one of them is a field test.
 * The epoch is what stops the first tick after go-live pushing a document titled
 * "ALPHA - Field test" into the folder a general contractor reads. Delivering
 * history is a deliberate act with its own decision behind it, not a side effect
 * of switching the feature on.
 */
/**
 * Full ISO 8601 instant, with a date, a time and a zone. Nothing looser.
 *
 * `new Date` is far more permissive than that and every extra thing it accepts
 * here is dangerous in the same direction: `"2026"` parses as the first of
 * January, `"2026-08"` as the first of August, and both silently WIDEN the
 * cutoff to include reports this variable exists to keep out. A value that
 * means one thing to the person typing it and a wider thing to the sweeper is
 * worse than a value it refuses.
 */
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function readEpoch(raw: string | undefined): Date | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  const shape = ISO_INSTANT.exec(trimmed);
  if (!shape) return null;

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;

  // The shape and the calendar are different questions, and V8 answers the
  // second one leniently: `new Date("2026-02-30T00:00:00Z")` is not an Invalid
  // Date, it is the second of March. Measured here, after a test asserting the
  // opposite failed.
  //
  // Written as ONE round trip rather than as three comparisons of year, month
  // and day. That version was written first and a mutation exposed it as partly
  // dead: an overflowing day cascades into the month and an overflowing month
  // into the year, so no individual comparison could be made to fail on its own
  // and deleting one changed nothing any test could see.
  //
  // Built from the matched digits and compared in UTC, which makes it
  // independent of the offset. Comparing the PARSED instant's date against the
  // written one would reject a legitimate "2026-08-11T20:00:00-05:00", which is
  // the twelfth in UTC.
  const [, year, month, day] = shape;
  const asUtc = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day)),
  );
  if (asUtc.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) {
    return null;
  }

  return parsed;
}

export function startDropboxSync(
  deps: DropboxSyncBootDeps,
): DropboxSyncBootResult {
  const { env, start, log } = deps;

  const credentials = dropboxCredentialsFromEnv(env);
  if (!credentials) {
    const reason =
      "DROPBOX_APP_KEY, DROPBOX_APP_SECRET and DROPBOX_REFRESH_TOKEN are not all set";
    log.info({ reason }, "Dropbox delivery is off");
    return { started: false, reason, stop: null };
  }

  const rootFolder = env.DROPBOX_ROOT_FOLDER?.trim();
  if (!rootFolder) {
    // Louder than the credentials case, and the difference is deliberate. Three
    // credentials absent reads as "nobody has switched this on". A root folder
    // absent while the credentials are present reads as "somebody switched it on
    // and missed one", which is a half-configured deployment rather than an
    // unconfigured one.
    const reason =
      "DROPBOX_ROOT_FOLDER is not set, and the credentials are; refusing to guess a destination inside the client's account";
    log.error({ reason }, "Dropbox delivery is off");
    return { started: false, reason, stop: null };
  }

  const syncEpoch = readEpoch(env.DROPBOX_SYNC_EPOCH);
  if (!syncEpoch) {
    const reason =
      "DROPBOX_SYNC_EPOCH is missing, or is not a full ISO instant such as 2026-08-11T00:00:00Z; without a trustworthy cutoff the sweeper would either deliver the whole archive or nothing at all";
    log.error({ reason }, "Dropbox delivery is off");
    return { started: false, reason, stop: null };
  }

  const createClient = deps.createClient ?? createDropboxClient;

  // ONE BINDING, TWO CONSUMERS. Two reads of one constant would agree today and
  // drift the moment somebody parameterises one of them, and nothing downstream
  // can see the pair: the client's copy is private and the runner's suite always
  // injects a fake uploader. This function is where both halves are in scope, so
  // this is where they are bound, exactly as the render yield below is. Why both
  // halves exist, and why no environment variable feeds this, are on
  // `DropboxClientOptions.maxPdfBytes`.
  const maxPdfBytes = MAX_SYNC_PDF_BYTES;

  // CLAIM THE ACTIVE RENDERER, fire-and-forget, before the poller's first
  // tick can ask the predicate anything. Not awaited: this function is
  // synchronous by design (`index.ts` starts it before the health check is
  // serving, and nothing may keep that waiting), and the first tick is thirty
  // seconds out while this write is milliseconds. A failure is logged and the
  // poller still starts, because delivery of content edits must never depend
  // on this row: the proactive renderer clause simply stays inert, for this
  // process, until a boot that manages the write. The costs of last-boot-wins
  // are stated on the predicate's docblock in `dropbox-sync-sql.ts`.
  const recordActiveRenderer =
    deps.recordActiveRenderer ?? dropboxSyncStore.recordActiveRenderer;
  void recordActiveRenderer(PDF_LAYOUT_VERSION).catch((err) => {
    log.error(
      { err, layoutVersion: PDF_LAYOUT_VERSION },
      "could not record this build as the active renderer; renderer improvements will not be delivered proactively by this process",
    );
    // TO SENTRY AS WELL AS THE LOG, because nothing else can ever surface
    // this state: the fence carries its own blindness (the watchdog's
    // population excludes what the fence excludes), the PM panel derives
    // "synced", and this write is attempted exactly once per process life. A
    // boot log line scrolls; this pages. There is no retry on purpose: a
    // process whose database is genuinely down fails its health check and is
    // restarted, which re-runs this write, and a retry timer here could
    // re-assert an older build over a newer boot during a rapid double
    // deploy.
    captureJobError(
      err instanceof Error ? err : new Error(String(err)),
      "dropbox_active_renderer_claim",
    );
  });

  const stop = start({
    store: dropboxSyncStore,
    // `createDropboxClient`, not `createDropboxUploader`, so the folder-link
    // capability is expressed in the TYPE that reaches the poller rather than
    // discovered by a runtime probe. Both factories return the same instance
    // today, so the feature worked either way; that is exactly the problem.
    // Narrowing `createDropboxUploader` to honour its own declared return type,
    // with a wrapper or a second implementation, would have turned the folder
    // link into a permanent "delivery is off" with no type error, no failing
    // test and no log line.
    uploader: createClient(credentials, { maxPdfBytes }),
    // THE YIELD IS BOUND HERE, and this is the only place both halves are in
    // scope. The sweeper renders on a timer nobody is waiting on, so it stands
    // aside for a person's render; the renderer asks this hook synchronously at
    // the moment it would take a slot, so a report whose file is already fresh
    // is delivered whatever anyone is downloading. Passing `ensureFreshPdf`
    // bare, or handing the runner `isRenderInFlight` to check for itself, are
    // both how the sweeper went back to standing aside for renders it was never
    // going to perform.
    ensureFreshPdf: (reportId: number) =>
      ensureFreshPdf(reportId, isRenderInFlight),
    // `statSync` rather than a promise-based stat: the runner reads this
    // immediately after a render it awaited, so the file is local and present,
    // and the async version buys nothing on a path that already holds a lease.
    pdfSizeBytes: async (localPath: string) => statSync(localPath).size,
    config: { rootFolder, syncEpoch, maxPdfBytes },
  });

  log.warn(
    {
      rootFolder,
      syncEpoch: syncEpoch.toISOString(),
    },
    "Dropbox delivery is ON; reports edited since the epoch will be pushed to the client's folder",
  );

  return { started: true, reason: null, stop };
}
