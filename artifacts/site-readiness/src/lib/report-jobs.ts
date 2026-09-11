import type { QueryClient } from "@tanstack/react-query";
import { getListReportJobsQueryKey } from "@workspace/api-client-react";

/**
 * The Uploads list, cached under the person it was fetched for.
 *
 * `/api/jobs` answers for whoever the cookie says is asking, and the generated
 * key carries no person, so one cache entry was shared by every account this
 * tab had held. On a shared jobsite phone the next person to sign in was
 * painted the previous one's uploads until the first poll came back.
 *
 * THE PERSON IS APPENDED, never substituted. Other call sites invalidate the
 * generated key and reach this list by prefix; replacing the key would leave
 * every one of them silently reaching nothing.
 */
export function reportJobsQueryKey(
  viewerId: number | null,
): readonly [...ReturnType<typeof getListReportJobsQueryKey>, number | null] {
  return [...getListReportJobsQueryKey(), viewerId] as const;
}

/**
 * Ask the server again about this person's uploads.
 *
 * `refetchType: "all"`, because the list has no observer while the panel below
 * is rendering nothing, and a refetch of a query nobody is watching resolves
 * from cache without asking. That would answer the one question this call
 * exists to ask, from stale data, on the branch where being wrong costs the
 * client a duplicate report.
 *
 * SCOPED, AND THAT IS THE HALF THAT BITES. `refetchType: "all"` reaches
 * observerless entries, so the base key would send a request for every person
 * the tab has held, each answered under the cookie of whoever is signed in
 * now: the previous person's entry filled with the newcomer's rows.
 */
export function refreshReportJobs(
  queryClient: QueryClient,
  viewerId: number | null,
): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: reportJobsQueryKey(viewerId),
    refetchType: "all",
  });
}
