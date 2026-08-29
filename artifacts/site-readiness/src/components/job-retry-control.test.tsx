import { describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JobStatusPanel } from "@/components/job-status-panel";
import { Toaster } from "@/components/ui/toaster";
import { jsonResponse, renderWithClient, stubFetch } from "@/test/utils";

/**
 * The per-row Retry on a failed upload, which is the recovery that saves a
 * project manager a second drive to the jobsite.
 *
 * NOT `getByRole("button", {name: /retry/i})`, ANYWHERE IN THIS FILE. This
 * panel already has a Retry: the one on its query-error state, asserted in
 * `retry-call-sites.test.tsx`. A loose matcher finds that one, so every
 * assertion below would pass with this control deleted. The accessible name
 * here is project-qualified for the same reason it is worth having on a phone:
 * two failed uploads produce two of these buttons and "Retry" alone names
 * neither.
 */

const FAILED_WITH_VIDEO = {
  id: 5,
  status: "failed",
  stage: null,
  project_name: "Perry's - Katy",
  report_id: null,
  error: "Processing failed. Please upload the video again.",
  created_at: "2026-08-29T10:00:00.000Z",
  updated_at: "2026-08-29T10:05:00.000Z",
  can_retry: true,
};

const FAILED_WITHOUT_VIDEO = {
  ...FAILED_WITH_VIDEO,
  id: 6,
  project_name: "Buc-ee's - Luling",
  can_retry: false,
};

const QUEUED_RETRY = {
  ...FAILED_WITH_VIDEO,
  id: 99,
  status: "queued",
  error: null,
  can_retry: false,
};

describe("the Retry on a failed upload", () => {
  /**
   * TWO ROWS THAT DIFFER ONLY IN `can_retry`, in one render.
   *
   * Asserting presence alone passes against a control rendered
   * unconditionally, and that version offers a button which answers 409 on
   * every press, for a walkthrough the retention budget already reclaimed.
   * Teaching a PM the recovery does not work is worse than not offering it.
   */
  it("is offered only for a failure whose walkthrough is still stored", async () => {
    stubFetch(() => jsonResponse([FAILED_WITH_VIDEO, FAILED_WITHOUT_VIDEO]));

    renderWithClient(<JobStatusPanel />);

    expect(
      await screen.findByRole("button", { name: "Try Perry's - Katy again" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try Buc-ee's - Luling again" }),
    ).not.toBeInTheDocument();
    // The control, and it is what proves the row rendered at all rather than
    // the whole panel being empty: the row that cannot be retried is still
    // there, with its dismiss.
    expect(
      screen.getByRole("button", {
        name: "Dismiss the failed upload for Buc-ee's - Luling",
      }),
    ).toBeInTheDocument();
  });

  /**
   * A REAL SECOND REQUEST, to the old job's path.
   *
   * The id in the path is the FAILED job's, and the answer carries a different
   * one, which is the contract's most surprising property. A component that
   * posted to the returned id, or to the wrong path entirely, renders
   * identically until a PM presses it in the field.
   */
  it("posts to the failed job's own retry path and shows the new job", async () => {
    let retried = false;
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5/retry") && init?.method === "POST") {
        retried = true;
        return jsonResponse(QUEUED_RETRY);
      }
      return jsonResponse(retried ? [QUEUED_RETRY] : [FAILED_WITH_VIDEO]);
    });

    renderWithClient(<JobStatusPanel />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Try Perry's - Katy again" }),
    );

    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs/5/retry")).toHaveLength(1),
    );
    expect(fetch.callsTo("/api/jobs/5/retry")[0].method).toBe("POST");

    // The panel has to come back showing the new run rather than the failure
    // it replaced. Without the invalidation it keeps drawing a row whose id no
    // longer exists, offering a button that now answers 404.
    await waitFor(() =>
      expect(screen.getByText("Waiting to start")).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Try Perry's - Katy again" }),
    ).not.toBeInTheDocument();
  });

  /**
   * ONE MUTATION SERVES EVERY ROW, so its pending flag is true for all of them
   * the moment one is pressed.
   *
   * Two failed uploads is what a bad afternoon on a jobsite produces, and
   * disabling the second one's control with nothing on screen saying why is a
   * button that reads as broken. This is the assertion for the fix; without it
   * the shared flag is invisible until somebody has two failures in the field.
   */
  it("disables only the row that was pressed while it is in flight", async () => {
    const second = {
      ...FAILED_WITH_VIDEO,
      id: 6,
      project_name: "Buc-ee's - Luling",
    };
    stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5/retry") && init?.method === "POST") {
        // Never answers, so the in-flight state is a state rather than a race.
        return new Promise<Response>(() => {});
      }
      return jsonResponse([FAILED_WITH_VIDEO, second]);
    });

    renderWithClient(<JobStatusPanel />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Try Perry's - Katy again" }),
    );

    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Starting Perry's - Katy again…",
        }),
      ).toBeDisabled(),
    );
    expect(
      screen.getByRole("button", { name: "Try Buc-ee's - Luling again" }),
    ).toBeEnabled();
  });

  /**
   * THE 409 GETS ITS OWN WORDS, because it is the one failure a PM can act on.
   *
   * "Check your signal and try again" on a walkthrough the server no longer
   * has sends them back to the jobsite believing the tool is flaky. The only
   * way forward is another upload, and the message has to say so.
   */
  it("says the video is gone on a 409, rather than blaming the signal", async () => {
    stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5/retry") && init?.method === "POST") {
        return jsonResponse(
          { error: "That walkthrough is no longer stored." },
          { status: 409 },
        );
      }
      return jsonResponse([FAILED_WITH_VIDEO]);
    });

    // The Toaster is mounted here because App.tsx mounts it outside the
    // router, so it is not part of this component's own tree.
    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Try Perry's - Katy again" }),
    );

    expect(
      await screen.findByText("The video is no longer stored"),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Upload the walkthrough again to process it."),
    ).toBeInTheDocument();
  });

  /**
   * A 500 REFETCHES THE LIST, and this is not tidying.
   *
   * The server's commit can land and its acknowledgement be lost, so a 500 can
   * mean the retry IS queued while this panel is still drawing the failed row
   * it replaced. Refetching is the only way the panel finds out. Asserting a
   * real second GET is what makes it a request rather than a call to a stub.
   */
  it("refetches the list after a failure, because the retry may have landed", async () => {
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5/retry") && init?.method === "POST") {
        return jsonResponse({ error: "boom" }, { status: 500 });
      }
      return jsonResponse([FAILED_WITH_VIDEO]);
    });

    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );
    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(0),
    );
    const before = fetch.callsTo("/api/jobs").length;

    await userEvent.click(
      await screen.findByRole("button", { name: "Try Perry's - Katy again" }),
    );

    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(before),
    );
    expect(
      await screen.findByText("Could not start it again"),
    ).toBeInTheDocument();
  });
});
