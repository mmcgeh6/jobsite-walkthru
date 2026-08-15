/**
 * Telling two jobsites with the same name apart.
 *
 * NAMES ARE NOT UNIQUE, BY DESIGN, and the API contract says so in as many
 * words: several distinct jobsites are called "Perry's", clients must key on
 * id, and PMs disambiguate by hand ("Perry's - Cypress Wood"). So a collision
 * is legal and must never be blocked. What was missing is the other half: when
 * two rows really do carry the same name, nothing on screen told them apart, so
 * a project manager choosing a jobsite in the upload picker was picking blind
 * and a report could be filed against the wrong site.
 *
 * DECIDED RATHER THAN ASKED, and the reasoning belongs here because it is the
 * kind of thing a later reader will want to reopen: refusing duplicates would
 * block a real case (two buildings sharing a name on different streets) and is
 * the harder thing to undo, since it would have to reject data the API already
 * accepts. Showing a distinguishing detail costs one line per row and is
 * reversible.
 *
 * THE DETAIL IS SHOWN ONLY ON THE ROWS THAT NEED IT. Putting a date on every
 * row would be noise on the ordinary case, which is a list of differently named
 * jobsites, and on a 390px phone it is noise that costs vertical space in the
 * one control a PM uses most.
 */

/** The shape both call sites have; deliberately not the generated type, so a
 * test can build one without the rest of a Project. */
interface NamedProject {
  id: number;
  name: string;
}

/**
 * Compared case-insensitively and trimmed, which is WIDER than exact equality
 * and deliberately so. The problem being solved is two rows a human cannot tell
 * apart at a glance on a phone, and trailing whitespace is invisible while a
 * difference in case is nearly so in a list of short names. Being wider errs
 * toward showing a date on two rows that were already distinguishable, which
 * costs a line; being narrower errs toward leaving two identical-looking rows
 * unmarked, which is the defect.
 */
function normalise(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * The ids of projects whose name is shared with at least one other project in
 * the same list.
 */
export function idsWithSharedNames(projects: NamedProject[]): Set<number> {
  const seen = new Map<string, number[]>();
  for (const project of projects) {
    const key = normalise(project.name);
    const ids = seen.get(key);
    if (ids) ids.push(project.id);
    else seen.set(key, [project.id]);
  }

  const shared = new Set<number>();
  for (const ids of seen.values()) {
    if (ids.length > 1) for (const id of ids) shared.add(id);
  }
  return shared;
}

/**
 * The day a jobsite was added, for use as a disambiguator and nothing else.
 *
 * RENDERED IN THE VIEWER'S OWN TIMEZONE, and that is correct HERE while being
 * wrong elsewhere in this app, so the distinction is worth stating. Report
 * dates go through `lib/calendar-day.ts`, which refuses to do any timezone
 * work, because the server resolves which day a walkthrough belongs to and the
 * downloaded PDF must name the same one. Nothing downstream reads this string:
 * it is one chip that exists to be DIFFERENT between two rows, so a viewer near
 * midnight seeing the previous day costs nothing. Do not "fix" this by routing
 * it through the calendar-day helper; that helper takes a server-resolved
 * `YYYY-MM-DD`, and this is an instant.
 *
 * Returns null rather than throwing, matching the calendar-day helper's failure
 * contract for the same reason: this feeds one line on a row that reads
 * perfectly well without it, unlike its server twin which feeds a client PDF.
 */
export function formatAddedOn(createdAt: string): string | null {
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(at);
}
