import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import type { ReportJob } from "@workspace/api-client-react";
import {
  renderSignedIn,
  stubFetch,
  stubXhr,
  jsonResponse,
  type FetchStub,
  type XhrStub,
} from "@/test/utils";

/**
 * What a project manager SEES when the resend fence does its job.
 *
 * The fence itself is a database constraint and is proved elsewhere: the route
 * branching in `reports-idempotency.test.ts`, the rendered conflict target in
 * `reports-idempotency-sql.test.ts`, the constraint against a real engine in
 * `scripts/idempotency-fence-gate.mjs`. None of those is the product.
 *
 * The product is this: the panel has just told the PM twice, in bold, that a
 * second report might reach the general contractor. If the answer to their
 * resend looks identical to a fresh upload, they believe the duplicate
 * happened, and they go hunting through Uploads or ring the contractor to
 * apologise. That is the cost this card exists to remove, and it is entirely in
 * what these screens say.
 *
 * Driven through the XHR double, because the walkthrough upload is the one
 * request in the product that does not use `fetch`.
 */

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };

/**
 * What `GET /api/jobs` lists, which is not the same question as what the
 * replay's 202 said: the list drops a failed row once it ages out, and a
 * dismissal removes it at once.
 */
let jobsList: ReportJob[] = [];

const failedJob = (id: number): ReportJob => ({
  id,
  status: "failed",
  stage: null,
  project_name: "Perry's - Cypress Wood",
  report_id: null,
  error: "The analysis did not finish.",
  created_at: "2026-09-09T12:00:00",
  updated_at: "2026-09-09T12:00:00",
  can_retry: true,
  needs_new_recording: false,
});

function stubAll(): FetchStub {
  return stubFetch((url) => {
    // FIRST, and the order is load-bearing. `/api/jobs/55` also starts with
    // `/api/jobs`, so matching the list route first answers the screen's probe
    // on one job with the ARRAY: every status read off it is undefined, the
    // probe is inert, and every assertion here passes whatever the screen does.
    const byId = /^\/api\/jobs\/(\d+)/.exec(url);
    if (byId) {
      const listed = jobsList.find((job) => job.id === Number(byId[1]));
      // A job the list no longer carries is a job the row was dismissed for,
      // and the route answers that by id with a 404.
      return listed
        ? jsonResponse(listed)
        : new Response(null, { status: 404 });
    }
    if (url.startsWith("/api/jobs")) return jsonResponse(jobsList);
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
        { id: 9, name: "Baytown Shell", created_at: "2026-07-02" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({ owners: [], has_unowned: false });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
    return jsonResponse([]);
  });
}

beforeEach(() => {
  jobsList = [];
});

const videoFile = (name = "walkthrough.mp4") =>
  new File([new Uint8Array(64)], name, { type: "video/mp4" });

const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

const generateButton = () =>
  screen.getByRole("button", { name: /generate report|uploading|finishing/i });

async function startUpload(
  user: ReturnType<typeof userEvent.setup>,
  { project = /Cypress Wood/i } = {},
) {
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
  await user.click(await screen.findByRole("option", { name: project }));
  await user.click(generateButton());
}

async function firstRequest(xhr: XhrStub) {
  await waitFor(() => expect(xhr.instances.length).toBeGreaterThan(0));
  return xhr.last();
}

/**
 * The key the client actually put on the wire for request `n`.
 *
 * Read off the double's own recorded form rather than off a FormData, because
 * the stub reads the body eagerly at `send` for the same reason `stubFetch`
 * does: the component is free to reuse or mutate the object afterwards.
 */
function sentKey(xhr: XhrStub, n: number): string | null {
  const value = xhr.instances[n]?.form?.idempotency_key;
  return typeof value === "string" ? value : null;
}

describe("the key the client sends", () => {
  it("is sent at all, which nothing else on this screen would notice", async () => {
    // A POSITIVE CONTROL for every assertion below. If the client stopped
    // appending the field, the server would fence nothing, and each of the
    // "same key" comparisons below would compare null against null and pass.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    await firstRequest(xhr);

    expect(sentKey(xhr, 0)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("is the SAME key when the identical send is retried", async () => {
    // This is the fence working. A different key on the retry means the server
    // sees an unrelated submission and queues a second report.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);

    const first = await firstRequest(xhr);
    first.uploadComplete();
    first.failTransport();
    await screen.findByTestId("upload-failure");

    await user.click(screen.getByRole("button", { name: /send it again/i }));
    await user.click(
      screen.getByRole("button", { name: /yes, send it again/i }),
    );
    await waitFor(() => expect(xhr.instances).toHaveLength(2));

    expect(sentKey(xhr, 1)).toBe(sentKey(xhr, 0));
  });

  it("is a NEW key when the jobsite was corrected first", async () => {
    // The other half, and the one that matters more. A PM who notices the wrong
    // jobsite after a failure and fixes it must get the site they can see.
    // Reusing the key here would return the job filed against the OLD site and
    // throw the correction away silently.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);

    const first = await firstRequest(xhr);
    first.uploadComplete();
    first.failTransport();
    await screen.findByTestId("upload-failure");

    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /Baytown/i }));

    await user.click(screen.getByRole("button", { name: /send it again/i }));
    await user.click(
      screen.getByRole("button", { name: /yes, send it again/i }),
    );
    await waitFor(() => expect(xhr.instances).toHaveLength(2));

    // BOTH NON-NULL FIRST. `not.toBe` alone passes when request 1 carries no
    // key at all, which is a client that stopped sending one rather than a
    // client that minted a fresh one.
    expect(sentKey(xhr, 0)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sentKey(xhr, 1)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sentKey(xhr, 1)).not.toBe(sentKey(xhr, 0));
  });

  it("SPENDS the key once the server queued something", async () => {
    // Without this a genuine second walkthrough of the same jobsite is
    // permanently unsendable from the tab: the form clears on success, so
    // re-picking the same video rebuilds the same signature, and holding the
    // key would make the server keep answering with the first job while the
    // screen insisted it was already done.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadComplete();
    first.respond(202, { job_id: 91, status: "queued", duplicate: false });
    await screen.findByTestId("upload-accepted");

    // The same walkthrough, filmed and filed again on purpose.
    await startUpload(user);
    await waitFor(() => expect(xhr.instances).toHaveLength(2));

    expect(sentKey(xhr, 0)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sentKey(xhr, 1)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sentKey(xhr, 1)).not.toBe(sentKey(xhr, 0));
  });

  it("SPENDS the key on a 409, so the recovery is not a loop", async () => {
    // The 409's recovery is Choose Video Again. Holding the key through it
    // rebuilds the identical signature, re-sends the same conflicting key, and
    // earns the same 409, after another full upload over a jobsite link. The
    // panel test next door asserts the button EXISTS; this asserts pressing it
    // actually changes the outcome.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadComplete();
    first.respond(409, {
      error: "This walkthrough was already sent to Baytown Shell.",
    });
    await screen.findByTestId("upload-failure");

    await user.click(
      screen.getByRole("button", { name: /choose video again/i }),
    );
    await startUpload(user);
    await waitFor(() => expect(xhr.instances).toHaveLength(2));

    expect(sentKey(xhr, 0)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sentKey(xhr, 1)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sentKey(xhr, 1)).not.toBe(sentKey(xhr, 0));
  });

  it("KEEPS the key when only the transport died", async () => {
    // The control for the two above. If the key were spent on every outcome the
    // fence would do nothing at all, and both "spends" tests would still pass.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadComplete();
    first.failTransport();
    await screen.findByTestId("upload-failure");

    await user.click(screen.getByRole("button", { name: /send it again/i }));
    await user.click(
      screen.getByRole("button", { name: /yes, send it again/i }),
    );
    await waitFor(() => expect(xhr.instances).toHaveLength(2));

    expect(sentKey(xhr, 1)).toBe(sentKey(xhr, 0));
  });
});

describe("the two-tap confirm", () => {
  it("disarms when the jobsite changes between the taps", async () => {
    // THE CONFIRM IS ABOUT A SPECIFIC SUBMISSION. Its own note names the
    // jobsite, which is exactly what sends a PM's eye to the picker. Arming on
    // "send to Cypress Wood", changing to Baytown, then tapping again must not
    // spend the first decision on the second: that would file a walkthrough
    // against a jobsite nobody confirmed, on a single tap.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadComplete();
    first.failTransport();
    await screen.findByTestId("upload-failure");

    await user.click(screen.getByRole("button", { name: /send it again/i }));
    // Armed: the confirming label is showing.
    expect(
      screen.getByRole("button", { name: /yes, send it again/i }),
    ).toBeTruthy();

    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /Baytown/i }));

    // Disarmed: back to the one-tap label, and no second request went out.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /yes, send it again/i }),
      ).toBeNull(),
    );
    expect(screen.getByRole("button", { name: /send it again/i })).toBeTruthy();
    expect(xhr.instances).toHaveLength(1);
  });
});

describe("what the screen says about a replay", () => {
  async function replayAnswering(status: string) {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, { job_id: 55, status, duplicate: true });
    return screen.findByTestId("upload-duplicate");
  }

  it("says the walkthrough was already received, not that one was queued", async () => {
    // The alarm's resolution. Without it the PM reads "Upload received,
    // building the report now" after being warned twice about a duplicate, and
    // concludes there are two.
    const panel = await replayAnswering("queued");
    expect(panel).toHaveTextContent(/already received/i);
    expect(panel).toHaveTextContent(/no second report/i);
    // And the fresh-upload line must NOT be the thing on screen.
    expect(screen.queryByTestId("upload-accepted")).toBeNull();
  });

  it("points a finished walkthrough at Recent Inspections, never at Uploads", async () => {
    // THE LIKELIEST REPLAY OUTCOME, because a replay happens minutes after the
    // original. `JobStatusPanel` drops succeeded jobs and renders nothing when
    // its list is empty, so "see Uploads below" sends the PM to stare at blank
    // space for a report that has been in Recent Inspections the whole time.
    const panel = await replayAnswering("succeeded");
    expect(panel).toHaveTextContent(/already done/i);
    expect(panel).toHaveTextContent(/recent inspections/i);
    expect(panel).not.toHaveTextContent(/building/i);
  });

  it("sends a failed walkthrough to the row, so nobody waits for nothing", async () => {
    // THE ROW HAS TO BE THERE for this sentence to be the right one. It used
    // to be given on the 202's word alone, which is the same defect this file
    // is about one step over: a direction to a panel that renders nothing when
    // the row has aged out or been dismissed. The case below is that one.
    jobsList = [failedJob(55)];
    const panel = await replayAnswering("failed");
    expect(panel).toHaveTextContent(/earlier attempt failed/i);
    expect(panel).toHaveTextContent(/uploads below/i);
    expect(panel).not.toHaveTextContent(/building/i);
    // NAMES NO CONTROL. This screen learns only that the earlier job failed,
    // never why, so it cannot know whether a retry is offered on that row: a
    // reclaimed video, a row past 24 hours and a walkthrough the provider
    // refused all render without one. Pointing at a control that is not there
    // is the defect live QA caught on this screen once already.
    expect(panel).not.toHaveTextContent(/retry/i);
  });

  it("points at a place that says what happened and what to do", async () => {
    // A SOURCE RULE, because the promise and the thing that keeps it live in
    // different files and nothing else connects them. The copy sends the PM to
    // the row instead of to a named control, so what has to hold is that the
    // row still carries BOTH halves: the failure sentence the server wrote,
    // and the recovery line for the case where the stored sentence does not
    // prescribe one itself.
    //
    // The rule this replaces asserted `label="Retry"` appeared in the panel's
    // source. It did, and it always will, but on the panel's own fetch-failure
    // button rather than on any row: the per-row control is an icon whose
    // accessible name is "Try <project> again" and which carries no visible
    // label at all. The guard was reading the right file and the wrong control.
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    // Resolved from the package root, the way the other source rules in this
    // package do it. `import.meta.url` points into the transformed module under
    // jsdom, not at the file on disk.
    const panelSource = readFileSync(
      resolve(process.cwd(), "src/components/job-status-panel.tsx"),
      "utf8",
    );
    // A positive control on the read itself: a path that resolved to something
    // unexpected would make the assertions below fail for the wrong reason.
    expect(panelSource).toContain("JobStatusPanel");
    expect(panelSource).toContain("{job.error ??");
    expect(panelSource).toContain("Upload the walkthrough again to try.");
  });

  it("names no row when the row is not there to name", async () => {
    // A failed row past the ageing window, or one the PM already dismissed,
    // still produces this replay. Pointing at Uploads then sends them to look
    // at blank space, which is the defect this card exists to remove.
    const panel = await replayAnswering("failed");
    expect(panel).toHaveTextContent(/earlier attempt failed/i);
    expect(panel).toHaveTextContent(/no report was made/i);
    expect(panel).not.toHaveTextContent(/uploads below/i);
    expect(panel).not.toHaveTextContent(/building/i);
  });

  it("falls back to the pre-fence wording when the API sends no duplicate field", async () => {
    // The API and the static site are separate services, so rolling back only
    // the API leaves this bundle talking to an image that has no fence and
    // answers the old body. The uploader CASTS its JSON rather than parsing it,
    // so nothing else would notice.
    //
    // An absent field must land on the cautious side: describe it as an
    // ordinary upload rather than claim "already received, no second report"
    // about a server that cannot make that promise. That is what falsy does
    // here, and this test is what makes it a guarantee instead of a
    // coincidence of `undefined` being falsy.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, { job_id: 91, status: "queued" });

    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();
    expect(screen.queryByTestId("upload-duplicate")).toBeNull();
  });

  it("still says a FRESH upload is building, which is the control", async () => {
    // Without this the three assertions above are satisfied by a screen that
    // says "already received" to everyone, including the PM whose walkthrough
    // really was just queued.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(202, { job_id: 91, status: "queued", duplicate: false });

    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /the report is building/i,
    );
    expect(screen.queryByTestId("upload-duplicate")).toBeNull();
  });
});

describe("when the key is already filed against another jobsite", () => {
  it("names that jobsite and does not offer to send the video again", async () => {
    // A 409 rendered as an ordinary refusal offers Try Again, which re-sends
    // the whole body to earn the same 409: a loop at full transfer cost with no
    // exit rendered on the screen.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const req = await firstRequest(xhr);
    req.uploadComplete();
    req.respond(409, {
      error:
        "This walkthrough was already sent to Baytown Shell. To send it to a different jobsite, remove the video and choose it again.",
    });

    const panel = await screen.findByTestId("upload-failure");
    expect(panel).toHaveTextContent(/Baytown Shell/);
    expect(
      screen.queryByRole("button", { name: /try again|send it again/i }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: /choose video again/i }),
    ).toBeTruthy();
  });
});
