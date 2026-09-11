import { describe, it, expect } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { getListReportJobsQueryKey } from "@workspace/api-client-react";
import { refreshReportJobs, reportJobsQueryKey } from "./report-jobs";

describe("the Uploads cache key", () => {
  it("sits under the base key, so a prefix invalidation still reaches it", () => {
    // Four other call sites invalidate the base key and expect to reach this
    // list. Prefix matching is what carries them, and it only works while the
    // person is appended to the generated key rather than replacing it.
    const base = getListReportJobsQueryKey();
    expect(reportJobsQueryKey(3).slice(0, base.length)).toEqual([...base]);
  });

  it("is a separate entry per person", () => {
    expect(reportJobsQueryKey(3)).not.toEqual(reportJobsQueryKey(4));
  });
});

describe("asking the server again about one person's uploads", () => {
  it("never fetches the entry belonging to somebody else", async () => {
    // `/api/jobs` answers for whoever the COOKIE says is asking. A fetch into
    // the previous person's cache entry therefore writes the newcomer's rows
    // into it, and when the previous person signs back in they are shown
    // somebody else's uploads as their own.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let mine = 0;
    let theirs = 0;
    await client.prefetchQuery({
      queryKey: reportJobsQueryKey(4),
      queryFn: () => {
        mine += 1;
        return [];
      },
    });
    await client.prefetchQuery({
      queryKey: reportJobsQueryKey(3),
      queryFn: () => {
        theirs += 1;
        return [];
      },
    });
    mine = 0;
    theirs = 0;

    await refreshReportJobs(client, 4);
    expect(mine).toBe(1);
    expect(theirs).toBe(0);

    // THE CONTROL, and it is what makes the assertion above mean something.
    // `refetchType: "all"` reaches a query nobody is observing, which is the
    // whole reason this screen asks that way, so naming the base key really
    // does send a request for every person the tab has held.
    await client.invalidateQueries({
      queryKey: getListReportJobsQueryKey(),
      refetchType: "all",
    });
    expect(theirs).toBe(1);
  });
});
