import { statSync } from "fs";
import {
  dropboxCredentialsFromEnv,
  createDropboxUploader,
} from "./dropbox-client";
import { dropboxSyncStore } from "./dropbox-sync-store";
import { startDropboxSyncPoller } from "./dropbox-sync-runner";
import { ensureFreshPdf, isRenderInFlight } from "./ensure-fresh-pdf";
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
function readEpoch(raw: string | undefined): Date | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  // `new Date("nonsense")` is an Invalid Date rather than a throw, and an
  // Invalid Date compared against anything is false, so a typo here would make
  // the marking statement match no report at all and the sweeper would sit
  // there finding nothing to do, for ever, with no error anywhere.
  if (Number.isNaN(parsed.getTime())) return null;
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
      "DROPBOX_SYNC_EPOCH is missing or not a date; without it the sweeper would either deliver the whole archive or nothing at all";
    log.error({ reason }, "Dropbox delivery is off");
    return { started: false, reason, stop: null };
  }

  const stop = start({
    store: dropboxSyncStore,
    uploader: createDropboxUploader(credentials),
    ensureFreshPdf,
    isRenderInFlight,
    // `statSync` rather than a promise-based stat: the runner reads this
    // immediately after a render it awaited, so the file is local and present,
    // and the async version buys nothing on a path that already holds a lease.
    pdfSizeBytes: async (localPath: string) => statSync(localPath).size,
    config: { rootFolder, syncEpoch },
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
