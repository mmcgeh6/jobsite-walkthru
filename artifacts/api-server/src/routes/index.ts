import { Router, type IRouter } from "express";
import healthRouter from "./health";
import reportsRouter from "./reports";
import authRouter from "./auth";
import { requireAuth } from "../middlewares/require-auth";

const router: IRouter = Router();

// Public: health check and the auth endpoints (login/logout; /auth/me gates
// itself). Everything under /reports is behind requireAuth — that router also
// serves PDFs and screenshots, so no report data or file is reachable without a
// valid session.
router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/reports", requireAuth, reportsRouter);

export default router;
