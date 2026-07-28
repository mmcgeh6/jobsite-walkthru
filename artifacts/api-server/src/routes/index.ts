import { Router, type IRouter } from "express";
import healthRouter from "./health";
import reportsRouter from "./reports";
import projectsRouter from "./projects";
import authRouter from "./auth";
import { requireAuth } from "../middlewares/require-auth";

const router: IRouter = Router();

// Public: health check and the auth endpoints (login/logout; /auth/me gates
// itself). Everything under /reports is behind requireAuth — that router also
// serves PDFs and screenshots, so no report data or file is reachable without a
// valid session. /projects is behind the same gate: the jobsite list is client
// data, and it names sites the client has not announced publicly.
router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/projects", requireAuth, projectsRouter);
router.use("/reports", requireAuth, reportsRouter);

export default router;
