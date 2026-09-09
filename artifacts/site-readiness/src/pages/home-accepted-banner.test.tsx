import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportJob } from "@workspace/api-client-react";
import { Home } from "./home";
import {
  renderSignedIn,
  stubFetch,
  stubXhr,
  jsonResponse,
  type XhrStub,
} from "@/test/utils";

/**
 * What the upload screen says about a walkthrough it was told the server
 * accepted, after that walkthrough's job fails.
 *
 * The 202 is answered the instant the body lands, minutes before the analysis
 * runs, and this screen used to latch its sentence there and never revise it:
 * "The report is building, see Uploads below" survived the job failing, and
 * survived the failed row being dismissed, at which point the panel it points
 * at renders nothing at all.
 */

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };

let jobs: ReportJob[] = [];

function job(id: number, status: ReportJob["status"]): ReportJob {
  return {
    id,
    status,
    stage: "analyzing",
    project_name: "Perry's - Cypress Wood",
    report_id: null,
    error: status === "failed" ? "The analysis did not finish." : null,
    created_at: "2026-09-09T12:00:00",
    updated_at: "2026-09-09T12:00:00",
    can_retry: status === "failed",
    needs_new_recording: false,
  };
}

function stubAll() {
  return stubFetch((url, init) => {
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({ owners: [], has_unowned: false });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
    if (url.startsWith("/api/jobs")) {
      if (init?.method === "DELETE") {
        // What a dismissal really does: the row leaves the list for good.
        jobs = [];
        return new Response(null, { status: 204 });
      }
      return jsonResponse(jobs);
    }
    return jsonResponse([]);
  });
}

const videoFile = () =>
  new File([new Uint8Array(64)], "walkthrough.mp4", { type: "video/mp4" });

const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

async function startUpload(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: /choose or drag a video here/i }),
    ).toBeTruthy(),
  );
  await user.upload(fileInput(), videoFile());
  await screen.findByText("walkthrough.mp4");
  const picker = document.querySelector("#project-picker");
  if (!picker) throw new Error("no project picker rendered");
  await user.click(picker);
  await user.click(
    await screen.findByRole("option", { name: /Cypress Wood/i }),
  );
  await user.click(
    screen.getByRole("button", {
      name: /generate report|uploading|finishing/i,
    }),
  );
}

async function firstRequest(xhr: XhrStub) {
  await waitFor(() => expect(xhr.instances.length).toBeGreaterThan(0));
  return xhr.last();
}

beforeEach(() => {
  jobs = [];
});

describe("the building sentence, after the job it names fails", () => {
  it("goes, and stays gone once the failed row is dismissed", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 5, status: "queued" });

    // PRESENT FIRST. Without this the absence below would pass against a screen
    // that never says anything.
    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();

    jobs = [job(5, "failed")];
    await queryClient.invalidateQueries();
    // The row is what the sentence pointed at, so it has to be here for the
    // absence to mean the sentence went rather than the panel never arriving.
    expect(
      await screen.findByRole("button", {
        name: /dismiss the failed upload/i,
      }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByTestId("upload-accepted")).toBeNull(),
    );

    // Dismissed, which empties the list: the panel renders nothing at all now,
    // so a sentence pointing at it would be pointing at blank space.
    await user.click(
      screen.getByRole("button", { name: /dismiss the failed upload/i }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /dismiss the failed/i }),
      ).toBeNull(),
    );
    expect(screen.queryByTestId("upload-accepted")).toBeNull();
  });

  it("stays while the job is still queued, which is the control", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 5, status: "queued" });
    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();

    jobs = [job(5, "queued")];
    await queryClient.invalidateQueries();
    // REACHES THE SCENARIO FIRST. The banner is already on screen from the 202,
    // so a `waitFor` on its presence is satisfied by the render before this
    // one, and a gate that suppressed the banner for every polled job would
    // still pass. The queued row is what proves the new list was rendered.
    await screen.findByText(/analyzing the walkthrough/i);

    expect(screen.getByTestId("upload-accepted")).toBeTruthy();
  });

  it("stays when the job that failed is somebody else's upload", async () => {
    // Matched by id, never by "any job failed": an unrelated failure sitting in
    // the list would otherwise silence a perfectly good upload.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 5, status: "queued" });
    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();

    jobs = [job(9, "failed"), job(5, "queued")];
    await queryClient.invalidateQueries();
    await screen.findByRole("button", { name: /dismiss the failed upload/i });

    expect(screen.getByTestId("upload-accepted")).toBeTruthy();
  });

  it("leaves the replay panel standing, with the failure instead of the claim", async () => {
    // THE REGRESSION GUARD, and the replay's own half of this defect. The
    // server answered `queued`, because it was, and by the time the PM reads
    // the panel the job has failed.
    //
    // Clearing `lastAccepted` when the job fails would have satisfied the
    // acceptance criterion and destroyed this panel with it, invisibly: the
    // existing fence tests stub the jobs list EMPTY, so nothing there would
    // ever reach the clear. What goes is the claim, not the panel.
    stubAll();
    jobs = [job(5, "failed")];
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, {
      job_id: 5,
      status: "queued",
      duplicate: true,
    });

    const panel = await screen.findByTestId("upload-duplicate");
    await waitFor(() =>
      expect(panel).toHaveTextContent(/the earlier attempt failed/i),
    );
    expect(panel).not.toHaveTextContent(/it is building/i);
    // The row is listed, so pointing at it is the accurate sentence: it carries
    // the server's own words and, when a retry could work, the control.
    expect(panel).toHaveTextContent(/the row under uploads below/i);
  });

  it("stops sending the replay to a row the dismissal took away", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, {
      job_id: 5,
      status: "queued",
      duplicate: true,
    });

    const panel = await screen.findByTestId("upload-duplicate");
    expect(panel).toHaveTextContent(/it is building/i);

    jobs = [job(5, "failed")];
    await queryClient.invalidateQueries();
    await screen.findByRole("button", { name: /dismiss the failed upload/i });
    // REACHES THE ROW-POINTING SENTENCE FIRST, so the absence below is the
    // dismissal doing it rather than the panel never having said it.
    await waitFor(() =>
      expect(panel).toHaveTextContent(/the row under uploads below/i),
    );

    await user.click(
      screen.getByRole("button", { name: /dismiss the failed upload/i }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /dismiss the failed/i }),
      ).toBeNull(),
    );

    expect(panel).toHaveTextContent(/so no report was made/i);
    expect(panel).not.toHaveTextContent(/the row under uploads below/i);
    expect(panel).not.toHaveTextContent(/it is building/i);
  });
});
