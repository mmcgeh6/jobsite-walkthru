import { describe, it, expect } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import { Toaster } from "@/components/ui/toaster";
import {
  renderSignedIn,
  stubFetch,
  stubXhr,
  jsonResponse,
  type FetchStub,
  type XhrStub,
} from "@/test/utils";

/**
 * What a project manager sees while a walkthrough is going up, and afterwards.
 *
 * Everything here is driven through the XHR double rather than through
 * `stubFetch`, because the walkthrough upload is the one request in the product
 * that does not use `fetch`. A test on this screen that reaches for the fetch
 * stub is asserting nothing about the upload, silently.
 */

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };

function stubAll(): FetchStub {
  return stubFetch((url) => {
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

const videoFile = (name = "walkthrough.mp4") =>
  new File([new Uint8Array(64)], name, { type: "video/mp4" });

const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

const generateButton = () =>
  screen.getByRole("button", { name: /generate report|uploading|finishing/i });

/** Attach a video, pick a jobsite, and press Generate. */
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

/** Render WITHOUT a Toaster on purpose; see the individual tests. */
function renderBare() {
  renderSignedIn(<Home />);
}

async function firstRequest(xhr: XhrStub) {
  await waitFor(() => expect(xhr.instances.length).toBeGreaterThan(0));
  return xhr.last();
}

describe("while the walkthrough is going up", () => {
  it("says it is starting before the transport has reported anything", async () => {
    // Without this state the screen sits at 0% on a weak link, which is the
    // frozen spinner it replaced with a number attached.
    stubAll();
    stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    expect(await screen.findByText(/starting the upload/i)).toBeTruthy();
  });

  it("shows a percentage that moves with the bytes reported", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);

    request.uploadProgress(2500, 10000);
    expect(await screen.findByText(/uploading… 25%/i)).toBeTruthy();

    request.uploadProgress(6200, 10000);
    expect(await screen.findByText(/uploading… 62%/i)).toBeTruthy();

    const bar = screen.getByRole("progressbar");
    // Not decoration: the vendored Progress consumed `value` for its transform
    // and never forwarded it to the Radix root, so the bar animated correctly
    // and announced nothing. This assertion is what caught it.
    expect(bar).toHaveAttribute("aria-valuenow", "62");
    expect(bar).toHaveAccessibleName(/upload progress/i);
  });

  it("shows no bar and no number when the total is unknown", async () => {
    // A bar that cannot move is worse than no bar: the vendored Progress with
    // no value paints an empty motionless track, which reads as frozen.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).uploadProgress(2500, null);

    expect(await screen.findByText(/percentage unavailable/i)).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it("stops claiming a percentage once the body is gone, and removes the stop control", async () => {
    // 100% is not done, and a control that cannot do what it says is worse
    // than no control: nothing on this device can cancel receipt.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);

    request.uploadProgress(9000, 10000);
    expect(screen.getByRole("button", { name: /stop upload/i })).toBeTruthy();

    request.uploadComplete();
    // Scoped to the painted block: the polite live region carries the same
    // sentence, which is the point of it existing separately.
    const status = await screen.findByTestId("upload-status");
    await waitFor(() =>
      expect(within(status).getByText(/confirming receipt/i)).toBeTruthy(),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /stop upload/i })).toBeNull(),
    );
  });

  it("says it is uploading, not analysing, on the button itself", async () => {
    // The button said "Analyzing Site Data" while the line under it said
    // "Uploading the video". Both were on screen at once.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).uploadProgress(10, 100);

    await waitFor(() =>
      expect(screen.queryByText(/analyzing site data/i)).toBeNull(),
    );
    expect(generateButton()).toHaveAccessibleName(/uploading/i);
  });

  it("does not render Remove File, rather than rendering it switched off", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    expect(await screen.findByRole("button", { name: /choose or drag/i }));
    await startUpload(user);
    (await firstRequest(xhr)).uploadProgress(10, 100);

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /remove file/i })).toBeNull(),
    );
  });

  it("hides the Analysis Protocol box, which is height between the file and the button", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    // Present and readable while idle: it explains what the product will do.
    await waitFor(() =>
      expect(screen.getByText(/analysis protocol/i)).toBeVisible(),
    );
    await startUpload(user);
    (await firstRequest(xhr)).uploadProgress(10, 100);
    await waitFor(() =>
      expect(screen.getByText(/analysis protocol/i)).not.toBeVisible(),
    );
  });
});

describe("stopping an upload", () => {
  it("aborts the request and says so, with the video still attached", async () => {
    // Cancelling used to show nothing, on the reasoning that the PM knows what
    // they did. On a bad link a screen that simply stops moving cannot be told
    // apart from one that froze.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(3000, 10000);

    await user.click(screen.getByRole("button", { name: /stop upload/i }));

    expect(request.aborted).toBe(true);
    expect(await screen.findByTestId("upload-stopped")).toBeTruthy();
    // Still attached: the whole point is not having to pick it again.
    expect(screen.getByText("walkthrough.mp4")).toBeTruthy();
    // A stop is not a failure.
    expect(screen.queryByTestId("upload-failure")).toBeNull();
  });

  it("tells the truth when the last byte has already gone", async () => {
    // THE RACE, not a mistake. The button renders only while the state is
    // `starting` or `sending`, and the body-sent latch is set inside the same
    // progress sample that schedules the render which removes the button. So
    // both have to happen in ONE React batch: waiting for "Confirming receipt"
    // and then clicking is a click on a control that is already gone.
    //
    // Aborting here cannot un-send a body. It can only throw away the answer,
    // leaving a report building at the server that nothing on this screen is
    // waiting for.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(9000, 10000);

    const stopButton = screen.getByRole("button", { name: /stop upload/i });
    // FOCUSED FIRST, or the assertion below is vacuous: Generate already holds
    // focus from the press that started this upload, so it stays there whether
    // or not the handler hands focus anywhere. Focused here, the handoff is the
    // only thing standing between this and `document.body`.
    stopButton.focus();
    expect(document.activeElement).toBe(stopButton);
    act(() => {
      request.uploadComplete();
      stopButton.click();
    });

    // Two matches on purpose: the sentence on the card, and the same sentence
    // in the polite live region, which is the only version a PM using
    // VoiceOver gets. The painted one is the match outside that region.
    const said = await screen.findAllByText(
      /too late to stop\. the whole video was sent, so this finishes on its own\./i,
    );
    expect(said.some((el) => el.getAttribute("aria-live") === "polite")).toBe(
      true,
    );
    expect(said.some((el) => el.getAttribute("aria-live") === null)).toBe(true);
    expect(request.aborted).toBe(false);
    // The pressed control unmounts, so focus has to be handed somewhere. Left
    // to the browser it falls to the document body, which reads to a screen
    // reader as the page starting over.
    expect(document.activeElement).toBe(generateButton());
    // NOT the stopped panel, which is the sentence this replaces.
    expect(screen.queryByTestId("upload-stopped")).toBeNull();

    // Still listening, which is the whole reason it did not abort.
    request.respond(202, { job_id: 5, status: "queued" });
    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();
  });

  it("does not let a stopped attempt paint over the one started after it", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const first = await firstRequest(xhr);
    await user.click(screen.getByRole("button", { name: /stop upload/i }));
    await screen.findByTestId("upload-stopped");

    await user.click(generateButton());
    await waitFor(() => expect(xhr.instances).toHaveLength(2));

    // The first attempt's late event must not repaint the second one's state.
    expect(() => first.uploadProgress(9999, 10000)).toThrow(/already finished/);
    expect(screen.queryByText(/uploading… 99%/i)).toBeNull();
  });
});

describe("when the upload does not get through", () => {
  it("names the percentage reached and says a resend starts over", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(6200, 10000);
    request.failTransport();

    const panel = await screen.findByTestId("upload-failure");
    expect(panel).toHaveTextContent(/stopped at 62%/i);
    expect(panel).toHaveTextContent(/starts from the beginning/i);
    expect(screen.getByText("walkthrough.mp4")).toBeTruthy();
  });

  it("never calls a fully sent body safe to retry", async () => {
    // The one branch that can put a second report in the general contractor's
    // Dropbox. A queued job cannot be deleted from this app.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(10000, 10000);
    request.uploadComplete();
    request.failTransport();

    const panel = await screen.findByTestId("upload-failure");
    expect(panel).toHaveTextContent(/whole video was sent/i);
    expect(panel).toHaveTextContent(/may already have been received/i);
    // SAYS THE RESEND IS SAFE, and says what "safe" is scoped to. The server
    // now refuses to queue a second report for a key it has already accepted,
    // so the old warning ("check Uploads first, or the contractor gets two
    // reports") became false the moment the fence landed. False in this
    // direction is the expensive kind: it teaches a project manager that the
    // recovery control is dangerous, so they stand on a jobsite not pressing
    // the one button that helps.
    expect(panel).toHaveTextContent(/will not create a second report/i);
    // SCOPED, NEVER ABSOLUTE, and the scope is load-bearing. A resend after the
    // JOBSITE is corrected mints a new key and does create a second job,
    // correctly. So does a resend after the earlier job has been retried or
    // dismissed: a retry deletes the row, a dismissal nulls the key on a row
    // that survives, and either way the pair the fence is built on is free
    // again. Copy that
    // promised safety flatly was false on exactly the path where a project
    // manager is most likely to be pressing this button.
    expect(panel).toHaveTextContent(/same walkthrough/i);
    expect(panel).toHaveTextContent(/same jobsite/i);
    // NAMES UPLOADS, still. The fence does not make this redundant: a retry or
    // a dismiss frees the key and a second tab holds none, so this list is how
    // somebody sees whether their walkthrough is already building. It is also
    // the whole of the fix that shipped one commit before this card, which
    // rewriting the sentence around it quietly undid until the browser gate
    // said so.
    expect(panel).toHaveTextContent(/check uploads/i);
    expect(panel).not.toHaveTextContent(/recent inspections/i);
    // It must not claim the percentage story, which would read as safe.
    expect(panel).not.toHaveTextContent(/check your signal/i);
  });

  it("renders with NO Toaster mounted, because a toast would be gone", async () => {
    // The failure arrives minutes after the tap, to a pocketed phone. Radix
    // closes a toast after 5000ms. This is the assertion that goes red the day
    // somebody converts the panel back into one, and it needs no timer.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(<Home />);
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(1000, 10000);
    request.failTransport();

    expect(await screen.findByTestId("upload-failure")).toBeTruthy();
  });

  it("shows the server's own sentence when the server refused it", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).respond(400, {
      error: "Video exceeds the 500MB upload limit",
    });

    const panel = await screen.findByTestId("upload-failure");
    expect(panel).toHaveTextContent(/Video exceeds the 500MB upload limit/i);
  });

  it("offers no retry after a 401, because the same 300MB would earn another one", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).respond(401, { error: "Unauthorized" });

    const panel = await screen.findByTestId("upload-failure");
    expect(panel).toHaveTextContent(/signed out/i);
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  });

  it("sends to the jobsite currently selected, not the one captured at the first tap", async () => {
    // The picker is live again after a failure. A PM who notices the wrong
    // jobsite, fixes it and presses Try again must get the one they can see;
    // filing against the previous one is silent and reaches the contractor.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).failTransport();
    await screen.findByTestId("upload-failure");

    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /Baytown/i }));

    await user.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(xhr.instances).toHaveLength(2));
    expect(xhr.last().form).toMatchObject({ project_id: "9" });
  });
});

describe("only one panel at a time", () => {
  it("clears an upload failure when a different file is refused for its size", async () => {
    // The sequence the mutual-exclusion argument got wrong. Refusing a
    // candidate does not clear `file`, so a good file survives a refusal: fail
    // an upload of A, pick an oversized B, and without the clear both panels
    // are on screen, one offering to retry a file the other is refusing.
    const { MAX_WALKTHROUGH_BYTES } = await import("@workspace/video-upload");
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderSignedIn(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await startUpload(user);
    (await firstRequest(xhr)).failTransport();
    await screen.findByTestId("upload-failure");

    const oversized = new File([new Uint8Array(8)], "too-big.mov", {
      type: "video/quicktime",
    });
    Object.defineProperty(oversized, "size", {
      value: MAX_WALKTHROUGH_BYTES + 1,
    });
    await user.upload(fileInput(), oversized);

    expect(await screen.findByTestId("oversized-refusal")).toBeTruthy();
    expect(screen.queryByTestId("upload-failure")).toBeNull();
  });

  it("clears the failure when a new good file is picked", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).failTransport();
    await screen.findByTestId("upload-failure");

    await user.upload(fileInput(), videoFile("second-walkthrough.mp4"));
    await screen.findByText("second-walkthrough.mp4");
    expect(screen.queryByTestId("upload-failure")).toBeNull();
  });

  it("leaves a statement on screen after a success, which a toast would not", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).respond(202, { job_id: 5, status: "queued" });

    expect(await screen.findByTestId("upload-accepted")).toBeTruthy();
    expect(screen.queryByTestId("upload-failure")).toBeNull();
    expect(screen.queryByTestId("oversized-refusal")).toBeNull();
  });
});

describe("what a screen reader is told", () => {
  it("announces quarters and phases, never every percent", async () => {
    // A live region reads every change. The percentage changes up to a hundred
    // times, so it must not be in one: that is a hundred interruptions over a
    // four minute upload, on a jobsite.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);

    const live = document.querySelector('[aria-live="polite"].sr-only');
    if (!live) throw new Error("no polite region rendered");

    request.uploadProgress(2600, 10000);
    await waitFor(() => expect(live.textContent).toMatch(/25 percent/i));

    // A step inside the same quarter must not re-announce.
    request.uploadProgress(4900, 10000);
    expect(live.textContent).toMatch(/25 percent/i);

    request.uploadProgress(5100, 10000);
    await waitFor(() => expect(live.textContent).toMatch(/50 percent/i));

    request.uploadComplete();
    await waitFor(() =>
      expect(live.textContent).toMatch(/confirming receipt/i),
    );
  });

  it("keeps the percentage out of the live region", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    (await firstRequest(xhr)).uploadProgress(6300, 10000);

    const painted = await screen.findByTestId("upload-status");
    expect(within(painted).getByText(/63%/)).toBeTruthy();
    // The painted block is not itself a live region, so 63% is never announced.
    expect(painted.closest("[aria-live]")).toBeNull();
    expect(painted.getAttribute("aria-live")).toBeNull();
  });
});

describe("the one action that cannot be undone", () => {
  it("makes a resend after a fully sent body take two taps", async () => {
    // There is no idempotency key yet and the API cannot dismiss a queued job,
    // so a mistaken thumb here reaches the general contractor. The second tap
    // is the only fence there is until that card lands.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(10000, 10000);
    request.uploadComplete();
    request.failTransport();
    await screen.findByTestId("upload-failure");

    await user.click(screen.getByRole("button", { name: /send it again/i }));
    // Still one request: the first tap only asked.
    expect(xhr.instances).toHaveLength(1);
    // The second tap still exists, and now it states the cost it is actually
    // asking the PM to accept: the whole video goes again. The confirming
    // branch used to REPLACE "starts from the beginning" with a duplicate
    // warning, so the one moment the minutes were certain was the one moment
    // they went unsaid.
    expect(
      await screen.findByText(/whole video again from the beginning/i),
    ).toBeTruthy();
    // The second tap names the ONE condition under which the promise fails, so
    // the PM who has just pressed Retry in Uploads is told rather than
    // reassured.
    expect(
      screen.getByText(/unless you already pressed retry or dismiss/i),
    ).toBeTruthy();

    await user.click(
      screen.getByRole("button", { name: /yes, send it again/i }),
    );
    await waitFor(() => expect(xhr.instances).toHaveLength(2));
  });

  it("does not make an ordinary retry take two taps", async () => {
    // Positive control for the fence above: the common case, where retrying is
    // provably safe, must not have been made harder.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(4000, 10000);
    request.failTransport();
    await screen.findByTestId("upload-failure");

    await user.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(xhr.instances).toHaveLength(2));
  });
});

describe("the Generate button cannot go round the confirmation", () => {
  it("is blocked after a fully sent body, and says why", async () => {
    // The confirmation on the panel is worth nothing if the primary button
    // three inches away re-sends in one tap with the file and project still
    // selected. Found by cross-model review against the confirmation itself.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(10000, 10000);
    request.uploadComplete();
    request.failTransport();
    await screen.findByTestId("upload-failure");

    const generate = generateButton();
    expect(generate).toHaveAttribute("aria-disabled", "true");
    expect(await screen.findByText(/check uploads below first/i)).toBeTruthy();

    // The keyboard path, which pointer-events-none cannot cover.
    generate.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(xhr.instances).toHaveLength(1);
  });

  it("is NOT blocked after an ordinary incomplete failure", async () => {
    // Positive control: the common case, where retrying is provably safe, must
    // not have been made harder by the fence above.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const request = await firstRequest(xhr);
    request.uploadProgress(4000, 10000);
    request.failTransport();
    await screen.findByTestId("upload-failure");

    expect(generateButton()).not.toHaveAttribute("aria-disabled", "true");
  });
});

describe("picking a new file while one is uploading", () => {
  it("aborts the upload in flight rather than leaving it running", async () => {
    // Clearing state while the controller lived left a request running that
    // nothing on screen mentioned: Generate went live, a second upload could
    // start beside it, and the first one's success would clear the form under
    // the second.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadProgress(3000, 10000);

    await user.upload(fileInput(), videoFile("replacement.mp4"));
    await screen.findByText("replacement.mp4");

    expect(first.aborted).toBe(true);
  });
});

describe("a superseded attempt says nothing", () => {
  it("does not paint 'stopped' over the idle state after a replacement file is picked", async () => {
    // Picking a new file mid-upload aborts the old request, and that abort
    // rejects the old mutation. React Query delivers that rejection to the
    // hook's onError, which without an attempt fence would paint the stopped
    // state over a form the PM has just re-armed with a different video.
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderBare();
    await startUpload(user);
    const first = await firstRequest(xhr);
    first.uploadProgress(3000, 10000);
    expect(await screen.findByText(/uploading… 30%/i)).toBeTruthy();

    await user.upload(fileInput(), videoFile("replacement.mp4"));
    await screen.findByText("replacement.mp4");

    expect(first.aborted).toBe(true);
    // The old attempt's rejection has landed by now; nothing of it is on screen.
    await waitFor(() =>
      expect(screen.queryByTestId("upload-stopped")).toBeNull(),
    );
    expect(screen.queryByTestId("upload-failure")).toBeNull();
    // And the screen is ready for the new file rather than describing the old.
    expect(
      screen.getByRole("button", { name: /generate report/i }),
    ).toBeTruthy();
  });
});
