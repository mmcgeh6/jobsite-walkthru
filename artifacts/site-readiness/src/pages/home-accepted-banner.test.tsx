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
  type FetchStub,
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
/**
 * What `GET /api/jobs/<id>` answers, or null for a 404.
 *
 * SEPARATE FROM `jobs` above, because the product's own list omits succeeded
 * jobs by construction: `listReportJobs` selects queued, running, and failed
 * inside the ageing window. Success is only ever observable here.
 */
let jobDetail: ReportJob | null = null;

function job(
  id: number,
  status: ReportJob["status"],
  needsNewRecording = false,
): ReportJob {
  return {
    id,
    status,
    stage: "analyzing",
    project_name: "Perry's - Cypress Wood",
    report_id: null,
    error: status === "failed" ? "The analysis did not finish." : null,
    created_at: "2026-09-09T12:00:00",
    updated_at: "2026-09-09T12:00:00",
    can_retry: status === "failed" && !needsNewRecording,
    needs_new_recording: needsNewRecording,
  };
}

function stubAll(): FetchStub {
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
    // FIRST, and the order is load-bearing. `/api/jobs/5` also starts with
    // `/api/jobs`, so matching the list route first answers the detail probe
    // with the ARRAY, every status read comes back undefined, and every
    // assertion below passes whatever the screen does.
    const byId = /^\/api\/jobs\/(\d+)/.exec(url);
    if (byId) {
      if (init?.method === "DELETE") {
        // What a dismissal really does: the row leaves the list for good, and
        // the row itself is deleted, so asking for it by id answers 404.
        jobs = [];
        jobDetail = null;
        return new Response(null, { status: 204 });
      }
      // ANSWERS FOR THAT ID ONLY. A stub that answered every id with the same
      // fixture would give the configured status to a screen probing the wrong
      // job, and every assertion below would pass on it.
      if (!jobDetail || jobDetail.id !== Number(byId[1]))
        return new Response(null, { status: 404 });
      return jsonResponse(jobDetail);
    }
    if (url.startsWith("/api/jobs")) return jsonResponse(jobs);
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
  jobDetail = null;
});

/** The screen's single live region, the one thing a VoiceOver user gets. */
const liveRegion = () => {
  const el = document.querySelector('[aria-live="polite"].sr-only');
  if (!el) throw new Error("no live region rendered");
  return el;
};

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
    // so the handover has nobody to hand to and this screen has to say the
    // failure itself. What must never come back is the building claim.
    await user.click(
      screen.getByRole("button", { name: /dismiss the failed upload/i }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /dismiss the failed/i }),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(screen.getByTestId("upload-accepted")).toHaveTextContent(
        "The report failed, so nothing was made.",
      ),
    );
    expect(screen.getByTestId("upload-accepted")).not.toHaveTextContent(
      /building/i,
    );
  });

  it("asks for a new recording once a refused row is dismissed", async () => {
    // The row said "upload a new recording" because the provider could not
    // read the file. The sentence that replaces it must not send the same
    // bytes back.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 5, status: "queued" });
    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();

    jobs = [job(5, "failed", true)];
    await queryClient.invalidateQueries();
    await user.click(
      await screen.findByRole("button", {
        name: /dismiss the failed upload/i,
      }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("upload-accepted")).toHaveTextContent(
        "The report failed, so nothing was made. Film the walkthrough again and upload the new recording.",
      ),
    );
    expect(screen.getByTestId("upload-accepted")).not.toHaveTextContent(
      /upload the walkthrough again/i,
    );
    // The one-shot announcement carries the recovery too: a VoiceOver user
    // must not hear a failure and then hunt for the paragraph that says what
    // to do about it.
    expect(liveRegion().textContent).toBe(
      "The report failed. Film the walkthrough again and upload the new recording.",
    );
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

/**
 * What the same screen says once that job FINISHES.
 *
 * The other half of the same defect, and the harder half: `listReportJobs`
 * omits succeeded jobs, so the list this page already reads can never tell it a
 * report is ready. The building sentence therefore survived success, and kept
 * pointing at Uploads, which drops the job the moment it succeeds. The report
 * was in Recent Inspections the whole time.
 */
describe("the building sentence, after the job it names finishes", () => {
  async function acceptQueuedJob(
    duplicate = false,
    status: ReportJob["status"] = "queued",
  ) {
    const fetchStub = stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const rendered = renderSignedIn(<Home />);
    await startUpload(user);
    jobDetail = job(5, status);
    (await firstRequest(xhr)).respond(202, {
      job_id: 5,
      status,
      duplicate,
    });
    return { ...rendered, fetchStub };
  }

  /** Requests for the Recent Inspections list, never its owners or its stats. */
  const reportListCalls = (fetchStub: FetchStub) =>
    fetchStub.calls.filter(
      (call) =>
        call.url.startsWith("/api/reports") &&
        !call.url.startsWith("/api/reports/owners") &&
        !call.url.startsWith("/api/reports/stats"),
    ).length;

  it("says the report is ready, and names where it is", async () => {
    const { queryClient } = await acceptQueuedJob();
    // BUILDING FIRST. Without this the assertion below would pass against a
    // banner that never said anything, and against one suppressed for every
    // polled job.
    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /the report is building/i,
    );

    jobDetail = job(5, "succeeded");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(screen.getByTestId("upload-accepted")).toHaveTextContent(
        "Your report is ready. It is in Recent Inspections below.",
      ),
    );
    // Scoped to the banner: "Recent Inspections" is also the heading below it,
    // so an unscoped assertion would pass on a screen that changed nothing.
    expect(screen.getByTestId("upload-accepted")).not.toHaveTextContent(
      /building/i,
    );
  });

  it("tells a VoiceOver user, once the settle is verified", async () => {
    const { queryClient } = await acceptQueuedJob();
    await waitFor(() =>
      expect(liveRegion()).toHaveTextContent(
        "Upload received. The report is building.",
      ),
    );

    jobDetail = job(5, "succeeded");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(liveRegion()).toHaveTextContent(
        "The report is ready. It is in Recent Inspections.",
      ),
    );
  });

  it("keeps the last thing the server said when the probe cannot answer", async () => {
    // A 404 is NOT proof of anything: it is deliberately indistinguishable
    // from a job belonging to another project manager. The building sentence
    // is the status the server itself put in its 202, so it stands, and the
    // PM's one interruption is not spent announcing a state nothing verified.
    //
    // NEVER ANSWERED, rather than answered and then 404'd. React Query keeps
    // the last `data` through a failed refetch, so unseeding the detail route
    // after a good answer leaves the good answer in place and the fallback
    // this test is named for is never reached.
    const fetchStub = stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 5, status: "queued" });

    await waitFor(() =>
      expect(
        fetchStub.calls.filter((call) => /^\/api\/jobs\/\d+/.test(call.url))
          .length,
      ).toBeGreaterThan(0),
    );
    await waitFor(() =>
      expect(screen.getByTestId("upload-accepted")).toHaveTextContent(
        /the report is building/i,
      ),
    );
    expect(liveRegion()).toHaveTextContent(
      "Upload received. The report is building.",
    );
  });

  it("refetches the counter and the filters beside it, not only the list", async () => {
    // The panel below normally does this when it watches a job go from active
    // to finished. It cannot when it never saw the job active at all, which a
    // report finishing between two of its polls produces, and then this effect
    // is the only completion anywhere: the list gains a report while the
    // counter above it still reads one fewer, and a first report for a new
    // jobsite leaves that jobsite missing from the filter that would find it.
    const { queryClient, fetchStub } = await acceptQueuedJob();
    await screen.findByTestId("upload-accepted");
    const countOf = (prefix: string) =>
      fetchStub.calls.filter((call) => call.url.startsWith(prefix)).length;
    const before = {
      stats: countOf("/api/reports/stats"),
      owners: countOf("/api/reports/owners"),
      projects: countOf("/api/projects"),
    };

    jobDetail = job(5, "succeeded");
    await queryClient.invalidateQueries({ queryKey: ["/api/jobs/5"] });

    await waitFor(() => {
      expect(countOf("/api/reports/stats")).toBeGreaterThan(before.stats);
      expect(countOf("/api/reports/owners")).toBeGreaterThan(before.owners);
      expect(countOf("/api/projects")).toBeGreaterThan(before.projects);
    });
  });

  it("refetches Recent Inspections, so the list it names holds the report", async () => {
    // Acceptance invalidates the JOBS key only, and the reports query declares
    // no interval, so at the moment this screen says "it is in Recent
    // Inspections below" that list has not asked the server since before the
    // report existed.
    const { queryClient, fetchStub } = await acceptQueuedJob();
    await screen.findByTestId("upload-accepted");
    const before = reportListCalls(fetchStub);

    jobDetail = job(5, "succeeded");
    await queryClient.invalidateQueries({ queryKey: ["/api/jobs/5"] });

    await waitFor(() =>
      expect(reportListCalls(fetchStub)).toBeGreaterThan(before),
    );
  });

  it("stops telling a resend its walkthrough is still building", async () => {
    // The duplicate branch's fallback carries the same sentence one branch
    // over. A replay minutes after the original is the likeliest case, which
    // makes the finished job the likeliest thing to describe wrongly.
    const { queryClient } = await acceptQueuedJob(true);
    const panel = await screen.findByTestId("upload-duplicate");
    expect(panel).toHaveTextContent(/it is building/i);

    jobDetail = job(5, "succeeded");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "That walkthrough is already done. The report is in Recent Inspections below.",
      ),
    );
    expect(panel).not.toHaveTextContent(/it is building/i);
  });

  it("says the report failed when the probe says so, with no row to point at", async () => {
    // The list half of this is already covered. This is the half only the
    // detail endpoint can answer: a failed row that aged out of the list still
    // answers by id, and the screen has never seen it fail.
    const { queryClient } = await acceptQueuedJob();
    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /the report is building/i,
    );

    jobDetail = job(5, "failed");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(screen.getByTestId("upload-accepted")).not.toHaveTextContent(
        /building/i,
      ),
    );
    // NAMES NO PLACE. A VoiceOver user sent to Uploads is sent to a panel that
    // renders nothing whenever the row is gone, which is this screen's own
    // defect wearing the other face.
    expect(liveRegion()).toHaveTextContent("The report failed.");
    expect(liveRegion()).not.toHaveTextContent(/uploads/i);
  });

  it("asks for a new recording when the replayed failure was a refusal", async () => {
    // The PM just did "upload again" and the 202 replayed `failed` with no
    // reason. The one place that can say the recovery is a new recording is
    // the probe, so this block reads it.
    const { queryClient } = await acceptQueuedJob(true, "failed");
    jobDetail = job(5, "failed", true);
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(screen.getByTestId("upload-duplicate")).toHaveTextContent(
        "The earlier attempt failed, so no report was made. Film the walkthrough again and upload the new recording.",
      ),
    );
  });

  it("says the same thing whether or not the row is listed", async () => {
    // NOT A DUPLICATE OF THE TEST ABOVE, and the reason is the retry. Retry
    // inserts a new job and deletes this one, so the row this screen's id
    // names disappears while the report is being built after all. A sentence
    // that changed with the row's presence would be REWRITTEN at that moment,
    // and a live region announces every rewrite: the project manager would be
    // told the report failed a second time, by a screen whose only evidence is
    // a job id the server no longer has.
    const { queryClient } = await acceptQueuedJob();
    await screen.findByTestId("upload-accepted");

    jobs = [job(5, "failed")];
    jobDetail = job(5, "failed");
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(liveRegion()).toHaveTextContent("The report failed."),
    );

    // The control: the row really is on screen first, so its absence below is
    // the refetch landing rather than a query that never matched anything.
    expect(
      screen.getByRole("button", { name: /dismiss the failed upload/i }),
    ).toBeInTheDocument();

    // The row goes, the way a retry or a dismissal takes it.
    jobs = [];
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /dismiss the failed upload/i }),
      ).toBeNull(),
    );
    expect(liveRegion()).toHaveTextContent("The report failed.");
    expect(liveRegion()).not.toHaveTextContent(/uploads/i);
  });

  it("says the failure on screen when there is no row to say it", async () => {
    // The sentence is REMOVED rather than reworded once the job fails, because
    // the row under Uploads carries the server's own words and the control to
    // press. When there is no row, removing it leaves a sighted project
    // manager with nothing at all: the screen simply goes back to the upload
    // prompt, which reads as the upload never having happened.
    const { queryClient } = await acceptQueuedJob();
    await screen.findByTestId("upload-accepted");

    jobDetail = job(5, "failed");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(screen.getByTestId("upload-accepted")).toHaveTextContent(
        "The report failed, so nothing was made.",
      ),
    );
    expect(screen.getByTestId("upload-accepted")).not.toHaveTextContent(
      /building/i,
    );
    // AND WHAT TO DO. With no row there is no Retry control anywhere on the
    // screen, so a sentence that only names the failure leaves the project
    // manager holding a walkthrough and no way to spend it.
    expect(screen.getByTestId("upload-accepted")).toHaveTextContent(
      "Upload the walkthrough again to try.",
    );
  });

  it("asks about no job the 202 has already settled", async () => {
    // A replay of a finished walkthrough answers `succeeded` in the same
    // breath, so there is nothing left to learn and no path back: a failed job
    // cannot become succeeded, since retry mints a new id. Asking anyway is a
    // request train on a phone for an answer the screen already has, and one
    // the probe cannot even stop itself on while the route is answering 5xx.
    const { fetchStub } = await acceptQueuedJob(true, "succeeded");
    await waitFor(() =>
      expect(screen.getByTestId("upload-duplicate")).toHaveTextContent(
        /already done/i,
      ),
    );
    expect(
      fetchStub.calls.filter((call) => /^\/api\/jobs\/\d+/.test(call.url))
        .length,
    ).toBe(0);
  });

  it("leaves a replay's own answer alone, rather than talking over it", async () => {
    // A resend of a walkthrough the server already finished answers 202 with
    // `succeeded` in the same breath. The one fact a VoiceOver user needs
    // there is that no second report was made, which the hook says; a settle
    // announcement computed from that same 202 is not news, and it replaces
    // the only sentence that was.
    const { queryClient } = await acceptQueuedJob(true, "succeeded");
    await waitFor(() =>
      expect(liveRegion()).toHaveTextContent(/no second report/i),
    );
    expect(liveRegion()).not.toHaveTextContent(/recent inspections/i);
    await queryClient.invalidateQueries();
    expect(liveRegion()).toHaveTextContent(/no second report/i);
  });

  it("asks about no job at all until one has been accepted", async () => {
    // `enabled` is the whole of this guard, and nothing else could see it go:
    // every stub here answers an unknown id with a 404 and the screen paints
    // the same thing either way, so dropping it would ask the client's API
    // about job 0 on every dashboard mount, for every project manager, for
    // ever, in silence.
    const fetchStub = stubAll();
    stubXhr();
    renderSignedIn(<Home />);
    await screen.findByRole("button", {
      name: /choose or drag a video here/i,
    });
    const detailCalls = () =>
      fetchStub.calls.filter((call) => /^\/api\/jobs\/\d+/.test(call.url))
        .length;
    expect(detailCalls()).toBe(0);
  });
});
