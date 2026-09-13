import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import {
  renderSignedIn,
  stubFetch,
  stubXhr,
  jsonResponse,
  TEST_USER,
  type FetchStub,
} from "@/test/utils";
import { beginUpload, settleUpload } from "@/lib/upload-activity";
import type { ReportJob } from "@workspace/api-client-react";

/**
 * What the dashboard says to a project manager who left mid-upload and came
 * back.
 *
 * The upload itself survives the navigation, which is measured elsewhere. What
 * used to happen on the way back is the subject here: a fresh `Home` mounts
 * with a fresh hook whose state is idle, so the screen painted an empty
 * dropzone whether the walkthrough was still going out or had failed ten
 * minutes ago. An empty dropzone reads as "it cancelled", and the reasonable
 * next move is to send the whole video again.
 */

/**
 * What `GET /api/jobs/<id>` answers, or null for a 404.
 *
 * Routed BEFORE the catch-all below on purpose: `/api/jobs/9` would otherwise
 * fall through to the empty array, the probe would read a status off a list,
 * and every assertion about a settled report would pass whatever the screen
 * does.
 */
let jobDetail: ReportJob | null = null;
/** What `GET /api/jobs` lists. Succeeded jobs are never in it, by design. */
let jobsList: ReportJob[] = [];

const job = (
  id: number,
  status: ReportJob["status"],
  needsNewRecording = false,
): ReportJob => ({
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
});

function stubAll(listGate?: Promise<void>): FetchStub {
  return stubFetch((url) => {
    const byId = /^\/api\/jobs\/(\d+)/.exec(url);
    if (byId) {
      // ANSWERS FOR THAT ID ONLY. A stub answering every id with the same
      // fixture would hand the configured status to a screen probing the wrong
      // job, and every assertion below would pass on it.
      if (!jobDetail || jobDetail.id !== Number(byId[1]))
        return new Response(null, { status: 404 });
      return jsonResponse(jobDetail);
    }
    if (url.startsWith("/api/jobs"))
      return listGate
        ? listGate.then(() => jsonResponse(jobsList))
        : jsonResponse(jobsList);
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: TEST_USER });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({ owners: [], has_unowned: false });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
    return jsonResponse([]);
  });
}

const record = (over: Record<string, unknown> = {}) => ({
  uploadId: 1,
  ownerId: TEST_USER.id,
  fileName: "walkthrough.mp4",
  projectLabel: "Perry's - Cypress Wood",
  startedAt: 1000,
  ...over,
});

/** The one control the dashboard offers for a new walkthrough. */
const generateButton = () =>
  screen.getByRole("button", { name: /generate report|uploading|finishing/i });

/**
 * Wait for something only a signed-in render paints before asserting an
 * ABSENCE.
 *
 * The auth answer arrives asynchronously even with the cache seeded, and an
 * absence assertion resolves at t=0. Without an anchor, "no returning statement
 * is shown" passes on the very first frame, before the component could have
 * shown one, and would keep passing with the whole feature deleted.
 */
/** Attach a video and pick the jobsite, without pressing Generate. */
async function pickVideoAndProject(
  user: ReturnType<typeof userEvent.setup>,
  filename = "next.mp4",
) {
  const input = document.querySelector('input[type="file"]');
  if (!input) throw new Error("no file input rendered");
  await user.upload(
    input as HTMLInputElement,
    new File([new Uint8Array(64)], filename, { type: "video/mp4" }),
  );
  await screen.findByText(filename);
  const picker = document.querySelector("#project-picker");
  if (!picker) throw new Error("no project picker rendered");
  await user.click(picker);
  await user.click(
    await screen.findByRole("option", { name: /Cypress Wood/i }),
  );
}

beforeEach(() => {
  jobDetail = null;
  jobsList = [];
});

async function signedInAnchor() {
  await screen.findByRole("button", { name: /choose or drag a video here/i });
}

describe("coming back while a walkthrough is still uploading", () => {
  it("says so, rather than painting an empty dropzone", async () => {
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    renderSignedIn(<Home />);

    expect(
      await screen.findByTestId("detached-upload-in-flight"),
    ).toHaveTextContent(/still uploading/i);
  });

  it("refuses to start a second walkthrough while that one is on the wire", async () => {
    // Without this the PM re-picks the video and puts a second 300MB body on a
    // jobsite uplink beside the first. The held key fences a duplicate REPORT;
    // it does not fence a duplicate TRANSFER, and two concurrent bodies halve
    // the throughput of an upload they have already waited on.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    renderSignedIn(<Home />);

    await screen.findByTestId("detached-upload-in-flight");
    expect(generateButton()).toHaveAttribute("aria-disabled", "true");
    expect(
      await screen.findByText(/a walkthrough is still uploading\. wait/i),
    ).toBeTruthy();
  });

  it("says nothing when nothing is uploading, which is the control", async () => {
    stubAll();
    stubXhr();
    renderSignedIn(<Home />);
    await signedInAnchor();

    expect(screen.queryByTestId("detached-upload-in-flight")).toBeNull();
    expect(generateButton()).toHaveAttribute("aria-disabled", "true");
    // Blocked for the ORDINARY reason, not the upload one. Asserting only that
    // the button is disabled would pass either way.
    expect(screen.getByText(/add a video to continue/i)).toBeTruthy();
  });

  it("says a walkthrough is uploading, for a record that is not theirs", async () => {
    // A shared jobsite phone: the record belongs to whoever was signed in
    // before, and the transfer is genuinely still going out of this tab.
    // Saying nothing would leave the person holding the phone looking at an
    // idle screen with a blocked Generate, and closing the tab would lose four
    // minutes of somebody's work. They get the fact and the block.
    //
    // NOT THAT THE FILE NAME IS WITHHELD, which nothing on this mount could
    // show: no video was picked here, so the dropzone has nothing to paint
    // either way. That half is asserted in `home-upload-handover.test.tsx`,
    // where the previous person's video really is still attached.
    stubAll();
    stubXhr();
    act(() => beginUpload(record({ ownerId: TEST_USER.id + 1 })));
    renderSignedIn(<Home />);
    await signedInAnchor();

    expect(screen.getByTestId("detached-upload-in-flight")).toBeTruthy();
    expect(generateButton()).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByText(/a walkthrough is still uploading\. wait/i),
    ).toBeTruthy();
  });
});

describe("coming back after a walkthrough settled while away", () => {
  it("says a failure did not finish, and how to send it again", async () => {
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    expect(panel).toHaveTextContent(/did not finish/i);
    expect(panel).toHaveTextContent(/choose the video again/i);
  });

  it("offers no control that needs the video the remount lost", async () => {
    // The live failure panel's Try Again and Choose Video Again both read the
    // `File` in component state, which a remount cleared. Reusing that panel
    // here ships a button that does nothing when pressed, which this screen has
    // already shipped twice.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    expect(panel.querySelector("button")).toBeNull();
    expect(screen.queryByTestId("upload-failure")).toBeNull();
  });

  it("moves focus to the statement, which is what actually announces it", async () => {
    // A `role="status"` that is already populated when it mounts is announced
    // inconsistently, and `error-panel.tsx` records iOS VoiceOver as the case
    // that misses it silently. iOS Safari is most of this fleet and this
    // statement is shown exactly once, so the region alone is not enough.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    const heading = panel.querySelector("p");
    await waitFor(() => expect(document.activeElement).toBe(heading));
    // Programmatic destination only, never a stop in the tab order.
    expect(heading).toHaveAttribute("tabindex", "-1");
  });

  it("NEVER tells a PM a fully sent walkthrough was not sent", async () => {
    // The body reached the server and only the answer was lost, so a report may
    // already exist. "Your walkthrough was not sent, choose the video again" is
    // the sentence that puts a second 300MB body on the wire and a second
    // report in front of the general contractor, which is the exact outcome the
    // idempotency key exists to prevent.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    expect(panel).not.toHaveTextContent(/was not sent/i);
    expect(panel).toHaveTextContent(/did not hear back/i);
    expect(panel).toHaveTextContent(/check uploads below before sending/i);
  });

  it("keeps the resend warning after a receipt-unknown, past picking a video", async () => {
    // The statement is one-shot and clears when the PM moves on. The DOUBT is
    // not: a report may exist on the server for the rest of the session. Before
    // this, "upload, walk away, answer lost, come back, re-pick" reached a
    // one-tap Generate with nothing on screen, while the same failure without
    // walking away made the PM clear an explicit block first. The held key only
    // fences an identical resend, so a different jobsite queues a second report
    // at the general contractor.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");

    await pickVideoAndProject(user);

    // The statement goes; the warning above Generate stays.
    await waitFor(() =>
      expect(screen.queryByTestId("detached-upload-outcome")).toBeNull(),
    );
    await waitFor(() =>
      expect(
        document.querySelector("#generate-blocked-reason")?.textContent ?? "",
      ).toMatch(/check uploads below first/i),
    );
  });

  it("offers exactly one resend control, never the panel's and this one together", async () => {
    // The doubt lives in the store now, so it is set while the failure panel
    // that produced it is still on screen, and that panel already carries the
    // same two taps. Two controls for one decision is the state a PM reads as
    // "these must do different things". The suite catches this today only
    // because the duplicate makes other queries ambiguous, which is an accident
    // of those tests rather than a rule anyone stated.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await signedInAnchor();
    await pickVideoAndProject(user, "walkthrough.mp4");

    await user.click(generateButton());
    await waitFor(() => expect(xhr.instances.length).toBe(1));
    const req = xhr.instances[0];
    if (!req) throw new Error("no request");
    // The whole body went and then the link died: receipt-unknown, with the
    // failure panel mounted to say so.
    act(() => req.uploadComplete());
    act(() => req.failTransport());

    await screen.findByTestId("upload-failure");
    expect(
      screen.getAllByRole("button", { name: /send it again/i }),
    ).toHaveLength(1);
    expect(screen.queryByTestId("detached-resend")).toBeNull();
  });

  it("keeps the resend warning across the navigation the upload survives", async () => {
    // THE GAP THE TESTS BESIDE THIS ONE LEAVE OPEN. They clear the statement by
    // picking a video, which keeps `Home` mounted the whole time. The gesture
    // this card exists to permit is the other one: leave the dashboard, come
    // back. That unmounts `Home`, and a doubt held in component state cannot
    // survive it, so the PM lands on a one-tap Generate with nothing on screen
    // and a report that may already be building. The held key only fences an
    // IDENTICAL resend, so a different jobsite or a re-encoded file queues a
    // second report at the general contractor.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    const user = userEvent.setup();

    const first = renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");

    // Leave the dashboard and come back, which is the whole point of the card.
    first.unmount();
    renderSignedIn(<Home />);
    await signedInAnchor();
    await pickVideoAndProject(user);

    await waitFor(() =>
      expect(
        document.querySelector("#generate-blocked-reason")?.textContent ?? "",
      ).toMatch(/check uploads below first/i),
    );
    expect(await screen.findByTestId("detached-resend")).toBeTruthy();
  });

  it("re-arms the resend confirm once that resend has been dispatched", async () => {
    // The live panel does not have this hole for a structural reason: it
    // unmounts the moment a retry starts, so its confirm re-arms from scratch.
    // This control is inline in the page, so the armed state outlived the
    // dispatch. Stopping is the way back to it that leaves the doubt standing:
    // `stopped` is not `failed`, so no panel takes over, the control returns,
    // and it used to return already reading "Yes, Send It Again". One tap then
    // puts a whole second body on the wire under a key the server has never
    // seen, which is the second report this control exists to prevent.
    stubAll();
    const xhr = stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");
    await pickVideoAndProject(user);

    const resend = await screen.findByTestId("detached-resend");
    await user.click(resend);
    await user.click(resend);
    await waitFor(() => expect(xhr.instances.length).toBe(1));

    await user.click(
      await screen.findByRole("button", { name: /stop upload/i }),
    );

    // Back to one tap that only arms. The assertion is on the ARMED WORDS
    // rather than on a request count, because a count of one is also what a
    // button that silently did nothing would produce.
    await waitFor(() =>
      expect(screen.getByTestId("detached-resend")).toHaveTextContent(
        /^send it again$/i,
      ),
    );
  });

  it("disarms the resend confirm when the jobsite changes underneath it", async () => {
    // The same rule the failure panel already carries, and the same reason: the
    // picker stays live while this is armed, and the armed note names the
    // jobsite, which is what sends the PM's eye to the picker. Arming for A and
    // correcting to B spends A's confirmation on B, and the signature change
    // mints a fresh key, so that tap really does queue a second report.
    stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: TEST_USER });
      if (url.startsWith("/api/projects"))
        return jsonResponse([
          { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
          {
            id: 5,
            name: "Hudson House - River Oaks",
            created_at: "2026-07-02",
          },
        ]);
      if (url.startsWith("/api/reports/owners"))
        return jsonResponse({ owners: [], has_unowned: false });
      if (url.startsWith("/api/reports/stats"))
        return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
      return jsonResponse([]);
    });
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");
    await pickVideoAndProject(user);

    const resend = await screen.findByTestId("detached-resend");
    await user.click(resend);
    expect(resend).toHaveTextContent(/yes, send it again/i);

    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(
      await screen.findByRole("option", { name: /River Oaks/i }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("detached-resend")).toHaveTextContent(
        /^send it again$/i,
      ),
    );
  });

  it("keeps the duplicate warning on the failure panel after a refusal", async () => {
    // The panel decides "uncertain" from the CURRENT attempt, which cannot see
    // that an earlier one may already have been received. A refusal arriving
    // after a receipt-unknown downgraded it to a one-tap "Try Again" with no
    // duplicate warning at all, and that same refusal had just spent the key
    // fencing the earlier attempt. The page holds the only value that spans
    // attempts, so it has to hand it over.
    stubAll();
    const xhr = stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");
    await pickVideoAndProject(user);

    const resend = await screen.findByTestId("detached-resend");
    await user.click(resend);
    await user.click(resend);
    await waitFor(() => expect(xhr.instances.length).toBe(1));

    await act(async () => {
      xhr.last().respond(400, { error: "that jobsite is closed" });
    });

    const panel = await screen.findByTestId("upload-failure");
    // The substance is the number of taps, not the wording: a refusal alone
    // renders a one-tap "Try Again", and one tap is all it takes to queue the
    // duplicate once the key is spent.
    const button = within(panel).getByRole("button", {
      name: /again/i,
    });
    expect(button).toHaveTextContent(/send it again/i);

    await user.click(button);
    // Still one request: that tap armed, it did not send.
    expect(xhr.instances.length).toBe(1);
    expect(button).toHaveTextContent(/yes, send it again/i);
  });

  it("still lets the PM send, behind two taps, rather than stranding them", async () => {
    // THE DEAD END THIS REPLACED. The warning blocks Generate, which is right,
    // but after a navigation there is no failure panel to carry the live path's
    // two-tap confirm, so there was no way through at all: not for that
    // walkthrough and not for any other, for the life of the mount. The only
    // escape a PM would find is navigating away, which drops the warning and
    // hands them a ONE-tap Generate, so the dead end and the duplicate-report
    // hole were the same bug.
    stubAll();
    const xhr = stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "receipt-unknown" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");
    await pickVideoAndProject(user);

    const resend = await screen.findByTestId("detached-resend");
    // One tap arms, and sends nothing.
    await user.click(resend);
    expect(xhr.instances.length).toBe(0);
    expect(resend).toHaveTextContent(/yes, send it again/i);
    // The second tap is where the PM commits, and it is told what it costs.
    expect(screen.getByText(/makes a second report/i)).toBeTruthy();

    await user.click(resend);
    await waitFor(() => expect(xhr.instances.length).toBe(1));
  });

  it("offers no way through when nothing is uncertain, which is the control", async () => {
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");
    await pickVideoAndProject(user);

    expect(screen.queryByTestId("detached-resend")).toBeNull();
  });

  it("does not invite a resend of a walkthrough the server refused", async () => {
    // The 409 is separated in `classify` because repeating it earns the same
    // answer after another full transfer, and the key is already spent so a
    // resend mints a fresh one and can queue a real duplicate. "Was not sent"
    // is also simply false: the server received the body and declined it.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "refused" }));
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    expect(panel).toHaveTextContent(/was not accepted/i);
    expect(panel).not.toHaveTextContent(/was not sent/i);
    expect(panel).not.toHaveTextContent(/choose the video again to send it/i);
  });

  it("does NOT warn after an ordinary failure, which is the control", async () => {
    // Only a fully sent body earns the warning. Latching it on every failure
    // would put a permanent block in front of a PM whose upload provably never
    // reached the server.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");

    await pickVideoAndProject(user);

    await waitFor(() =>
      expect(screen.queryByTestId("detached-upload-outcome")).toBeNull(),
    );
    expect(screen.queryByText(/check uploads below first/i)).toBeNull();
  });

  it("clears the statement once a new video is picked", async () => {
    // Otherwise "that upload did not finish" sits above the new upload and
    // survives its success, and the screen carries two contradictory verdicts.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");

    const input = document.querySelector('input[type="file"]');
    if (!input) throw new Error("no file input rendered");
    await user.upload(
      input as HTMLInputElement,
      new File([new Uint8Array(64)], "next.mp4", { type: "video/mp4" }),
    );

    await waitFor(() =>
      expect(screen.queryByTestId("detached-upload-outcome")).toBeNull(),
    );
  });

  it("says a success was received, and points at Uploads", async () => {
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: false,
        jobId: 9,
        status: "queued",
      }),
    );
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    expect(panel).toHaveTextContent(/received while you were away/i);
    expect(panel).toHaveTextContent(/uploads below/i);
  });

  it("distinguishes a resend the server recognised", async () => {
    // The duplicate wording is the whole point of the resend fence: telling a
    // PM "the report is building" about a walkthrough the server already had
    // sends them hunting in Uploads, or ringing the general contractor.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: true,
        jobId: 9,
        status: "queued",
      }),
    );
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    expect(panel).toHaveTextContent(/already received/i);
    expect(panel).toHaveTextContent(/no second report/i);
  });

  it("shows nothing when no upload settled, which is the control", async () => {
    stubAll();
    stubXhr();
    renderSignedIn(<Home />);
    await signedInAnchor();

    expect(screen.queryByTestId("detached-upload-outcome")).toBeNull();
  });

  it("shows the outcome once, then not again on the next visit", async () => {
    // Consumed by a committed effect. A record that survived being read would
    // repaint on every navigation back to the dashboard for the rest of the
    // session.
    stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(() => settleUpload(1, { kind: "failed" }));
    const { unmount } = renderSignedIn(<Home />);
    await screen.findByTestId("detached-upload-outcome");

    unmount();
    renderSignedIn(<Home />);
    await signedInAnchor();
    await waitFor(() =>
      expect(screen.queryByTestId("detached-upload-outcome")).toBeNull(),
    );
  });

  it("ignores an outcome belonging to somebody else", async () => {
    stubAll();
    stubXhr();
    act(() => beginUpload(record({ ownerId: TEST_USER.id + 1 })));
    act(() => settleUpload(1, { kind: "failed" }));
    renderSignedIn(<Home />);
    await signedInAnchor();

    expect(screen.queryByTestId("detached-upload-outcome")).toBeNull();
  });
});

/**
 * What the returning statement says about a walkthrough whose REPORT has since
 * finished or failed.
 *
 * The statement is one-shot and it is the first thing read on a phone, so a
 * sentence that was true when the 202 landed and false by the time the PM came
 * back is the whole defect: "the report is building, see Uploads below" points
 * at a panel that renders nothing at all once the job succeeded, because
 * `listReportJobs` drops succeeded jobs.
 */
describe("coming back to a report that has already settled", () => {
  const acceptedQueued = () =>
    settleUpload(1, {
      kind: "accepted",
      duplicate: false,
      jobId: 9,
      status: "queued",
    });

  it("says the report is done, and names where it is", async () => {
    stubAll();
    stubXhr();
    jobDetail = job(9, "queued");
    act(() => beginUpload(record()));
    act(acceptedQueued);
    const { queryClient } = renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    // BUILDING FIRST, so the assertion below means the sentence was revised
    // rather than never written.
    await waitFor(() => expect(panel).toHaveTextContent(/report is building/i));

    jobDetail = job(9, "succeeded");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report is done. It is in Recent Inspections below.",
      ),
    );
    expect(panel).not.toHaveTextContent(/building/i);
    // The headline does not flicker: focus moves to it on mount, and the
    // upload WAS received whatever the report did afterwards.
    expect(panel).toHaveTextContent(/upload received while you were away/i);
  });

  it("says the report failed, and points at the row that knows why", async () => {
    stubAll();
    stubXhr();
    jobDetail = job(9, "queued");
    act(() => beginUpload(record()));
    act(acceptedQueued);
    const { queryClient } = renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() => expect(panel).toHaveTextContent(/report is building/i));

    jobDetail = job(9, "failed");
    jobsList = [job(9, "failed")];
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report failed. The row under Uploads below says what happened and what to do next.",
      ),
    );
    expect(panel).not.toHaveTextContent(/building/i);
  });

  it("names no row when the row is not there", async () => {
    // A failure the PM already dismissed, or one old enough to have aged out
    // of the list, still answers by id. Pointing at Uploads then sends them to
    // look at blank space, which is the same lie one step over.
    stubAll();
    stubXhr();
    jobDetail = job(9, "queued");
    act(() => beginUpload(record()));
    act(acceptedQueued);
    const { queryClient } = renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() => expect(panel).toHaveTextContent(/report is building/i));

    jobDetail = job(9, "failed");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report failed, so nothing was made.",
      ),
    );
    expect(panel).not.toHaveTextContent(/uploads below/i);
  });

  it("asks for a new recording when the provider refused it and no row is there", async () => {
    stubAll();
    stubXhr();
    jobDetail = job(9, "queued");
    act(() => beginUpload(record()));
    act(acceptedQueued);
    const { queryClient } = renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() => expect(panel).toHaveTextContent(/report is building/i));

    jobDetail = job(9, "failed", true);
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report failed, so nothing was made. Film the walkthrough again and upload the new recording.",
      ),
    );
    expect(panel).not.toHaveTextContent(/upload the walkthrough again/i);
  });

  it("asks the server about a failure the 202 itself reported", async () => {
    // A resend of a walkthrough whose earlier run failed is answered `failed`
    // in the 202. That answer carries no reason, so the one thing left to
    // learn is whether the recovery is a new recording.
    stubAll();
    stubXhr();
    jobDetail = job(9, "failed", true);
    act(() => beginUpload(record()));
    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: true,
        jobId: 9,
        status: "failed",
      }),
    );
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report failed, so nothing was made. Film the walkthrough again and upload the new recording.",
      ),
    );
  });

  it("names the gap and a safe next step when no source says what the recovery is", async () => {
    // The row was dismissed from another tab: the list is empty and the probe
    // answers 404. "Upload the walkthrough again" would be a guess, and for a
    // refusal the wrong one.
    stubAll();
    stubXhr();
    jobDetail = null;
    act(() => beginUpload(record()));
    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: true,
        jobId: 9,
        status: "failed",
      }),
    );
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report failed, so nothing was made.",
      ),
    );
    expect(panel).toHaveTextContent(/row under uploads is gone/i);
    expect(panel).toHaveTextContent(/if the same failure comes back/i);
    expect(panel).not.toHaveTextContent(/upload the new recording/i);
  });

  it("does not call the row gone before the list has answered", async () => {
    // The 202 said failed, so the failure is known on the first paint, but
    // whether a row is there is not: the list has not been read yet.
    let releaseList: () => void = () => {};
    stubAll(
      new Promise<void>((resolve) => {
        releaseList = resolve;
      }),
    );
    stubXhr();
    jobDetail = null;
    act(() => beginUpload(record()));
    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: true,
        jobId: 9,
        status: "failed",
      }),
    );
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report failed, so nothing was made.",
      ),
    );
    expect(panel).not.toHaveTextContent(/gone|again/i);

    act(() => releaseList());
    await waitFor(() =>
      expect(panel).toHaveTextContent(/row under uploads is gone/i),
    );
  });

  it("keeps the server's own word when the probe cannot answer", async () => {
    // A 404 is deliberately indistinguishable from a job belonging to somebody
    // else, so it proves nothing, and the 202's own status is the last thing
    // the server actually said.
    //
    // Waits for the probe to have ASKED and been refused. The signed-in anchor
    // is already satisfied when this panel mounts, so asserting against it
    // reads the sentence before the 404 has landed and would pass against a
    // rule that turned an unanswered probe into a failure.
    const fetchStub = stubAll();
    stubXhr();
    act(() => beginUpload(record()));
    act(acceptedQueued);
    renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    await waitFor(() =>
      expect(
        fetchStub.calls.filter((call) => /^\/api\/jobs\/\d+/.test(call.url))
          .length,
      ).toBeGreaterThan(0),
    );
    await waitFor(() =>
      expect(panel).toHaveTextContent(
        /the report is building\. see uploads below\./i,
      ),
    );
  });

  it("leaves the sentence to the panel, rather than saying it twice", async () => {
    // THE PANEL IS ITSELF A LIVE REGION on this path: role="status", already
    // mounted, so revising its second line is announced. The screen's sr-only
    // region announcing the same settle at the same moment reads the outcome
    // to a VoiceOver user twice, which is the thing this page's own rule about
    // one voice per surface exists to prevent.
    stubAll();
    stubXhr();
    jobDetail = job(9, "queued");
    act(() => beginUpload(record()));
    act(acceptedQueued);
    const { queryClient } = renderSignedIn(<Home />);

    const panel = await screen.findByTestId("detached-upload-outcome");
    // The premise of this test, pinned: with the role gone, the settle below is
    // announced by nothing and every assertion here still passes.
    expect(panel).toHaveAttribute("role", "status");
    await waitFor(() => expect(panel).toHaveTextContent(/report is building/i));

    jobDetail = job(9, "succeeded");
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(panel).toHaveTextContent(
        "The report is done. It is in Recent Inspections below.",
      ),
    );
    expect(liveRegion()).not.toHaveTextContent(/recent inspections/i);
  });
});

/** The screen's single sr-only live region, the one the hook narrates into. */
function liveRegion(): Element {
  const el = document.querySelector('[aria-live="polite"].sr-only');
  if (!el) throw new Error("no live region rendered");
  return el;
}
