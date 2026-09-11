import { describe, it, expect, beforeEach } from "vitest";
import { screen, waitFor, act, renderHook } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import { getGetCurrentUserQueryKey } from "@workspace/api-client-react";
import { Home } from "./home";
import { Toaster } from "@/components/ui/toaster";
import {
  renderSignedIn,
  stubFetch,
  stubXhr,
  jsonResponse,
  TEST_USER,
  type FetchStub,
  type XhrStub,
} from "@/test/utils";
import {
  noteProbeAnswer,
  noteSessionConfirmed,
  resetSessionSignals,
} from "@/lib/auth";
import {
  beginUpload,
  getReceiptDoubtOwners,
  getUploadActivity,
  settleUpload,
} from "@/lib/upload-activity";
import { useToast } from "@/hooks/use-toast";
import { MAX_WALKTHROUGH_BYTES } from "@workspace/video-upload";

/**
 * What one project manager's upload is allowed to say to the next one holding
 * the phone.
 *
 * ONE PATH REACHES THIS, and naming it is what keeps the tests honest. A
 * settled 4xx and a login that timed out both unmount this screen, so their
 * component state dies on its own. What survives is the cross-tab case: the
 * session cookie is shared between tabs and session storage is not, so a tab
 * sitting on the dashboard has its background probe answer 200 as somebody
 * else, and React re-renders the SAME mounted tree under a new person.
 */

const OTHER_USER = {
  id: TEST_USER.id + 1,
  email: "second@x.example",
  name: "Second PM",
};

/**
 * Who the SERVER would say this tab belongs to.
 *
 * A constant here would contradict the handover: the probe refetches on window
 * focus and on reconnect, and an answer of `TEST_USER` arriving after
 * `noteSessionConfirmed(OTHER_USER.id)` leaves the cache and the tab's own
 * signal disagreeing, which is the state `handOverTo` exists to rule out. Every
 * assertion about the newcomer below is an absence, so that contradiction would
 * go green rather than red. Found by review.
 */
let currentPerson: { id: number; email: string; name: string } = TEST_USER;

/**
 * What `/api/jobs` answers, per person, because the route is caller scoped.
 *
 * A constant would make the Uploads assertions below vacuous: the leak they
 * are about is one person's rows being painted for the next, and a stub that
 * answers the same rows to everybody paints them for the right reason.
 */
let jobsByPerson: Record<number, unknown[]> = {};

function stubAll(): FetchStub {
  return stubFetch((url) => {
    if (url.startsWith("/api/jobs"))
      return jsonResponse(jobsByPerson[currentPerson.id] ?? []);
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: currentPerson });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
        { id: 5, name: "Hillside Steel", created_at: "2026-07-02" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({ owners: [], has_unowned: false });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
    return jsonResponse([]);
  });
}

const generateButton = () =>
  screen.getByRole("button", { name: /generate report|uploading|finishing/i });

const fileInput = () => {
  const input = document.querySelector('input[type="file"]');
  if (!input) throw new Error("no file input rendered");
  return input as HTMLInputElement;
};

const videoFile = (name: string) =>
  new File([new Uint8Array(64)], name, { type: "video/mp4" });

async function signedInAnchor() {
  await screen.findByRole("button", { name: /choose or drag a video here/i });
}

/** Attach a video and pick a jobsite, without pressing Generate. */
async function pick(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  project: RegExp,
) {
  await signedInAnchor();
  await user.upload(fileInput(), videoFile(name));
  await screen.findByText(name);
  const picker = document.querySelector("#project-picker");
  if (!picker) throw new Error("no project picker rendered");
  await user.click(picker);
  await user.click(await screen.findByRole("option", { name: project }));
}

async function startUpload(
  user: ReturnType<typeof userEvent.setup>,
  name = "walkthrough.mp4",
  project = /Cypress Wood/i,
) {
  await pick(user, name, project);
  await user.click(generateButton());
}

async function firstRequest(xhr: XhrStub) {
  await waitFor(() => expect(xhr.instances.length).toBeGreaterThan(0));
  return xhr.last();
}

/**
 * The handover itself, and it needs BOTH halves inside one `act`.
 *
 * `setQueryData` is what `useCurrentUser` reads; `noteSessionConfirmed` is the
 * only place the tab records who it belongs to, and `auth.tsx` carries the same
 * pair for the same reason. Seeding one alone leaves the two disagreeing, which
 * is a state the product never reaches, so a test driven that way proves
 * nothing about the one it does.
 */
async function handOverTo(
  queryClient: QueryClient,
  person: { id: number; email: string; name: string },
) {
  // THE `setTimeout` IS THE WHOLE POINT OF THIS HELPER, and it was measured
  // rather than guessed. React Query schedules its observer notifications on a
  // macrotask, so `setQueryData` does not reach this screen inside a plain
  // `act`, nor inside an async one, which only drains microtasks. Awaiting a
  // macrotask here lands the re-render before the assertion, so every test
  // below asserts directly. `waitFor` was the other candidate and it hands the
  // same question to a one second poll that a loaded machine loses.
  await act(async () => {
    queryClient.setQueryData(getGetCurrentUserQueryKey(), { user: person });
    noteSessionConfirmed(person.id);
    currentPerson = person;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  currentPerson = TEST_USER;
  jobsByPerson = {};
  resetSessionSignals();
  // The toast store is MODULE state, so a toast raised by an earlier test in
  // this file is still queued when the next one mounts a Toaster. Without this
  // the absence assertion below reads somebody else's toast and fails, which is
  // the same shape of leak the tests are about, one layer up.
  const { result } = renderHook(() => useToast());
  act(() => result.current.dismiss());
});

describe("an accepted walkthrough this screen is still speaking about", () => {
  it("stops speaking to the next person, and speaks again to the one it belongs to", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 7, status: "queued" });
    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /report is building/i,
    );

    // ASSERTED DIRECTLY, not through `waitFor`. The handover is flushed by the
    // `act` inside `handOverTo`, so the statement is gone by the time that
    // returns; polling for it would only add a one second race that a loaded
    // machine loses.
    await handOverTo(queryClient, OTHER_USER);
    expect(screen.queryByTestId("upload-accepted")).toBeNull();

    // THE POSITIVE CONTROL, and it is not decoration here. Every assertion
    // above is an absence, and this screen renders without `RequireAuth`, so a
    // tree that simply stopped painting would satisfy all of them.
    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /report is building/i,
    );
  });
});

describe("an outcome copied out of the store on mount", () => {
  it("stops speaking to the next person, and speaks again to the one it belongs to", async () => {
    stubAll();
    stubXhr();
    act(() => {
      beginUpload({
        uploadId: 1,
        ownerId: TEST_USER.id,
        fileName: "walkthrough.mp4",
        projectLabel: "Perry's - Cypress Wood",
        startedAt: 1000,
      });
      settleUpload(1, { kind: "failed" });
    });
    const { queryClient } = renderSignedIn(<Home />);

    expect(
      await screen.findByTestId("detached-upload-outcome"),
    ).toHaveTextContent(/did not finish/i);

    await handOverTo(queryClient, OTHER_USER);
    expect(screen.queryByTestId("detached-upload-outcome")).toBeNull();

    await handOverTo(queryClient, TEST_USER);
    expect(
      await screen.findByTestId("detached-upload-outcome"),
    ).toHaveTextContent(/did not finish/i);
  });
});

describe("an answer that lands after the phone changed hands", () => {
  /**
   * The newcomer cannot attach a video of their own while this is on the wire:
   * Remove File is not rendered during an upload, so the dropzone stays
   * occupied until the answer lands. That bounds this case to what the ANSWER
   * paints.
   *
   * The anchor is the Generate button dropping "Uploading", which is true
   * whether the answer paints or is fenced. Anchoring on anything the FIX
   * produces would pass for the wrong reason, and an absence assertion with no
   * anchor at all resolves on the first frame and never goes red.
   */
  const settled = () =>
    waitFor(() =>
      expect(generateButton()).toHaveAccessibleName(/generate report/i),
    );

  it("raises no toast and no banner for a walkthrough the newcomer never sent", async () => {
    const fetchStub = stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    // The Toaster is mounted because `App.tsx` mounts it OUTSIDE the router, so
    // it survives everything a handover unmounts. Without it here the toast
    // assertion below is vacuous.
    const { queryClient } = renderSignedIn(
      <>
        <Home />
        <Toaster />
      </>,
    );

    await startUpload(user);
    const request = await firstRequest(xhr);

    await handOverTo(queryClient, OTHER_USER);
    request.respond(202, { job_id: 7, status: "queued" });

    await settled();
    expect(screen.queryByText(/building the report now/i)).toBeNull();
    expect(screen.queryByTestId("upload-accepted")).toBeNull();
    // Nothing was asked about a job the newcomer cannot see. The probe rides
    // `customFetch`, never the upload transport, so `xhr.instances` is the wrong
    // recorder here: it can only ever hold the upload and the assertion would be
    // vacuous. Found by review.
    expect(
      fetchStub.calls.filter((call) => call.url.includes("/api/jobs/")).length,
    ).toBe(0);
    // AND THE GENERATE IT LEAVES BEHIND IS NOT LOADED. Acceptance is what
    // empties the dropzone, and the server has now accepted: the walkthrough is
    // finished business for everybody. Left attached, with the key already
    // spent by the hook, one tap files the same walkthrough a second time under
    // a fresh key, from this screen or from the original person's when they
    // come back to it.
    expect(screen.queryByText("walkthrough.mp4")).toBeNull();
    expect(screen.getByText(/add a video to continue/i)).toBeTruthy();

    // The statement itself is only postponed. It belongs to the person who sent
    // it, so it is waiting on the screen they left, which is the whole
    // difference between fencing what is SAID and dropping what happened.
    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /report is building/i,
    );
    expect(screen.queryByText("walkthrough.mp4")).toBeNull();
  });

  it("paints no failure panel, and speaks none of it, to the newcomer", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);

    await handOverTo(queryClient, OTHER_USER);
    // The whole body went first, which is what makes the outcome worth keeping
    // for the person who sent it rather than dropping on the floor.
    request.uploadComplete();
    request.failTransport();

    await settled();
    expect(screen.queryByTestId("upload-failure")).toBeNull();
    // The page's one live region, which the failure path writes into. A panel
    // suppressed while the sentence still speaks is the same leak, read aloud.
    expect(screen.queryByText(/the upload did not finish/i)).toBeNull();
    // Generate stays blocked for the newcomer's OWN reason, never over a
    // receipt only the previous person has any doubt about.
    expect(
      screen.queryByText(/that walkthrough may already be building/i),
    ).toBeNull();

    // AND IT IS WITHHELD, NOT DISCARDED. This failure sent the whole body, so a
    // report may exist: it is the one outcome whose warning and two-tap resend
    // are the only thing standing between the person who sent it and a second
    // report at the general contractor. Dropping it here would hand them back a
    // one-tap Generate over the same video with nothing said about it.
    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByTestId("upload-failure")).toBeTruthy();
    expect(
      screen.getByText(/that walkthrough may already be building/i),
    ).toBeTruthy();
  });
});

describe("a failure this screen was ALREADY showing when the phone changed hands", () => {
  /**
   * The other half of the same defect, and the half a fence at the callback
   * cannot reach. The hook's own state is not component state this page owns,
   * so a failure that painted while the previous person was still looking is
   * standing there when the tab changes hands, with `onRetry` wired to the
   * CURRENT person's Generate: one tap re-sends the previous person's
   * walkthrough under the newcomer, whose key slot is empty, so the server
   * sees a fresh key and files a second report with the general contractor.
   */
  it("stops speaking to the next person, and speaks again to the one it belongs to", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);
    // The whole body went and THEN the link died, which is the one failure
    // that leaves "did the server receive it" open. It is the case that arms
    // the resend and blocks Generate behind an acknowledgement, so it is the
    // one worth driving here.
    request.uploadComplete();
    request.failTransport();

    expect(await screen.findByTestId("upload-failure")).toBeTruthy();
    expect(
      screen.getByText(/that walkthrough may already be building/i),
    ).toBeTruthy();

    await handOverTo(queryClient, OTHER_USER);
    expect(screen.queryByTestId("upload-failure")).toBeNull();
    // The page's one live region. A panel taken down while the sentence still
    // stands is the same leak, read aloud.
    expect(screen.queryByText(/the upload did not finish/i)).toBeNull();
    // Generate is the newcomer's own again, never blocked over a receipt only
    // the previous person has any doubt about.
    expect(
      screen.queryByText(/that walkthrough may already be building/i),
    ).toBeNull();
    // IT IS STILL BLOCKED, for the newcomer's own reason. Taking the panel down
    // takes its two-tap resend down with it, and the video and the jobsite that
    // produced it are still attached, so an unqualified Generate here is a
    // one-tap second report of somebody else's walkthrough.
    expect(screen.getByText(/somebody else added this video/i)).toBeTruthy();

    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByTestId("upload-failure")).toBeTruthy();
    // Their own submission is untouched, which is what makes the panel's Retry
    // a control that can still work.
    expect(screen.queryByText(/somebody else added this video/i)).toBeNull();
    expect(screen.getByText("walkthrough.mp4")).toBeTruthy();
  });
});

describe("the block over somebody else's submission", () => {
  it("stands over a video the previous person only picked", async () => {
    stubAll();
    stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    // Nothing is ever sent here, so no upload owns anything: the dropzone is
    // the whole of it, and it survives a handover like every other piece of
    // this screen's state.
    await handOverTo(queryClient, OTHER_USER);
    await pick(user, "hillside.mp4", /Hillside Steel/i);

    await handOverTo(queryClient, TEST_USER);
    // Still attached, still not named. Hiding the name is what the block is
    // for; clearing the file would take the Remove File the block points at
    // down with it.
    expect(screen.getByTestId("foreign-video")).toBeTruthy();
    expect(screen.queryByText("hillside.mp4")).toBeNull();
    expect(screen.getByText(/somebody else added this video/i)).toBeTruthy();
  });

  it("refuses the send itself, not only the button", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);

    // Attached by the person who is signed in now.
    await pick(user, "walkthrough.mp4", /Cypress Wood/i);

    // THE WINDOW, and this is the ordering the button cannot cover. The probe
    // confirms somebody new synchronously and the re-render is a macrotask
    // away, so the block is still computed from the previous person and reads
    // as satisfied, while the request would go out on the newcomer's cookie.
    // Retry and the detached resend call the same handler without passing the
    // button at all, so the refusal has to live in the handler.
    act(() => {
      noteSessionConfirmed(OTHER_USER.id);
      currentPerson = OTHER_USER;
    });
    await user.click(generateButton());

    expect(xhr.instances.length).toBe(0);
  });

  it("stands even over a video picked while no session was confirmed", async () => {
    stubAll();
    stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    // A 401 clears the tab's own record of who it belongs to before anybody new
    // signs in, so a pick landing in that gap has nothing to read from the
    // module. Recording nothing there would disarm both ownership checks at
    // once, over a video that is about to be somebody else's problem.
    act(() => noteProbeAnswer(401));
    await pick(user, "walkthrough.mp4", /Cypress Wood/i);

    await handOverTo(queryClient, OTHER_USER);
    expect(screen.getByText(/somebody else added this video/i)).toBeTruthy();
  });

  it("is not disarmed by a video the app refuses", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    // The refusal this drives is a toast, so the Toaster has to be mounted or
    // the anchor below cannot resolve and the test would be waiting on nothing.
    const { queryClient } = renderSignedIn(
      <>
        <Home />
        <Toaster />
      </>,
    );

    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadComplete();
    request.failTransport();
    expect(await screen.findByTestId("upload-failure")).toBeTruthy();

    await handOverTo(queryClient, OTHER_USER);
    expect(screen.getByText(/somebody else added this video/i)).toBeTruthy();

    // A REFUSED CANDIDATE IS NOT A NEW SUBMISSION. The refusal leaves the
    // previous person's video attached on purpose, so anything that treats the
    // pick as a replacement hands the newcomer a live Generate over it.
    const huge = new File(["x"], "too-big.mp4", { type: "video/mp4" });
    Object.defineProperty(huge, "size", {
      value: MAX_WALKTHROUGH_BYTES + 1,
      configurable: true,
    });
    await user.upload(fileInput(), huge);
    expect(await screen.findByTestId("oversized-refusal")).toBeTruthy();
    // The video is still ATTACHED, which is what the block is about, and it is
    // still not named: the newcomer is told there is one and whose it is not.
    expect(screen.getByTestId("foreign-video")).toBeTruthy();
    expect(screen.queryByText("walkthrough.mp4")).toBeNull();
    expect(screen.getByText(/somebody else added this video/i)).toBeTruthy();
  });
});

describe("the newcomer's own walkthrough", () => {
  it("is still reported to them in full, which is the control for the fence", async () => {
    const fetchStub = stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(
      <>
        <Home />
        <Toaster />
      </>,
    );

    await signedInAnchor();
    await handOverTo(queryClient, OTHER_USER);
    await startUpload(user, "hillside.mp4", /Hillside Steel/i);
    (await firstRequest(xhr)).respond(202, { job_id: 9, status: "queued" });

    expect(await screen.findByTestId("upload-accepted")).toHaveTextContent(
      /report is building/i,
    );
    // The toast's own sentence, which the banner does not carry: matching on
    // "Upload received" alone finds both and proves neither.
    expect(await screen.findByText(/building the report now/i)).toBeTruthy();
    // AND THE PROBE FIRES HERE, which is what makes the matching absence
    // assertion above a measurement rather than a vacuous one.
    await waitFor(() =>
      expect(
        fetchStub.calls.filter((call) => call.url.includes("/api/jobs/"))
          .length,
      ).toBeGreaterThan(0),
    );
  });
});

describe("a Stop the newcomer presses themselves", () => {
  /**
   * The fence withholds an outcome from the person it is not about. A Stop
   * press is about whoever pressed it, and the transfer really does abort, so a
   * fence that blanks the answer leaves a control that acts and says nothing.
   * Raised by review, on this change's own diff.
   */
  const liveRegion = () => document.querySelector('[aria-live="polite"]');
  // The same anchor the other blocks use: the button dropping its in-flight
  // label, which is true whether the answer paints or is fenced out.
  const settledHere = () =>
    waitFor(() =>
      expect(generateButton()).toHaveAccessibleName(/generate report/i),
    );

  it("answers the press, and the owner still learns their upload stopped", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(3000, 10000);

    // The transfer is still in flight, so the control is still on screen for
    // whoever is holding the phone.
    await handOverTo(queryClient, OTHER_USER);
    await user.click(screen.getByRole("button", { name: /stop upload/i }));

    expect(request.aborted).toBe(true);
    expect(await screen.findByTestId("upload-stopped")).toBeTruthy();
    expect(liveRegion()).toHaveTextContent(/upload stopped/i);

    // AND NOTHING IS TAKEN FROM THE OWNER. The upload they started really did
    // stop, which is the one thing they need to find when they come back.
    await handOverTo(queryClient, TEST_USER);
    expect(screen.getByTestId("upload-stopped")).toBeTruthy();
  });

  it("does not unfence the answer that lands after a refused Stop", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(9000, 10000);

    await handOverTo(queryClient, OTHER_USER);

    // THE RACE the refusal exists for, and the reason the exemption has to be
    // narrow: refusing costs no abort and no token bump, so the attempt is
    // still running and its real answer is still the owner's. Both halves go in
    // one batch or the control has already unmounted.
    const stopButton = screen.getByRole("button", { name: /stop upload/i });
    act(() => {
      request.uploadComplete();
      stopButton.click();
    });
    expect(await screen.findAllByText(/too late to stop/i)).toBeTruthy();

    request.failTransport();

    await settledHere();
    expect(screen.queryByTestId("upload-failure")).toBeNull();
    expect(
      screen.queryByText(/that walkthrough may already be building/i),
    ).toBeNull();

    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByTestId("upload-failure")).toBeTruthy();
  });
});

/** The jobsite the picker is currently showing, or "". */
const pickerLabel = () =>
  document.querySelector("#project-picker")?.textContent ?? "";

const oversizedFile = (name: string) => {
  const huge = new File(["x"], name, { type: "video/mp4" });
  Object.defineProperty(huge, "size", {
    value: MAX_WALKTHROUGH_BYTES + 1,
    configurable: true,
  });
  return huge;
};

const queuedJob = (id: number, projectName: string) => ({
  id,
  status: "queued",
  stage: "analyzing",
  project_name: projectName,
  report_id: null,
  error: null,
  created_at: "2026-09-01T00:00:00",
  updated_at: "2026-09-01T00:00:00",
});

describe("a transfer still on the wire when the phone changes hands", () => {
  it("says a walkthrough is uploading and nothing about whose", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);
    act(() => request.uploadProgress(32, 64));
    expect(await screen.findByText(/uploading… 50%/i)).toBeTruthy();

    await handOverTo(queryClient, OTHER_USER);

    expect(screen.getByTestId("detached-upload-in-flight")).toBeTruthy();
    expect(screen.queryByText(/uploading… 50%/i)).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("walkthrough.mp4")).toBeNull();
    expect(pickerLabel()).not.toMatch(/Cypress Wood/i);
    // STOP IS STILL OFFERED, and it says nothing about whose walkthrough it
    // is. The tab is busy, this mount holds the controller, and the press
    // really does abort; the block above it is what a fence would leave
    // behind, a control that acts in silence.
    expect(screen.getByRole("button", { name: /stop upload/i })).toBeTruthy();
    expect(generateButton()).toHaveAttribute("aria-disabled", "true");

    // THE POSITIVE CONTROL. Every assertion above is an absence, and this
    // screen renders without `RequireAuth`, so a tree that simply stopped
    // painting would satisfy all of them.
    await handOverTo(queryClient, TEST_USER);
    expect(screen.getByText(/uploading… 50%/i)).toBeTruthy();
    expect(screen.getByText("walkthrough.mp4")).toBeTruthy();
    expect(pickerLabel()).toMatch(/Cypress Wood/i);
  });

  it("still says it after the newcomer leaves the page and comes back", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient, rerenderWithClient } = renderSignedIn(<Home />);

    await startUpload(user);
    await firstRequest(xhr);
    await handOverTo(queryClient, OTHER_USER);

    // How To and back, mid-transfer. The hook is fresh and idle on the second
    // mount while the body is still going out, so nothing the hook knows can
    // answer this: the record in the store is the only thing that can.
    rerenderWithClient(<div />);
    rerenderWithClient(<Home />);

    expect(await screen.findByTestId("detached-upload-in-flight")).toBeTruthy();
    expect(
      screen.getByText(/a walkthrough is still uploading. wait for it/i),
    ).toBeTruthy();
    expect(generateButton()).toHaveAttribute("aria-disabled", "true");
  });
});

describe("a size refusal raised by the previous person", () => {
  it("is not painted for the newcomer, and is there again for its owner", async () => {
    stubAll();
    stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await signedInAnchor();
    await user.upload(fileInput(), oversizedFile("four-minutes.mov"));
    expect(await screen.findByTestId("oversized-refusal")).toBeTruthy();

    await handOverTo(queryClient, OTHER_USER);
    expect(screen.queryByTestId("oversized-refusal")).toBeNull();
    expect(screen.queryByText("four-minutes.mov")).toBeNull();

    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByTestId("oversized-refusal")).toBeTruthy();
    expect(screen.getByText("four-minutes.mov")).toBeTruthy();
  });
});

describe("the Uploads list on a tab that changed hands", () => {
  it("paints none of the previous person's rows for the newcomer", async () => {
    jobsByPerson = {
      [TEST_USER.id]: [queuedJob(11, "Perry's - Cypress Wood")],
      [OTHER_USER.id]: [],
    };
    stubAll();
    stubXhr();
    const { queryClient } = renderSignedIn(<Home />);

    expect(await screen.findByText("Perry's - Cypress Wood")).toBeTruthy();

    await handOverTo(queryClient, OTHER_USER);
    expect(screen.queryByText("Perry's - Cypress Wood")).toBeNull();

    await handOverTo(queryClient, TEST_USER);
    expect(await screen.findByText("Perry's - Cypress Wood")).toBeTruthy();
  });
});

describe("an outcome that settles while the tab belongs to somebody else", () => {
  it("is still waiting for the person who sent it when they come back", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient, rerenderWithClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);
    await handOverTo(queryClient, OTHER_USER);

    // UNMOUNTED BETWEEN THE SETTLE AND THE RETURN, which is what makes this
    // about the store rather than about the hook. With the screen mounted the
    // statement below resolves off `upload.state`, which would be green
    // whether or not the store had kept anything.
    rerenderWithClient(<div />);
    request.uploadComplete();
    request.failTransport();
    await waitFor(() => expect(getUploadActivity().status).toBe("settled"));

    await handOverTo(queryClient, TEST_USER);
    rerenderWithClient(<Home />);
    expect(
      await screen.findByTestId("detached-upload-outcome"),
    ).toHaveTextContent(/did not hear back/i);
    expect(getReceiptDoubtOwners().has(TEST_USER.id)).toBe(true);
  });
});

describe("the report-ready announcement on a tab that changed hands", () => {
  it("is not made to the newcomer about the previous person's job", async () => {
    // A job leaving the list is the only signal that it finished, and the list
    // is now per person, so a handover answers with an empty one before the
    // newcomer's own arrives. Read against the previous person's jobs that is
    // every one of them finishing at once.
    jobsByPerson = {
      [TEST_USER.id]: [queuedJob(11, "Perry's - Cypress Wood")],
      [OTHER_USER.id]: [],
    };
    stubAll();
    stubXhr();
    const { queryClient } = renderSignedIn(
      <>
        <Home />
        <Toaster />
      </>,
    );

    expect(await screen.findByText("Perry's - Cypress Wood")).toBeTruthy();

    await handOverTo(queryClient, OTHER_USER);

    expect(screen.queryByText(/report ready/i)).toBeNull();
    expect(screen.queryByText(/top of the reports list/i)).toBeNull();
  });
});

describe("what the newcomer is told about a walkthrough they stopped", () => {
  it("does not call somebody else's video theirs", async () => {
    // Stop is deliberately offered to whoever is holding the phone, so the
    // press earns its own answer and the settled statement renders unfenced.
    // The sentence it rendered claimed the video: two elements above, the
    // dropzone was telling the same person the video is somebody else's.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(3000, 10000);

    await handOverTo(queryClient, OTHER_USER);
    await user.click(screen.getByRole("button", { name: /stop upload/i }));

    expect(screen.getByTestId("foreign-video")).toBeTruthy();
    const stopped = await screen.findByTestId("upload-stopped");
    expect(stopped.textContent).not.toMatch(/your video/i);
    expect(
      document.querySelector('[aria-live="polite"]'),
    ).not.toHaveTextContent(/your video/i);
  });
});

describe("Try again, on a screen whose jobsite the next person replaced", () => {
  it("says why it cannot send rather than doing nothing", async () => {
    // The jobsite is hidden from whoever did not pick it, so the person who
    // comes back to their own failure panel has a Try again over no jobsite.
    // A control that answers a press with silence is the defect this screen
    // guards against everywhere else it offers one.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await startUpload(user);
    (await firstRequest(xhr)).failTransport();
    await screen.findByRole("button", { name: /try again/i });

    await handOverTo(queryClient, OTHER_USER);
    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /Hillside/i }));

    await handOverTo(queryClient, TEST_USER);
    await user.click(await screen.findByRole("button", { name: /try again/i }));

    expect(generateButton()).toHaveFocus();
    expect(generateButton()).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(/pick a project/i)).toBeTruthy();
  });
});

describe("the report-ready announcement, for whoever the job belongs to", () => {
  it("is still made to the newcomer about their own job", async () => {
    // THE POSITIVE CONTROL for the reset above, and it has to be the NEWCOMER's
    // own job: a reset that fires but never advances what it tracks takes the
    // early return on every render from then on, so the person now holding the
    // phone is never told their own report is ready and every absence assertion
    // in this file still passes.
    jobsByPerson = {
      [TEST_USER.id]: [queuedJob(11, "Perry's - Cypress Wood")],
      [OTHER_USER.id]: [queuedJob(12, "Hillside Steel")],
    };
    stubAll();
    stubXhr();
    const { queryClient } = renderSignedIn(
      <>
        <Home />
        <Toaster />
      </>,
    );

    expect(await screen.findByText("Perry's - Cypress Wood")).toBeTruthy();
    await handOverTo(queryClient, OTHER_USER);
    expect(await screen.findByText("Hillside Steel")).toBeTruthy();

    jobsByPerson[OTHER_USER.id] = [];
    // Flushed rather than polled for. The announcement is dispatched inside the
    // effect that reads the new list, so there is nothing to wait for once the
    // refetch has committed, and a polling matcher turns a starved CPU into a
    // failure about a toast that was never going to be late.
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["/api/jobs"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByText(/report ready/i)).toBeTruthy();
  });
});

describe("a jobsite the previous person was still typing", () => {
  it("is not left in the field for the next person", async () => {
    // The picker holds its own draft while it is in create mode and paints
    // that rather than the value it is given, so deriving the selection away
    // from the newcomer left the name the previous person typed sitting in an
    // input they can see, over a Generate refusing for no visible reason.
    stubAll();
    stubXhr();
    const user = userEvent.setup();
    const { queryClient } = renderSignedIn(<Home />);

    await signedInAnchor();
    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(
      await screen.findByRole("button", { name: /new project/i }),
    );
    await user.type(
      await screen.findByLabelText(/new project name/i),
      "Whitfield Steel Bldg 3",
    );

    await handOverTo(queryClient, OTHER_USER);

    expect(screen.queryByDisplayValue("Whitfield Steel Bldg 3")).toBeNull();
  });
});
