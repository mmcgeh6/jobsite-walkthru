import { Router, Request, Response } from "express";
import { and, desc, eq, gt, inArray, or } from "drizzle-orm";
import { db, reportJobsTable, projectsTable } from "@workspace/db";

const router = Router();

// How long a failed job stays on the home page before it ages out on its own.
// Long enough that a PM who uploaded at the end of a walkthrough still sees the
// failure the next morning, short enough that the panel does not become a log.
const FAILED_VISIBLE_MS = 24 * 60 * 60 * 1000;

/**
 * The name to show while the report does not exist yet.
 *
 * A job carries either an existing project or the name of one that will be
 * created when it succeeds, so this is a coalesce rather than a join alone.
 */
function jobShape(row: {
  job: typeof reportJobsTable.$inferSelect;
  projectName: string | null;
}) {
  return {
    id: row.job.id,
    status: row.job.status,
    stage: row.job.stage,
    project_name:
      row.projectName ?? row.job.newProjectName ?? "Unnamed project",
    report_id: row.job.reportId,
    error: row.job.error,
    created_at: row.job.createdAt.toISOString(),
    updated_at: row.job.updatedAt.toISOString(),
  };
}

const baseSelect = () =>
  db
    .select({ job: reportJobsTable, projectName: projectsTable.name })
    .from(reportJobsTable)
    // left, not inner: a job that is creating a new project has no project row
    // yet, and dropping it from this list would make the PM's upload invisible
    // for the entire time it is processing.
    .leftJoin(projectsTable, eq(reportJobsTable.projectId, projectsTable.id));

// GET /api/jobs — what the home page's processing section shows.
//
// Scoped to the caller. The reports list deliberately shows everyone's reports,
// because a finished report is a team artefact, but an in-flight upload is not:
// another PM cannot act on someone else's failure and cannot re-upload a video
// they do not have. This is a view convenience, not a permission boundary.
router.get("/", async (req: Request, res: Response) => {
  try {
    const owner = req.user;
    if (!owner) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const rows = await baseSelect()
      .where(
        and(
          eq(reportJobsTable.createdBy, owner.id),
          or(
            inArray(reportJobsTable.status, ["queued", "running"]),
            and(
              eq(reportJobsTable.status, "failed"),
              gt(
                reportJobsTable.updatedAt,
                new Date(Date.now() - FAILED_VISIBLE_MS),
              ),
            ),
          ),
        ),
      )
      .orderBy(desc(reportJobsTable.createdAt));

    res.json(rows.map(jobShape));
  } catch (err) {
    req.log.error({ err }, "Failed to list report jobs");
    res.status(500).json({ error: "Failed to list jobs" });
  }
});

// GET /api/jobs/:jobId — polled by the tab that started the upload.
//
// Separate from the list because this one answers for ANY status, including
// succeeded. The list drops succeeded jobs (the report itself is the result),
// but the client that is watching needs to be told that its own job finished and
// which report to open.
router.get("/:jobId", async (req: Request, res: Response) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  try {
    const owner = req.user;
    if (!owner) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const [row] = await baseSelect()
      .where(
        and(
          eq(reportJobsTable.id, jobId),
          eq(reportJobsTable.createdBy, owner.id),
        ),
      )
      .limit(1);

    if (!row) {
      // 404 for someone else's job as well as for one that does not exist. The
      // two are indistinguishable on purpose: answering 403 would confirm that a
      // given job id is real.
      res.status(404).json({ error: "Job not found" });
      return;
    }

    res.json(jobShape(row));
  } catch (err) {
    req.log.error({ err }, "Failed to get report job");
    res.status(500).json({ error: "Failed to get job" });
  }
});

// DELETE /api/jobs/:jobId — clear a failed job off the home page.
//
// Only a failed job, and only your own. Deleting a queued or running one would
// leave the runner holding a row it is about to write to, and orphan the video
// file it is reading from.
router.delete("/:jobId", async (req: Request, res: Response) => {
  const jobId = Number(req.params.jobId);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    res.status(400).json({ error: "Invalid job ID" });
    return;
  }

  try {
    const owner = req.user;
    if (!owner) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const deleted = await db
      .delete(reportJobsTable)
      .where(
        and(
          eq(reportJobsTable.id, jobId),
          eq(reportJobsTable.createdBy, owner.id),
          eq(reportJobsTable.status, "failed"),
        ),
      )
      .returning({ id: reportJobsTable.id });

    if (deleted.length === 0) {
      res.status(404).json({ error: "Job not found" });
      return;
    }

    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete report job");
    res.status(500).json({ error: "Failed to delete job" });
  }
});

export default router;
