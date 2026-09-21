import * as Sentry from "@sentry/node";
import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import {
  errorHandler,
  isClientFaultError,
  tagClientAbort,
} from "./middlewares/error-handler";
import {
  originFenceBootWarning,
  requireKnownOrigin,
} from "./middlewares/require-known-origin";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());

// Before the body parsers, so a request from an unknown origin is refused
// without its body being read. After cors(), which answers the preflight.
const originFenceWarning = originFenceBootWarning();
if (originFenceWarning) logger.warn(originFenceWarning);
app.use(requireKnownOrigin);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Increase request timeout for long-running video analysis (up to 15 minutes)
app.use((_req, res, next) => {
  res.setTimeout(15 * 60 * 1000);
  next();
});

app.use("/api", router);

// BEFORE Sentry's hand-off, so both the capture decision below and the log
// level in errorHandler see a typed ClientAbortError rather than one of the
// three different plain Errors multer raises for a request that ended early.
// Ordering is the whole point: registered after Sentry, this would tag an
// error that had already been reported.
app.use(tagClientAbort);

// Sentry's error hand-off sits between the routes and errorHandler: it
// captures then forwards, so errorHandler still owns the response shape
// (fixed generic 500, no detail across the network). No-op when the DSN env
// var is absent. shouldHandleError mirrors errorHandler's own 400
// classification — a MulterError carries no .status, so the SDK's default
// would report every oversized-video upload as an unhandled 500, turning
// everyday PM input into alerts and quota burn. (ClickUp 86bba0335; review)
Sentry.setupExpressErrorHandler(app, {
  shouldHandleError(err) {
    if (isClientFaultError(err)) return false;
    const status =
      (err as { status?: number }).status ??
      (err as { statusCode?: number }).statusCode ??
      500;
    return status >= 500;
  },
});

// Last: turns errors that escape a route's try/catch into the documented JSON
// ErrorResponse shape instead of Express's default HTML page. Must stay after
// the routes — Express only routes errors to middleware registered below them.
app.use(errorHandler);

export default app;
