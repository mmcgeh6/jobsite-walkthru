import app from "./app";
import { logger } from "./lib/logger";
import { checkFfmpegAvailability } from "./lib/frame-extractor";
import {
  reconcileInterruptedJobs,
  sweepOrphanedVideos,
  kickJobRunner,
} from "./lib/job-runner";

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

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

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

  // Every deploy kills whatever was mid-pipeline, and deploys now happen on
  // merge to main, so this is a routine event rather than an exotic one. Without
  // this sweep those jobs stay `running` for ever and the PM watches a progress
  // bar that will never move again.
  //
  // Deliberately not awaited and deliberately after listen(): the health check
  // has to start answering immediately or Render fails the deploy, and a
  // database that is slow to come back must not turn into a failed deploy.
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
      logger.error(
        { err },
        "could not reconcile interrupted report jobs; any job left running will stay stuck",
      );
    });
});
