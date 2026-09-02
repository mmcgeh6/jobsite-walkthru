import { describe, it, expect, beforeEach } from "vitest";
import {
  screen,
  waitFor,
  fireEvent,
  act,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import {
  getGetReportQueryKey,
  useGetReport,
  type Report,
} from "@workspace/api-client-react";
import { AddFindingSection, FindingEditor } from "./report-editors";
import { FIELD_LIMITS } from "@/lib/report-editing";
import {
  renderSignedIn,
  stubFetch,
  jsonResponse,
  errorResponse,
  pendingForever,
  TEST_USER,
  type FetchStub,
} from "@/test/utils";
import { OwnWriteProvider } from "@/lib/own-write";
import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { AuthUser } from "@workspace/api-client-react";

/**
 * The report page's own-write broadcast, around the components under test.
 *
 * LOCAL to this file, and deliberately NOT added to `renderSignedIn` in
 * `@/test/utils`. `useCommitOwnWrite` throws without a provider precisely so
 * that a tree which forgot one fails loudly; putting the provider in the shared
 * render helper would make every component test pass without it and turn that
 * throw into decoration. `own-write.test.tsx` keeps the positive control that
 * the throw still fires.
 */
const renderInPage = (
  ui: ReactElement,
  queryClient?: QueryClient,
  user?: AuthUser,
) =>
  renderSignedIn(<OwnWriteProvider>{ui}</OwnWriteProvider>, queryClient, user);

import { draftKey } from "@/lib/draft-stash";

// The draft stash is sessionStorage, keyed by report id and section, and it is
// SUPPOSED to outlive the component: that is the whole feature, so that "Back to
// Dashboard" or an expired session does not eat a PM's typing. It therefore also
// outlives a test. Every test here uses report 5, so without this one test opens
// the form already carrying the previous one's draft, and the failure looks like
// the component sending the wrong fields.
beforeEach(() => {
  sessionStorage.clear();
});

// What this file protects: the "Add finding" surface, and specifically the
// things about it that are invisible when they break.
//
// A photo that is picked but never attached to the request looks identical to
// one that was, right up until the general contractor opens a PDF with no
// picture in it. So the assertions here read the multipart body the component
// actually sent, not just that a POST happened. That distinction is this repo's
// recurring defect: a test asserting "the request was made" was true and about
// the wrong subject.

const report: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Cypress Wood",
  walkthrough_date: null,
  summary: "Slab is cured.",
  overall_status: "PARTIALLY READY",
  findings: [],
  action_items_for_gc: [],
  created_at: "2026-01-01T00:00:00.000Z",
  pdf_url: "/api/reports/5/pdf",
  created_by: 3,
  created_by_name: "Garrett Harman",
  revision: 7,
  updated_at: "2026-02-01T00:00:00.000Z",
  updated_by: null,
  updated_by_name: null,
  abandoned_copies: [],
};

const photoFile = (
  name = "east-stair.jpg",
  type = "image/jpeg",
  bytes = 2048,
) => new File([new Uint8Array(bytes)], name, { type });

// Since card 86bb0vkb3 the form makes TWO POSTs: the spelling check first, then
// the create. `arrange` answers the check with "nothing to suggest" so every
// test written before it existed still describes the same journey, and
// `postCall` skips it so those assertions still read the create.
//
// A default of "no suggestions" rather than "unavailable" is deliberate: the
// unavailable path renders an extra status line, so defaulting to it would put
// text on screen in tests that are not about it.
const noSuggestions = () => jsonResponse({ edits: [], truncated: false });

const isProofread = (url: string) => url.includes("/proofread");

// Both take `Response | Promise<Response>` so a never-settling stub can be
// passed for either leg, which is how the in-flight states are reached.
const arrange = (
  respond: () => Response | Promise<Response> = () =>
    jsonResponse({ ...report, revision: 8 }),
  proofread: () => Response | Promise<Response> = noSuggestions,
): FetchStub =>
  stubFetch((url, init) => {
    if ((init?.method ?? "GET") === "POST") {
      return isProofread(url) ? proofread() : respond();
    }
    return jsonResponse(report);
  });

const openForm = async () => {
  const user = userEvent.setup();
  renderInPage(<AddFindingSection report={report} />);
  await user.click(screen.getByRole("button", { name: /add finding/i }));
  return user;
};

const fillRequired = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.type(screen.getByLabelText(/^title$/i), "Missing handrail");
  await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
  await user.type(
    screen.getByLabelText(/deficiency/i),
    "No handrail on the east stair.",
  );
};

/** The CREATE, never the spelling check that now precedes it. */
const postCall = (fetchStub: FetchStub) =>
  fetchStub.calls.find((c) => c.method === "POST" && !isProofread(c.url));

const proofreadCall = (fetchStub: FetchStub) =>
  fetchStub.calls.find((c) => c.method === "POST" && isProofread(c.url));

/** The remove control, which is what the file input becomes once a photo is picked. */
const photoControl = () =>
  screen.getByRole("button", { name: /remove photo/i });

/**
 * The problem box, found the way a screen reader finds it.
 *
 * Card 86bb9ap6n moved focus into the photo control when the server refuses a
 * photo, and dropped `role="alert"` on that branch for the reason the two
 * delete confirmations already document: an assertive region on top of a focus
 * move either speaks twice or is cut off by it. So the box is no longer
 * reachable by role, and `aria-describedby` is not a substitute path to it, it
 * IS the mechanism now. Reading it through the relationship means these tests
 * fail if the wiring breaks, rather than falling back to a text search that
 * would pass with the box orphaned.
 */
const describedMessage = (control: HTMLElement): HTMLElement => {
  const id = control.getAttribute("aria-describedby");
  expect(id, "control carries no aria-describedby").toBeTruthy();
  const node = document.getElementById(id!.split(/\s+/)[0]);
  expect(node, `no element with id ${id}`).not.toBeNull();
  return node!;
};

describe("AddFindingSection", () => {
  it("starts collapsed, so it does not push the findings off a phone screen", () => {
    arrange();
    renderInPage(<AddFindingSection report={report} />);
    expect(
      screen.getByRole("button", { name: /add finding/i }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(/^title$/i)).not.toBeInTheDocument();
  });

  it("blocks the save with a stated reason until the required fields are filled", async () => {
    arrange();
    const user = await openForm();

    const save = screen.getAllByRole("button", { name: /add finding/i })[0];
    // aria-disabled, never the attribute: this button is switched off for the
    // whole spelling check as well as the create, and `disabled` would drop the
    // PM's focus to the top of the document for all of it. jest-dom's
    // toBeDisabled reads the attribute only, so it is the wrong matcher here.
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).not.toHaveAttribute("disabled");
    // A disabled control with no visible reason is how this kind of form wastes
    // someone's time. The reason has to be readable text, not a title attribute.
    expect(screen.getByText(/title cannot be empty/i)).toBeInTheDocument();

    await user.type(screen.getByLabelText(/^title$/i), "Missing handrail");
    expect(screen.getByText(/location cannot be empty/i)).toBeInTheDocument();
  });

  it("sends every field, trimmed, with the report's current revision", async () => {
    const fetchStub = arrange();
    const user = await openForm();
    await user.type(screen.getByLabelText(/^title$/i), "  Missing handrail  ");
    await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
    await user.type(
      screen.getByLabelText(/deficiency/i),
      "No handrail on the east stair.",
    );

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    expect(postCall(fetchStub)!.url).toBe("/api/reports/5/findings");
    expect(postCall(fetchStub)!.form).toMatchObject({
      title: "Missing handrail",
      location: "Mezzanine stair",
      description: "No handrail on the east stair.",
      status: "NOT READY",
      // The revision the PM was looking at, not a hardcoded 1. Without this the
      // server's conflict guard either never fires or always does.
      expected_revision: "7",
    });
  });

  it("attaches the picked photo to the request, not just to the preview", async () => {
    const fetchStub = arrange();
    const user = await openForm();
    await fillRequired(user);

    const file = photoFile("east-stair.jpg", "image/jpeg", 4096);
    await user.upload(screen.getByLabelText(/photo/i), file);

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());

    // The whole point of the card. A photo shown in the preview but absent from
    // the request is indistinguishable on screen from one that was sent, and
    // only shows up as a PDF with no picture in it.
    expect(postCall(fetchStub)!.form?.photo).toEqual({
      filename: "east-stair.jpg",
      size: 4096,
      type: "image/jpeg",
    });
  });

  describe("a refused new finding recovers in place, card 86bbfru0b", () => {
    /**
     * The report comes from the QUERY, not from a fixed prop.
     *
     * That is the whole subject. With a static prop the refresh has nothing to
     * deliver, the revision on screen never moves, and every assertion below
     * would pass against a component that refetched nothing at all. This is the
     * same harness shape report-editors.test.tsx uses for the edit path, and for
     * the same reason.
     */
    function LiveAdd() {
      const { data } = useGetReport(report.id, {
        query: {
          queryKey: getGetReportQueryKey(report.id),
          initialData: report,
        },
      });
      return <AddFindingSection report={data ?? report} />;
    }

    /** Every create for this report, in order, skipping the spelling checks. */
    const creates = (fetchStub: FetchStub) =>
      fetchStub.calls.filter((c) => c.method === "POST" && !isProofread(c.url));

    /**
     * Refuse the first create, accept the second, and move the report in
     * between so a refresh has something real to bring back.
     */
    const conflictThenAccept = (): FetchStub => {
      let creates = 0;
      return stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return creates === 1
            ? errorResponse(409, "This report changed")
            : jsonResponse({ ...report, revision: 9 });
        }
        // Every GET after the refusal serves the moved report, which is what
        // the PM's refresh is for.
        return jsonResponse(
          creates === 0 ? report : { ...report, revision: 8 },
        );
      });
    };

    it("keeps the photo through the refresh, and the retry saves it", async () => {
      const fetchStub = conflictThenAccept();
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      const file = photoFile("east-stair.jpg", "image/jpeg", 4096);
      await user.upload(screen.getByLabelText(/photo/i), file);

      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");

      // The photo is still attached the moment the refusal lands. Asserted
      // BEFORE the refresh as well as after, because the two failure modes are
      // different: losing it here would mean the refusal itself cleared it.
      expect(screen.getByText("east-stair.jpg")).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      await screen.findByText(/this page is up to date now/i);

      // Still attached after a real refetch landed and re-rendered the form.
      expect(screen.getByText("east-stair.jpg")).toBeInTheDocument();

      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await waitFor(() => expect(creates(fetchStub)).toHaveLength(2));

      // THE CARD, in one assertion. The retry carries the photo the PM took
      // before the refusal, so nobody had to walk back to the defect and
      // photograph it again.
      expect(creates(fetchStub)[1].form?.photo).toEqual({
        filename: "east-stair.jpg",
        size: 4096,
        type: "image/jpeg",
      });
      // And it carries the revision the refresh brought back, not the one the
      // first attempt was refused on. Without this the retry is refused for
      // ever and the button is decoration.
      expect(creates(fetchStub)[1].form?.expected_revision).toBe("8");
    });

    it("refuses a save while the refresh it depends on is still running", async () => {
      // The refresh exists BECAUSE the revision on screen is stale, so a tap
      // landing while it is in flight sends the stale one again and is refused
      // a second time. And if a background refetch happened to supply the
      // current revision first, the create SUCCEEDS and the older GET then
      // writes the pre-create report over the cache, hiding the finding the PM
      // just added and inviting them to add it twice. The edit path switches
      // Save off during its own reload for exactly this reason. Raised by the
      // cross-model review.
      let creates = 0;
      const fetchStub = stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        // The refresh never lands, so the window this test is about stays open.
        return creates === 0 ? jsonResponse(report) : pendingForever();
      });
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");
      expect(creates).toBe(1);

      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      await waitFor(() =>
        expect(
          screen.getAllByRole("button", { name: /add finding/i })[0],
        ).toHaveAttribute("aria-disabled", "true"),
      );

      // And it SAYS why. A control switched off with no stated reason is the
      // defect this file spent a card removing, and the spinner alone does not
      // say it: this button already spins for the spelling check and for the
      // create, so three different waits would look identical. Read through the
      // description relationship, so this fails if the wiring breaks rather
      // than falling back to a text search that would pass with the line
      // orphaned.
      const submit = screen.getAllByRole("button", { name: /add finding/i })[0];
      expect(describedMessage(submit)).toHaveTextContent(
        /off until the latest version lands/i,
      );

      // aria-disabled stops nothing on its own, so the refusal has to be real.
      // A tap here is what a PM does when the first one seemed to do nothing.
      await user.click(submit);
      expect(creates).toBe(1);
      expect(fetchStub.calls.length).toBeGreaterThan(0);
    });

    it("ignores a refresh the PM abandoned, and still works in the session after it", async () => {
      // Two failures in one sequence, because they share it and because
      // mutation testing showed a shorter version could see neither.
      //
      // Cancel stays live during a refresh, so a PM on a jobsite connection can
      // tap it, give up, and start again. The abandoned request must not
      // announce itself into the new session (it would claim the page is up to
      // date when nothing was fetched for it), AND it must not leave the new
      // session's refresh inert (the in-flight guard is released only by a
      // settle belonging to the same session).
      //
      // The observable that distinguishes them is the SECOND conflict box: the
      // stale answer has to land while a new one is on screen, which is the
      // only state where "up to date now" and the refresh button are both
      // renderable.
      let release: (r: Response) => void = () => {};
      const held = new Promise<Response>((resolve) => {
        release = resolve;
      });
      let creates = 0;
      let refreshes = 0;
      stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        if (creates === 0) return jsonResponse(report);
        refreshes += 1;
        // The first button-driven refresh hangs; the one in the new session
        // must be allowed to answer, or this cannot tell an inert control from
        // a slow one.
        return refreshes === 1
          ? held
          : jsonResponse({ ...report, revision: 8 });
      });
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );

      // Abandon it and start over, all the way to a second refusal so the
      // conflict box is on screen again.
      //
      // TWO taps, because this form discards on two now, like every other
      // editor on the page. Incidental to what this test is about (the
      // abandoned refresh landing in a session that never asked for it), but
      // it has to be a real discard or the form never closes and the rest of
      // this reads a session that was never restarted.
      await user.click(screen.getByRole("button", { name: /^cancel$/i }));
      await user.click(
        screen.getByRole("button", { name: /^discard changes$/i }),
      );
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");
      await waitFor(() => expect(creates).toBe(2));

      // The abandoned request finally answers, into a session that never asked.
      release(jsonResponse({ ...report, revision: 8 }));
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /load the latest version/i }),
        ).toBeInTheDocument(),
      );
      // It must not narrate. This PM has fetched nothing.
      expect(
        screen.queryByText(/this page is up to date now/i),
      ).not.toBeInTheDocument();

      // And the new session's refresh is not stuck: it starts, lands, and says
      // so. Without releasing the guard this button looks enabled and silently
      // returns, which is worse than a disabled one.
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      expect(
        await screen.findByText(/this page is up to date now/i),
      ).toBeInTheDocument();
      expect(refreshes).toBe(2);
    });

    it("does not go on claiming the page is up to date after a second refusal", async () => {
      // `setRefreshed(null)` at the top of the save handler is the only thing
      // clearing the notice, and mutation showed deleting it leaves the suite
      // green while a second refusal shows a false all-clear with the refresh
      // button gone. Cleared where the action STARTS rather than on isError
      // falling, because a save that succeeds unmounts this form and one that
      // fails never lets isError go false.
      let creates = 0;
      stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        return creates === 0
          ? jsonResponse(report)
          : jsonResponse({ ...report, revision: 8 });
      });
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");
      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      await screen.findByText(/this page is up to date now/i);

      // Refused a second time. Somebody else got in again between the refresh
      // and the retry, which is exactly the case the notice must not survive.
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await waitFor(() => expect(creates).toBe(2));

      expect(
        screen.queryByText(/this page is up to date now/i),
      ).not.toBeInTheDocument();
      // And the way out is offered again rather than left off the screen.
      expect(
        screen.getByRole("button", { name: /load the latest version/i }),
      ).toBeInTheDocument();
    });

    it("does not report a failure when a save elsewhere cancels the refresh", async () => {
      // THE SECOND CONSUMER of `refetchReport`, and its outcome CHANGED. A
      // refresh cancelled by a write on the same page used to settle "server"
      // and now settles "done", because the report the refresh wanted is
      // arriving by that write rather than by its own request. Every other test
      // of that behaviour renders section editors; this path is the add form's,
      // and it reads only resolve against reject, so nothing else covers it.
      //
      // The cancel is staged through the query client with the same two calls
      // `useCommitOwnWrite` makes, in the same order. Driving a real second
      // editor would test that editor's wiring rather than this form's.
      let creates = 0;
      let gets = 0;
      let release!: (value: Response) => void;
      const held = new Promise<Response>((resolve) => {
        release = resolve;
      });
      stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        gets += 1;
        return gets === 1 ? jsonResponse(report) : held;
      });
      const user = userEvent.setup();
      const { queryClient } = renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");

      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      await waitFor(() => expect(gets).toBe(2));

      // Somebody's save lands while the refresh is still out.
      const queryKey = getGetReportQueryKey(report.id);
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, { ...report, revision: 9 });

      // The refresh is DONE, not failed, and the form still holds what the PM
      // typed so the retry saves it.
      expect(
        await screen.findByText(/this page is up to date now/i),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/could not load the latest version/i),
      ).not.toBeInTheDocument();
      expect(screen.getByLabelText(/^title$/i)).toHaveValue("Missing handrail");
      // And no request of its own went out to discover that.
      expect(gets).toBe(2);
      expect(creates).toBe(1);

      release(jsonResponse(report));
      // FLUSHED, then asserted. `waitFor` runs its callback before it starts
      // polling, so a count that is already right passes at t=0 and proves
      // nothing about what the released response goes on to do.
      await new Promise((r) => setTimeout(r, 0));
      expect(gets).toBe(2);
    });

    it("says it is the connection, not the server, when the phone is offline", async () => {
      // The offline branch of the refresh. Without this the two causes are
      // untested against each other and collapsing them to one constant is
      // invisible, which throws away the whole reason refetchReport captures
      // onlineManager.isOnline() at the decision point: telling a PM on full
      // bars to check their signal is a defect this file has already paid for.
      let creates = 0;
      stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        return creates === 0
          ? jsonResponse(report)
          : errorResponse(500, "upstream");
      });
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");

      onlineManager.setOnline(false);
      try {
        await user.click(
          screen.getByRole("button", { name: /load the latest version/i }),
        );
        expect(
          await screen.findByText(/you appear to be offline/i),
        ).toBeInTheDocument();
        // And it must NOT blame the server, which points at the wrong fix.
        expect(
          screen.queryByText(/try again in a moment/i),
        ).not.toBeInTheDocument();
      } finally {
        onlineManager.setOnline(true);
      }
    });

    it("does not drag focus off a field the PM went back to", async () => {
      // The fields stay editable during the refresh on purpose. Moving focus to
      // the completion notice unconditionally yanks a caret out of a
      // description mid-sentence, on a phone, which is the failure this file
      // spends most of its focus handling avoiding.
      //
      // THE REFRESH IS HELD, and that is the whole test rather than a detail.
      // With a stub that answers immediately the refresh finishes before the PM
      // can move anywhere, the click below then puts focus back on the field
      // itself, and the assertion passes against code that steals focus every
      // time. Measured: the first version of this test did exactly that and
      // could not see the defect it was written for.
      let release: (r: Response) => void = () => {};
      const held = new Promise<Response>((resolve) => {
        release = resolve;
      });
      let creates = 0;
      let gets = 0;
      const fetchStub = stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        gets += 1;
        return creates > 0 && gets > 1 ? held : jsonResponse(report);
      });
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");

      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );
      // The PM goes back to their text while it is still running.
      const description = screen.getByLabelText(/deficiency/i);
      await user.click(description);
      expect(document.activeElement).toBe(description);

      // Only now does it land.
      release(jsonResponse({ ...report, revision: 8 }));

      const notice = await screen.findByText(/this page is up to date now/i);

      // The focus move lives in a passive effect, and findByText resolves as
      // soon as the TEXT is in the document, which is a commit earlier. Without
      // giving that effect a turn this assertion wins the race and passes while
      // the caret is thrown away a tick later. Measured: mutating the guard to
      // always steal focus left this test green until this wait existed.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      // Still theirs. Asserted against the ELEMENT, not against "not body":
      // focused body and nothing focused both read as body, so that comparison
      // would pass while the caret was thrown away.
      expect(document.activeElement).toBe(description);
      expect(document.activeElement).not.toBe(notice);
      expect(fetchStub.calls.length).toBeGreaterThan(0);
    });

    it("names the cause when the refresh itself cannot land", async () => {
      // A refused save and a failed refresh are the same jobsite moment: the
      // connection that dropped the save is the one being asked to fetch. The
      // PM has to be told the page did NOT catch up, or they tap Add finding
      // and are refused a second time with no idea why.
      let creates = 0;
      const fetchStub = stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) return noSuggestions();
          creates += 1;
          return errorResponse(409, "This report changed");
        }
        return creates === 0
          ? jsonResponse(report)
          : errorResponse(500, "upstream");
      });
      const user = userEvent.setup();
      renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await screen.findByRole("alert");

      await user.click(
        screen.getByRole("button", { name: /load the latest version/i }),
      );

      await screen.findByText(/could not load the latest version/i);
      // The claim it must NOT make. Saying the page is up to date after a failed
      // fetch is the defect the editor's own conflict panel was built to avoid.
      expect(
        screen.queryByText(/this page is up to date now/i),
      ).not.toBeInTheDocument();
      // Still offered, because a failed refresh is worth another tap.
      expect(
        screen.getByRole("button", { name: /load the latest version/i }),
      ).toBeInTheDocument();
      expect(fetchStub.calls.length).toBeGreaterThan(0);
    });

    it("sends the revision as of now, not as of the tap that started the check", async () => {
      // The second cause on this card, found by the cross-model review of
      // 86bbfrttr. The spelling check runs on an eight second deadline and the
      // create fires when it resolves. The DRAFT was already re-read there and
      // the report was not, so a colleague saving during those seconds made the
      // token stale and the server refused a finding that cannot overwrite
      // anything.
      //
      // Driven by holding the check open, moving the report underneath it, and
      // only then letting it answer.
      let releaseProofread: (r: Response) => void = () => {};
      const held = new Promise<Response>((resolve) => {
        releaseProofread = resolve;
      });
      let proofreadStarted = false;
      const fetchStub = stubFetch((url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          if (isProofread(url)) {
            proofreadStarted = true;
            return held;
          }
          return jsonResponse({ ...report, revision: 9 });
        }
        // Once the check is in flight, every GET serves the moved report.
        return jsonResponse(
          proofreadStarted ? { ...report, revision: 8 } : report,
        );
      });

      const user = userEvent.setup();
      const { queryClient } = renderInPage(<LiveAdd />);
      await user.click(screen.getByRole("button", { name: /add finding/i }));
      await fillRequired(user);
      await user.click(
        screen.getAllByRole("button", { name: /add finding/i })[0],
      );
      await waitFor(() => expect(proofreadCall(fetchStub)).toBeDefined());

      // The report genuinely moves while the check is open, and the component
      // genuinely re-renders with it. Waited on the CACHE rather than on a
      // request, because a recorded GET only means the request left.
      await queryClient.refetchQueries({
        queryKey: getGetReportQueryKey(report.id),
      });
      await waitFor(() =>
        expect(
          queryClient.getQueryData<Report>(getGetReportQueryKey(report.id))
            ?.revision,
        ).toBe(8),
      );

      releaseProofread(noSuggestions());
      await waitFor(() => expect(postCall(fetchStub)).toBeDefined());

      // 8, the revision as of the render the create fired from. 7 is the value
      // closed over when the button was tapped, and it is what shipped.
      expect(postCall(fetchStub)!.form?.expected_revision).toBe("8");
    });
  });

  it("omits the photo field entirely when none was picked", async () => {
    const fetchStub = arrange();
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());

    // Not the string "null". The generated client appends anything that is not
    // undefined, so a null photo would arrive as a four-character file.
    expect(postCall(fetchStub)!.form).not.toHaveProperty("photo");
  });

  it("shows the picked photo and lets it be removed again", async () => {
    arrange();
    const user = await openForm();
    await user.upload(screen.getByLabelText(/photo/i), photoFile("gap.jpg"));

    // The filename is shown as text a person can read, so they can tell they
    // picked the right one of forty near-identical jobsite photos.
    expect(await screen.findByText("gap.jpg")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /remove photo/i }));
    expect(screen.queryByText("gap.jpg")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/photo/i)).toBeInTheDocument();
  });

  it("refuses an oversized photo before the upload, naming the size", async () => {
    const fetchStub = arrange();
    const user = await openForm();
    await fillRequired(user);
    // 26MB, just over the server's limit. Catching it here rather than after
    // the upload is the difference between a message now and a message in
    // ninety seconds on jobsite cellular.
    await user.upload(
      screen.getByLabelText(/photo/i),
      photoFile("huge.jpg", "image/jpeg", 26 * 1024 * 1024),
    );

    expect(
      await screen.findByText(/26\.0\s?MB; the limit is 25\s?MB/i),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    ).not.toHaveAttribute("disabled");
    expect(postCall(fetchStub)).toBeUndefined();
  });

  it("keeps the typed finding when the save fails", async () => {
    const fetchStub = arrange(() => errorResponse(500));
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /your finding is still here/i,
    );
    // The text itself, still in the field. A PM on bad LTE must not lose the
    // paragraph they just typed along with the request.
    expect(screen.getByLabelText(/^title$/i)).toHaveValue("Missing handrail");
    expect(postCall(fetchStub)).toBeDefined();
  });

  it("says something different, and actionable, on a conflict", async () => {
    arrange(() => errorResponse(409, "This report changed"));
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    // A 409 is not a failure the PM caused and retrying blindly will not fix
    // it, so the words have to differ from the generic error above.
    expect(alert).toHaveTextContent(
      /this report changed while you were writing/i,
    );
    expect(alert).toHaveTextContent(/nothing was saved/i);

    // NEVER "reload the page" again. Card 86bbfru0b: a reload keeps the words,
    // because they are stashed, and drops the PHOTO, because a File cannot go
    // into sessionStorage. That instruction sent a PM standing in front of a
    // defect back to photograph it a second time. Asserted as an absence on the
    // whole document rather than on the alert, so moving the sentence somewhere
    // else on the form does not satisfy it.
    expect(screen.queryByText(/reload the page/i)).not.toBeInTheDocument();

    // The remedy is the in-place refresh the edit path already offers.
    expect(
      screen.getByRole("button", { name: /load the latest version/i }),
    ).toBeInTheDocument();
    // But still no "their version" panel: the finding does not exist yet, so
    // there is nothing of theirs to compare against.
    expect(
      screen.queryByRole("button", { name: /load their version/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Their version")).not.toBeInTheDocument();
  });

  // Regression: ISSUE-002 - the server's photo rejection was replaced with
  // "you can try again", advice that cannot work.
  // Found by /qa on 2026-08-05.
  //
  // This is the one failure on this form the PM can actually fix, and the only
  // one this client cannot describe itself: no browser decodes HEIC, an iPhone
  // shoots HEIC by default, so whether a file is a readable image is a fact only
  // the server has. It answers with a sentence written for a PM, and that
  // sentence used to be discarded.
  // The default is the sentence the server ACTUALLY produces for the case an
  // iPhone produces: a file labelled with a format we take whose bytes do not
  // decode. It used to default to the pre-86bb9ap6n sentence, which pairs a
  // claimed `image/heic` with "JPEG, PNG and HEIC are accepted" and is now
  // unreachable for any input, so this file was pinning a response that cannot
  // happen. Raised by the api-contract specialist.
  const rejectPhoto = (
    message = 'That photo could not be opened. It arrived as "image/heic", which is a format we accept, but the file itself did not decode, so it may be damaged or only partly uploaded.',
  ) =>
    arrange(() =>
      jsonResponse(
        { error: message, code: "photo_not_readable" },
        { status: 400 },
      ),
    );

  it("shows the server's own wording when it is the photo that was rejected", async () => {
    rejectPhoto();
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    // Read through the photo control's description rather than by role: card
    // 86bb9ap6n moved focus here and dropped the live region on this branch.
    await waitFor(() => expect(photoControl()).toHaveFocus());
    const alert = describedMessage(photoControl());
    expect(alert).toHaveTextContent(/did not decode/i);
    // The generic line must be gone, not merely joined. "Try again" alongside
    // "this file cannot be read" still sends the PM back round the loop.
    expect(alert).not.toHaveTextContent(/you can try again/i);
    // And the diagnosis has to come with the remedy. Once a photo is attached
    // the file input is unmounted, so "attach a different one" is not something
    // the PM can work out from the screen. No direction word: the photo control
    // is the first field and this box renders after all six.
    expect(alert).toHaveTextContent(
      /remove the photo and attach a different one/i,
    );
  });

  it("renders the OTHER branch of the server's wording too", async () => {
    // A claim the server does not accept gets the formats list, and that is the
    // only sentence that carries it. Kept as its own case so the client is
    // pinned against both shapes the server can produce rather than one.
    rejectPhoto(
      'That file could not be opened as a photo. It arrived as "application/zip". JPEG, PNG and HEIC are accepted.',
    );
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(photoControl()).toHaveFocus());
    expect(describedMessage(photoControl())).toHaveTextContent(
      /JPEG, PNG and HEIC are accepted/i,
    );
  });

  // The gate is the server's `code`, and this is what proves it, because it is
  // the case every weaker version of the gate got wrong. A photo IS attached
  // and the request still failed for a reason that has nothing to do with it:
  // `Invalid report ID` on this route, or a multer failure surfacing
  // `err.message` as raw library prose. Gating on "the request had a photo"
  // would render that message and send the PM off to replace a photo that was
  // never the problem. Raised in review on PR #45.
  it("keeps plain English for a 400 that is not flagged as a photo rejection", async () => {
    arrange(() => jsonResponse({ error: "Unexpected field" }, { status: 400 }));
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/your finding is still here/i);
    expect(alert).not.toHaveTextContent(/unexpected field/i);
    // And no instruction to go and change a photo that was never at fault.
    expect(alert).not.toHaveTextContent(/remove the photo below/i);
  });

  // `??` only catches null and undefined, so without the empty check a 400
  // carrying a blank message renders an empty amber box and suppresses the
  // fallback: strictly worse than the sentence it replaced.
  it("falls back to plain English when the 400 message is blank", async () => {
    rejectPhoto("   ");
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/your finding is still here/i);
    expect(alert.textContent?.trim()).not.toBe("");
  });

  // The MIME type inside that message is client-supplied, so its length is not
  // something the server bounds. Nothing else pins the cap or the ellipsis.
  it("truncates a 400 message that runs long, and marks it", async () => {
    rejectPhoto(
      `That file is not a photo this server can read (received "${"x".repeat(500)}").`,
    );
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(photoControl()).toHaveFocus());
    const alert = describedMessage(photoControl());
    const rejection = alert.querySelector("p")!.textContent!;
    expect(rejection).toHaveLength(300);
    expect(rejection.endsWith("…")).toBe(true);
  });

  // The most common 400 on this API, kept as its own case because it is the one
  // a reader would expect to leak. It carries no code, so it falls back, and it
  // should: it describes a bug in this client, not anything a PM in a half-built
  // warehouse can do something about.
  it("falls back to plain English when the 400 only says the body was invalid", async () => {
    arrange(() =>
      jsonResponse({ error: "Invalid request body" }, { status: 400 }),
    );
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/your finding is still here/i);
    expect(alert).not.toHaveTextContent(/invalid request body/i);
  });

  // A 500 on this API is deliberately opaque: a JSON error-contract middleware
  // exists so `err.message` never crosses the wire (CLAUDE.md). If one ever
  // carries a message anyway, it is not for a PM to read.
  it("does not repeat a server message that came with a 500", async () => {
    arrange(() =>
      jsonResponse({ error: "ECONNREFUSED 10.0.0.4:5432" }, { status: 500 }),
    );
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/your finding is still here/i);
    expect(alert).not.toHaveTextContent(/ECONNREFUSED/);
  });

  it("closes and clears itself after a successful add", async () => {
    arrange();
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() =>
      expect(screen.queryByLabelText(/^title$/i)).not.toBeInTheDocument(),
    );
    // Reopening must not resurrect the finding that was just saved, which is
    // how a PM ends up adding the same thing twice.
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    expect(screen.getByLabelText(/^title$/i)).toHaveValue("");
  });

  it("disables the controls while the add is in flight and says so", async () => {
    // Never settles, so the pending state is one the component actually reaches
    // rather than a prop set by a mock.
    // The spelling check answers, the CREATE is what never settles. Without
    // routing them apart this hangs on "Checking…" and never reaches the state
    // the test is about.
    stubFetch((url, init) => {
      if ((init?.method ?? "GET") !== "POST") return jsonResponse(report);
      return isProofread(url) ? noSuggestions() : pendingForever();
    });
    const user = await openForm();
    await fillRequired(user);

    const save = screen.getAllByRole("button", { name: /add finding/i })[0];
    await user.click(save);

    expect(await screen.findByText(/adding…/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^title$/i)).toBeDisabled();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeDisabled();
  });
});

describe("AddFindingSection, photo preview memory", () => {
  it("releases every object URL it creates", async () => {
    // An object URL pins the entire file in memory until it is revoked, and
    // these are multi-megabyte photos straight off a phone camera. A test that
    // only asserted the <img> rendered would pass just as happily against a
    // component that leaked one file per preview for the life of the tab.
    const live = (globalThis as { __liveObjectUrls?: ReadonlySet<string> })
      .__liveObjectUrls;
    expect(
      live,
      "the jsdom object-URL shim in setup.ts is missing",
    ).toBeDefined();

    arrange();
    const user = await openForm();
    const before = live!.size;

    await user.upload(screen.getByLabelText(/photo/i), photoFile("a.jpg"));
    await screen.findByText("a.jpg");
    expect(live!.size).toBe(before + 1);

    // Swapping the photo has to release the first one, not just stop pointing
    // at it.
    await user.click(screen.getByRole("button", { name: /remove photo/i }));
    await user.upload(screen.getByLabelText(/photo/i), photoFile("b.jpg"));
    await screen.findByText("b.jpg");
    expect(live!.size).toBe(before + 1);

    await user.click(screen.getByRole("button", { name: /remove photo/i }));
    await waitFor(() => expect(live!.size).toBe(before));
  });
});

describe("FindingEditor, a finding with no timestamp", () => {
  it("does not leave the sentence dangling after 'at'", async () => {
    // A manual finding has no moment in the video. Interpolating null renders
    // "Editing finding #1 at " with the preposition hanging: React drops the
    // null, TypeScript is satisfied, and the only symptom is a sentence that
    // stops mid-thought. Asserted on the rendered TEXT rather than on the prop,
    // because the prop was always correct.
    const manual = {
      id: 91,
      display_order: 1,
      timestamp: null,
      title: "Missing handrail",
      location: "Mezzanine stair",
      description: "No handrail on the east stair.",
      status: "NOT READY" as const,
      trade: null,
      screenshot_url: null,
      added_on: "2026-08-07",
      screenshot_rotation: 0 as const,
      frames: {
        available: false as const,
        count: 0 as const,
        reason: "never_captured" as const,
      },
    };
    arrange();
    const user = userEvent.setup();
    renderInPage(
      <FindingEditor
        report={{ ...report, findings: [manual] }}
        finding={manual}
      >
        <div />
      </FindingEditor>,
    );
    await user.click(screen.getByRole("button", { name: /edit finding/i }));

    const heading = await screen.findByText(/editing finding/i);
    expect(heading).toHaveTextContent("Editing finding #1");
    expect(heading.textContent).not.toMatch(/\bat\s*$/);
    expect(heading.textContent).not.toMatch(/null/);
  });

  it("still shows the timestamp when there is one", async () => {
    // The other half. Without this, deleting the timestamp from the heading
    // entirely would satisfy the test above.
    const fromVideo = {
      id: 92,
      display_order: 2,
      timestamp: "01:23",
      title: "Cracked slab",
      location: "East bay",
      description: "Hairline crack.",
      status: "NOT READY" as const,
      trade: null,
      screenshot_url: null,
      added_on: "2026-08-07",
      screenshot_rotation: 0 as const,
      frames: {
        available: false as const,
        count: 0 as const,
        reason: "never_captured" as const,
      },
    };
    arrange();
    const user = userEvent.setup();
    renderInPage(
      <FindingEditor
        report={{ ...report, findings: [fromVideo] }}
        finding={fromVideo}
      >
        <div />
      </FindingEditor>,
    );
    await user.click(screen.getByRole("button", { name: /edit finding/i }));

    expect(await screen.findByText(/editing finding/i)).toHaveTextContent(
      "Editing finding #2 at 01:23",
    );
  });
});

describe("AddFindingSection, a photo the browser cannot decode", () => {
  it("shows a placeholder instead of a blank box, and still uploads the file", async () => {
    // Chrome and Firefox have no HEIC decoder, so <img src=blob:...> for an
    // iPhone photo yields a 64x64 blank box. Live QA measured it: naturalWidth
    // 0 for a HEIC and 300 for a JPEG, in real Chromium, everything else
    // identical. Every test passed either way, because jsdom decodes nothing
    // and the component takes the same code path.
    //
    // A blank box tells a PM standing on a jobsite that their photo is broken.
    // It is not: the server converts it, and it appears in the report and the
    // PDF. Only the preview cannot be drawn.
    const fetchStub = arrange();
    const user = await openForm();
    await fillRequired(user);
    await user.upload(
      screen.getByLabelText(/photo/i),
      new File([new Uint8Array(64)], "IMG_4471.HEIC", { type: "image/heic" }),
    );

    const img = await screen
      .findByRole("presentation", { hidden: true })
      .catch(() => null);
    const preview = img ?? document.querySelector("img[src^='blob:']");
    expect(preview, "no preview element rendered at all").toBeTruthy();

    // jsdom never loads an image, so the failure is simulated the way the
    // browser reports it.
    fireEvent.error(preview as HTMLImageElement);

    expect(document.querySelector("img[src^='blob:']")).toBeNull();
    expect(
      screen.getByTitle(/cannot preview this format/i),
    ).toBeInTheDocument();
    // The filename is still there, so the PM can tell they picked the right one.
    expect(screen.getByText("IMG_4471.HEIC")).toBeInTheDocument();

    // And crucially the file still goes up. The preview failing must not stop
    // the upload, which is the whole reason the server does the conversion.
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    expect(postCall(fetchStub)!.form?.photo).toMatchObject({
      filename: "IMG_4471.HEIC",
    });
  });
});

// The spelling check on a hand-written finding. Card 86bb0vkb3, scope decided
// by the client as NEW text only with the PM confirming every change.
//
// The assertions here read the body of the CREATE, not just that a POST
// happened, for the same reason the photo tests do. "A suggestion was accepted"
// and "the accepted suggestion reached the server" are different claims, and
// only the second one is the feature.

const suggestion = (over: Partial<Record<string, unknown>> = {}) => ({
  field: "title",
  before: "prose",
  after: "propose",
  offset: 0,
  context_before: "",
  context_after: " new handrail",
  reason: "spelling",
  ...over,
});

const withSuggestions = (...edits: unknown[]) =>
  arrange(
    () => jsonResponse({ ...report, revision: 8 }),
    () => jsonResponse({ edits, truncated: false }),
  );

const fillTitle = async (
  user: ReturnType<typeof userEvent.setup>,
  title: string,
) => {
  await user.clear(screen.getByLabelText(/^title$/i));
  await user.type(screen.getByLabelText(/^title$/i), title);
  await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
  await user.type(screen.getByLabelText(/deficiency/i), "No handrail.");
};

describe("AddFindingSection, spelling check", () => {
  it("saves in one tap when there is nothing to suggest", async () => {
    const fetchStub = arrange();
    const user = await openForm();
    await fillRequired(user);

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    // The common case must not cost a second tap. The check happened AND the
    // create happened, from one press.
    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    expect(proofreadCall(fetchStub)).toBeDefined();
    expect(
      screen.queryByText(/suggested corrections/i),
    ).not.toBeInTheDocument();
  });

  it("sends the text the PM typed, and only the fields they filled in", async () => {
    const fetchStub = arrange();
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(proofreadCall(fetchStub)).toBeDefined());
    const body = JSON.parse(String(proofreadCall(fetchStub)!.body));
    expect(body).toEqual({
      title: "Missing handrail",
      location: "Mezzanine stair",
      description: "No handrail on the east stair.",
    });
    // `trade` was left blank, so it is absent rather than an empty string the
    // server would have to special-case.
    expect(body).not.toHaveProperty("trade");
  });

  it("does not save on the tap that produces suggestions", async () => {
    const fetchStub = withSuggestions(suggestion());
    const user = await openForm();
    await fillTitle(user, "prose new handrail");

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    expect(
      await screen.findByText(/suggested corrections/i),
    ).toBeInTheDocument();
    // Nothing is written until the PM has decided. This is the whole of Option 1.
    expect(postCall(fetchStub)).toBeUndefined();
  });

  it("saves the ORIGINAL text when the PM does not accept the suggestion", async () => {
    const fetchStub = withSuggestions(suggestion());
    const user = await openForm();
    await fillTitle(user, "prose new handrail");

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    // Byte for byte as typed. A default of "accept" would make this "propose".
    expect(postCall(fetchStub)!.form?.title).toBe("prose new handrail");
  });

  it("saves the CORRECTED text when the PM accepts it", async () => {
    const fetchStub = withSuggestions(suggestion());
    const user = await openForm();
    await fillTitle(user, "prose new handrail");

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);
    await user.click(screen.getByRole("button", { name: /use this change/i }));
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    // THE ordering test. setDraft is asynchronous, so a handler that called
    // setDraft(applied) and then mutate(save.patch) would post "prose new
    // handrail" here and every other assertion in this file would still pass.
    expect(postCall(fetchStub)!.form?.title).toBe("propose new handrail");
  });

  it("applies only the suggestions that were accepted", async () => {
    const fetchStub = withSuggestions(
      suggestion(),
      suggestion({
        field: "location",
        before: "Mezanine",
        after: "Mezzanine",
        context_before: "",
        context_after: " stair",
      }),
    );
    const user = await openForm();
    await user.type(screen.getByLabelText(/^title$/i), "prose new handrail");
    await user.type(screen.getByLabelText(/^location$/i), "Mezanine stair");
    await user.type(screen.getByLabelText(/deficiency/i), "No handrail.");

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);
    // Accept the second only.
    await user.click(
      screen.getAllByRole("button", { name: /use this change/i })[1],
    );
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    expect(postCall(fetchStub)!.form?.title).toBe("prose new handrail");
    expect(postCall(fetchStub)!.form?.location).toBe("Mezzanine stair");
  });

  it("saves as typed and says so when the check is unavailable", async () => {
    const fetchStub = arrange(
      () => jsonResponse({ ...report, revision: 8 }),
      () => errorResponse(503, "Could not check the text"),
    );
    const user = await openForm();
    await fillRequired(user);

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    // Fail open: the finding is recorded. A spellchecker never stops a PM
    // writing down what they saw on a site.
    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    expect(postCall(fetchStub)!.form?.title).toBe("Missing handrail");
    // And the PM is TOLD, because "checked, nothing wrong" and "not checked"
    // must not look identical.
    expect(
      await screen.findByText(/spelling check did not run/i),
    ).toBeInTheDocument();
  });

  it("throws the suggestions away when the PM edits the text", async () => {
    withSuggestions(suggestion());
    const user = await openForm();
    await fillTitle(user, "prose new handrail");

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);

    await user.type(screen.getByLabelText(/^location$/i), " east");

    // Asserted on the PANEL BEING GONE, not on a later request body. The
    // apply-time re-verify would also drop these edits, so an assertion on the
    // request passes even when this discard is broken, and the PM would be
    // looking at changes to text they had already rewritten.
    await waitFor(() =>
      expect(
        screen.queryByText(/suggested corrections/i),
      ).not.toBeInTheDocument(),
    );
  });

  it("keeps the fields editable and Cancel live while the check runs", async () => {
    arrange(
      () => jsonResponse({ ...report, revision: 8 }),
      () => pendingForever(),
    );
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    expect(await screen.findByText(/checking…/i)).toBeInTheDocument();
    // A PM standing in a warehouse who spots a wrong location must be able to
    // fix it, and to back out. Freezing the form for up to eight seconds to
    // protect an offset is the wrong trade; discard-on-change covers it.
    expect(screen.getByLabelText(/^location$/i)).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /cancel/i })).not.toBeDisabled();
  });

  it("refuses a suggestion that would push the field over its limit", async () => {
    const long = "x".repeat(195);
    const fetchStub = arrange(
      () => jsonResponse({ ...report, revision: 8 }),
      () =>
        jsonResponse({
          edits: [
            {
              field: "title",
              before: "xxxxx",
              after: "y".repeat(20),
              offset: 0,
              context_before: "",
              context_after: "",
            },
          ],
          truncated: false,
        }),
    );
    const user = await openForm();
    await fillTitle(user, long);

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);

    const use = screen.getByRole("button", { name: /use this change/i });
    expect(use).toBeDisabled();
    // Disabled is not enough on its own. Every disabled control in this file
    // states why, because otherwise a PM taps it twice and retypes the field.
    expect(screen.getByText(/the limit is 200/i)).toBeInTheDocument();
    expect(postCall(fetchStub)).toBeUndefined();
  });
  it("saves what the PM typed DURING the check, not what they had at the tap", async () => {
    // The fields stay editable while the check runs, on purpose, so the draft
    // can move underneath an in-flight request. A handler that posts the
    // `save.patch` captured at the tap silently replaces the PM's newest text
    // with what they had a few seconds earlier. Found by codex, not by any of
    // the tests above, because none of them types during the check.
    let release!: (r: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchStub = arrange(
      () => jsonResponse({ ...report, revision: 8 }),
      () => held,
    );
    const user = await openForm();
    await fillRequired(user);

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/checking…/i);

    await user.type(screen.getByLabelText(/^title$/i), " east");
    release(jsonResponse({ edits: [], truncated: false }));

    await waitFor(() => expect(postCall(fetchStub)).toBeDefined());
    expect(postCall(fetchStub)!.form?.title).toBe("Missing handrail east");
  });

  it("refuses a second suggestion that only busts the limit once the first is accepted", async () => {
    // The cumulative rule, which is the stated reason this check lives on the
    // client at all. Each edit fits on its own; together they do not. A
    // per-edit check satisfies the single-suggestion test above just as well,
    // so without this one that whole justification is unasserted.
    // 4990 characters total: "aaaaa bbbbb " is 12. Either edit adds 6 (a
    // 5-character span becomes 11), so one lands on 4996 and both on 5002.
    const filler = "c".repeat(FIELD_LIMITS.description - 22);
    const description = `aaaaa bbbbb ${filler}`;
    const grow = (before: string, offset: number) => ({
      field: "description",
      before,
      after: before[0].repeat(11),
      offset,
      context_before: "",
      context_after: "",
    });
    const fetchStub = arrange(
      () => jsonResponse({ ...report, revision: 8 }),
      () =>
        jsonResponse({
          edits: [grow("aaaaa", 0), grow("bbbbb", 6)],
          truncated: false,
        }),
    );
    const user = await openForm();
    await user.type(screen.getByLabelText(/^title$/i), "Missing handrail");
    await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
    fireEvent.change(screen.getByLabelText(/deficiency/i), {
      target: { value: description },
    });

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);

    // Matches both labels: accepting one flips its text to "Using the change",
    // so a query for only the unaccepted wording silently returns a shorter
    // array and the second assertion would read undefined.
    const toggles = () =>
      screen.getAllByRole("button", { name: /(use|using) (this|the) change/i });

    // Either one alone fits.
    expect(toggles()[0]).not.toBeDisabled();
    expect(toggles()[1]).not.toBeDisabled();

    await user.click(toggles()[0]);

    // Now the second would push the field over, so it is refused WITH a reason.
    await waitFor(() => expect(toggles()[1]).toBeDisabled());
    expect(screen.getByText(/the limit is 5000/i)).toBeInTheDocument();
    expect(postCall(fetchStub)).toBeUndefined();
  });

  it("does not apply an accepted change twice when the first save fails", async () => {
    // The retry path. A failed create used to leave the panel in `reviewing`,
    // so the PM following this form's own "you can try again" advice re-ran
    // applyEdits over text that already carried the correction. For any
    // replacement that starts with what it replaced, which is every plural and
    // suffix fix, the re-verify passes a SECOND time and the finding saves
    // doubly corrected with text the PM never typed.
    let attempt = 0;
    let checks = 0;
    const fetchStub = arrange(
      () => {
        attempt += 1;
        return attempt === 1
          ? errorResponse(500, "boom")
          : jsonResponse({ ...report, revision: 8 });
      },
      () => {
        // Suggestions on the FIRST check only. The re-check after the failed
        // save sees already-corrected text, which is what a real model would
        // find nothing wrong with.
        checks += 1;
        return checks === 1
          ? jsonResponse({
              edits: [
                {
                  field: "title",
                  before: "outlet",
                  after: "outlets",
                  offset: 6,
                  context_before: "Three ",
                  context_after: " missing",
                },
              ],
              truncated: false,
            })
          : noSuggestions();
      },
    );
    const user = await openForm();
    await user.type(screen.getByLabelText(/^title$/i), "Three outlet missing");
    await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
    await user.type(screen.getByLabelText(/deficiency/i), "No handrail.");

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    await screen.findByText(/suggested corrections/i);
    await user.click(screen.getByRole("button", { name: /use this change/i }));
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    // First create fails. The panel must be gone, so the retry is a plain save.
    await screen.findByText(/did not save/i);
    expect(
      screen.queryByText(/suggested corrections/i),
    ).not.toBeInTheDocument();

    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    await waitFor(() => expect(attempt).toBe(2));
    const bodies = fetchStub.calls
      .filter((c) => c.method === "POST" && !isProofread(c.url))
      .map((c) => c.form?.title);
    // Never "outletss".
    expect(bodies).toEqual(["Three outlets missing", "Three outlets missing"]);
  });
});

/**
 * Card 86bb9ap6n. What a PM sees and hears when the server refuses their photo.
 *
 * The message itself already survives (card 86bb0vk99). What did not was
 * everything around it: the box was styled as a caution rather than a stop, the
 * reason was unreachable once focus had moved on, and on a 390px screen it
 * rendered below all six fields while the control that fixes it is the first
 * one, with nothing bringing the PM back to it.
 */
describe("AddFindingSection, a photo the server refuses", () => {
  const REJECTION =
    'That photo could not be opened. It arrived as "image/heic", which is a format we accept, but the file itself did not decode, so it may be damaged or only partly uploaded.';

  const rejectAndSubmit = async () => {
    arrange(() =>
      jsonResponse(
        { error: REJECTION, code: "photo_not_readable" },
        { status: 400 },
      ),
    );
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    return user;
  };

  it("puts the PM back on the control that fixes it", async () => {
    await rejectAndSubmit();
    // Focus, not scrollIntoView: it moves the viewport on a phone AND tells a
    // screen reader user where they now are. jsdom has no layout, so a scroll
    // assertion here could only ever check that a stub was called.
    await waitFor(() => expect(photoControl()).toHaveFocus());
  });

  it("makes the reason the description of that control", async () => {
    await rejectAndSubmit();
    await waitFor(() => expect(photoControl()).toHaveFocus());
    expect(describedMessage(photoControl())).toHaveTextContent(
      /did not decode/i,
    );
  });

  it("does not announce it twice, because focus moves to it", async () => {
    await rejectAndSubmit();
    await waitFor(() => expect(photoControl()).toHaveFocus());
    // The same correction as the two delete confirmations in this app: an
    // assertive region on top of a focus move either speaks twice or is cut off
    // by the move. The description carries it instead.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("is still reachable from the submit button after focus has moved on", async () => {
    await rejectAndSubmit();
    await waitFor(() => expect(photoControl()).toHaveFocus());
    // Tabbing back to "Add finding" must not announce a bare button with no
    // trace of why the last attempt failed.
    const submit = screen.getAllByRole("button", { name: /add finding/i })[0];
    expect(describedMessage(submit)).toHaveTextContent(/did not decode/i);
  });

  it("clears itself when the PM does what it asked", async () => {
    // The box tells the PM to remove the photo. Nothing used to clear the
    // mutation when the draft changed, so doing exactly that left the box on
    // screen, in the destructive palette, telling them to remove a photo that
    // was no longer attached, with the submit button still described by it and
    // no live region to say anything had changed. Raised by the design
    // specialist.
    const user = await rejectAndSubmit();
    await waitFor(() => expect(photoControl()).toHaveFocus());

    await user.click(photoControl());

    await waitFor(() =>
      expect(screen.queryByText(/did not decode/i)).not.toBeInTheDocument(),
    );
    // AND FOCUS LANDS SOMEWHERE. The button that was focused unmounts when the
    // photo goes, replaced by the file input, so without somewhere to send it
    // focus falls to <body> and a keyboard or screen reader user is dropped at
    // the top of the document having just followed the instruction they were
    // given.
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText(/photo/i)).toHaveFocus();
    // and the stale description goes with it, rather than pointing at a box
    // that is no longer rendered.
    expect(
      screen
        .getAllByRole("button", { name: /add finding/i })[0]
        .getAttribute("aria-describedby"),
    ).toBeNull();
  });

  it("does not drag focus back once the PM has moved on", async () => {
    // The effect is keyed on the rejection, not run on every render. Without
    // that key it re-focuses the photo control on each re-render while the box
    // is up, so a PM who tabs away and edits another field is yanked back to
    // the photo on the next keystroke. Mutating the dependency array away is
    // the edit this catches; the guard alone does not.
    const user = await rejectAndSubmit();
    await waitFor(() => expect(photoControl()).toHaveFocus());

    const title = screen.getByLabelText(/^title$/i);
    await user.click(title);
    await user.type(title, " east");

    expect(title).toHaveFocus();
    // and the box is still up, so this is not passing because the rejection
    // quietly went away.
    expect(screen.getByText(/did not decode/i)).toBeInTheDocument();
  });

  it("is styled as a stop, not as a caution", async () => {
    await rejectAndSubmit();
    await waitFor(() => expect(photoControl()).toHaveFocus());
    const box = describedMessage(photoControl());
    // This file already draws the line: amber where the PM can carry on, the
    // destructive palette where they must change something. A refused photo
    // cannot be retried as it is.
    expect(box.className).toMatch(/destructive/);
    expect(box.className).not.toMatch(/amber/);
  });

  it("leaves the conflict case alone: still a caution, still announced", async () => {
    // The other branch of the same box, pinned so the change above cannot
    // quietly restyle a conflict or take away its announcement. Nothing moves
    // focus here, so the live region is still the only thing that speaks.
    arrange(() =>
      jsonResponse({ error: "Report was modified" }, { status: 409 }),
    );
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      /this report changed while you were writing/i,
    );
    expect(alert.className).toMatch(/amber/);
    expect(alert.className).not.toMatch(/destructive/);
  });
});

/**
 * The other half of the palette rule, raised by codex against the first version
 * of the card 86bb9ap6n fix.
 *
 * That version coloured the box by asking "is this a conflict?", so every
 * non-conflict failure got the destructive palette, including a plain 500 whose
 * own copy says "you can try again". A retryable failure dressed as a hard stop
 * tells a PM to change something when the right move is to press the button
 * again. The question is "must the PM change the file", not "is this a
 * conflict", and only the photo refusal answers yes.
 */
describe("AddFindingSection, a save that simply failed", () => {
  it("stays a caution, and keeps its live region", async () => {
    arrange(() => jsonResponse({ error: "upstream" }, { status: 500 }));
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/you can try again/i);
    expect(alert.className).toMatch(/amber/);
    expect(alert.className).not.toMatch(/destructive/);
  });

  it("does not drag focus off the button the PM just pressed", async () => {
    // WITH A PHOTO ATTACHED, so the control the effect would move focus to
    // actually exists. The first version of this test submitted with no photo
    // and asserted the remove button was absent, which meant the ref was null
    // and no focus could move whatever the condition said. Measured: mutating
    // the effect to `if (isError)` AND to an unconditional focus() both left
    // the whole suite green. Raised by the testing specialist.
    arrange(() => jsonResponse({ error: "upstream" }, { status: 500 }));
    const user = await openForm();
    await fillRequired(user);
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    const submit = screen.getAllByRole("button", { name: /add finding/i })[0];
    await user.click(submit);
    await screen.findByRole("alert");

    // The target exists and focus still did not go to it.
    expect(photoControl()).toBeInTheDocument();
    expect(document.activeElement).toBe(submit);
  });

  it("does not steal focus before anything has failed", async () => {
    // The other mutant: an unconditional focus() in that effect runs on mount
    // and yanks a PM out of whatever field they are typing in. Nothing else in
    // the suite notices, because every other test either has no photo or has
    // already failed.
    arrange();
    const user = await openForm();
    await user.upload(screen.getByLabelText(/photo/i), photoFile());
    const title = screen.getByLabelText(/^title$/i);
    await user.click(title);

    expect(title).toHaveFocus();
    expect(photoControl()).not.toHaveFocus();
  });

  /**
   * One treatment for one fact, and the control carries it too.
   *
   * This notice said the same thing as every section's "Unsaved changes" badge
   * and said it in a plain paragraph, so a screen reader was told by one and not
   * the other. The name matters more than the notice: a live region inserted
   * already populated is the shape this app has measured as commonly silent on
   * iOS, and the button is what somebody actually reaches.
   */
  it("says a waiting finding in the button's own name, and announces it", async () => {
    stubFetch(() => jsonResponse(report));
    window.sessionStorage.setItem(
      draftKey(TEST_USER.id, report.id, "new-finding"),
      JSON.stringify({ title: "Half typed", location: "", description: "" }),
    );

    renderInPage(<AddFindingSection report={report} />);

    expect(
      await screen.findByRole("button", {
        name: "Add finding, unsaved finding waiting",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      /unsaved finding here/i,
    );
  });

  it("names the button plainly when nothing is waiting", async () => {
    stubFetch(() => jsonResponse(report));
    renderInPage(<AddFindingSection report={report} />);

    expect(
      await screen.findByRole("button", { name: "Add finding" }),
    ).toBeInTheDocument();
  });
});

/**
 * Card 86bbjteuk. Two taps to throw away a draft, the protocol every other
 * editor on this page has had since a mistap on the adjacent button discarded
 * one silently. This form was the only one without it.
 *
 * It matters on its own, before the rescue that prompted it: a PM who has
 * typed a paragraph and attached a photo can lose both to one press of a
 * control 8px from the one they wanted, with no finding deleted by anybody. It
 * matters more now, because text rescued from a deleted finding lands here.
 */
describe("AddFindingSection, discarding", () => {
  const cancel = () => screen.getByRole("button", { name: /^cancel$/i });
  const discard = () =>
    screen.getByRole("button", { name: /^discard changes$/i });

  it("keeps the text on the first tap and throws it away on the second", async () => {
    arrange();
    const user = await openForm();
    await fillRequired(user);

    await user.click(cancel());

    // Still open, still holding every word. The button changed its promise.
    expect(screen.getByLabelText(/deficiency/i)).toHaveValue(
      "No handrail on the east stair.",
    );
    expect(discard()).toBeInTheDocument();
    /**
     * SAID OUT LOUD, not only shown. A label and a colour changing are both
     * invisible to a screen reader, so without this the control silently
     * becomes destructive and the next press throws the draft away with
     * nothing having been announced. Scoped inside this form: `EditorActions`
     * renders the identical sentence, so a page-wide query would pass on a
     * form that says nothing at all.
     */
    expect(
      within(screen.getByRole("region", { name: /new finding/i })).getByRole(
        "alert",
      ),
    ).toHaveTextContent(/tap discard again to throw away your changes/i);

    await user.click(discard());

    expect(
      await screen.findByRole("button", { name: "Add finding" }),
    ).toBeInTheDocument();
  });

  it("still discards on ONE tap when there is nothing to lose", async () => {
    // The guard is `dirty`, not the button. A PM who opened the form and typed
    // nothing should not be asked to confirm throwing away nothing, and this
    // is the control that stops the test above passing on an unconditional
    // two-tap that would annoy everybody.
    arrange();
    const user = await openForm();

    await user.click(cancel());

    expect(
      await screen.findByRole("button", { name: "Add finding" }),
    ).toBeInTheDocument();
  });

  it("stops priming once the draft goes clean again", async () => {
    // A primed Discard left standing after the PM undid their own typing fires
    // on the NEXT single tap, which is the one-tap destroy this exists to
    // remove, arriving one step later.
    arrange();
    const user = await openForm();
    const box = screen.getByLabelText(/deficiency/i);
    await user.type(box, "Something");
    await user.click(cancel());
    expect(discard()).toBeInTheDocument();

    await user.clear(box);

    expect(
      await screen.findByRole("button", { name: /^cancel$/i }),
    ).toBeInTheDocument();
  });

  it("un-primes when the PM keeps working after the first tap", async () => {
    /**
     * THE DEFECT THE `set` RESET EXISTS FOR, and the "goes clean again" test
     * above cannot see it: that one clears the box, which flips `dirty` false
     * AND runs the edit path, so either reset alone satisfies it.
     *
     * Here the draft stays dirty throughout. Tap Cancel once (which is how a
     * PM aborts a spelling check), carry on typing, and the latch must be
     * gone. Left armed, the next single tap throws away everything they have
     * written since, with no confirmation at all.
     */
    arrange();
    const user = await openForm();
    await fillRequired(user);
    await user.click(cancel());
    expect(discard()).toBeInTheDocument();

    await user.type(screen.getByLabelText(/deficiency/i), " And no kickplate.");

    expect(
      await screen.findByRole("button", { name: /^cancel$/i }),
    ).toBeInTheDocument();
    // Still dirty, so this is not the `!dirty` reset answering for it.
    expect(screen.getByLabelText(/deficiency/i)).toHaveValue(
      "No handrail on the east stair. And no kickplate.",
    );
  });

  it("aborts a spelling check on the FIRST tap, not the second", async () => {
    /**
     * The half of the old behaviour that was easy to lose. Cancel is live
     * during the check on purpose: disabling it for up to eight seconds would
     * leave a PM who changed their mind unable to back out of a form they are
     * standing in a warehouse holding. Under two taps the priming press must
     * still stop the check, or that PM waits.
     */
    arrange(undefined, () => new Promise<Response>(() => {}));
    const user = await openForm();
    await fillRequired(user);
    await user.click(
      screen.getAllByRole("button", { name: /add finding/i })[0],
    );
    expect(await screen.findByText(/checking/i)).toBeInTheDocument();

    await user.click(cancel());

    // The check is off and the words are still here: one tap did the abort and
    // did NOT do the discard.
    await waitFor(() =>
      expect(screen.queryByText(/checking/i)).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText(/deficiency/i)).toHaveValue(
      "No handrail on the east stair.",
    );
    expect(discard()).toBeInTheDocument();
  });
});
