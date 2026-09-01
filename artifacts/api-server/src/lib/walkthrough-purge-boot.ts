import {
  MIN_ARMED_RETENTION_DAYS,
  PURGE_INTERVAL_MS,
  purgeArmed,
  purgeExpiredWalkthroughs,
  readRetention,
  retentionIsUsableArmed,
  walkthroughPurger,
  type PurgeResult,
} from "./walkthrough-purge";
import {
  countUnfencedArchives,
  markArchivePurged,
  selectExpiredArchives,
} from "./walkthrough-purge-store";
import { walkthroughArchiveDestination } from "./walkthrough-archive";
import { logger } from "./logger";

/** How many paths one log line names before it becomes noise. */
const MAX_NAMED_PATHS = 20;

/** One pass, wired to the real database and the archiver's own client. */
export async function runWalkthroughPurge(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PurgeResult> {
  const destination = walkthroughArchiveDestination();
  // THE ARCHIVER'S OWN CLIENT, registered at boot from the same
  // `createDropboxClient` call, never a new one. Its docblock states the rule:
  // one client so there is one access-token cache and one path-root cache. A
  // second would race the delivery sweeper for the same account rate limit and
  // lose the single-flight refresh.
  const purger = walkthroughPurger();
  if (destination === null || purger === null) return idlePass();
  return purgeExpiredWalkthroughs({
    destination,
    purger,
    env,
    selectExpired: selectExpiredArchives,
    countUnfenced: countUnfencedArchives,
    markPurged: markArchivePurged,
  });
}

/** What an unconfigured deployment reports: nothing happened, and nothing was wrong. */
function idlePass(): PurgeResult {
  return {
    armed: false,
    deleted: [],
    alreadyGone: [],
    wouldDelete: [],
    unfenced: 0,
    rowFailures: [],
    strays: [],
    malformed: [],
    folderMismatch: false,
    stoppedEarly: false,
    lostMarks: 0,
  };
}

export interface WalkthroughPurgeBootDeps {
  run?: (env?: NodeJS.ProcessEnv) => Promise<PurgeResult>;
  setIntervalFn?: typeof setInterval;
  log?: Pick<typeof logger, "info" | "warn" | "error">;
  env?: NodeJS.ProcessEnv;
  /** What the pass would find configured. Injected so the boot line is testable. */
  readState?: () => {
    videoFolder: string | null;
    hasPurger: boolean;
  };
}

/**
 * Say, once, whether retention is running and what it will do.
 *
 * ADDED AFTER READING A REAL BOOT LOG. Every other subsystem announces itself
 * there: Sentry, ffmpeg, the Dropbox delivery sweeper ("is ON", with the root
 * folder), the archiver ("is off", with the reason), the reclaimer's disk
 * gauge. This one printed nothing at all, so an operator could not tell whether
 * it had started, was disarmed, or had thrown on the way up. Silence that is
 * indistinguishable from health is the failure this repository keeps writing
 * up, and a pass that deletes from the client's account is the worst place for
 * it.
 *
 * FOUR STATES, AND THE LINE MUST AGREE WITH WHAT THE PASS WILL ACTUALLY DO.
 * The whole value of this line is that somebody trusts it, so a state the pass
 * treats differently gets its own wording. `armed` alone does not mean removal:
 * a retention below `MIN_ARMED_RETENTION_DAYS` is refused by the pass and
 * removes nothing, and announcing "ARMED" over that is a worse lie than saying
 * nothing, because it reads as confirmation that the switch took effect.
 *
 * WARN for the configured states, matching `startDropboxSync` and
 * `startWalkthroughArchive`, so the line survives a production log level:
 * "will anything be removed from the client's Dropbox, and from where" is what
 * somebody reads first. INFO for the unconfigured one, which is the shipped
 * default and means nobody has switched this on rather than anything being
 * wrong, and ERROR for the refused one, which is somebody switching it on and
 * getting it wrong.
 *
 * IT DOES NOT NAME A VARIABLE IT CANNOT SEE. An earlier version gave every off
 * state one hardcoded reason, naming the archive switch. That is one of the
 * ways `startWalkthroughArchive` can refuse: a root naming the top level of the
 * account and missing credentials both leave the same two registrations null
 * with the switch very much on. That boot logs the actual reason one line above
 * this one, so this line points at it rather than guessing.
 */
export function announceState(
  log: Pick<typeof logger, "info" | "warn" | "error">,
  state: { videoFolder: string | null; hasPurger: boolean },
  env: NodeJS.ProcessEnv,
): void {
  if (state.videoFolder === null) {
    log.info(
      {
        reason:
          "walkthrough archiving is off, so nothing is archived to purge; that line carries the reason",
      },
      "walkthrough retention is off",
    );
    return;
  }

  // A destination with no registered client. `startWalkthroughArchive` sets
  // both together or neither, so reaching here is a wiring fault rather than a
  // configuration one, and the pass would return an idle result that looks
  // exactly like a healthy quiet one.
  if (!state.hasPurger) {
    log.error(
      { videoFolder: state.videoFolder },
      "walkthrough retention is off: a destination is configured but no Dropbox client was registered for it",
    );
    return;
  }

  const retention = readRetention(env);
  // The value asked for travels with the line. Falling back silently is how
  // `WALKTHROUGH_RETENTION_DAYS=30d` reads back as a deliberate 365.
  const fields = {
    videoFolder: state.videoFolder,
    retentionDays: retention.days,
    ...(retention.rejected === null ? {} : { rejected: retention.rejected }),
  };

  if (!purgeArmed(env)) {
    log.warn(
      fields,
      "walkthrough retention is REHEARSING: it will name walkthroughs past their retention and remove none of them. Set WALKTHROUGH_PURGE_DELETE=true to arm it",
    );
    return;
  }

  if (!retentionIsUsableArmed(retention.days)) {
    log.error(
      { ...fields, floor: MIN_ARMED_RETENTION_DAYS },
      "walkthrough retention is armed but REFUSED: WALKTHROUGH_RETENTION_DAYS is below the floor an armed pass accepts, so nothing will be removed",
    );
    return;
  }

  log.warn(
    fields,
    "walkthrough retention is ARMED: walkthroughs past their retention will be REMOVED from the client's Dropbox",
  );
}

/**
 * Start the retention timer.
 *
 * ITS OWN START, not a link in the boot chain, for the reason
 * `startOrphanSweep` gives about itself: the chain in `index.ts` begins with a
 * database call, so a blip there rejects the whole thing and everything after
 * it is skipped. Retention that only runs when the database was healthy at boot
 * stops exactly when something is already wrong.
 *
 * ONE PASS AT BOOT, the same shape as `startOrphanSweep` and `startStripSweep`.
 *
 * An earlier version of this deliberately did NOT, arguing that a deploy-heavy
 * afternoon would run it against the client's account several times an hour.
 * That argument was thin and it cost the thing this feature is safest for. An
 * armed pass only ever removes walkthroughs already past their retention, so
 * running at 10:00 rather than at 14:00 is the same set of files and the same
 * outcome; the population is on the order of a hundred rows a year, so the API
 * spend is noise either way.
 *
 * What it bought was six hours between a deploy and any evidence. The disarmed
 * rehearsal is the whole safety mechanism here, and it was unreachable on
 * demand: nothing in the product can trigger a pass, so reading the list of
 * what WOULD be deleted meant waiting out the interval. A rehearsal an operator
 * cannot run is not much of a rehearsal, and the card asks in as many words for
 * this to be exercisable without waiting.
 *
 * Synchronous and cheap: it starts a timer and touches nothing, so the health
 * check never waits on it. The timer is `unref`'d so it cannot hold a shutdown
 * open.
 *
 * The single-flight latch is not decoration. Two overlapping passes would be
 * two deleters working from two different views of the same table.
 */
export function startWalkthroughPurge(
  deps: WalkthroughPurgeBootDeps = {},
): void {
  const run = deps.run ?? runWalkthroughPurge;
  const schedule = deps.setIntervalFn ?? setInterval;
  const log = deps.log ?? logger;
  const env = deps.env ?? process.env;
  const readState =
    deps.readState ??
    (() => ({
      videoFolder: walkthroughArchiveDestination()?.videoFolder ?? null,
      hasPurger: walkthroughPurger() !== null,
    }));

  announceState(log, readState(), env);

  let inFlight = false;

  const once = (): void => {
    if (inFlight) {
      log.warn({}, "walkthrough retention still running; skipping a tick");
      return;
    }
    inFlight = true;
    // THE SAME `env` THE ANNOUNCEMENT READ. Reading one and running the other
    // is how the boot line comes to describe a pass that is not happening.
    void run(env)
      .then((result) => reportPass(log, result))
      .catch((err: unknown) => {
        // The pass returns its outcomes and does not swallow. Anything arriving
        // here is a fault rather than an outcome, and it must be loud: a
        // silently caught bug looks exactly like a healthy quiet pass.
        log.error({ err }, "the walkthrough retention pass failed");
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const timer = schedule(once, PURGE_INTERVAL_MS);
  timer.unref?.();
  // AFTER the timer is scheduled, so a pass that somehow throws synchronously
  // cannot leave the service with no retention at all.
  once();
}

/**
 * What one pass says it did.
 *
 * ONE LINE PER THING THAT CAN BE TRUE, never one line whose wording depends on
 * which branch reached it. A pass that refused a row and removed nothing used
 * to be reportable as "purged archived walkthroughs", which is false about both
 * halves.
 */
export function reportPass(
  log: Pick<typeof logger, "info" | "warn" | "error">,
  result: PurgeResult,
): void {
  if (result.folderMismatch) {
    // Already logged with both folder names by the pass itself. This says what
    // it MEANT, which is that retention has stopped running entirely.
    log.error(
      {},
      "no walkthrough was purged because DROPBOX_ROOT_FOLDER does not match what the archive rows record; retention is not running until the two agree",
    );
  }

  if (result.wouldDelete.length > 0) {
    // THE REHEARSAL NAMES THE PATHS RATHER THAN COUNTING THEM. Counting is
    // right for a removal, where the files are gone and the number is the
    // outcome. Here the list IS the outcome: the only reason to run disarmed is
    // for a person to read it against what they expect to still exist.
    log.warn(
      {
        wouldDelete: result.wouldDelete.slice(0, MAX_NAMED_PATHS),
        wouldDeleteTotal: result.wouldDelete.length,
      },
      "archived walkthroughs are past their retention and were NOT removed: set WALKTHROUGH_PURGE_DELETE=true to arm the purge",
    );
  }

  if (result.unfenced > 0) {
    log.warn(
      { unfenced: result.unfenced },
      "archived walkthroughs are past their retention but carry no Dropbox file id, or were written under another namespace, so no pass can ever remove them; they need removing by hand",
    );
  }

  if (result.strays.length > 0) {
    log.error(
      {
        strays: result.strays.slice(0, MAX_NAMED_PATHS),
        strayTotal: result.strays.length,
      },
      "archived walkthroughs are recorded outside DROPBOX_ROOT_FOLDER and were skipped; nothing will ever purge them until somebody looks at those rows",
    );
  }

  // ITS OWN LINE, never merged with the strays one. A stray says the folder
  // moved and sends a reader to a dashboard value; this says a ROW is wrong and
  // sends them to the database. One sentence covering both would send half the
  // readers to the wrong place.
  //
  // IT CLAIMS NOTHING ABOUT THE FOLDER. This message used to say the rows were
  // "inside the configured folder" and that "the configuration is fine", which
  // was true only while the filename test ran after the containment test. It
  // runs first now, so a row counted here may ALSO be outside the folder, and
  // telling an operator the configuration is fine could be the opposite of what
  // is wrong. A stray line fires separately when there is evidence for that.
  if (result.malformed.length > 0) {
    log.error(
      {
        malformed: result.malformed.slice(0, MAX_NAMED_PATHS),
        malformedTotal: result.malformed.length,
      },
      "archived walkthrough rows name files the archiver could not have written, and were skipped; those rows need looking at whatever else this pass reports",
    );
  }

  if (result.rowFailures.length > 0) {
    log.warn(
      {
        rowFailures: result.rowFailures.slice(0, MAX_NAMED_PATHS),
        rowFailureTotal: result.rowFailures.length,
      },
      "Dropbox refused to remove some archived walkthroughs; the rest of the pass continued",
    );
  }

  if (result.deleted.length > 0 || result.alreadyGone.length > 0) {
    log.warn(
      {
        deleted: result.deleted.length,
        alreadyGone: result.alreadyGone.length,
      },
      "removed archived walkthroughs past their retention from the client's Dropbox",
    );
  }

  if (result.lostMarks > 0) {
    log.error(
      { lostMarks: result.lostMarks },
      "removed archived walkthroughs whose rows had changed, so nothing records those deletions",
    );
  }

  if (result.stoppedEarly) {
    log.warn(
      {},
      "the walkthrough retention pass ended early on a Dropbox failure; the rest waits for the next tick",
    );
  }
}
