import { Router, type IRouter } from "express";
import { HealthCheckResponse, GetVersionResponse } from "@workspace/api-zod";
import { buildInfo } from "../lib/build-info";
import {
  probeDatabase,
  shouldAskForRestart,
  type DatabaseHealth,
} from "../lib/db-health";
import { logger } from "../lib/logger";

const router: IRouter = Router();

/**
 * The host's liveness question, answered by asking the database rather than by
 * a literal.
 *
 * `render.yaml` points `healthCheckPath` here, and the host restarts an
 * instance after 60 seconds of consecutive failures. This used to answer `ok`
 * unconditionally, so it could not fail and that restart could never happen:
 * an instance whose pooled connections had stopped answering stayed in service
 * until a person noticed and redeployed. `db-health.ts` carries the full
 * argument, including why a database that REFUSES is answered 200 and one that
 * never answers is answered 503.
 *
 * THE BODY STAYS AS THIN AS IT WAS. This route is unauthenticated, and the
 * decision that it "has no business publishing an operator's capacity numbers"
 * is already recorded in `orphan-artifact-sweep-boot.ts`. So the two failures
 * share one word and are told apart by the status code, which is the only
 * reader that acts on the difference. What an operator needs is in the log
 * line below, behind the session boundary that a log already is.
 */
router.get("/healthz", async (_req, res) => {
  const health: DatabaseHealth = await probeDatabase();
  // Seconds, and the only reader of it. A wedge on a process that has only just
  // started is a restart that already happened and did not work.
  const uptimeMs = process.uptime() * 1000;
  const askForRestart = shouldAskForRestart(health, uptimeMs);

  if (health !== "ok") {
    // Warn rather than error, and no Sentry event: a degraded answer is the
    // database's outage rather than this service's defect, and a wedge is about
    // to be answered by a restart the host performs on its own. Both are
    // conditions to read in a log during an incident, not pages.
    //
    // The log is where the two are told apart, including the third case the
    // body cannot show: a wedge withheld because this process is too young for
    // another restart to be worth asking for.
    logger.warn(
      { health, uptimeMs: Math.round(uptimeMs), askForRestart },
      askForRestart
        ? "database did not answer the health probe; reporting unhealthy so this instance is restarted"
        : health === "wedged"
          ? "database did not answer the health probe, but this process has only just started; a restart has already been tried and did not help, so not asking for another"
          : "database refused the health probe; reporting degraded, because restarting this instance would not reach it either",
    );
  }

  const data = HealthCheckResponse.parse({
    status: health === "ok" ? "ok" : "degraded",
  });
  res.status(askForRestart ? 503 : 200).json(data);
});

// Public, like /healthz above, and mounted on the same router for that reason:
// this router is the one `routes/index.ts` mounts OUTSIDE requireAuth.
//
// no-store is not politeness. A build stamp read from a cache is a wrong build
// stamp, and the one moment anybody asks this question is the moment a stale
// answer is most expensive.
router.get("/version", (_req, res) => {
  const data = GetVersionResponse.parse(buildInfo());
  res.setHeader("Cache-Control", "no-store");
  res.json(data);
});

export default router;
