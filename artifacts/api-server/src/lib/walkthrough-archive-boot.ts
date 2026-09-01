import {
  createDropboxClient,
  dropboxCredentialsFromEnv,
} from "./dropbox-client";
import {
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
 * The exact value that arms archiving. Nothing else does.
 *
 * Compared against the RAW string, with no trim and no case fold, which is the
 * same contract `WALKTHROUGH_PURGE_DELETE` and `ORPHAN_SWEEP_DELETE` state. The
 * reason to spell it out here is that this switch now carries more weight than
 * those two: the destination is `DROPBOX_ROOT_FOLDER`, which production always
 * has because delivery depends on it, so this comparison is the whole distance
 * between a merge and 500MB of the client's footage moving into their account.
 * `=false`, `=0`, `True` and `" true"` are all values somebody could type
 * meaning yes, and every one of them leaves this off.
 */
const ARCHIVE_SWITCH = "true";

/**
 * Decide, once, whether finished walkthroughs are archived, and where.
 *
 * EVERY REFUSAL LIVES HERE, where a test can reach it, for the same reason
 * `startDropboxSync` keeps its three. `index.ts` is covered by nothing.
 *
 * IT SHIPS OFF. `WALKTHROUGH_ARCHIVE` is absent from `render.yaml`'s managed
 * values on purpose, so merging this deploys the code and arms nothing; it is
 * typed into the Render dashboard as a separate, deliberate act. That is the
 * shape `ORPHAN_SWEEP_DELETE` uses, and the reason is the same: the first run of
 * something that writes into the client's own storage should be a decision, not
 * a side effect of a merge.
 *
 * THE DESTINATION IS THE REPORTS FOLDER, and that is the point of this module
 * rather than an economy. The walkthrough belongs in the same jobsite folder as
 * the PDF built from it, so the two must resolve to one folder, and the only way
 * two hand-typed dashboard values agree for ever is for there to be one of them.
 * `describeFolderCollision` used to refuse exactly this arrangement, on the
 * premise that a general contractor reads the reports folder. That premise was
 * retired: nobody outside TME is a member of the account, and every share link
 * this product mints asks Dropbox for `audience: "team"`, so a link cannot reach
 * one. Both halves of that are the client's to change without telling us, which
 * is why it is written down here rather than enforced in code.
 *
 * THE ORDER OF THE REFUSALS IS PART OF THE CONTRACT. The switch is read first,
 * because being switched off is the shipped default and reading the folder first
 * would log an ordinary deployment as broken configuration. The registrations
 * are cleared on every path out, including the successful one's failures, so a
 * second call can never inherit a destination the first one armed.
 *
 * ARCHIVING CAN BE ON WHILE PDF DELIVERY IS OFF, and that is accepted rather
 * than prevented. `startDropboxSync` refuses on a missing or invalid
 * `DROPBOX_SYNC_EPOCH` and `index.ts` discards that result, so a walkthrough can
 * land in a jobsite folder no PDF is being delivered to. It is recoverable: the
 * PDF arrives in that same folder as soon as the epoch is fixed, so co-location
 * is reached late rather than lost. Making this depend on the sweeper's boot
 * would let one mistyped epoch silently disable archiving too, which trades a
 * recoverable gap for a wider silent one.
 */
export function startWalkthroughArchive(
  deps: WalkthroughArchiveBootDeps,
): WalkthroughArchiveBootResult {
  const { env } = deps;
  const log = deps.log ?? logger;

  // CLEARED BEFORE ANY DECISION, not inside each refusal. A boot that returns
  // early without clearing leaves whatever a previous call armed, and the
  // failure is invisible: the log says archiving is off while the destination
  // singleton still holds a live uploader and the purge still holds a client
  // that can delete. Doing it once here is also what lets every refusal test
  // run AFTER a successful arm, which is the only arrangement that proves the
  // clearing happens rather than that it was never needed.
  setWalkthroughArchiveDestination(null);
  setWalkthroughPurger(null);

  if (env.WALKTHROUGH_ARCHIVE !== ARCHIVE_SWITCH) {
    // INFO, not error, and the asymmetry with the next two is deliberate. Not
    // being switched on is the shipped default and means "nobody has turned
    // this on yet". The refusals below mean somebody turned it on and got the
    // rest wrong, which is a different thing to read in a log.
    const reason =
      env.WALKTHROUGH_ARCHIVE === undefined
        ? "WALKTHROUGH_ARCHIVE is not set"
        : "WALKTHROUGH_ARCHIVE is set to something other than the exact string true";
    log.info({ reason }, "walkthrough archiving is off");
    return { started: false, reason };
  }

  const videoFolder = env.DROPBOX_ROOT_FOLDER?.trim();
  // NORMALISED THE WAY `joinVideoPath` NORMALISES, so a value that is truthy
  // here and empty there cannot get past. `"/"` and `"///"` are both truthy
  // strings that strip to nothing: without this they arm the archiver, log
  // "archiving is on", and then throw out of `joinVideoPath` on every single
  // report for ever. A boot whose whole job is to hold the refusals must not
  // arm a destination that can never succeed.
  if (!videoFolder || videoFolder.replace(/^\/+|\/+$/g, "") === "") {
    const reason = videoFolder
      ? "WALKTHROUGH_ARCHIVE is on but DROPBOX_ROOT_FOLDER names the top level of the account rather than a folder"
      : "WALKTHROUGH_ARCHIVE is on but DROPBOX_ROOT_FOLDER is not set";
    log.error({ reason }, "walkthrough archiving is off");
    return { started: false, reason };
  }

  const credentials = dropboxCredentialsFromEnv(env);
  if (!credentials) {
    const reason =
      "WALKTHROUGH_ARCHIVE is on but DROPBOX_APP_KEY, DROPBOX_APP_SECRET and DROPBOX_REFRESH_TOKEN are not all set";
    log.error({ reason }, "walkthrough archiving is off");
    return { started: false, reason };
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
    "walkthrough archiving is on; finished walkthroughs are uploaded to the client's Dropbox, into the same jobsite folder as their report, before the local copy is discarded",
  );
  return { started: true, reason: null };
}
