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
 * Compared case-insensitively, trimmed, with quote forms folded and internal
 * whitespace collapsed, which is WIDER than exact equality
 * and deliberately so. The problem being solved is two rows a human cannot tell
 * apart at a glance on a phone, and trailing whitespace is invisible while a
 * difference in case is nearly so in a list of short names. Being wider errs
 * toward showing a date on two rows that were already distinguishable, which
 * costs a line; being narrower errs toward leaving two identical-looking rows
 * unmarked, which is the defect.
 *
 * EXPORTED because the picker's create-mode warning applies the same rule when
 * it tells a PM that a jobsite with that name already exists. That check used to
 * hand-roll its own trim-and-lowercase, so the two agreed only by coincidence of
 * spelling: widening one without the other would have the picker warn about a
 * duplicate and then mark neither row, or the reverse. One rule, one place.
 */
export function normaliseProjectName(name: string): string {
  return (
    name
      .normalize("NFC")
      // iOS turns a typed apostrophe into U+2019 by default, and this product
      // is used on phones. This component's own placeholder reads "Perry\u2019s"
      // while every fixture in the repository uses the straight form, so
      // "Perry's" from a laptop and the same name from a phone are two keys for
      // one jobsite: the rows look identical and NEITHER gets marked, which is
      // the exact defect this module exists to prevent.
      .replace(/[\u2018\u2019\u02BC]/g, "'")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
  );
}

/**
 * The ids of projects whose name is shared with at least one other project in
 * the same list.
 */
export function idsWithSharedNames(projects: NamedProject[]): Set<number> {
  const seen = new Map<string, number[]>();
  for (const project of projects) {
    const key = normaliseProjectName(project.name);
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

/** The same instant at a chosen precision, for when the day does not separate. */
function formatAddedAt(createdAt: string, withSeconds: boolean): string | null {
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
  }).format(at);
}

/**
 * A label per colliding project, chosen so that rows sharing a name read
 * differently WHENEVER THE DATA ALLOWS IT, and always when it does at all.
 *
 * A LADDER, because each rung was a real collision rather than a hypothetical.
 * The day alone came first, and an earlier version of this module called two
 * same-named jobsites added the same afternoon "genuinely indistinguishable
 * from anything this screen knows". That was wrong twice over, and two review
 * rounds said so: the instants differ, and only the rendering was throwing the
 * difference away. Minutes fixed the afternoon case and left the same-minute
 * case, which is reachable because `created_at` carries sub-minute precision.
 *
 * So the rungs are day, then minute, then second, then the id. The id is not
 * meaningful to a project manager and is deliberately last, but it is the thing
 * the API contract says clients must key on, and a visible discriminator beats
 * two rows that read identically at the step that cannot be undone.
 *
 * It matters most where it is least visible. In the manage panel this label
 * feeds the Remove button's accessible name, the confirmation question and the
 * announcement afterwards.
 *
 * Projects whose name nobody else shares are absent from the map: the detail is
 * shown only where it is needed.
 */
export function disambiguatorsFor(
  projects: (NamedProject & { created_at: string })[],
): Map<number, string> {
  const groups = new Map<string, typeof projects>();
  for (const project of projects) {
    const key = normaliseProjectName(project.name);
    const group = groups.get(key);
    if (group) group.push(project);
    else groups.set(key, [project]);
  }

  const allDistinct = (values: (string | null)[]) =>
    values.every((v) => v !== null) && new Set(values).size === values.length;

  const labels = new Map<number, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;

    const rungs: (string | null)[][] = [
      group.map((p) => formatAddedOn(p.created_at)),
      group.map((p) => formatAddedAt(p.created_at, false)),
      group.map((p) => formatAddedAt(p.created_at, true)),
    ];
    let chosen = rungs.find(allDistinct);

    if (!chosen) {
      // The last rung. Built from the most precise rendering that parsed, so
      // the id qualifies a real moment rather than replacing it, and falling
      // back to the name keeps a label on a row whose timestamp is unreadable.
      const finest = rungs[2].map(
        (v, i) => v ?? rungs[1][i] ?? rungs[0][i] ?? null,
      );
      chosen = group.map((p, i) =>
        finest[i] ? `${finest[i]}, #${p.id}` : `#${p.id}`,
      );
    }

    for (const [i, project] of group.entries()) {
      const label = chosen[i];
      if (label) labels.set(project.id, label);
    }
  }
  return labels;
}
