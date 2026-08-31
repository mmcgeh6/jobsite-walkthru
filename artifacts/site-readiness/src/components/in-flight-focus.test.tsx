import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  useGetReport,
  getGetReportQueryKey,
  getListProjectsQueryKey,
  getListReportOwnersQueryKey,
  type Finding,
  type Report,
} from "@workspace/api-client-react";
import {
  AddFindingSection,
  SummaryEditor,
  FindingEditor,
} from "./report-editors";
import { ReportFiltersBar } from "./report-filters";
import { EMPTY_FILTERS } from "@/lib/report-filters";
import {
  errorResponse,
  jsonResponse,
  pendingForever,
  renderSignedIn,
  stubFetch,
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

// What this file protects: a control never takes a PM's place away while it is
// working.
//
// THE DEFECT, and why it is worth its own file. A control that carries the
// `disabled` attribute cannot hold focus. So a button that switches itself off
// the instant it is pressed hands focus back to `<body>`, which on a phone or a
// screen reader drops the person at the top of the document, mid edit, for as
// long as the request runs. `retry-button.tsx` and `delete-report.tsx` already
// carry the fix and the reasoning; this file is the sweep that proves the four
// editors and the add form carry it too.
//
// THE ASSERTION IS "focus is ON the button", never "focus is not on body".
// `document.activeElement === document.body` is true for two different worlds,
// a deliberately focused body and nothing focused at all, so a test written
// against it passes on the broken build. Every assertion below names the
// element focus must be on.
//
// Following the harness rule in CLAUDE.md: global fetch is stubbed and
// everything above it runs for real, so `isPending` is a state these components
// genuinely reach rather than a prop a test sets.

const baseFinding: Finding = {
  id: 91,
  display_order: 1,
  timestamp: "00:42",
  title: "Slab edge undercut",
  location: "East bay",
  description: "The slab edge is undercut by roughly two inches.",
  status: "NOT READY",
  trade: "Concrete",
  screenshot_url: null,
  added_on: "2026-08-07",
  screenshot_rotation: 0 as const,
  // The state every report generated before alternate frames existed is in,
  // permanently: its walkthrough video was deleted within an hour, so the
  // frames can never be captured. Chosen as the fixture default deliberately,
  // because it is what most of the board holds and a fixture that quietly
  // assumed frames were available would test the rarer case.
  frames: {
    available: false as const,
    count: 0 as const,
    reason: "never_captured" as const,
  },
};

const baseReport: Report = {
  id: 5,
  project_id: 4,
  project_name: "Perry's - Katy",
  walkthrough_date: "January 15, 2026",
  summary: "The east bay slab is not cured.",
  overall_status: "NOT READY",
  findings: [baseFinding],
  action_items_for_gc: ["Cure the slab"],
  created_at: "2026-01-01T00:00:00.000Z",
  pdf_url: "/api/reports/5/pdf",
  created_by: 3,
  created_by_name: "Garrett Harman",
  revision: 2,
  updated_at: "2026-02-01T00:00:00.000Z",
  updated_by: 3,
  updated_by_name: "Garrett Harman",
  abandoned_copies: [],
};

// The stash is sessionStorage and outlives a component, which is the feature.
// It therefore also outlives a test, and every test here edits report 5.
beforeEach(() => {
  window.sessionStorage.clear();
});

/** Subscribes to the same query the page reads, so a save travels the whole loop. */
function Harness({
  initial,
  render,
}: {
  initial: Report;
  render: (report: Report) => React.ReactNode;
}) {
  const { data } = useGetReport(initial.id, {
    query: {
      queryKey: getGetReportQueryKey(initial.id),
      initialData: initial,
      enabled: false,
    },
  });
  return <>{render(data ?? initial)}</>;
}

const openSummary = async () => {
  const user = userEvent.setup();
  renderInPage(
    <Harness
      initial={baseReport}
      render={(report) => <SummaryEditor report={report} />}
    />,
  );
  await user.click(
    screen.getByRole("button", { name: /edit the executive summary/i }),
  );
  return user;
};

describe("the Save button in every editor", () => {
  it("keeps focus while the save is in flight", async () => {
    stubFetch(() => pendingForever());
    const user = await openSummary();

    await user.type(screen.getByRole("textbox"), " Now cured.");
    const save = screen.getByRole("button", { name: /save summary/i });
    await user.click(save);

    // The button is still the focused element, and it says it is working.
    await waitFor(() => expect(save).toHaveAttribute("aria-busy", "true"));
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute("aria-disabled", "true");
    // The raw attribute rather than `not.toBeDisabled()`, and the reason is
    // precision rather than hollowness: jest-dom's matcher reads the attribute
    // only, so on this button it would agree, but it would also agree with a
    // build that had dropped `aria-disabled` entirely. Naming both attributes
    // separates "switched off without losing focus" from "not switched off".
    expect(save).not.toHaveAttribute("disabled");
  });

  it("refuses a second press while one save is in flight", async () => {
    const fetchStub = stubFetch(() => pendingForever());
    const user = await openSummary();

    await user.type(screen.getByRole("textbox"), " Now cured.");
    const save = screen.getByRole("button", { name: /save summary/i });
    await user.click(save);
    await waitFor(() => expect(save).toHaveAttribute("aria-busy", "true"));

    // Still clickable, because it is only aria-disabled. The guard in the
    // handler is what stops the second request, and this is the assertion that
    // proves the guard exists rather than the attribute doing the work.
    // pointerEventsCheck: 0 because the busy control carries
    // `pointer-events-none`, which userEvent otherwise refuses to click. That
    // class is the belt; the guard in the handler is the braces, and the guard
    // is what this asserts, because a keyboard Enter reaches onClick either way.
    await userEvent.click(save, { pointerEventsCheck: 0 });
    await userEvent.click(save, { pointerEventsCheck: 0 });

    expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("refuses a keyboard Enter while one save is in flight", async () => {
    // The guard's own justification is the keyboard path: `pointer-events-none`
    // cannot stop Enter, so this is the assertion that measures the guard
    // ALONE. Every other refusal test presses with a pointer and turns the
    // pointer-events check off, which tests a path no real user takes.
    const fetchStub = stubFetch(() => pendingForever());
    const user = await openSummary();

    await user.type(screen.getByRole("textbox"), " Now cured.");
    const save = screen.getByRole("button", { name: /save summary/i });
    await user.click(save);
    await waitFor(() => expect(save).toHaveAttribute("aria-busy", "true"));

    expect(save).toHaveFocus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");

    expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("sends nothing when a BLOCKED Save is activated from the keyboard", async () => {
    // The other half of aria-disabled, and the one the browser used to enforce
    // for free. Before this change a blocked Save carried the `disabled`
    // attribute and could not be activated at all; now nothing but the guard
    // stands between an Enter key and a request the draft is not ready for.
    const fetchStub = stubFetch(() => jsonResponse(baseReport));
    const user = await openSummary(); // draft untouched, so Save is blocked

    const save = screen.getByRole("button", { name: /save summary/i });
    expect(save).toHaveAttribute("aria-disabled", "true");
    // Blocked is not busy. Saying it is would be a lie to a screen reader, and
    // without this assertion `aria-busy={blocked || isPending}` measures green.
    expect(save).not.toHaveAttribute("aria-busy", "true");

    save.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");

    expect(fetchStub.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    expect(save).toHaveFocus();
  });

  it("dims a blocked Save and leaves a busy one at full contrast", async () => {
    // These two classes are what `disabled:opacity-50` and
    // `disabled:pointer-events-none` on the base button used to provide. They
    // are now written by hand, so nothing but this pins them: dropping
    // opacity-50 leaves a blocked control looking fully live, and adding it to
    // the busy branch undoes the sunlit-jobsite reasoning the finding delete
    // records. Both mutants survived every other test in the repo.
    stubFetch(() => pendingForever());
    const user = await openSummary();
    const save = screen.getByRole("button", { name: /save summary/i });

    expect(save).toHaveClass("opacity-50");
    expect(save).toHaveClass("pointer-events-none");

    await user.type(screen.getByRole("textbox"), " Now cured.");
    expect(save).not.toHaveClass("opacity-50");
    expect(save).not.toHaveClass("pointer-events-none");

    await user.click(save);
    await waitFor(() => expect(save).toHaveAttribute("aria-busy", "true"));
    expect(save).toHaveClass("pointer-events-none");
    expect(save).not.toHaveClass("opacity-50");
  });

  it("keeps focus when the save fails, so the PM is standing on the retry", async () => {
    stubFetch(() => errorResponse(500));
    const user = await openSummary();

    await user.type(screen.getByRole("textbox"), " Now cured.");
    const save = screen.getByRole("button", { name: /save summary/i });
    await user.click(save);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(save).toHaveFocus();
  });
});

describe("the Load the latest version button", () => {
  /**
   * Like `Harness`, but with the report query ENABLED, because this test needs
   * the reload to be a real request that can be left hanging.
   *
   * `refetchQueries` SKIPS a disabled query and resolves immediately, so
   * against the shared harness the button flicks through its busy state in one
   * tick and the panel it opens takes focus before anything can be observed.
   * That measured green on the broken build. `staleTime: Infinity` alongside
   * `initialData` keeps it from fetching on mount, so the only request that
   * happens is the one the button starts.
   */
  function LiveHarness({ initial }: { initial: Report }) {
    const { data } = useGetReport(initial.id, {
      query: {
        queryKey: getGetReportQueryKey(initial.id),
        initialData: initial,
        staleTime: Infinity,
      },
    });
    return <SummaryEditor report={data ?? initial} />;
  }

  it("keeps focus while it fetches the other person's text", async () => {
    // The save 409s, which is what offers the button; the reload never settles.
    stubFetch((_url, init) =>
      (init?.method ?? "GET") === "PATCH"
        ? errorResponse(409)
        : pendingForever(),
    );
    const user = userEvent.setup();
    renderInPage(<LiveHarness initial={baseReport} />);
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await user.type(screen.getByRole("textbox"), " Now cured.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    const load = await screen.findByRole("button", {
      name: /load the latest version/i,
    });
    await user.click(load);

    await waitFor(() => expect(load).toHaveAttribute("aria-busy", "true"));
    // Still on screen, because the panel it opens cannot appear until the
    // request lands. This is the window the PM actually spends waiting.
    expect(load).toBeInTheDocument();
    expect(load).toHaveFocus();
    expect(load).not.toHaveAttribute("disabled");
  });

  it("refuses a second press while the reload is running", async () => {
    const fetchStub = stubFetch((_url, init) =>
      (init?.method ?? "GET") === "PATCH"
        ? errorResponse(409)
        : pendingForever(),
    );
    const user = userEvent.setup();
    renderInPage(<LiveHarness initial={baseReport} />);
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await user.type(screen.getByRole("textbox"), " Now cured.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    const load = await screen.findByRole("button", {
      name: /load the latest version/i,
    });
    await user.click(load);
    await waitFor(() => expect(load).toHaveAttribute("aria-busy", "true"));

    await userEvent.click(load, { pointerEventsCheck: 0 });
    await userEvent.click(load, { pointerEventsCheck: 0 });

    expect(fetchStub.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });

  it("refuses a second press landing in the same tick as the first", async () => {
    // The case the test above cannot reach, and it is the realistic one: a fast
    // double tap, or a held Enter. userEvent awaits between clicks, so React
    // has always committed the busy state before the second one arrives, and a
    // guard reading render state passes that test while failing this.
    //
    // Both presses have to be the FIRST presses. Doing an awaited click first
    // commits the state and then even the weaker guard holds, which is how the
    // first version of this test measured green against a mutant.
    const fetchStub = stubFetch((_url, init) =>
      (init?.method ?? "GET") === "PATCH"
        ? errorResponse(409)
        : pendingForever(),
    );
    const user = userEvent.setup();
    renderInPage(<LiveHarness initial={baseReport} />);
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );
    await user.type(screen.getByRole("textbox"), " Now cured.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    const load = await screen.findByRole("button", {
      name: /load the latest version/i,
    });
    const before = fetchStub.calls.filter((c) => c.method === "GET").length;

    // Native dispatch, not fireEvent. fireEvent is wrapped in act(), which
    // FLUSHES the state update between the two calls, so the second press
    // already sees the busy render and even a state-based guard holds. Two raw
    // dispatches in one tick are what a real double tap produces.
    load.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    load.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    await waitFor(() => expect(load).toHaveAttribute("aria-busy", "true"));
    expect(fetchStub.calls.filter((c) => c.method === "GET")).toHaveLength(
      before + 1,
    );
  });
});

describe("the Add finding button", () => {
  const emptyReport: Report = { ...baseReport, findings: [] };

  const openAddForm = async () => {
    const user = userEvent.setup();
    renderInPage(<AddFindingSection report={emptyReport} />);
    await user.click(screen.getByRole("button", { name: /add finding/i }));
    await user.type(screen.getByLabelText(/^title$/i), "Missing handrail");
    await user.type(screen.getByLabelText(/^location$/i), "Mezzanine stair");
    await user.type(
      screen.getByLabelText(/deficiency/i),
      "No handrail on the east stair.",
    );
    return user;
  };

  it("keeps focus for the whole spelling check, which can run for eight seconds", async () => {
    // The proofread leg never settles. This is the longest a control in this
    // product is switched off, and therefore the longest a PM spends stranded
    // at the top of the document.
    stubFetch((url, init) =>
      (init?.method ?? "GET") === "POST" && url.includes("/proofread")
        ? pendingForever()
        : jsonResponse(emptyReport),
    );
    const user = await openAddForm();

    const add = screen.getByRole("button", { name: /add finding/i });
    await user.click(add);

    await waitFor(() => expect(add).toHaveAttribute("aria-busy", "true"));
    expect(add).toHaveFocus();
    expect(add).not.toHaveAttribute("disabled");
  });

  it("refuses a second press while the spelling check runs", async () => {
    const fetchStub = stubFetch((url, init) =>
      (init?.method ?? "GET") === "POST" && url.includes("/proofread")
        ? pendingForever()
        : jsonResponse(emptyReport),
    );
    const user = await openAddForm();

    const add = screen.getByRole("button", { name: /add finding/i });
    await user.click(add);
    await waitFor(() => expect(add).toHaveAttribute("aria-busy", "true"));

    await userEvent.click(add, { pointerEventsCheck: 0 });
    await userEvent.click(add, { pointerEventsCheck: 0 });

    expect(
      fetchStub.calls.filter(
        (c) => c.method === "POST" && c.url.includes("/proofread"),
      ),
    ).toHaveLength(1);
  });
});

describe("the finding editor", () => {
  it("keeps focus on Save while the finding save is in flight", async () => {
    stubFetch(() => pendingForever());
    const user = userEvent.setup();
    renderInPage(
      <Harness
        initial={baseReport}
        render={(report) => (
          <FindingEditor report={report} finding={report.findings[0]}>
            <p>read only</p>
          </FindingEditor>
        )}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^edit finding 1/i }));
    await user.type(screen.getByLabelText(/^title$/i), " again");
    const save = screen.getByRole("button", { name: /save finding/i });
    await user.click(save);

    await waitFor(() => expect(save).toHaveAttribute("aria-busy", "true"));
    expect(save).toHaveFocus();
    expect(save).not.toHaveAttribute("disabled");
  });
});

describe("the filter bar's unavailable notices", () => {
  // THE DEFECT HERE IS THE OPPOSITE SHAPE and it is worth stating, because the
  // card that raised it guessed a different mechanism. These two panels hold no
  // Retry button, so nothing is disabled under a finger. What happens instead
  // is that the app re-checks the list in the background every time a PM
  // returns to the tab, and refetching a query that has no data resets it from
  // "error" to "pending". The sentence explaining the failure disappears, and
  // the dropdown switches back on holding nothing but "All projects", which
  // reads as an account with no jobsites. It returns only if the retry also
  // fails.
  const stubProjectsFailing = (second: () => Response | Promise<Response>) => {
    let projectCalls = 0;
    return stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: { id: 3, name: "Dana Cruz" } });
      if (url.startsWith("/api/projects")) {
        projectCalls += 1;
        return projectCalls === 1 ? errorResponse(500) : second();
      }
      if (url.startsWith("/api/reports/owners"))
        return jsonResponse({ owners: [], has_unowned: false });
      return jsonResponse([]);
    });
  };

  const renderBar = () =>
    renderInPage(
      <ReportFiltersBar
        filters={EMPTY_FILTERS}
        onChange={() => {}}
        onClear={() => {}}
        resetSignal={0}
        matchCount={0}
        totalCount={0}
        isLoading={false}
        isError={false}
        isStale={false}
      />,
    );

  it("keeps saying the project list is unavailable while a background recheck runs", async () => {
    stubProjectsFailing(() => pendingForever());
    const { queryClient } = renderBar();

    expect(
      await screen.findByText(/project list unavailable/i),
    ).toBeInTheDocument();

    // What returning to the tab does. Not a synthetic focus event: React Query
    // ignores those in jsdom, which is a measured trap in this repo.
    void queryClient.refetchQueries({ queryKey: getListProjectsQueryKey() });

    // The explanation must survive the whole recheck. Nothing has succeeded, so
    // nothing has changed about what the PM can do.
    await waitFor(() => {
      const state = queryClient.getQueryState(getListProjectsQueryKey());
      expect(state?.fetchStatus).toBe("fetching");
      // THE HAZARD ITSELF, asserted rather than assumed. `status` dropping back
      // to "pending" on a data-less refetch is the whole reason `isError` was
      // wrong. Without this line, a React Query release that stopped doing it
      // would leave both of these tests passing while proving nothing, and they
      // are the only thing pinning `errorUpdateCount`.
      expect(state?.status).toBe("pending");
    });
    expect(screen.getByText(/project list unavailable/i)).toBeInTheDocument();
  });

  it("keeps saying the owner list is unavailable while a background recheck runs", async () => {
    // The OWNER half, asserted separately rather than assumed to follow from
    // the project half. Both were fixed in the same edit, and a mutation run
    // proved that reverting this one alone was invisible: the projects test
    // covered its own twin and nothing else. Two halves of one fix mask each
    // other unless each is mutated on its own.
    let ownerCalls = 0;
    stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: { id: 3, name: "Dana Cruz" } });
      if (url.startsWith("/api/reports/owners")) {
        ownerCalls += 1;
        return ownerCalls === 1 ? errorResponse(500) : pendingForever();
      }
      if (url.startsWith("/api/projects"))
        return jsonResponse([
          { id: 1, name: "Perry's - Katy", created_at: "2026-07-01" },
        ]);
      return jsonResponse([]);
    });
    const { queryClient } = renderBar();

    expect(
      await screen.findByText(/owner list unavailable/i),
    ).toBeInTheDocument();

    void queryClient.refetchQueries({
      queryKey: getListReportOwnersQueryKey(),
    });

    await waitFor(() =>
      expect(
        queryClient.getQueryState(getListReportOwnersQueryKey())?.fetchStatus,
      ).toBe("fetching"),
    );
    expect(screen.getByText(/owner list unavailable/i)).toBeInTheDocument();
  });

  it("keeps a list that already loaded when a later refresh fails, and says nothing", async () => {
    // The deliberate other half of the fix, pinned so it reads as a decision
    // rather than an oversight. A failure AFTER a successful load leaves the
    // list on screen and shows no notice: the PM can still pick from it, and
    // "unavailable" over a working dropdown would be the lie.
    let projectCalls = 0;
    stubFetch((url) => {
      if (url.startsWith("/api/auth/me"))
        return jsonResponse({ user: { id: 3, name: "Dana Cruz" } });
      if (url.startsWith("/api/projects")) {
        projectCalls += 1;
        return projectCalls === 1
          ? jsonResponse([
              { id: 1, name: "Perry's - Katy", created_at: "2026-07-01" },
            ])
          : errorResponse(500);
      }
      if (url.startsWith("/api/reports/owners"))
        return jsonResponse({ owners: [], has_unowned: false });
      return jsonResponse([]);
    });
    const { queryClient } = renderBar();

    await waitFor(() => expect(projectCalls).toBe(1));
    expect(screen.queryByText(/project list unavailable/i)).toBeNull();

    await queryClient.refetchQueries({ queryKey: getListProjectsQueryKey() });

    await waitFor(() => expect(projectCalls).toBe(2));
    expect(screen.queryByText(/project list unavailable/i)).toBeNull();
  });

  it("drops the notice once the list actually arrives", async () => {
    stubProjectsFailing(() =>
      jsonResponse([
        { id: 1, name: "Perry's - Katy", created_at: "2026-07-01" },
      ]),
    );
    const { queryClient } = renderBar();

    expect(
      await screen.findByText(/project list unavailable/i),
    ).toBeInTheDocument();

    void queryClient.refetchQueries({ queryKey: getListProjectsQueryKey() });

    await waitFor(() =>
      expect(screen.queryByText(/project list unavailable/i)).toBeNull(),
    );
  });
});

describe("the sweep stays complete", () => {
  // A source scan, for the reason CLAUDE.md gives for the other two in this
  // package: the guarantee is "nobody reintroduces this", and no rendered
  // assertion can cover a control that has not been written yet. It names the
  // file and line so a failure is actionable rather than a puzzle.
  //
  // IT WALKS EVERY COMPONENT, and the first version did not. It read
  // `report-editors.tsx` alone, which measured green while the single worst
  // instance in the product sat untouched: the Generate Report button in
  // `pages/home.tsx`, whose wait is a video upload plus a Gemini analysis
  // rather than a save. A scan scoped to the file you happened to be editing
  // reports on your edit, not on the rule. Found by the review, not by the
  // scan itself, which is the whole argument for widening it.
  //
  // THE DISCRIMINATOR IS THE SPINNER, and picking it took a second attempt. The
  // obvious rule, "no button carries `disabled`", is wrong: most of them switch
  // off because a DIFFERENT control was pressed, which is the form locking
  // itself while it saves. Nobody is touching those, so `disabled` is right
  // there and keeps them out of the tab order, which is what a temporarily
  // locked form should do.
  //
  // A button that renders `Loader2` is very nearly the set that started the
  // thing being waited on, and therefore the set holding focus when the state
  // flips. "Very nearly" is why the exception list below exists rather than
  // being pretended away.
  const here = path.dirname(fileURLToPath(import.meta.url));
  // path.join rather than `new URL("./x", import.meta.url)`, and that is not a
  // style choice. Vite statically rewrites the second form into an ASSET url
  // during transform, so `fileURLToPath` is handed something that is not a file
  // url and throws "The URL must be of scheme file" before a single assertion
  // runs. `custom-property-syntax.test.ts` already uses this shape.
  const srcRoot = path.resolve(here, "..");

  /**
   * The one button whose spinner is NOT press-started, named rather than
   * silently excluded by a narrower rule.
   *
   * `project-picker.tsx`'s trigger is switched off while the projects query
   * loads ON MOUNT. Nobody is touching it at that moment, so it takes no one's
   * place away, and it is disabled from its very first render rather than
   * under a finger. Converting it would also be a real regression rather than a
   * neutral change: it is a Radix `PopoverTrigger`, and `aria-disabled` leaves
   * it clickable, so it would open an empty list.
   */
  const ALLOWED = new Set(["components/project-picker.tsx"]);

  /** Every `<Button …>…</Button>`, as source, with the line it opens on. */
  function buttonBlocks(text: string): { line: number; body: string }[] {
    const blocks: { line: number; body: string }[] = [];
    let from = 0;
    for (;;) {
      const open = text.indexOf("<Button", from);
      if (open === -1) break;
      // `<ButtonProps` is not a `<Button`. Without this the tokenizer counted
      // the type import in retry-button.tsx as an element and the "found them
      // all" check failed on a file with nothing wrong with it.
      if (/[A-Za-z0-9_]/.test(text[open + "<Button".length] ?? "")) {
        from = open + "<Button".length;
        continue;
      }
      const close = text.indexOf("</Button>", open);
      // A Button with no closing tag would silently drop out of the scan, so
      // stop loudly instead of measuring a subset and reporting a pass.
      if (close === -1) throw new Error("unclosed <Button> in scanned source");
      blocks.push({
        line: text.slice(0, open).split("\n").length,
        body: text.slice(open, close),
      });
      from = close;
    }
    return blocks;
  }

  /** Every component source under src/, excluding tests and the vendored fork. */
  function componentFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // components/ui is a vendored shadcn fork. A re-vendor resets it, so
          // a rule enforced there would be undone without anyone editing it,
          // which is the same reason CLAUDE.md keeps the touch floor at the
          // call sites.
          if (entry.name === "ui") continue;
          walk(full);
        } else if (
          entry.name.endsWith(".tsx") &&
          !entry.name.endsWith(".test.tsx")
        ) {
          out.push(full);
        }
      }
    };
    walk(srcRoot);
    return out;
  }

  const rel = (file: string) => path.relative(srcRoot, file);

  function offenders(): string[] {
    return componentFiles()
      .filter((file) => !ALLOWED.has(rel(file)))
      .flatMap((file) =>
        buttonBlocks(readFileSync(file, "utf8"))
          .filter(
            (b) => b.body.includes("Loader2") && /\sdisabled=/.test(b.body),
          )
          .map((b) => `${rel(file)}:${b.line}`),
      );
  }

  it("scans more than one file, and finds the buttons in them", () => {
    // The scan below is worthless if the walker returns nothing. This is the
    // assertion that would have caught the first version, which was correct
    // about `report-editors.tsx` and blind to every other file.
    const files = componentFiles();
    expect(files.length).toBeGreaterThan(10);
    expect(files.map(rel)).toContain("pages/home.tsx");
    expect(files.map(rel)).toContain("components/report-editors.tsx");
    const total = files.reduce(
      (n, f) => n + buttonBlocks(readFileSync(f, "utf8")).length,
      0,
    );
    expect(total).toBeGreaterThan(20);
    // The scan is only meaningful if it reaches the file whose miss motivated
    // widening it, and finds a real control there.
    const homeButtons = buttonBlocks(
      readFileSync(path.join(srcRoot, "pages/home.tsx"), "utf8"),
    );
    expect(homeButtons.length).toBeGreaterThan(0);
  });

  it("finds every button in a file, and none nested inside another", () => {
    for (const file of componentFiles()) {
      const text = readFileSync(file, "utf8");
      const blocks = buttonBlocks(text);
      // Counted with the SAME token rule the walker uses, or this assertion
      // fails on a file whose only sin is importing `ButtonProps`.
      const opens = text.match(/<Button(?![A-Za-z0-9_])/g)?.length ?? 0;
      expect(blocks.length).toBe(opens);
      for (const block of blocks) {
        expect(block.body.slice(1).includes("<Button")).toBe(false);
      }
    }
  });

  it("no button that shows a spinner switches itself off with `disabled`", () => {
    expect(offenders()).toEqual([]);
  });

  it("every button switched off with aria-disabled also refuses a press", () => {
    // The CONVERSE of the rule above, and the half a negative-only scan cannot
    // cover. `aria-disabled` is advice to assistive technology and stops
    // nothing on its own, so a button carrying it with no way to refuse is
    // switched off in name only: it still fires on a tap and on Enter.
    //
    // TWO SHAPES ARE LEGITIMATE and the first version of this check knew only
    // one, so it reported four false positives on correct code. A `type="submit"`
    // button does not refuse in its own onClick, because its guard belongs in
    // the form's onSubmit, which is also the only place that catches the Enter
    // key from inside a text field. login.tsx and rename-project.tsx are both
    // that shape and both document it.
    const missing: string[] = [];
    for (const file of componentFiles()) {
      for (const b of buttonBlocks(readFileSync(file, "utf8"))) {
        if (!/\saria-disabled=/.test(b.body)) continue;
        const refuses =
          /\breturn;/.test(b.body) || /type="submit"/.test(b.body);
        if (!b.body.includes("pointer-events-none") || !refuses) {
          missing.push(`${rel(file)}:${b.line}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("the converse check can see a button that cannot refuse", () => {
    // Same reason the offender probe exists: a check that matches nothing
    // passes for the wrong reason. Assembled at run time so it is not itself
    // scanned.
    const naked = [
      "<Button",
      `  ${"aria-dis" + "abled"}={isPending}`,
      "</Button>",
    ].join("\n");
    const b = buttonBlocks(naked)[0];
    expect(/\saria-disabled=/.test(b.body)).toBe(true);
    expect(b.body.includes("pointer-events-none")).toBe(false);
    expect(/\breturn;/.test(b.body) || /type="submit"/.test(b.body)).toBe(
      false,
    );
  });

  it("the scan can actually see an offender", () => {
    // Otherwise the tests above pass on a scan that matches nothing at all,
    // which is this project's most repeated defect. The broken form is
    // assembled at run time rather than written as a literal, so nothing in
    // this file is itself an offender and no real rule is weakened by it.
    const planted = [
      "<Button",
      `  ${"dis" + "abled"}={isPending}`,
      "  <Loader2 />",
      "</Button>",
    ].join("\n");

    const found = buttonBlocks(planted).filter(
      (b) => b.body.includes("Loader2") && /\sdisabled=/.test(b.body),
    );
    expect(found).toHaveLength(1);
  });

  it("does not flag a button that is merely locked while another control saves", () => {
    // The other half of the rule, asserted rather than assumed. Without this the
    // scan could tighten into "no disabled at all" and nobody would notice until
    // it started failing on correct code.
    const locked = [
      "<Button",
      `  ${"dis" + "abled"}={isPending}`,
      "</Button>",
    ].join("\n");

    const found = buttonBlocks(locked).filter(
      (b) => b.body.includes("Loader2") && /\sdisabled=/.test(b.body),
    );
    expect(found).toEqual([]);
  });

  it("the allowlist holds exactly one entry, and growing it is deliberate", () => {
    // An escape hatch nobody guards is not an exception, it is an off switch.
    // Measured: adding `pages/home.tsx` to ALLOWED silenced the scan on the
    // worst control in the product and every test still passed. Pinning the set
    // means widening it fails here first and has to be argued for in the same
    // commit.
    expect([...ALLOWED]).toEqual(["components/project-picker.tsx"]);
  });

  it("the allowlisted file would otherwise be flagged", () => {
    // An exception that no longer applies is worse than no exception, because
    // it silently exempts whatever the file becomes. If project-picker's
    // trigger stops carrying `disabled` next to a spinner, this fails and the
    // entry gets deleted rather than quietly outliving its reason.
    const picker = path.join(srcRoot, "components/project-picker.tsx");
    const flagged = buttonBlocks(readFileSync(picker, "utf8")).filter(
      (b) => b.body.includes("Loader2") && /\sdisabled=/.test(b.body),
    );
    expect(flagged.length).toBe(1);
  });
});
