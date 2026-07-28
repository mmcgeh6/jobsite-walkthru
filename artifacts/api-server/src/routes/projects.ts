import { Router, Request, Response } from "express";
import { db, projectsTable } from "@workspace/db";
import { asc } from "drizzle-orm";

const router = Router();

// GET /api/projects
//
// Read-only on purpose. There is no POST here: a project is created as part of
// generating the first report against it (see the new_project_name branch in
// routes/reports.ts), inside the same transaction as the report. A standalone
// create endpoint would let a failed generation leave a project behind that the
// PM cannot tell apart from one that worked.
router.get("/", async (req: Request, res: Response) => {
  try {
    // Ordered by name, not by id or recency, because this feeds a picker the PM
    // scans by eye. Names are not unique by design, so two adjacent entries can
    // read almost identically ("Perry's - Cypress Wood" next to "Perry's -
    // Katy"); alphabetical is what puts those side by side instead of scattering
    // them through a list ordered by when someone happened to create them.
    const projects = await db
      .select()
      .from(projectsTable)
      .orderBy(asc(projectsTable.name));

    res.json(
      projects.map((p) => ({
        id: p.id,
        name: p.name,
        created_at: p.createdAt.toISOString(),
      })),
    );
  } catch (err) {
    req.log.error({ err }, "Failed to list projects");
    res.status(500).json({ error: "Failed to list projects" });
  }
});

export default router;
