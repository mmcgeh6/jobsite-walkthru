import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { errorHandler } from "./middlewares/error-handler";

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
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Increase request timeout for long-running video analysis (up to 15 minutes)
app.use((_req, res, next) => {
  res.setTimeout(15 * 60 * 1000);
  next();
});

app.use("/api", router);

// Last: turns errors that escape a route's try/catch into the documented JSON
// ErrorResponse shape instead of Express's default HTML page. Must stay after
// the routes — Express only routes errors to middleware registered below them.
app.use(errorHandler);

export default app;
