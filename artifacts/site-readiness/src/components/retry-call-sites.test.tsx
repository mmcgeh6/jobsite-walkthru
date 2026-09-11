import { describe, expect, it, afterEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ManageProjectsSection } from "@/components/manage-projects";
import { ProjectPicker } from "@/components/project-picker";
import { JobStatusPanel } from "@/components/job-status-panel";
import { DropboxDelivery } from "@/components/dropbox-delivery";
import type { Report } from "@workspace/api-client-react";
import { ReportList } from "@/components/report-list";
import { Home } from "@/pages/home";
import {
  jsonResponse,
  renderSignedIn,
  renderWithClient,
  stubFetch,
  TEST_USER,
} from "@/test/utils";
import { reportJobsQueryKey } from "@/lib/report-jobs";

/**
 * The five Retry surfaces driven by their own query, asserted where they live.
 *
 * THE OTHER TWO ARE ASSERTED ELSEWHERE, and are listed here so this file cannot
 * be read as covering everything: the report screen's stale-refresh Retry in
 * `pages/report-detail-stale.test.tsx`, and the full page session panel in
 * `lib/auth.test.tsx`. Both are driven by something other than a plain list
 * query, which is why they are not here.
 *
 * THE FIFTH ARRIVED AFTER THIS FILE DID, which is the failure this header was
 * written to prevent and did not. The Dropbox folder link's Retry shipped with
 * no entry here and nothing anywhere asserting its in-flight state, so
 * `isRetrying={folderLink.isFetching}` on that call site was unverified while
 * this file's own count still said four. A guard whose completeness claim goes
 * stale reads exactly like a guard that covers everything.
 *
 * ONE ASSERTION PER CALL SITE, not one for the shared component. The component
 * is tested next door, and a green component says nothing about a call site
 * that forgot to pass `isRetrying`, passed the wrong query's flag, or never
 * adopted it at all. That is the failure mode this file exists for: four of the
 * six rendered identically whether or not a request was in flight, and the one
 * that did not was already correct, which is how the other four stayed broken.
 * When a sixth appears, add it here and correct the counts in this header and in
 * `retry-button.tsx`.
 *
 * The pattern is the same in each: fail the first request so the error panel
 * appears, then HANG the second, so the in-flight state is a state and not a
 * race. The assertion is the exact accessible name, because a `/retry/i`
 * matcher matches the working label too and would pass against the defect.
 */
describe("the Retry on every surface that offers one", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Fail once, then never answer. */
  function failThenHang() {
    let first = true;
    return stubFetch(() => {
      if (first) {
        first = false;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return new Promise<Response>(() => {});
    });
  }

  async function expectSaysItIsRetrying(label: string, busyLabel: string) {
    const button = await screen.findByRole("button", { name: label });
    await userEvent.click(button);
    const busy = await screen.findByRole("button", { name: busyLabel });
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).toHaveAttribute("aria-disabled", "true");
  }

  it("says so on the manage jobsites panel", async () => {
    failThenHang();
    renderWithClient(<ManageProjectsSection onShowProject={vi.fn()} />);

    await userEvent.click(
      await screen.findByRole("button", { name: /manage projects/i }),
    );

    await expectSaysItIsRetrying("Retry", "Retrying…");
  });

  /**
   * The Dropbox folder link on a report, which is the fifth and was missing.
   *
   * Its query is a POST behind a `useQuery`, and a report with no delivery does
   * not ask at all, so the fixture has to carry a delivered `dropbox_sync`
   * before this control exists. The first request fails and the second hangs,
   * the same shape as every other surface here.
   */
  it("says so on the Dropbox folder link", async () => {
    let attempt = 0;
    stubFetch((url) => {
      if (!url.includes("dropbox-folder-link")) return jsonResponse({});
      attempt += 1;
      if (attempt === 1)
        return Promise.reject(new TypeError("Failed to fetch"));
      return new Promise<Response>(() => {});
    });
    renderWithClient(
      <DropboxDelivery
        report={
          {
            id: 12,
            project_id: 1,
            project_name: "Perry's",
            overall_status: "COMPLETE",
            findings: [],
            revision: 1,
            dropbox_sync: {
              state: "synced",
              synced_at: "2026-07-14T11:00:00Z",
              has_stale_copy: false,
              next_attempt_at: null,
              can_push: true,
              push_unavailable_reason: null,
            },
          } as unknown as Report
        }
      />,
    );

    await expectSaysItIsRetrying("Retry", "Retrying…");
  });

  /**
   * The three surfaces whose Retry is driven by their own query, and the case
   * `isPending` cannot see.
   *
   * React Query only returns a query to `pending` when it has NO data. Once a
   * list has loaded successfully and a later refetch fails, a retry leaves
   * `isPending` false the whole way through, so a busy flag derived from it
   * says nothing on exactly the surface a PM is most likely to be looking at:
   * one that was working a minute ago. Found by the review bot.
   *
   * Written as a loop over all three on purpose. Covering one and leaving its
   * two siblings is the mistake this whole card is about, and a mutation run
   * proved it: with only the first surface covered, the identical mutant
   * survived on the other two.
   */
  const LOADED_ONCE = [
    {
      name: "the manage jobsites panel",
      key: ["/api/projects"],
      render: async () => {
        const r = renderWithClient(
          <ManageProjectsSection onShowProject={vi.fn()} />,
        );
        await userEvent.click(
          await screen.findByRole("button", { name: /manage projects/i }),
        );
        return r;
      },
    },
    {
      name: "the jobsite picker",
      key: ["/api/projects"],
      render: async () =>
        renderWithClient(<ProjectPicker value={null} onChange={vi.fn()} />),
    },
    {
      name: "the uploads panel",
      key: reportJobsQueryKey(TEST_USER.id),
      render: async () => renderSignedIn(<JobStatusPanel />),
    },
  ];

  for (const surface of LOADED_ONCE) {
    it(`says so on ${surface.name} even when it had already loaded once`, async () => {
      let attempt = 0;
      stubFetch(() => {
        attempt += 1;
        if (attempt === 1) return jsonResponse([]);
        if (attempt === 2)
          return Promise.reject(new TypeError("Failed to fetch"));
        return new Promise<Response>(() => {});
      });

      const { queryClient } = await surface.render();
      // Wait for the FIRST load to have actually landed before breaking it.
      // Refetching while it is still in flight means the query never held data
      // and the test measures the ordinary data-less path instead, which is
      // covered next door. Two of these three failed that way first.
      await waitFor(() =>
        expect(queryClient.getQueryState(surface.key)?.status).toBe("success"),
      );

      // There is data in hand now. Break it.
      await queryClient.refetchQueries({ queryKey: surface.key });

      await expectSaysItIsRetrying("Retry", "Retrying…");
    });
  }

  it("says so on the jobsite picker", async () => {
    failThenHang();
    renderWithClient(<ProjectPicker value={null} onChange={vi.fn()} />);

    await expectSaysItIsRetrying("Retry", "Retrying…");
  });

  it("says so on the uploads panel", async () => {
    failThenHang();
    renderSignedIn(<JobStatusPanel />);

    await expectSaysItIsRetrying("Retry", "Retrying…");
  });

  it("says so on the reports list, which keeps its own word", async () => {
    // This one is driven by a prop rather than its own query, because its Try
    // again refetches THREE things through the dashboard and no single query
    // knows when all of them are done.
    const { rerenderWithClient } = renderWithClient(
      <ReportList
        reports={[]}
        isLoading={false}
        isError
        isRefetching={false}
        isRetrying={false}
        filtersActive={false}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();

    rerenderWithClient(
      <ReportList
        reports={[]}
        isLoading={false}
        isError
        isRefetching={false}
        isRetrying
        filtersActive={false}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
      />,
    );

    const busy = screen.getByRole("button", { name: "Retrying…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull(),
    );
  });

  it("says so on the dashboard, through the real page rather than a prop", async () => {
    // THE ONE THAT WAS ASSERTED AGAINST ITSELF. The ReportList case above
    // injects `isRetrying` directly, which is exactly the failure this file
    // says it exists to catch: it cannot see a page that forgot to pass the
    // prop, passed the wrong query's flag, or wired it to something that never
    // clears. Driving the real page is what covers the wiring.
    //
    // It also covers `isReportsError`, which has to stay true while the retry
    // is in flight or the panel unmounts with the pressed button inside it.
    let attempt = 0;
    stubFetch((url) => {
      // The list endpoint ONLY. `/api/reports/owners` and `/api/reports/stats`
      // share its prefix, and a `startsWith` here failed them too, so the page
      // never rendered at all and the test failed for the wrong reason.
      if (url.startsWith("/api/auth/me")) {
        return jsonResponse({
          user: { id: 3, name: "Dana Cruz", email: "pm@tmeco.com" },
        });
      }
      if (url.startsWith("/api/reports/owners")) {
        return jsonResponse({ owners: [], has_unowned: false });
      }
      if (url.startsWith("/api/reports/stats")) {
        return jsonResponse({
          total_reports: 0,
          not_ready_count: 0,
          partially_ready_count: 0,
          complete_count: 0,
          total_findings: 0,
        });
      }
      if (url === "/api/reports" || url.startsWith("/api/reports?")) {
        attempt += 1;
        return attempt === 1
          ? Promise.reject(new TypeError("Failed to fetch"))
          : new Promise<Response>(() => {});
      }
      return jsonResponse([]);
    });

    renderWithClient(<Home />);

    const tryAgain = await screen.findByRole("button", { name: "Try again" });
    await userEvent.click(tryAgain);

    const busy = await screen.findByRole("button", { name: "Retrying…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
    // The panel survived its own button. Without the guard the whole failure
    // state unmounts here and this line finds nothing.
    expect(screen.getByText(/could not load reports/i)).toBeInTheDocument();
  });
});
