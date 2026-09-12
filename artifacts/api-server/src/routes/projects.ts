import { Router, Request, Response } from "express";
import {
  db,
  projectsTable,
  reportsTable,
  reportJobsTable,
  type ReportJobStatus,
} from "@workspace/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  RenameProjectBody,
  DeleteProjectQueryParams,
} from "@workspace/api-zod";
import { validateBody, readValidatedBody } from "../middlewares/validate-body";
import {
  validateQuery,
  readValidatedQuery,
} from "../middlewares/validate-query";
import { parsePathId } from "../lib/route-params";
import { normaliseProjectName } from "../lib/project-name";
import { driverError } from "../lib/pg-error";

const router = Router();

/**
 * The two foreign keys that can refuse a project delete.
 *
 * Both are `ON DELETE restrict`, so a refusal from either is the same SQLSTATE
 * and the ONLY thing that distinguishes them is this name. Telling a PM that
 * reports are in the way when the real blocker is a stuck upload sends them
 * looking for something that does not exist.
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
 * The status the delete SWEEPS, named once and read twice.
 *
 * The count the confirmation is drawn from and the `where` of the statement
 * that removes those rows have to describe the same population, or the
 * sentence a project manager agrees to is not the thing that happens. Two
 * literals spelled the same way agree until one of them is edited.
 *
 * Typed as `ReportJobStatus` so a value the column cannot hold is a compile
 * error rather than a count that is silently always zero. What this constant
 * CANNOT do is check its own value: mutate it to "queued" and both sides still
 * agree, so the suite stays green while the panel counts live work and the
 * delete sweeps it. The literal is pinned in `projects-count-sql.test.ts`,
 * against the rendered parameter, for exactly that reason.
 *
 * `failed-video-retention.ts` selects over the same population and keeps its
 * own literal: it is a module this route does not otherwise touch, and reaching
 * into it to share a constant would be a wider change than this one needs.
 */
const SWEPT_JOB_STATUS: ReportJobStatus = "failed";

/**
 * Counts as CORRELATED SUBQUERIES, built with `db.$count`, never as joins and
 * never as a hand-written `sql` template.
 *
 * Two independent traps, and the second one is why this is not a raw template.
 *
 * ONE. Joining `reports` and `report_jobs` onto `projects` in a single
 * statement multiplies them: a jobsite with 3 reports and 2 job rows reports 6
 * and 6. Subqueries do not. This is invisible to any test that seeds one of
 * each, which is why the live suite seeds TWO of each.
 *
 * TWO, and this shipped before it was caught. drizzle renders a column
 * reference inside a raw `sql` template UNQUALIFIED. Written by hand as
 * `where ${reportJobsTable.projectId} = ${projectsTable.id}`, the statement came
 * out as `where "project_id" = "id"`, and inside the subquery BOTH names
 * resolve to the subquery's own table. So it counted reports whose project_id
 * happened to equal their own id: two reports on project 1 counted as one, and
 * the number was plausible enough to read as correct in production. `$count`
 * emits `where "reports"."project_id" = "projects"."id"`, which is the whole
 * difference. `projects-count-sql.test.ts` renders both statements and fails on
 * an unqualified comparison, because nothing else can see this.
 */
const reportCount = db.$count(
  reportsTable,
  eq(reportsTable.projectId, projectsTable.id),
);

const activeUploadCount = db.$count(
  reportJobsTable,
  and(
    eq(reportJobsTable.projectId, projectsTable.id),
    inArray(reportJobsTable.status, [...ACTIVE_JOB_STATUSES]),
  ),
);

/**
 * Failed uploads, which do NOT block the delete: it removes them.
 *
 * Separate from `activeUploadCount` because the two mean opposite things to a
 * client. An active upload refuses the removal; a failed one goes with it, and
 * the panel offering that removal has to be able to say so before the tap.
 *
 * This counts ROWS, and the name says so on purpose. A failed upload's
 * walkthrough is held for a bounded time AND a bounded number of bytes, so a
 * counted row may have had its recording reclaimed already. Nothing here can
 * tell the difference, so nothing here may promise footage still exists.
 */
const failedUploadCount = db.$count(
  reportJobsTable,
  and(
    eq(reportJobsTable.projectId, projectsTable.id),
    eq(reportJobsTable.status, SWEPT_JOB_STATUS),
  ),
);

/**
 * Exported for `projects-count-sql.test.ts`, which renders THIS object rather
 * than a copy of it. A copy is what it used to render, and a copy answers for
 * itself: the route could go back to a raw template, or lose a correlation,
 * and the test would keep rendering the good version.
 */
export const projectColumns = {
  id: projectsTable.id,
  name: projectsTable.name,
  createdAt: projectsTable.createdAt,
  reportCount,
  activeUploadCount,
  failedUploadCount,
};

type ProjectRow = {
  id: number;
  name: string;
  createdAt: Date;
  reportCount: number;
  activeUploadCount: number;
  failedUploadCount: number;
};

function projectResponse(p: ProjectRow) {
  return {
    id: p.id,
    name: p.name,
    created_at: p.createdAt.toISOString(),
    report_count: p.reportCount,
    active_upload_count: p.activeUploadCount,
    failed_upload_count: p.failedUploadCount,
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
// `reports.pdf_project_name` closes that for the app and the download, by the
// RENDERER noticing a mismatch, and `report_dropbox_syncs.synced_project_name`
// closes it for the client's Dropbox on the sweeper's own thirty second timer,
// with no download needed. Neither is done here. This statement therefore
// touches exactly one row, which is the point.
//
// The N uploads happen either way, so the surviving reason not to bump every
// report's `revision` instead is the optimistic lock alone: see the column's
// own comment.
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

      // One transaction for three statements, and each is here for its own
      // reason.
      //
      // The OLD NAME is read first because Postgres cannot return it: RETURNING
      // yields the row after the update. It is the only record of what the
      // jobsite used to be called, since the column is overwritten, and the
      // audit line below is the one place a person can later find out what a
      // report's cover used to say. An earlier version of this comment claimed
      // the update itself preserved it, which was simply false; caught by
      // cross-model review.
      //
      // The COUNTS are read inside the same transaction rather than after it.
      // Read afterwards, a concurrent delete landing in between returns no row,
      // and the route then answers 500 for a rename that actually committed.
      const outcome = await db.transaction(async (tx) => {
        // `for update`, and it is about the AUDIT LINE rather than the outcome.
        //
        // Two renames of the same jobsite landing together are fine as far as
        // the name goes: last write wins, which is the decision this route
        // took deliberately instead of adding a revision column. But both
        // would read the same `previousName`, and one of the two audit lines
        // would then claim the jobsite used to be called something it was not.
        // That line is the ONLY record of the old name, so a wrong one is
        // worse than none. Locking the row makes the read and the write one
        // step without changing what the caller sees.
        //
        // First use of row locking in this API. A review offered it as
        // matching "the Dropbox push route"; there is no such precedent, the
        // repo had none anywhere. Taken on its own merits.
        const [before] = await tx
          .select({ name: projectsTable.name })
          .from(projectsTable)
          .where(eq(projectsTable.id, projectId))
          .for("update");

        if (!before) return null;

        await tx
          .update(projectsTable)
          .set({ name: parsed.name })
          .where(eq(projectsTable.id, projectId));

        const [withCounts] = await tx
          .select(projectColumns)
          .from(projectsTable)
          .where(eq(projectsTable.id, projectId));

        return { previousName: before.name, withCounts };
      });

      if (!outcome) {
        // A plain 404, unlike deleteReport which folds this into a 409. There
        // is no revision on a project, so there is no stale-token case to be
        // confused with: the jobsite is simply not there.
        res.status(404).json({ error: "Project not found" });
        return;
      }

      req.log.info(
        {
          projectId,
          renamedBy: req.user?.id ?? null,
          previousName: outcome.previousName,
          newName: parsed.name,
          // How many stored PDFs this just invalidated. Not "how many were
          // rebuilt": nothing is rebuilt here, each one is redrawn lazily the
          // next time somebody downloads it, and a jobsite whose reports nobody
          // opens costs nothing.
          reportsAffected: outcome.withCounts.reportCount,
        },
        "renamed a project",
      );

      res.json(projectResponse(outcome.withCounts));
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
type DeleteOutcome =
  | "not-found"
  | "blocked-by-reports"
  | "blocked-by-uploads"
  | "stale-failed-count";

class RollbackWith extends Error {
  constructor(
    readonly outcome: DeleteOutcome,
    /** What the refusal counted, for the log. The transaction is gone by then. */
    readonly found?: number,
  ) {
    super(outcome);
  }
}

/**
 * The two SQLSTATEs a refusal can arrive as, and getting this wrong is silent.
 *
 * `23503` is foreign_key_violation, which is the one everybody reaches for.
 * `23001` is restrict_violation, and it is what Postgres actually raises for an
 * explicit `ON DELETE RESTRICT` because that is checked immediately rather than
 * at the end of the statement. Both of this route's foreign keys are RESTRICT,
 * so `23001` is the code every real refusal carries and `23503` is the one that
 * never fires today.
 *
 * Accepting only `23503` was shipped and measured: every 409 fell through to a
 * 500 saying "Failed to delete project", so the whole point of the operation,
 * telling a PM WHY it refused, did not work at all. Nothing under `pnpm test`
 * could see it, because the fake database raises whatever the fixture says and
 * the fixture said 23503. Found by running the real route against a real
 * driver; `projects.live-test.ts` is what keeps it fixed, and the fixture in
 * `projects.test.ts` now uses the code Postgres really sends.
 *
 * Both are accepted rather than just the one that fires, because a future
 * migration that recreates either key as NO ACTION would move it to 23503 and
 * the failure would be exactly this again.
 */
const REFUSAL_CODES = new Set(["23001", "23503"]);

/**
 * The constraint name off a refusal.
 *
 * The cause-chain walk this needs, and the measurement behind it, live in
 * `lib/pg-error.ts` because two other callers read the same wrapping for
 * different questions. What stays here is the POLICY, and it is handed to the
 * walk rather than applied after it: only a delete refusal counts, and a link
 * carrying any other code is walked PAST rather than stopped on, so a refusal
 * nested under a coded wrapper still answers 409. Applying the same test after
 * the walk instead reads as equivalent and is not.
 */
function violatedConstraint(err: unknown): string | null {
  return (
    driverError(err, (code) => REFUSAL_CODES.has(code))?.constraint ?? null
  );
}

// DELETE /api/projects/:projectId
//
// For the jobsite left with nothing under it after its reports were removed.
// That is the only state this can reach, and it is a real one now that reports
// can be deleted.
//
// `failed_uploads_seen` is the fence over the gap between the sentence the PM
// read and the rows this finds. See the parameter's own description in the
// spec, and the comparison below.
router.delete(
  "/:projectId",
  validateQuery(DeleteProjectQueryParams, {
    // z.coerce.number() is Number(), which takes 0x10, 1e2 and Infinity. A
    // fence read off any of those is a fence against a number nobody showed.
    integerParams: ["failed_uploads_seen"],
  }),
  async (req: Request, res: Response) => {
    const projectId = parsePathId(req.params.projectId);
    if (projectId === null) {
      res.status(400).json({ error: "Invalid project ID" });
      return;
    }

    const { failed_uploads_seen: acknowledgedFailedUploads } =
      readValidatedQuery(req, DeleteProjectQueryParams);

    // Carried out of the transaction for the log line below: the callback's
    // own scope is gone by the time the outcome is answered.
    let staleFound: number | undefined;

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
                eq(reportJobsTable.status, SWEPT_JOB_STATUS),
              ),
            )
            .returning({ id: reportJobsTable.id });

          // ONE AND A HALF. The fence, and it is inside the transaction on
          // purpose: refusing after the sweep had committed would destroy the
          // very rows it refused over.
          //
          // The confirmation a PM agrees to is computed from a list fetched
          // earlier, and an upload can fail in between. The sentence would then
          // have understated what the tap destroys, because these rows are what
          // the retention keep set is derived from: sweeping one takes a
          // walkthrough that is still inside its hold, and nobody said so.
          //
          // Only an INCREASE refuses, and what lowers the count is a RETRY:
          // it deletes the failed row and inserts a queued one. A dismissal
          // does NOT, because it is a soft delete that stamps `dismissed_at`
          // and leaves `status` alone. The difference matters, because fewer
          // failed rows means live work now exists, and what makes that safe
          // is the FK: the queued row the retry left behind refuses the
          // project delete below. It is not safe because the PM "agreed to
          // lose more than that".
          //
          // Absent means no fence, because the API deploys ahead of the static
          // site and for a few minutes the page asking predates this
          // parameter; a fence against zero there would refuse every removal
          // that has anything to sweep, which is the case this route exists
          // for. An EMPTY value is not absent and never reaches here: the
          // query guard rejects it, because `z.coerce.number()` would read it
          // as the strictest fence there is.
          if (
            acknowledgedFailedUploads !== undefined &&
            droppedJobs.length > acknowledgedFailedUploads
          ) {
            throw new RollbackWith("stale-failed-count", droppedJobs.length);
          }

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
          if (err instanceof RollbackWith) {
            staleFound = err.found;
            return err.outcome;
          }
          throw err;
        });

      if (typeof outcome === "string") {
        if (outcome === "not-found") {
          res.status(404).json({ error: "Project not found" });
          return;
        }
        if (outcome === "stale-failed-count") {
          // The success path writes an audit line and this one used to write
          // nothing, so the race this fence exists for was uncountable: no way
          // to tell a real one from a fence armed by a malformed value, and no
          // way to know whether it ever fires at all.
          req.log.warn(
            {
              projectId,
              acknowledged: acknowledgedFailedUploads,
              found: staleFound,
              refusedFor: req.user?.id ?? null,
            },
            "refused a jobsite removal: more failed uploads than the confirmation named",
          );
          res.status(409).json({
            error:
              "An upload was filed under this project while you were looking. Refresh to see it.",
          });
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
  },
);

export default router;
