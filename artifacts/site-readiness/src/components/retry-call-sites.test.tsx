import { describe, expect, it, afterEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ManageProjectsSection } from "@/components/manage-projects";
import { ProjectPicker } from "@/components/project-picker";
import { JobStatusPanel } from "@/components/job-status-panel";
import { ReportList } from "@/components/report-list";
import { renderWithClient, stubFetch } from "@/test/utils";

/**
 * Every surface that offers a Retry, asserted where it actually lives.
 *
 * ONE ASSERTION PER CALL SITE, not one for the shared component. The component
 * is tested next door, and a green component says nothing about a call site
 * that forgot to pass `isRetrying`, passed the wrong query's flag, or never
 * adopted it at all. That is the failure mode this file exists for: four of
 * these five rendered identically whether or not a request was in flight, and
 * the fifth already did not, which is how the other four stayed broken.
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

  it("says so on the jobsite picker", async () => {
    failThenHang();
    renderWithClient(<ProjectPicker value={null} onChange={vi.fn()} />);

    await expectSaysItIsRetrying("Retry", "Retrying…");
  });

  it("says so on the uploads panel", async () => {
    failThenHang();
    renderWithClient(<JobStatusPanel />);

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
});
