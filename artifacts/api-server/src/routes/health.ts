import { Router, type IRouter } from "express";
import { HealthCheckResponse, GetVersionResponse } from "@workspace/api-zod";
import { buildInfo } from "../lib/build-info";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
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
