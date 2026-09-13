import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JobStatusPanel } from "@/components/job-status-panel";
import { Toaster } from "@/components/ui/toaster";
import { jsonResponse, renderWithClient, stubFetch } from "@/test/utils";

/**
 * The two per-row controls on a failed upload, Retry and Dismiss, which share
 * this file because they share a row, a mutation shape and these fixtures.
 * Retry is the recovery that saves a project manager a second drive to the
 * jobsite; Dismiss is how they clear a failure they have dealt with.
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
  needs_new_recording: false,
};

const FAILED_WITHOUT_VIDEO = {
  ...FAILED_WITH_VIDEO,
  id: 6,
  project_name: "Buc-ee's - Luling",
  can_retry: false,
};

// The provider read these exact bytes and refused them. The walkthrough is
// still stored, so nothing about the file distinguishes this row: the stored
// sentence does, and it already prescribes the recovery.
const REFUSED = {
  ...FAILED_WITH_VIDEO,
  id: 7,
  project_name: "Whataburger - Seguin",
  error:
    "This walkthrough could not be read as a video, so no report was built. " +
    "Upload a new recording.",
  can_retry: false,
  needs_new_recording: true,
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

    // AND THE RECOVERY SENTENCE, which had no assertion anywhere in the
    // repository. It is the only thing telling a PM what is left to do when the
    // walkthrough has been reclaimed, and the whole block could be deleted with
    // every test still green. Scoped per row, because both rows are in one list
    // and an unscoped query cannot say which one carries it.
    const rows = screen.getAllByRole("listitem");
    const retryable = rows.find((r) =>
      within(r).queryByText("Perry's - Katy"),
    )!;
    const notRetryable = rows.find((r) =>
      within(r).queryByText("Buc-ee's - Luling"),
    )!;
    expect(
      within(notRetryable).getByText("Upload the walkthrough again to try."),
    ).toBeInTheDocument();
    // The pairing is what pins the condition rather than the string: the row
    // that CAN be retried must not tell the PM to upload again.
    expect(
      within(retryable).queryByText("Upload the walkthrough again to try."),
    ).not.toBeInTheDocument();
  });

  /**
   * TWO ROWS THAT BOTH LOST THE BUTTON, FOR DIFFERENT REASONS, in one render.
   *
   * The refused row must carry no second instruction: its stored sentence
   * already says to film a new walkthrough, and "Upload the walkthrough again
   * to try." under it tells the PM to do the one thing that cannot work. The
   * reclaimed row beside it is what keeps the new condition honest, since
   * dropping `needs_new_recording` from it would take that line off both.
   */
  it("shows one recovery instruction on a refused row and the other on a reclaimed one", async () => {
    stubFetch(() => jsonResponse([REFUSED, FAILED_WITHOUT_VIDEO]));

    renderWithClient(<JobStatusPanel />);

    await screen.findByText("Whataburger - Seguin");
    const rows = screen.getAllByRole("listitem");
    const refused = rows.find((r) =>
      within(r).queryByText("Whataburger - Seguin"),
    )!;
    const reclaimed = rows.find((r) =>
      within(r).queryByText("Buc-ee's - Luling"),
    )!;

    expect(
      within(refused).getByText(REFUSED.error, { exact: false }),
    ).toBeInTheDocument();
    expect(
      within(refused).queryByText("Upload the walkthrough again to try."),
    ).not.toBeInTheDocument();
    expect(
      within(reclaimed).getByText("Upload the walkthrough again to try."),
    ).toBeInTheDocument();

    // Neither row offers the control, and the refused one still has its
    // dismiss, so the row is present rather than the panel being empty.
    expect(
      screen.queryByRole("button", { name: "Try Whataburger - Seguin again" }),
    ).not.toBeInTheDocument();
    expect(
      within(refused).getByRole("button", {
        name: "Dismiss the failed upload for Whataburger - Seguin",
      }),
    ).toBeInTheDocument();
  });

  /**
   * THE KEY IS ABSENT, NOT FALSE, which is the rollback direction the contract
   * note commits to being inert: this bundle against an API that predates the
   * field. Every other fixture here carries it, so nothing else drives that
   * shape, and it holds today only because `!undefined` is truthy. A later
   * tightening to `needs_new_recording === false` satisfies every other
   * assertion in this file and silently drops the recovery line from every row
   * an older API served.
   */
  it("keeps the recovery line when the server sends no such field", async () => {
    const { needs_new_recording: _absent, ...OLD_API } = FAILED_WITHOUT_VIDEO;
    stubFetch(() => jsonResponse([OLD_API]));

    renderWithClient(<JobStatusPanel />);

    await screen.findByText("Buc-ee's - Luling");
    expect(
      screen.getByText("Upload the walkthrough again to try."),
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
    const fetch = stubFetch((url, init) => {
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

    // aria-disabled rather than disabled, which is the repository's rule and
    // is enforced by a source scan: a disabled element cannot hold focus, so
    // switching this off with the tap that pressed it sends the PM back to the
    // top of the document for the length of the request.
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Starting Perry's - Katy again…",
        }),
      ).toHaveAttribute("aria-disabled", "true"),
    );
    expect(
      screen.getByRole("button", { name: "Try Buc-ee's - Luling again" }),
    ).toHaveAttribute("aria-disabled", "false");

    // AND IT ACTUALLY REFUSES. `aria-disabled` is advice to assistive
    // technology and stops nothing on its own, and `pointer-events-none` stops
    // a tap but not a keyboard Enter, which reaches the handler regardless. So
    // the guard inside the handler is the only thing between a second press and
    // a second job over one walkthrough. fireEvent rather than userEvent
    // because userEvent refuses to click through pointer-events-none, which is
    // the pointer path this assertion is not about.
    fireEvent.click(
      screen.getByRole("button", { name: "Starting Perry's - Katy again…" }),
    );

    // A BARRIER, not a bare assertion. Asserting the absence of a request the
    // instant after the click measures nothing: the request would be issued a
    // tick later and the count would still read one. Pressing the OTHER row and
    // waiting for ITS request to arrive puts a real ordering point after the
    // refused one, because both take the same scheduling path. Measured: the
    // synchronous version let the guard be deleted and stayed green.
    fireEvent.click(
      screen.getByRole("button", { name: "Try Buc-ee's - Luling again" }),
    );
    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs/6/retry")).toHaveLength(1),
    );
    expect(fetch.callsTo("/api/jobs/5/retry")).toHaveLength(1);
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

  it("does not tell a PM to resend a recording the provider refused", async () => {
    stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5/retry") && init?.method === "POST") {
        return jsonResponse(
          {
            error: "That walkthrough could not be read.",
            reason: "recording_refused",
          },
          { status: 409 },
        );
      }
      return jsonResponse([FAILED_WITH_VIDEO]);
    });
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
      await screen.findByText("That recording could not be read"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Film the walkthrough again and upload the new recording.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/upload the walkthrough again/i)).toBeNull();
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

/**
 * The per-row Dismiss, whose 404 is a normal outcome rather than a fault.
 *
 * A dismiss answers 404 whenever the row this panel is drawing is no longer
 * the server's to remove, and several different states do that: a second
 * press, a Retry that replaced the row, a jobsite removal that swept it, a row
 * belonging to somebody else, a bundle older than the list it read. So the
 * message may not name a cause, and the panel has to go and look.
 */
describe("the Dismiss on a failed upload", () => {
  const DISMISS_PERRY = "Dismiss the failed upload for Perry's - Katy";
  const DISMISS_BUCEES = "Dismiss the failed upload for Buc-ee's - Luling";
  const STALE_NOTICE =
    "Could not refresh your uploads. These may be out of date.";

  /**
   * A STATEFUL STUB, and a count of the GETs, because the wording is only half
   * the acceptance.
   *
   * Asserting the row disappears does not prove the panel went and asked: a
   * version that dropped the row straight into the cache would satisfy it and
   * would leave every other row as stale as it found them. The count is what
   * says a replacement list was fetched and consumed.
   */
  it("says the list was out of date on a 404, and refetches so the row goes", async () => {
    let dismissed = false;
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5") && init?.method === "DELETE") {
        dismissed = true;
        return jsonResponse({ error: "Not found" }, { status: 404 });
      }
      // A SURVIVING ROW, never an empty list. Answering [] makes "consumed the
      // replacement list" and "threw the cached list away" indistinguishable,
      // and the second one loses every other upload the PM had.
      return jsonResponse(
        dismissed ? [FAILED_WITHOUT_VIDEO] : [FAILED_WITH_VIDEO],
      );
    });

    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );

    await screen.findByRole("button", { name: DISMISS_PERRY });
    const before = fetch.callsTo("/api/jobs").length;
    await userEvent.click(screen.getByRole("button", { name: DISMISS_PERRY }));

    // PRESENCE FIRST, ABSENCE SYNCHRONOUSLY AFTER. An absence assertion
    // resolves at t=0, so asserting the signal sentence is gone before the
    // toast has rendered passes against the version that shows it.
    expect(
      await screen.findByText("Could not dismiss this upload"),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        "Your uploads list was out of date. Refreshing it now.",
      ),
    ).toBeInTheDocument();
    // Exact, because "Could not dismiss" is a strict prefix of the title above
    // and a substring matcher cannot tell the two branches apart.
    expect(
      screen.queryByText("Check your signal and try again."),
    ).not.toBeInTheDocument();

    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(before),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: DISMISS_PERRY }),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole("button", { name: DISMISS_BUCEES }),
    ).toBeInTheDocument();
  });

  /**
   * A TRANSPORT FAILURE, not a status, and that is the point of it.
   *
   * The dismiss is a soft delete whose acknowledgement can be lost, so ANY
   * failure can mean the row is already gone. A refetch conditioned on the
   * status would satisfy the 404 above and leave a dropped connection, which
   * is the common one on a jobsite, drawing a row the server has cleared.
   */
  it("refetches the list after a failed dismiss, whatever the failure was", async () => {
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5") && init?.method === "DELETE") {
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return jsonResponse([FAILED_WITH_VIDEO]);
    });

    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );
    await screen.findByRole("button", { name: DISMISS_PERRY });
    const before = fetch.callsTo("/api/jobs").length;

    await userEvent.click(screen.getByRole("button", { name: DISMISS_PERRY }));

    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(before),
    );
    expect(await screen.findByText("Could not dismiss")).toBeInTheDocument();
    expect(
      await screen.findByText("Check your signal and try again."),
    ).toBeInTheDocument();
  });

  /**
   * THE REFETCH THIS CARD ADDS MUST NOT BLANK THE PANEL, AND MUST NOT GO QUIET.
   *
   * The dismiss fails and the refetch it triggers fails behind it, which puts
   * the query in `error` while it still holds every row. The failure state was
   * written for a list with nothing to show, so reaching it here would replace
   * a PM's whole uploads list because they tapped the small X. Keeping the rows
   * and saying nothing is the other half of the same mistake: a list that has
   * stopped updating then looks current, and the control that re-checks it is
   * inside the state that was just switched off.
   */
  it("keeps the rows, says the list is behind, and re-checks it on request", async () => {
    let dismissTried = false;
    let recovered = false;
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5") && init?.method === "DELETE") {
        dismissTried = true;
        return jsonResponse({ error: "offline" }, { status: 500 });
      }
      if (dismissTried && !recovered) {
        recovered = true;
        return jsonResponse({ error: "offline" }, { status: 500 });
      }
      return jsonResponse([FAILED_WITH_VIDEO]);
    });

    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: DISMISS_PERRY }),
    );

    // The notice IS the settled query error, observably, which is a better
    // barrier than reading the cache: it is the thing the PM sees.
    expect(await screen.findByText(STALE_NOTICE)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: DISMISS_PERRY }),
    ).toBeInTheDocument();
    // The whole-panel failure state REPLACES the rows asserted above.
    expect(
      screen.queryByText(/Could not check on your uploads/),
    ).not.toBeInTheDocument();

    // AND THE CONTROL WORKS. Asserting it is on screen passes against a button
    // wired to nothing, which is the same silence in a different costume.
    const before = fetch.callsTo("/api/jobs").length;
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(before),
    );
    await waitFor(() =>
      expect(screen.queryByText(STALE_NOTICE)).not.toBeInTheDocument(),
    );
    // The notice unmounts with the pressed button inside it. Nothing else on
    // this panel moves, so focus left on `<body>` is a keyboard user put back
    // at the top of the document by a control that worked.
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Uploads" }),
    );
  });

  /**
   * THE BUSY STATE IS THE PM'S OWN TAP, never the panel's own traffic.
   *
   * This panel refetches on its own: on a poll while something is processing,
   * and now on every failed dismiss. A busy flag read off the query would put
   * this control into "working" for most of the wall clock on a bad
   * connection, where it also refuses the press, so the one control the notice
   * exists to offer would be unusable exactly when the notice is showing.
   */
  it("leaves the re-check control pressable while the panel refetches on its own", async () => {
    let gets = 0;
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5") && init?.method === "DELETE") {
        return jsonResponse({ error: "offline" }, { status: 500 });
      }
      // Counted on the list's own URL, never on every request: the session
      // probe this tree also mounts would otherwise consume an answer meant
      // for the list, and the rows would never render.
      if (url !== "/api/jobs") return jsonResponse([]);
      gets += 1;
      if (gets === 1) return jsonResponse([FAILED_WITH_VIDEO]);
      if (gets === 2)
        return jsonResponse({ error: "offline" }, { status: 500 });
      // Never settles, so the list is fetching and nothing else is.
      return new Promise<Response>(() => {});
    });

    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: DISMISS_PERRY }),
    );
    await screen.findByText(STALE_NOTICE);

    // A second press, which the server answers the same way, so the panel
    // refetches again and that refetch is still in flight below.
    await userEvent.click(screen.getByRole("button", { name: DISMISS_PERRY }));
    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(2),
    );

    expect(
      screen.queryByRole("button", { name: "Checking…" }),
    ).not.toBeInTheDocument();

    // AND THE PRESS LANDS, which is the half a label assertion cannot reach: a
    // control that reads "Check again" and refuses the tap while the panel is
    // busy is the same dead button wearing the right word.
    const before = fetch.callsTo("/api/jobs").length;
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(before),
    );
    // Now it says so, because now it is the PM's own request in flight.
    expect(
      await screen.findByRole("button", { name: "Checking…" }),
    ).toBeInTheDocument();
  });

  /**
   * TWO DISMISSES IN FLIGHT, which is a bad afternoon on a jobsite rather than
   * an exotic shape: two failed uploads sit in this panel side by side.
   *
   * One mutation instance serves every row, and a per-call `mutate(_, {...})`
   * callback lives on the observer rather than on the mutation, so starting
   * the second dismiss REPLACES the first one's callbacks. The first failure
   * then reports nothing and refetches nothing, which is the silence this card
   * exists to remove, reached by the fix for it.
   */
  it("still reports the first dismiss when a second one starts behind it", async () => {
    let releasePerry: (() => void) | undefined;
    const perryAnswered = new Promise<void>((resolve) => {
      releasePerry = resolve;
    });
    const fetch = stubFetch((url, init) => {
      if (url.endsWith("/api/jobs/5") && init?.method === "DELETE") {
        return perryAnswered.then(() =>
          jsonResponse({ error: "Not found" }, { status: 404 }),
        );
      }
      if (url.endsWith("/api/jobs/6") && init?.method === "DELETE") {
        return jsonResponse({ error: "boom" }, { status: 500 });
      }
      return jsonResponse([FAILED_WITH_VIDEO, FAILED_WITHOUT_VIDEO]);
    });

    renderWithClient(
      <>
        <JobStatusPanel />
        <Toaster />
      </>,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: DISMISS_PERRY }),
    );
    await userEvent.click(screen.getByRole("button", { name: DISMISS_BUCEES }));

    // The second one answers first, so its words are on screen before the
    // first one's arrive. Waiting for them is what makes the order real.
    expect(await screen.findByText("Could not dismiss")).toBeInTheDocument();

    const before = fetch.callsTo("/api/jobs").length;
    releasePerry?.();

    // One toast at a time, so the first dismiss reporting at all is visible as
    // its own words replacing the second one's.
    expect(
      await screen.findByText("Could not dismiss this upload"),
    ).toBeInTheDocument();
    // AND IT RECONCILES. Speaking without refetching leaves the row the server
    // may already have removed sitting there, which is the half of this the
    // overtaken dismiss was losing.
    await waitFor(() =>
      expect(fetch.callsTo("/api/jobs").length).toBeGreaterThan(before),
    );
  });
});
