import {
  createDropboxClient,
  dropboxCredentialsFromEnv,
} from "./dropbox-client";
import {
  describeFolderCollision,
  setWalkthroughArchiveDestination,
  type WalkthroughArchiveDestination,
} from "./walkthrough-archive";
import { setWalkthroughPurger } from "./walkthrough-purge";
import { logger } from "./logger";

export type WalkthroughArchiveBootDeps = {
  env: NodeJS.ProcessEnv;
  log?: Pick<typeof logger, "info" | "warn" | "error">;
  createClient?: typeof createDropboxClient;
};

export type WalkthroughArchiveBootResult = {
  started: boolean;
  /** Why it is off, when it is. Null when it started. */
  reason: string | null;
};

/**
 * Decide, once, whether finished walkthroughs are archived, and where.
 *
 * EVERY REFUSAL LIVES HERE, where a test can reach it, for the same reason
 * `startDropboxSync` keeps its three. `index.ts` is covered by nothing.
 *
 * IT SHIPS OFF. `DROPBOX_VIDEO_FOLDER` is absent from `render.yaml`'s managed
 * values on purpose, so merging this deploys the code and arms nothing; the
 * folder is typed into the Render dashboard as a separate, deliberate act once
 * somebody has decided where in TME's account the footage should live. That is
 * the same shape `ORPHAN_SWEEP_DELETE` uses, and the reason is the same: the
 * first run of something that writes into the client's own storage should be a
 * decision, not a side effect of a merge.
 */
export function startWalkthroughArchive(
  deps: WalkthroughArchiveBootDeps,
): WalkthroughArchiveBootResult {
  const { env } = deps;
  const log = deps.log ?? logger;

  const videoFolder = env.DROPBOX_VIDEO_FOLDER?.trim();
  // NORMALISED THE WAY `joinVideoPath` NORMALISES, so a value that is truthy
  // here and empty there cannot get past. `"/"` and `"///"` are both truthy
  // strings that strip to nothing: without this they arm the archiver, log
  // "archiving is on", and then throw out of `joinVideoPath` on every single
  // report for ever. A boot whose whole job is to hold the refusals must not
  // arm a destination that can never succeed.
  if (!videoFolder || videoFolder.replace(/^\/+|\/+$/g, "") === "") {
    // INFO, not error, and the asymmetry with the next two is deliberate. No
    // video folder is the shipped default and means "nobody has switched this
    // on yet". The refusals below mean somebody switched it on and got it
    // wrong, which is a different thing to read in a log.
    const reason = videoFolder
      ? "DROPBOX_VIDEO_FOLDER names the top level of the account rather than a folder"
      : "DROPBOX_VIDEO_FOLDER is not set";
    log.info({ reason }, "walkthrough archiving is off");
    setWalkthroughArchiveDestination(null);
    setWalkthroughPurger(null);
    return { started: false, reason };
  }

  const credentials = dropboxCredentialsFromEnv(env);
  if (!credentials) {
    const reason =
      "DROPBOX_VIDEO_FOLDER is set but DROPBOX_APP_KEY, DROPBOX_APP_SECRET and DROPBOX_REFRESH_TOKEN are not all set";
    log.error({ reason }, "walkthrough archiving is off");
    setWalkthroughArchiveDestination(null);
    setWalkthroughPurger(null);
    return { started: false, reason };
  }

  const reportFolder = env.DROPBOX_ROOT_FOLDER?.trim() ?? "";
  const collision = describeFolderCollision(reportFolder, videoFolder);
  if (collision) {
    log.error({ reason: collision }, "walkthrough archiving is off");
    setWalkthroughArchiveDestination(null);
    setWalkthroughPurger(null);
    return { started: false, reason: collision };
  }

  const createClient = deps.createClient ?? createDropboxClient;
  const client = createClient(credentials);
  const destination: WalkthroughArchiveDestination = {
    videoFolder,
    upload: client,
  };
  setWalkthroughArchiveDestination(destination);
  // THE SAME CLIENT, registered twice under two narrow types. The archiver may
  // upload; the retention pass may delete. Neither can reach the other's
  // methods through its own registration, and both share one token cache and
  // one path-root cache because there is only ever one object.
  setWalkthroughPurger(client);

  // WARN so it survives a production log level, exactly as `startDropboxSync`
  // does: "where does the client's footage go" is the line somebody reads first
  // when a file turns up somewhere unexpected.
  log.warn(
    { videoFolder },
    "walkthrough archiving is on; finished walkthroughs are uploaded to the client's Dropbox before the local copy is discarded",
  );
  return { started: true, reason: null };
}
