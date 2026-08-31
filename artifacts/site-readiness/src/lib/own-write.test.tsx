import { describe, it, expect, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Report } from "@workspace/api-client-react";
import { getGetReportQueryKey } from "@workspace/api-client-react";
import {
  OwnWriteProvider,
  bodyOrNull,
  useCommitOwnWrite,
  useOwnWriteListener,
} from "./own-write";
import type { OwnWriteEvent } from "./report-editing";

// What this file protects is the CARRIER, not the rule it carries. The rule
// lives in `advanceOnOwnWrite` and is tested in `report-editing.test.ts`; what
// can only be tested here is whether an announcement reaches every listener,
// stops reaching one that has gone, and refuses to happen at all outside a
// provider.

const report = { id: 5, revision: 3 } as Report;

const client = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

function Wrap({
  children,
  queryClient,
}: {
  children: React.ReactNode;
  queryClient: QueryClient;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <OwnWriteProvider>{children}</OwnWriteProvider>
    </QueryClientProvider>
  );
}

function Listener({
  heard,
  enabled = true,
}: {
  heard: (event: OwnWriteEvent) => void;
  enabled?: boolean;
}) {
  useOwnWriteListener(heard, enabled);
  return null;
}

describe("the own-write broadcast", () => {
  it("reaches EVERY listener, not just the first one", async () => {
    // A publish that iterated the set and returned after the first listener
    // would leave the second editor on the page refusing its own PM, which is
    // exactly the defect, surviving in half the cases. One listener cannot see
    // that; two can.
    const queryClient = client();
    const first = vi.fn();
    const second = vi.fn();
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Listener heard={first} />
        <Listener heard={second} />
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0][0]).toEqual({
      reportId: 5,
      fromRevision: 2,
      updated: report,
    });
  });

  it("does not announce to a listener that subscribed DURING the announcement", async () => {
    // The only thing the copy actually changes, and the first version of this
    // test measured the wrong direction. A Set iterator copes with deleting the
    // entry it is on, so a listener unsubscribing itself never skipped anyone;
    // dropping the copy left the whole suite green. A listener ADDED mid
    // announcement is what a live iterator would visit, and that listener
    // belongs to an editor which opened after this write and has already frozen
    // a pair accounting for it.
    //
    // `flushSync` is what makes the subscribe land INSIDE the publish loop
    // rather than on a later tick. Without it there is nothing to measure.
    const queryClient = client();
    const late = vi.fn();
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    function Subscriber() {
      const [armed, setArmed] = useState(false);
      useOwnWriteListener(() => {
        flushSync(() => setArmed(true));
      }, true);
      useOwnWriteListener(late, armed);
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Subscriber />
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });

    expect(late).not.toHaveBeenCalled();
  });

  it("stops reaching a listener that has unmounted", async () => {
    // Finding cards unmount constantly, on a filter change and on every
    // background refetch that reorders them. A subscription that outlived its
    // component would grow without bound over a jobsite visit and would write
    // through a ref belonging to a component nobody can see.
    const queryClient = client();
    const heard = vi.fn();
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    const { rerender } = render(
      <Wrap queryClient={queryClient}>
        <Listener heard={heard} />
        <Writer />
      </Wrap>,
    );
    rerender(
      <Wrap queryClient={queryClient}>
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });

    expect(heard).not.toHaveBeenCalled();
  });

  it("does not reach a listener that is not enabled", async () => {
    // `enabled` is how a CLOSED editor stays out. Its frozen pair is its first
    // render's, so advancing it would move a value nothing is comparing
    // against, and the key computation it costs is paid per closed card.
    const queryClient = client();
    const heard = vi.fn();
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Listener heard={heard} enabled={false} />
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });

    expect(heard).not.toHaveBeenCalled();
  });

  it("announces BEFORE it seeds the cache", async () => {
    // The order is the design. An editor computes its save object during
    // render from its frozen pair, and the click handler sends the object from
    // the last COMMITTED render. So a publish arriving after the render that
    // `setQueryData` triggers is invisible until the render after that, and the
    // PM's next tap still carries the stale token.
    //
    // Asserted by watching what the cache held AT THE MOMENT the listener ran.
    const queryClient = client();
    queryClient.setQueryData(getGetReportQueryKey(report.id), {
      ...report,
      revision: 2,
    });
    let cacheWhenHeard: number | undefined;
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Listener
          heard={() => {
            cacheWhenHeard = queryClient.getQueryData<Report>(
              getGetReportQueryKey(report.id),
            )?.revision;
          }}
        />
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });

    // Still the OLD revision while the listener ran, and the new one after.
    expect(cacheWhenHeard).toBe(2);
    expect(
      queryClient.getQueryData<Report>(getGetReportQueryKey(report.id))
        ?.revision,
    ).toBe(3);
  });

  it("seeds the report it was handed, and refetches instead when there is none", async () => {
    const queryClient = client();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });
    expect(
      queryClient.getQueryData<Report>(getGetReportQueryKey(report.id)),
    ).toEqual(report);
    expect(invalidate).not.toHaveBeenCalled();

    await act(async () => {
      await commit!(report.id, 3, null);
    });
    // Writing null would blank the page, so the no-body branch refetches.
    expect(
      queryClient.getQueryData<Report>(getGetReportQueryKey(report.id)),
    ).toEqual(report);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: getGetReportQueryKey(report.id),
    });
  });

  it("cancels an older read before it seeds", async () => {
    // A GET that READ the report before this write committed is free to land
    // afterwards and put the cache back a revision, and the PM's next edit is
    // then refused for a revision they never saw move. That is this module's
    // own defect arriving through a stale read.
    const queryClient = client();
    const cancel = vi.spyOn(queryClient, "cancelQueries");
    const seed = vi.spyOn(queryClient, "setQueryData");
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Writer />
      </Wrap>,
    );

    await act(async () => {
      await commit!(report.id, 2, report);
    });

    expect(cancel).toHaveBeenCalledWith({
      queryKey: getGetReportQueryKey(report.id),
    });
    // AND BEFORE the seed, which is the half that matters. Cancelling after
    // seeding leaves the older read free to land on top and put the cache back
    // a revision, so an assertion that the call merely happened passes on the
    // arrangement the call exists to prevent.
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(
      seed.mock.invocationCallOrder[0],
    );
  });

  describe("without a provider", () => {
    // THE POSITIVE CONTROL for the throw. Every editor test file wraps its own
    // renders, so nothing else in the suite would notice if this became a
    // silent no-op, and a silent no-op is the pre-fix behaviour restored.
    const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

    it("refuses to write, loudly", () => {
      const spy = quiet();
      function Writer() {
        useCommitOwnWrite();
        return null;
      }
      expect(() =>
        render(
          <QueryClientProvider client={client()}>
            <Writer />
          </QueryClientProvider>,
        ),
      ).toThrow(/OwnWriteProvider/);
      spy.mockRestore();
    });

    it("refuses to listen, loudly", () => {
      const spy = quiet();
      expect(() =>
        render(
          <QueryClientProvider client={client()}>
            <Listener heard={() => {}} />
          </QueryClientProvider>,
        ),
      ).toThrow(/OwnWriteProvider/);
      spy.mockRestore();
    });
  });
});

describe("a response belonging to another report", () => {
  // The producer-side hole the cross-model review found. React Query hands a
  // resolving mutation the options from the LATEST render, and this page is
  // reused across report ids without remounting, so a write still in flight for
  // report 5 can resolve into a callback the page has since rebound to report 9.
  //
  // With the id taken from the render, report 5's body would be published as a
  // report 9 event and seeded under report 9's key. It would then pass every
  // guard, because it would be correctly LABELLED 9 and nothing downstream
  // could know better. A report 9 editor could save against report 5's revision
  // and the server would accept it.
  //
  // The id comes from the request now, and this is the belt to that brace.
  it("is neither seeded nor announced as this report's", async () => {
    const queryClient = client();
    const heard = vi.fn();
    let commit:
      | ((
          reportId: number,
          from: number,
          updated: Report | null,
        ) => Promise<void>)
      | null = null;
    function Writer() {
      commit = useCommitOwnWrite();
      return null;
    }
    render(
      <Wrap queryClient={queryClient}>
        <Listener heard={heard} />
        <Writer />
      </Wrap>,
    );

    const otherReport = { id: 9, revision: 3 } as Report;
    await act(async () => {
      await commit!(report.id, 2, otherReport);
    });

    // Not under this key. Seeding it would put another report on this page.
    expect(
      queryClient.getQueryData<Report>(getGetReportQueryKey(report.id)),
    ).toBeUndefined();
    // And announced with NO body, which is the branch no editor advances on.
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard.mock.calls[0][0]).toEqual({
      reportId: report.id,
      fromRevision: 2,
      updated: null,
    });
  });
});

describe("bodyOrNull", () => {
  it("keeps a report", () => {
    expect(bodyOrNull(report)).toBe(report);
  });

  it("answers null for the 204, which arrives as undefined", () => {
    expect(bodyOrNull(undefined)).toBeNull();
  });

  it("answers null for anything without a revision, rather than trusting truthiness", () => {
    // The shape check rather than `if (updated)`. A body without a revision
    // cannot be compared against a section key, and seeding it would put a
    // report-shaped object with no token into the cache.
    expect(bodyOrNull({} as unknown as Report)).toBeNull();
  });
});
