import { Router, Request, Response } from "express";
import {
  db,
  projectsTable,
  reportsTable,
  reportJobsTable,
} from "@workspace/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { RenameProjectBody } from "@workspace/api-zod";
import { validateBody, readValidatedBody } from "../middlewares/validate-body";
import { parsePathId } from "../lib/route-params";
import { normaliseProjectName } from "../lib/project-name";

const router = Router();

/**
 * The two foreign keys that can refuse a project delete.
 *
 * Both are `ON DELETE restrict`, so Postgres raises 23503 for either and the
 * ONLY thing that distinguishes them is this name. The messages are identical
 * in shape, and telling a PM that reports are in the way when the real blocker
 * is a stuck upload sends them looking for something that does not exist.
 *
 * Written as constants and asserted in `projects.test.ts` against the migration
 * files, because a name typed from memory would be wrong in the direction that
 * fails open: an unrecognised constraint falls through to the generic branch,
 * which must NOT claim reports exist.
 */
const REPORTS_FK = "reports_project_id_projects_id_fk";
const REPORT_JOBS_FK = "report_jobs_project_id_projects_id_fk";

/**
 * Uploads that still have a report coming. Deliberately not every job row.
 *
 * `failed` is excluded because the delete removes those rather than being
 * blocked by them, and `succeeded` because such a row always carries a
 * `report_id` and therefore cascades with its report. Counting either here
 * would disable the control for a jobsite that is in fact deletable.
 */
const ACTIVE_JOB_STATUSES = ["queued", "running"] as const;

/**
 * Counts as SCALAR SUBQUERIES, never as joins.
 *
 * Joining `reports` and `report_jobs` onto `projects` in one statement
 * multiplies them: a jobsite with 3 reports and 2 job rows would report 6 and
 * 6. `count(DISTINCT ...)` would also work and is harder to read. This is
 * invisible to any test that seeds one of each, which is why `projects.test.ts`
 * seeds TWO of each and asserts 2 and 2.
 *
 * Cast to int because `count()` is bigint, and node-postgres hands bigint back
 * as a STRING. Without the cast the contract says integer and the wire carries
 * "3", which no consumer would notice until it compared one.
 */
const reportCount = sql<number>`cast((
  select count(*) from ${reportsTable}
   where ${reportsTable.projectId} = ${projectsTable.id}
) as int)`;

// `sql.join`, not the array interpolated directly. Dropping an array into a
// template gives drizzle one parameter holding a Postgres array, so the
// statement becomes `status in $1` and matches nothing; the count comes back 0
// for every jobsite and the delete control is offered on one that will refuse.
// Note that these fragments are built at MODULE LOAD, not per request, so a
// mistake here fails the import of this file rather than one route.
const activeUploadCount = sql<number>`cast((
  select count(*) from ${reportJobsTable}
   where ${reportJobsTable.projectId} = ${projectsTable.id}
     and ${reportJobsTable.status} in (${sql.join(
       ACTIVE_JOB_STATUSES.map((status) => sql`${status}`),
       sql`, `,
     )})
) as int)`;

const projectColumns = {
  id: projectsTable.id,
  name: projectsTable.name,
  createdAt: projectsTable.createdAt,
  reportCount,
  activeUploadCount,
};

type ProjectRow = {
  id: number;
  name: string;
  createdAt: Date;
  reportCount: number;
  activeUploadCount: number;
};

function projectResponse(p: ProjectRow) {
  return {
    id: p.id,
    name: p.name,
    created_at: p.createdAt.toISOString(),
    report_count: p.reportCount,
    active_upload_count: p.activeUploadCount,
  };
}

// GET /api/projects
//
// Read-only for creation on purpose. There is no POST here: a project is
// created as part of generating the first report against it (see the
// new_project_name branch in routes/reports.ts), inside the same transaction as
// the report. A standalone create endpoint would let a failed generation leave
// a project behind that the PM cannot tell apart from one that worked.
//
// That is also why the delete below is the narrow operation and the rename is
// the load-bearing one: a mistyped jobsite arrives attached to the report that
// created it, and a jobsite with a report cannot be deleted.
router.get("/", async (req: Request, res: Response) => {
  try {
    // Ordered by name, not by id or recency, because this feeds a picker the PM
    // scans by eye. Names are not unique by design, so two adjacent entries can
    // read almost identically ("Perry's - Cypress Wood" next to "Perry's -
    // Katy"); alphabetical is what puts those side by side instead of scattering
    // them through a list ordered by when someone happened to create them.
    const projects = await db
      .select(projectColumns)
      .from(projectsTable)
      .orderBy(asc(projectsTable.name));

    res.json(projects.map(projectResponse));
  } catch (err) {
    req.log.error({ err }, "Failed to list projects");
    res.status(500).json({ error: "Failed to list projects" });
  }
});

// PATCH /api/projects/:projectId
//
// The repair for a mistyped jobsite, and the operation this pair exists for.
//
// What makes it more than an UPDATE of one column: the name is drawn on the
// cover of every PDF filed under this jobsite and is baked into the filename
// the browser saves, and nothing on those report rows moves when it changes.
// `reports.pdf_project_name` closes that, and it is closed by the RENDERER
// noticing a mismatch on the next download rather than by anything here. This
// statement therefore touches exactly one row, which is the point: see the
// column's own comment for why bumping every report's `revision` instead would
// break optimistic locking and push N uploads into the client's Dropbox.
router.patch(
  "/:projectId",
  validateBody(RenameProjectBody),
  async (req: Request, res: Response) => {
    const projectId = parsePathId(req.params.projectId);
    if (projectId === null) {
      res.status(400).json({ error: "Invalid project ID" });
      return;
    }

    try {
      const body = readValidatedBody(req, RenameProjectBody);
      const parsed = normaliseProjectName(body.name);
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
      }

      // Read the old name in the same statement that replaces it, rather than
      // before it. This is the only record of what the jobsite used to be
      // called: the column is overwritten, and the audit line below is the one
      // place a person can later find out what a report's cover used to say.
      const [renamed] = await db
        .update(projectsTable)
        .set({ name: parsed.name })
        .where(eq(projectsTable.id, projectId))
        .returning({ id: projectsTable.id, name: projectsTable.name });

      if (!renamed) {
        // A plain 404, unlike deleteReport which folds this into a 409. There
        // is no revision on a project, so there is no stale-token case to be
        // confused with: the jobsite is simply not there.
        res.status(404).json({ error: "Project not found" });
        return;
      }

      const [withCounts] = await db
        .select(projectColumns)
        .from(projectsTable)
        .where(eq(projectsTable.id, projectId));

      req.log.info(
        {
          projectId,
          renamedBy: req.user?.id ?? null,
          newName: parsed.name,
          // How many stored PDFs this just invalidated. Not "how many were
          // rebuilt": nothing is rebuilt here, each one is redrawn lazily the
          // next time somebody downloads it, and a jobsite whose reports nobody
          // opens costs nothing.
          reportsAffected: withCounts?.reportCount ?? 0,
        },
        "renamed a project",
      );

      res.json(projectResponse(withCounts));
    } catch (err) {
      req.log.error({ err, projectId }, "Failed to rename project");
      res.status(500).json({ error: "Failed to rename project" });
    }
  },
);

/**
 * Rolled back deliberately, carrying which of the three outcomes happened.
 *
 * Separate from the class of the same name in `routes/reports.ts` because the
 * outcomes are different; sharing one union would leave every route holding
 * cases it cannot produce, which is exactly the trap the delete-report route
 * documents at its own `typeof outcome === "string"` check.
 */
type DeleteOutcome = "not-found" | "blocked-by-reports" | "blocked-by-uploads";

class RollbackWith extends Error {
  constructor(readonly outcome: DeleteOutcome) {
    super(outcome);
  }
}

/** The constraint name off a pg error, without casting an `unknown`. */
function violatedConstraint(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  if (!("code" in err) || (err as { code?: unknown }).code !== "23503") {
    return null;
  }
  const constraint = (err as { constraint?: unknown }).constraint;
  return typeof constraint === "string" ? constraint : null;
}

// DELETE /api/projects/:projectId
//
// For the jobsite left with nothing under it after its reports were removed.
// That is the only state this can reach, and it is a real one now that reports
// can be deleted.
router.delete("/:projectId", async (req: Request, res: Response) => {
  const projectId = parsePathId(req.params.projectId);
  if (projectId === null) {
    res.status(400).json({ error: "Invalid project ID" });
    return;
  }

  try {
    const outcome = await db
      .transaction(async (tx) => {
        // ONE. Failed uploads are debris, and they go with the jobsite.
        //
        // `report_jobs.project_id` is RESTRICT and is stamped at enqueue, so
        // without this a single failed upload makes its jobsite undeletable for
        // ever. Worse than "for ever": `DELETE /api/jobs/:jobId` is scoped to
        // the PM who created the row AND to a status of failed, so an upload
        // that failed before this product had accounts has `created_by NULL`
        // and can be dismissed by NOBODY. One such row would strand a jobsite
        // permanently, and one PM's failure would block every other PM, which
        // contradicts this API having no ownership rules anywhere else.
        //
        // Only `failed`. Queued and running rows are live work with a report
        // coming, and they still refuse below. `succeeded` rows always carry a
        // report_id and cascade with their report, so they never reach here.
        const droppedJobs = await tx
          .delete(reportJobsTable)
          .where(
            and(
              eq(reportJobsTable.projectId, projectId),
              eq(reportJobsTable.status, "failed"),
            ),
          )
          .returning({ id: reportJobsTable.id });

        // TWO. The delete, with its refusal caught HERE rather than outside.
        //
        // The reason is drizzle's own transaction wrapper: on the way out it
        // issues a `rollback`, and if that throws it REPLACES the error it was
        // unwinding. A pg error losing its `.constraint` on the way up would
        // land in the generic 500 branch, and the whole point of this route is
        // saying which of the two relationships refused. Reading the constraint
        // before rethrowing anything of our own is what keeps it.
        let deleted: { id: number } | undefined;
        try {
          [deleted] = await tx
            .delete(projectsTable)
            .where(eq(projectsTable.id, projectId))
            .returning({ id: projectsTable.id });
        } catch (err) {
          const constraint = violatedConstraint(err);
          if (constraint === REPORTS_FK) {
            throw new RollbackWith("blocked-by-reports");
          }
          if (constraint === REPORT_JOBS_FK) {
            throw new RollbackWith("blocked-by-uploads");
          }
          // Not a foreign key we know about. Fall through to the 500 rather
          // than guessing: a sentence claiming reports are in the way, on a
          // refusal that had nothing to do with reports, sends a PM hunting
          // for something that does not exist.
          throw err;
        }

        if (!deleted) throw new RollbackWith("not-found");

        return { droppedJobs: droppedJobs.length };
      })
      .catch((err: unknown) => {
        if (err instanceof RollbackWith) return err.outcome;
        throw err;
      });

    if (typeof outcome === "string") {
      if (outcome === "not-found") {
        res.status(404).json({ error: "Project not found" });
        return;
      }
      res.status(409).json({
        error:
          outcome === "blocked-by-reports"
            ? "This project still has reports. Remove them first."
            : "An upload for this project is still processing. Try again once it finishes.",
      });
      return;
    }

    // The audit line, for the same reason the report delete writes one: this is
    // irreversible and nothing else records that the jobsite existed.
    req.log.info(
      {
        projectId,
        deletedBy: req.user?.id ?? null,
        droppedFailedUploads: outcome.droppedJobs,
      },
      "deleted a project",
    );

    res.status(204).end();
  } catch (err) {
    req.log.error({ err, projectId }, "Failed to delete project");
    res.status(500).json({ error: "Failed to delete project" });
  }
});

export default router;
