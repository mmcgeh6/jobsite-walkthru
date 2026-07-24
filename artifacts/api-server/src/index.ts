import app from "./app";
import { logger } from "./lib/logger";
import { checkFfmpegAvailability } from "./lib/frame-extractor";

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
});
