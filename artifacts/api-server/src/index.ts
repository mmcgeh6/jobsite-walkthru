// Sentry first: ESM evaluates imports in order, and the SDK must exist
// before express and the job runner load. (ClickUp 86bba0335)
import "./instrument";
import app from "./app";
import { startServer } from "./lib/server-timeouts";
import { logger } from "./lib/logger";
import { resolveResetDelivery, resetLinkBase } from "./lib/reset-delivery";
import { captureJobError } from "./lib/observability";
import { checkFfmpegAvailability } from "./lib/frame-extractor";
import {
  reconcileInterruptedJobs,
  sweepOrphanedVideos,
  kickJobRunner,
} from "./lib/job-runner";
import { startVideoSweep } from "./lib/video-sweep-boot";
import { findRetiredStatusValues } from "./lib/status-vocabulary-audit";
import { startDropboxSync } from "./lib/dropbox-sync-boot";
import { startWalkthroughArchive } from "./lib/walkthrough-archive-boot";
import { startStripSweep } from "./lib/frame-strip-boot";
import { startDropboxSyncPoller } from "./lib/dropbox-sync-runner";
import { startJobWatchdog } from "./lib/job-watchdog-boot";
import { startOrphanSweep } from "./lib/orphan-artifact-sweep-boot";
import { startWalkthroughPurge } from "./lib/walkthrough-purge-boot";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = startServer(app, port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info(
    { port, requestTimeoutMs: server.requestTimeout },
    "Server listening",
  );

  // Password reset ships disarmed. Say which state this deployment is in, once,
  // because "the link never arrived" and "nothing sends links here" look
  // identical from the outside and the route cannot tell them apart either: it
  // answers every address the same way on purpose.
  {
    const delivery = resolveResetDelivery(logger);
    const base = resetLinkBase();
    // A base that was REFUSED and one that was never set both resolve to null,
    // and the runbook sends whoever is wondering why no link arrived to this
    // line. Reporting a typo as an omission sends them after the wrong thing.
    const baseState = process.env["PASSWORD_RESET_LINK_BASE"]
      ? "set but refused, it is not an absolute https address"
      : "unset";
    if (delivery && base) {
      logger.info(
        { delivery: delivery.describe, base },
        "Password reset is ARMED",
      );
    } else {
      logger.info(
        {
          delivery: delivery ? delivery.describe : "none",
          base: base ?? baseState,
        },
        "Password reset is DISARMED, the route will refuse every address",
      );
    }
  }

  // Probe the media binaries once, loudly. A missing ffmpeg degrades the product
  // (reports generate with no screenshots) but the rest of the API still works,
  // so we log and carry on rather than exit — killing the server would turn a
  // degraded deployment into an outage.
  const availability = checkFfmpegAvailability();
  if (!availability.ffmpeg) {
    logger.error(
      { ffmpegPath: availability.ffmpegPath },
      "ffmpeg is not available — reports will be generated without any screenshots. Install ffmpeg or ensure the ffmpeg-static dependency resolved for this platform.",
    );
  } else if (!availability.ffprobe) {
    logger.warn(
      "ffprobe is not available — video duration is unknown, so the timestamp bounds check is skipped. Frame extraction still works.",
    );
  } else {
    logger.info(
      { ffmpegPath: availability.ffmpegPath },
      "ffmpeg and ffprobe available",
    );
  }

  // Migration 0006 unified the status vocabulary, but it cannot close its own
  // gap: Render applies migrations before this image goes live, so the previous
  // image spends a few minutes still writing the retired vocabulary after the
  // rewrite has already run, and migrations are append-only. Nothing downstream
  // would ever complain, because both columns are plain text and every reader
  // degrades gracefully. Checking here means a stale row costs one log line on
  // the next deploy instead of one confusing page months later.
  //
  // Not awaited, and after listen(), for the same reason as the reconcile below.
  // A slow database must not turn into a failed deploy.
  void findRetiredStatusValues()
    .then(({ reports, findings }) => {
      if (reports.length > 0 || findings.length > 0) {
        logger.error(
          { reports, findings },
          "found stored statuses outside the agreed vocabulary — re-run the UPDATE statements in lib/db/drizzle/0006_unify_status_taxonomy.sql for the values listed here",
        );
      }
    })
    .catch((err) => {
      logger.error(
        { err },
        "could not check the stored status vocabulary; a stale value would go unreported",
      );
      captureJobError(err, "status_vocabulary_audit");
    });

  // The Dropbox sweeper. This is the line that makes the product write into
  // TME's own Dropbox, and it is the last step of card 86bb0vkkq.
  //
  // Synchronous and before the reconcile, unlike the two blocks below, because
  // it starts a timer rather than doing work: nothing here is awaited, so
  // there is nothing to keep the health check waiting on. One database write
  // does leave this call, the active-renderer upsert, and it is deliberately
  // fire-and-forget: the boot logs a failure and starts the poller anyway.
  // The timer itself is unref'd, so it cannot hold a shutdown open.
  //
  // Every reason it might refuse lives in `startDropboxSync`, where a test can
  // reach it. `index.ts` is not covered by anything.
  startDropboxSync({
    env: process.env,
    start: startDropboxSyncPoller,
    log: logger,
  });

  // Decides once whether a finished walkthrough is uploaded before its local
  // copy is discarded, and refuses to arm on a destination that collides with
  // the reports folder. Synchronous and starts no timer: the archive is a step
  // inside the job, not a sweeper, and `walkthrough-archive.ts` says at length
  // why. Every reason it might refuse lives in `startWalkthroughArchive`, where
  // a test can reach it.
  startWalkthroughArchive({ env: process.env, log: logger });

  // Its OWN start, not a link in the chain below. That chain begins with a
  // database call, and a blip there rejects the whole thing: everything after
  // it is silently skipped. Reclamation that only runs when the database was
  // healthy at boot is reclamation that stops exactly when something is already
  // wrong. Same shape as startDropboxSync above, and for the same reason.
  startStripSweep();

  // The reclaim that does NOT wait for the next boot. Same reasoning as the two
  // above for being its own start rather than a link in the chain below: what
  // it recovers is a PM's frozen progress bar, and a reclaim that only runs
  // when the database happened to be healthy at boot stops precisely when
  // something is already wrong.
  startJobWatchdog();

  // Reclaims the screenshots, PDFs and staged photos that no row can reach any
  // more, and reports free space on the volume while it is there. Its own start
  // for the same reason as the three above, and it must NOT be chained after
  // the reconcile below even though it looks related: a database blip there
  // would skip the only thing that reports the disk filling up, on exactly the
  // deploy where somebody is trying to find out why generation stopped.
  startOrphanSweep();

  // Retention on the walkthroughs already filed in the client's account. Its
  // own start for the same reason as the three above. It schedules the timer
  // and then runs one pass immediately: see `startWalkthroughPurge`. Ships
  // disarmed, so that pass rehearses and removes nothing until somebody sets
  // WALKTHROUGH_PURGE_DELETE in the dashboard.
  startWalkthroughPurge();

  // Every deploy kills whatever was mid-pipeline, and deploys now happen on
  // merge to main, so this is a routine event rather than an exotic one. Without
  // this sweep those jobs stay `running` for ever and the PM watches a progress
  // bar that will never move again.
  //
  // Deliberately not awaited and deliberately after listen(): the health check
  // has to start answering immediately or Render fails the deploy, and a
  // database that is slow to come back must not turn into a failed deploy.
  // ARMED OUTSIDE THE CHAIN, and that placement is the whole point.
  //
  // It lived inside the reconcile's `.then()` first, which read as tidy and was
  // a real defect: a reconcile that REJECTS, or a boot sweep that throws, takes
  // the `.catch` below and the timer is never started. The process then behaves
  // exactly as it did before this existed, reclaiming only at boot, and it does
  // so silently. That matters more than an ordinary missed timer, because
  // `job-runner.ts` keeps a walkthrough at the attempt cap for any failure it
  // can NAME, and its entire argument for doing so is that this reclaimer
  // bounds the cost. A boot failure would disarm the bound and leave the
  // keeping. Said with the condition, because without it this read as a promise
  // that no terminal failure ever discards an upload, which is not what that
  // branch does.
  //
  // Nothing is lost by hoisting it. `startVideoSweep` deliberately runs no pass
  // on the way in, and its first tick is an hour out, by which time the
  // reconcile has long since settled either way. The ordering requirement
  // belongs to the immediate pass below, which is still strictly after the
  // reconcile so a requeued job's video is protected before anything sweeps.
  startVideoSweep();

  void reconcileInterruptedJobs()
    .then(({ recovered, requeued, failed }) => {
      if (recovered || requeued || failed) {
        logger.warn(
          { recovered, requeued, failed },
          "recovered report jobs interrupted by a restart",
        );
      }
      // Requeued jobs need someone to pick them up; nothing else will until the
      // next upload happens to wake the runner.
      kickJobRunner();

      // Strictly after the reconcile: requeued jobs are back in `queued` by now,
      // so the sweep will not delete a video one of them still needs.
      return sweepOrphanedVideos().then((removed) => {
        if (removed > 0) {
          logger.warn({ removed }, "removed orphaned uploaded videos");
        }
      });
    })
    .catch((err) => {
      // The exact "job stuck forever, PM watches a frozen bar" scenario the
      // job captures exist for — just at boot. pino never forwards it, and a
      // handled rejection never reaches Sentry's global handlers.
      logger.error(
        { err },
        "could not reconcile interrupted report jobs; any job left running will stay stuck",
      );
      captureJobError(err, "boot_reconcile");
      // KICK ANYWAY. Rows that were already `queued` before this process
      // started have nothing to do with the reconcile, and the only thing that
      // claims them is this call: the watchdog kicks only when its own pass
      // requeued something, so a queue that was full at boot stays full until
      // an unrelated upload arrives. Before this, one failed reconcile meant a
      // PM's queued report waited for the next person to upload. Raised by
      // cross-model review.
      kickJobRunner();
    });
});
