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
    search: params.get("q") ?? "",
    // Number("") is 0 and Number(null) is 0, so the emptiness has to be checked
    // before the number is, or a cleared parameter becomes project 0.
    projectId:
      rawProject !== null &&
      rawProject !== "" &&
      Number.isInteger(projectId) &&
      projectId > 0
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

/** Whether anything is narrowing the list right now. */
export function hasActiveFilters(filters: ReportFilters): boolean {
  return (
    filters.search !== "" ||
    filters.projectId !== null ||
    filters.owner !== OWNER_ANY ||
    filters.sort !== SORT_NEWEST
  );
}
