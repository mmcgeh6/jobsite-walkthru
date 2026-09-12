import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import {
  db,
  projectsTable,
  reportsTable,
  reportJobsTable,
  usersTable,
} from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import router from "./projects";

// Runs against PGlite over the WIRE PROTOCOL, so `pg` under drizzle is on the
// path exactly as production has it. Everything here is a thing the fake-db
// suite structurally cannot answer.

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { log: Record<string, () => void> }).log = {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  (req as unknown as { user: { id: number } }).user = { id: 1 };
  next();
});
app.use(router);

beforeEach(async () => {
  await db.execute(
    sql`truncate report_jobs, findings, reports, projects, users restart identity cascade`,
  );
  // report_jobs.created_by is a real foreign key, so a seed that invents an id
  // fails the insert rather than the assertion. Found by this file.
  await db.insert(usersTable).values({
    email: "pm@example.com",
    passwordHash: "x",
    name: "PM",
  } as never);
});

/** The list rows this endpoint answers with, as the assertions below read them. */
type ProjectResponse = {
  name: string;
  report_count: number;
  active_upload_count: number;
  failed_upload_count: number;
};

async function seedProject(name: string) {
  const [p] = await db.insert(projectsTable).values({ name }).returning();
  return p.id;
}

async function seedReport(projectId: number) {
  const [r] = await db
    .insert(reportsTable)
    .values({
      projectId,
      summary: "s",
      overallStatus: "NOT READY",
      actionItemsForGc: [],
    })
    .returning();
  return r.id;
}

async function seedJob(
  projectId: number,
  status: string,
  createdBy: number | null,
) {
  const [j] = await db
    .insert(reportJobsTable)
    .values({
      projectId,
      status,
      videoPath: "/tmp/x.mov",
      originalFilename: "x.mov",
      mimeType: "video/mov",
      createdBy,
    } as never)
    .returning();
  return j.id;
}

describe("the counts, against a real database", () => {
  it("does NOT multiply two reports by two uploads", async () => {
    const id = await seedProject("Perry's");
    await seedReport(id);
    await seedReport(id);
    await seedJob(id, "queued", 1);
    await seedJob(id, "running", 1);

    const res = await request(app).get("/");

    // TWO of each, deliberately. One of each passes a join that multiplies.
    expect(res.body[0].report_count).toBe(2);
    expect(res.body[0].active_upload_count).toBe(2);
  });

  it("returns the counts as NUMBERS, not the strings pg gives for bigint", async () => {
    const id = await seedProject("Perry's");
    await seedReport(id);

    const res = await request(app).get("/");

    // Without the cast, count() is bigint and node-postgres hands it back as a
    // string. The contract says integer. This is the exact layer the Dropbox
    // outage lived in.
    expect(typeof res.body[0].report_count).toBe("number");
    expect(typeof res.body[0].active_upload_count).toBe("number");
  });

  it("excludes FAILED uploads from the active count, because the delete sweeps them", async () => {
    const id = await seedProject("Perry's");
    await seedJob(id, "failed", 1);

    const res = await request(app).get("/");

    expect(res.body[0].active_upload_count).toBe(0);
  });

  it("counts the FAILED uploads separately, which is what the confirmation reads", async () => {
    // TWO jobsites, carrying DIFFERENT numbers of failed rows. One jobsite
    // cannot tell a correlated count from a global one: both answer 2, and
    // this gate is the only layer that renders real SQL against a real
    // driver. A second row is what makes the wrong statement land on a wrong
    // number instead of the right one by luck.
    const id = await seedProject("Perry's");
    await seedJob(id, "failed", 1);
    await seedJob(id, "failed", null);
    await seedJob(id, "queued", 1);
    await seedReport(id);

    const other = await seedProject("Zephyr Yard");
    await seedJob(other, "failed", 1);

    const res = await request(app).get("/");
    const byName: Record<string, ProjectResponse> = Object.fromEntries(
      (res.body as ProjectResponse[]).map((p) => [p.name, p]),
    );

    // Three failed rows in the table, two under one jobsite and one under the
    // other. An uncorrelated count answers 3 for both.
    expect(byName["Perry's"].failed_upload_count).toBe(2);
    expect(byName["Zephyr Yard"].failed_upload_count).toBe(1);
    expect(byName["Perry's"].active_upload_count).toBe(1);
    expect(byName["Perry's"].report_count).toBe(1);
    // bigint out of count() arrives as a string without the cast, and the
    // confirmation would then read "Its 2 failed uploads" off a value that
    // compares wrong against zero.
    expect(typeof byName["Perry's"].failed_upload_count).toBe("number");
  });

  it("counts EXACTLY the rows the delete sweeps, which is the pair that must agree", async () => {
    // The count and the delete read one constant, so this is what proves the
    // constant is the right one: whatever the count reports is what the
    // removal actually takes, measured against a real database rather than
    // against the symbol.
    const id = await seedProject("Perry's");
    await seedJob(id, "failed", 1);
    await seedJob(id, "failed", null);

    const before = await request(app).get("/");
    expect(before.body[0].failed_upload_count).toBe(2);

    const del = await request(app).delete(`/${id}`);
    expect(del.status).toBe(204);

    const rows = await db
      .select({ id: reportJobsTable.id })
      .from(reportJobsTable)
      .where(eq(reportJobsTable.projectId, id));
    expect(rows).toHaveLength(0);
  });

  it("refuses the removal when a failed upload arrives after the confirmation", async () => {
    // The race the fence exists for. The panel read one; a second failed while
    // the PM was looking at the question. Sweeping it would take a walkthrough
    // still inside its retention hold, and the PM was never told.
    const id = await seedProject("Perry's");
    await seedJob(id, "failed", 1);
    await seedJob(id, "failed", 1);

    const res = await request(app).delete(`/${id}?failed_uploads_seen=1`);

    expect(res.status).toBe(409);

    // Nothing was taken. A refusal that still swept the rows would destroy the
    // footage it refused over.
    const rows = await db
      .select({ id: reportJobsTable.id })
      .from(reportJobsTable)
      .where(eq(reportJobsTable.projectId, id));
    expect(rows).toHaveLength(2);
    const projects = await request(app).get("/");
    expect(projects.body).toHaveLength(1);
  });
});

describe("the delete, against the real constraints", () => {
  it("removes an empty project", async () => {
    const id = await seedProject("Empty");

    const res = await request(app).delete(`/${id}`);

    expect(res.status).toBe(204);
    const rows = await db.select().from(projectsTable);
    expect(rows).toHaveLength(0);
  });

  it("is refused by the REPORTS constraint, and the reports survive", async () => {
    const id = await seedProject("Has reports");
    await seedReport(id);

    const res = await request(app).delete(`/${id}`);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("reports");
    // The world, not the response.
    expect(await db.select().from(reportsTable)).toHaveLength(1);
    expect(await db.select().from(projectsTable)).toHaveLength(1);
  });

  it("is refused by the JOBS constraint, and says upload rather than reports", async () => {
    const id = await seedProject("Has an upload");
    await seedJob(id, "queued", 1);

    const res = await request(app).delete(`/${id}`);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("upload");
    expect(res.body.error).not.toContain("reports");
  });

  it("sweeps a FAILED upload that nobody can dismiss, and removes the project", async () => {
    // created_by NULL is the case DELETE /api/jobs/:jobId cannot reach: its
    // WHERE requires created_by = the caller. Without the sweep this project is
    // undeletable by every user, for ever.
    const id = await seedProject("Stranded");
    await seedJob(id, "failed", null);

    const res = await request(app).delete(`/${id}`);

    expect(res.status).toBe(204);
    expect(await db.select().from(reportJobsTable)).toHaveLength(0);
    expect(await db.select().from(projectsTable)).toHaveLength(0);
  });

  it("does NOT sweep a failed upload when the delete is refused for another reason", async () => {
    const id = await seedProject("Both");
    await seedReport(id);
    await seedJob(id, "failed", null);

    const res = await request(app).delete(`/${id}`);

    expect(res.status).toBe(409);
    // The sweep is inside the transaction, so a refusal takes it back. Losing
    // the job row on a delete that did not happen would be data destroyed for
    // nothing.
    expect(await db.select().from(reportJobsTable)).toHaveLength(1);
  });
});

describe("the rename, against a real database", () => {
  it("changes the name and leaves every report's revision alone", async () => {
    const id = await seedProject("Perrys - Cyprus Wood");
    await seedReport(id);
    await seedReport(id);
    const before = await db.select().from(reportsTable);

    const res = await request(app)
      .patch(`/${id}`)
      .send({ name: "Perry's - Cypress Wood" });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Perry's - Cypress Wood");
    const after = await db.select().from(reportsTable);
    // The optimistic lock token, and the Dropbox sweeper's eligibility input.
    expect(after.map((r) => r.revision)).toEqual(before.map((r) => r.revision));
    expect(
      after.every(
        (r) =>
          r.updatedAt.getTime() ===
          before.find((b) => b.id === r.id)!.updatedAt.getTime(),
      ),
    ).toBe(true);
  });

  it("404s a project that is not there", async () => {
    const res = await request(app).patch("/999").send({ name: "Nope" });
    expect(res.status).toBe(404);
  });
});
