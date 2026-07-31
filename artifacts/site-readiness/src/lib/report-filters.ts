import type { ListReportsParams } from "@workspace/api-client-react";

/**
 * The filter state behind the reports list, and the two translations it needs:
 * to and from the URL query string, and out to the API's parameters.
 *
 * Kept as plain functions in their own module rather than inside the components
 * because this is where the real logic is, and because every one of these rules
 * is invisible when it breaks: a wrong translation still renders a perfectly
 * healthy list of the wrong reports.
 */

/** Owner filter sentinels. Real owners are stored as their numeric id. */
export const OWNER_ANY = "all";
export const OWNER_MINE = "mine";
export const OWNER_UNOWNED = "none";

/**
 * Longest search the API accepts, mirroring `maxLength: 120` on the `search`
 * parameter in openapi.yaml. Lives here so the input's maxLength and the URL
 * clamp below read the same number; the generated constant is in
 * @workspace/api-zod, which the frontend does not depend on.
 */
export const SEARCH_MAX_LENGTH = 120;

export const SORT_NEWEST = "newest";
export const SORT_OLDEST = "oldest";

export type ReportSort = typeof SORT_NEWEST | typeof SORT_OLDEST;

export interface ReportFilters {
  search: string;
  projectId: number | null;
  /** OWNER_ANY, OWNER_MINE, OWNER_UNOWNED, or a stringified user id. */
  owner: string;
  sort: ReportSort;
}

export const EMPTY_FILTERS: ReportFilters = {
  search: "",
  projectId: null,
  owner: OWNER_ANY,
  sort: SORT_NEWEST,
};

/**
 * Reduce a raw `owner` URL value to one this module can actually act on.
 *
 * Anything else becomes "every owner". Without this an owner the API layer
 * refuses to send, say `?owner=everyone`, still counts as an active filter:
 * the bar shows a Clear button and the counter switches to "N OF M", while the
 * request goes out unfiltered. The PM is then looking at every report under a
 * banner saying the list is filtered, which is worse than either honest
 * outcome.
 */
function sanitiseOwner(raw: string | null): string {
  if (raw === null || raw === "") return OWNER_ANY;
  if (raw === OWNER_ANY || raw === OWNER_MINE || raw === OWNER_UNOWNED) {
    return raw;
  }
  const id = Number(raw);
  // /^\d+$/ rather than Number.isInteger alone: Number("0x10") is 16, so a
  // hand-edited URL would otherwise resolve to a different real owner.
  return /^\d+$/.test(raw) && id > 0 ? raw : OWNER_ANY;
}

/**
 * Read filters out of a URL query string.
 *
 * Anything unrecognised falls back to the default rather than throwing. A URL
 * is user-editable and arrives from bookmarks, shared links and the back
 * button; a malformed one should show the unfiltered list, not a broken page.
 */
export function filtersFromSearchParams(
  params: URLSearchParams,
): ReportFilters {
  const rawProject = params.get("project");
  const projectId = Number(rawProject);
  const rawSort = params.get("sort");

  return {
    // Clamped, because a URL is not typed into the input and so is not bound
    // by its maxLength. The API rejects anything longer with a 400, and this
    // function's whole promise is that a malformed URL shows the unfiltered
    // list rather than an error page blamed on the network.
    search: (params.get("q") ?? "").slice(0, SEARCH_MAX_LENGTH),
    // /^\d+$/ and not Number.isInteger alone. Number("0x10") is 16 and
    // Number("1e2") is 100, both integers greater than zero, so a hand-edited
    // URL would otherwise resolve to a different real project. This is the
    // same check sanitiseOwner makes, and leaving it off here was an
    // inconsistency rather than a decision. It also covers the empty string,
    // which Number() turns into 0.
    projectId:
      rawProject !== null && /^\d+$/.test(rawProject) && projectId > 0
        ? projectId
        : null,
    owner: sanitiseOwner(params.get("owner")),
    sort: rawSort === SORT_OLDEST ? SORT_OLDEST : SORT_NEWEST,
  };
}

/**
 * Write filters into a URL query string, omitting everything at its default.
 *
 * Defaults are omitted so the common case has a clean URL, and so the "is
 * anything filtered" question can be answered by looking at the URL.
 */
export function searchParamsFromFilters(
  filters: ReportFilters,
): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.search !== "") params.set("q", filters.search);
  if (filters.projectId !== null)
    params.set("project", String(filters.projectId));
  if (filters.owner !== OWNER_ANY) params.set("owner", filters.owner);
  if (filters.sort !== SORT_NEWEST) params.set("sort", filters.sort);
  return params;
}

/**
 * Translate filter state into the API's query parameters.
 *
 * Two rules that are easy to get wrong and silent when wrong:
 *
 *  - A parameter at its default is OMITTED, never sent empty. The API rejects
 *    an empty sort outright and reads an empty search as a match-everything
 *    pattern, so "" and absent are not interchangeable on the wire.
 *  - "Mine" is resolved to the current user's id HERE, not on the server. When
 *    there is no current user yet (the session probe is still in flight) the
 *    owner filter is dropped rather than guessed at, because sending the wrong
 *    id would quietly show someone else's reports under the label "Mine".
 */
export function paramsFromFilters(
  filters: ReportFilters,
  currentUserId: number | undefined,
): ListReportsParams {
  const params: ListReportsParams = {};

  if (filters.search !== "") params.search = filters.search;
  if (filters.projectId !== null) params.project_id = filters.projectId;
  if (filters.sort !== SORT_NEWEST) params.sort = filters.sort;

  if (filters.owner === OWNER_UNOWNED) {
    params.owner = "none";
  } else if (filters.owner === OWNER_MINE) {
    if (currentUserId !== undefined) params.owner = currentUserId;
  } else if (filters.owner !== OWNER_ANY) {
    const id = Number(filters.owner);
    if (Number.isInteger(id) && id > 0) params.owner = id;
  }

  return params;
}

/**
 * Whether anything is NARROWING the list right now.
 *
 * Sort is deliberately not counted. It reorders, it never removes a row, and
 * folding it in here made three separate pieces of UI state something false:
 * an empty database under "Oldest first" claimed "Every report is still here,
 * the filters above are hiding them", the counter printed "6 OF 6 RECORDS",
 * and a zero-result screen offered to clear filters that were not applied.
 * Use this for anything that explains WHY rows are missing.
 */
export function hasActiveFilters(filters: ReportFilters): boolean {
  return (
    filters.search !== "" ||
    filters.projectId !== null ||
    filters.owner !== OWNER_ANY
  );
}

/**
 * Whether the view differs from the default in any way, sort included.
 *
 * This is the one the Clear control uses: a PM who switched to "Oldest first"
 * and wants the default back still needs a way to get there, even though that
 * choice hides nothing.
 */
export function hasNonDefaultView(filters: ReportFilters): boolean {
  return hasActiveFilters(filters) || filters.sort !== SORT_NEWEST;
}
