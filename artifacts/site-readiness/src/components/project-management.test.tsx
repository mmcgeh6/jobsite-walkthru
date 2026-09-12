import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  errorResponse,
  type FetchStub,
} from "@/test/utils";
import { RenameProjectSection } from "./rename-project";
import { ManageProjectsSection } from "./manage-projects";
import type { Project, Report } from "@workspace/api-client-react";
import { getListProjectsQueryKey } from "@workspace/api-client-react";

// The two surfaces of card 86bb4p7af, tested against a stubbed fetch rather
// than a mocked client, per the harness rule in CLAUDE.md: a real second
// request has to arrive for a "sends the rename" assertion to mean anything.
//
// What each half is FOR is worth restating, because the two are easy to invert.
// Rename is the load-bearing operation: a jobsite cannot exist without a report,
// so a mistyped one always holds the report that created it and is therefore
// never deletable. Remove only reaches the jobsite left empty after its reports
// were deleted.

const PROJECTS_URL = "/api/projects";

function project(over: Partial<Project> = {}): Project {
  return {
    id: 4,
    name: "Perry's - Cypress Wood",
    created_at: "2026-07-01T00:00:00.000Z",
    report_count: 3,
    active_upload_count: 0,
    failed_upload_count: 0,
    ...over,
  };
}

function report(over: Partial<Report> = {}): Report {
  return {
    id: 12,
    project_id: 4,
    project_name: "Perry's - Cypress Wood",
    summary: "s",
    overall_status: "NOT READY",
    findings: [],
    action_items_for_gc: [],
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
    revision: 1,
    ...over,
  } as Report;
}

let fetchStub: FetchStub;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("renaming a project from the report it is wrong on", () => {
  beforeEach(() => {
    fetchStub = stubFetch((url, init) => {
      if (url.startsWith(PROJECTS_URL) && (init?.method ?? "GET") === "GET") {
        return jsonResponse([project()]);
      }
      return jsonResponse(project({ name: "Perry's - Cypress Wood" }));
    });
  });

  async function openEditor() {
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);
    await user.click(await screen.findByRole("button", { name: /rename/i }));
    return user;
  }

  it("names the blast radius before the tap, with the real count", async () => {
    await openEditor();
    // Not "renames this project": a PM renaming from one report has to know it
    // relabels the other two as well, for everyone.
    expect(
      await screen.findByText(/all 3 of its reports, for everyone/i),
    ).toBeInTheDocument();
  });

  it("offers the wrong-project escape only when other reports would move", async () => {
    await openEditor();
    // Rename fixes a typo. It does NOT fix "I filed this under the wrong
    // jobsite" or "I created a duplicate", and both are expected outcomes the
    // picker itself warns about, so the one thing worse than not fixing them is
    // not saying so.
    expect(
      await screen.findByText(/filed under the wrong jobsite/i),
    ).toBeInTheDocument();
  });

  it("stays silent about the wrong-project case on a jobsite with one report", async () => {
    fetchStub = stubFetch(() => jsonResponse([project({ report_count: 1 })]));
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);
    await user.click(await screen.findByRole("button", { name: /rename/i }));

    expect(
      await screen.findByText(/on this report, for everyone/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/filed under the wrong jobsite/i),
    ).not.toBeInTheDocument();
  });

  it("says Dropbox keeps the old name when the report was already delivered", async () => {
    const user = userEvent.setup();
    renderWithClient(
      <RenameProjectSection
        report={report({
          dropbox_sync: {
            state: "synced",
            synced_at: "2026-08-13T10:00:00.000Z",
          } as Report["dropbox_sync"],
        })}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /rename/i }));

    // The consequence that reaches outside this product entirely: the folder in
    // the client's own Dropbox is frozen on first delivery.
    expect(
      await screen.findByText(/keeps the copy it already has, under the old/i),
    ).toBeInTheDocument();
  });

  it("says the opposite when the report has not been delivered yet", async () => {
    const user = userEvent.setup();
    renderWithClient(
      <RenameProjectSection
        report={report({
          dropbox_sync: {
            state: "pending",
            synced_at: null,
          } as unknown as Report["dropbox_sync"],
        })}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /rename/i }));

    expect(
      await screen.findByText(/new name reaches it unless a delivery/i),
    ).toBeInTheDocument();
  });

  it("keeps the caveat for a report whose delivery has stopped recovering", async () => {
    // Same regression as the delete panel's. This caveat came from a
    // hand-written `pending || retrying || stuck` chain, which silently
    // answered FALSE for `failing` and dropped the sentence entirely: a PM
    // renamed a jobsite and was told nothing at all about the delivery still
    // in flight. Both screens now read one shared predicate so they cannot
    // tell a PM different things.
    const user = userEvent.setup();
    renderWithClient(
      <RenameProjectSection
        report={report({
          dropbox_sync: {
            state: "failing",
            synced_at: null,
          } as unknown as Report["dropbox_sync"],
        })}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /rename/i }));

    expect(
      await screen.findByText(/new name reaches it unless a delivery/i),
    ).toBeInTheDocument();
  });

  it("mentions the delivery still in flight as well as the delivered copy", async () => {
    // Same shape as the delete panel's: both facts can hold at once, and the
    // ternary meant only the first was ever said.
    const user = userEvent.setup();
    renderWithClient(
      <RenameProjectSection
        report={report({
          dropbox_sync: {
            state: "failing",
            synced_at: "2026-08-20T09:00:00.000Z",
          } as unknown as Report["dropbox_sync"],
        })}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /rename/i }));

    expect(
      await screen.findByText(/keeps the copy it already has/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/A newer version has not been sent yet/i),
    ).toBeInTheDocument();
  });

  it("says nothing about Dropbox when no delivery is happening", async () => {
    await openEditor();
    // `off` and `excluded` are real states, and a caveat about a delivery that
    // is not happening is noise on a phone.
    expect(screen.queryByText(/dropbox/i)).not.toBeInTheDocument();
  });

  it("blocks Save with a visible reason while the name is unchanged", async () => {
    await openEditor();
    expect(
      await screen.findByText(/the name has not changed/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("blocks Save on a name that is only whitespace", async () => {
    const user = await openEditor();
    await user.clear(screen.getByLabelText(/project name/i));
    await user.type(screen.getByLabelText(/project name/i), "   ");

    expect(await screen.findByText(/enter a name/i)).toBeInTheDocument();
  });

  it("sends the TRIMMED name", async () => {
    const user = await openEditor();
    const input = screen.getByLabelText(/project name/i);
    await user.clear(input);
    await user.type(input, "  Perry's - Katy  ");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      const patch = fetchStub.calls.find((c) => c.method === "PATCH");
      expect(patch).toBeDefined();
      // Asserting the BODY, not just that a PATCH happened: a component that
      // sent the raw value would pass every other assertion in this file.
      expect(patch?.body).toContain("Perry's - Katy");
      expect(patch?.body).not.toContain("  Perry's");
    });
  });

  it("announces the rename, because focus lands on a button that says Rename", async () => {
    const user = await openEditor();
    const input = screen.getByLabelText(/project name/i);
    await user.clear(input);
    await user.type(input, "Perry's - Katy");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    // Without this a screen reader user hears "Rename, button" and cannot tell
    // a save that landed from one that silently did not. The region is named
    // rather than found by position: the report page carries a second polite
    // region for finding deletion.
    await waitFor(() => {
      expect(
        document.querySelector('[data-live="project-renamed"]')?.textContent,
      ).toBe("Project renamed to Perry's - Katy.");
    });
  });

  it("returns focus to the Rename control when the edit is cancelled", async () => {
    const user = await openEditor();
    await user.click(screen.getByRole("button", { name: /cancel/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /rename/i })).toHaveFocus();
    });
  });

  it("still renders when the project list fails, rather than taking the page down", async () => {
    // This control added a SECOND request to a page that needed one. An earlier
    // version read `projects?.find(...)`, which threw on anything that was not
    // an array and blanked the whole report page. The count only sharpens a
    // sentence; losing it must not lose the report.
    fetchStub = stubFetch(() => errorResponse(500));
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);

    await user.click(await screen.findByRole("button", { name: /rename/i }));
    expect(
      await screen.findByText(/renames this project everywhere it appears/i),
    ).toBeInTheDocument();
  });
});

describe("managing the project list from the dashboard", () => {
  const noop = () => {};

  /**
   * The stub REMOVES the project on a successful DELETE, so a later GET
   * describes a different world.
   *
   * An earlier version returned the same list for ever. Every assertion here
   * still passed, including one whose name said "the row it happened on is
   * gone", while the row stayed on screen: the component invalidates the list,
   * the refetch returns the deleted project, and nothing noticed. A fixture
   * that cannot change is a fixture that excuses the invalidation it exists to
   * prove. Caught by cross-model review.
   */
  async function openPanel(projects: Project[]) {
    let live = [...projects];
    fetchStub = stubFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (url.startsWith(PROJECTS_URL) && method === "GET") {
        return jsonResponse(live);
      }
      if (method === "DELETE") {
        // Off the PATH, not off the tail of the string: the delete carries a
        // query string now, and `split("/").pop()` returned "4?failed_uploads_
        // seen=0", which is NaN, which filters nothing. The row then survived a
        // removal the component had really sent.
        const id = Number(url.split("?")[0].split("/").pop());
        live = live.filter((p) => p.id !== id);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 204 });
    });
    const user = userEvent.setup();
    renderWithClient(<ManageProjectsSection onShowProject={noop} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));
    return user;
  }

  it("refuses to remove a project that has reports, and says how many", async () => {
    await openPanel([project({ report_count: 3 })]);

    expect(await screen.findByText(/3 reports/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /remove/i })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("offers a way from the refusal to the reports that caused it", async () => {
    const shown: number[] = [];
    fetchStub = stubFetch(() => jsonResponse([project({ report_count: 3 })]));
    const user = userEvent.setup();
    renderWithClient(
      <ManageProjectsSection onShowProject={(id) => shown.push(id)} />,
    );
    await user.click(screen.getByRole("button", { name: /manage projects/i }));
    await user.click(
      await screen.findByRole("button", { name: /show these reports/i }),
    );

    // The whole path from "I cannot remove this" to "here is where you rename
    // it", which is otherwise the PM's memory.
    expect(shown).toEqual([4]);
  });

  it("blames the UPLOAD, not reports, when an upload is what blocks it", async () => {
    await openPanel([project({ report_count: 0, active_upload_count: 1 })]);

    // The failure this separation exists to prevent: sending a PM to hunt for
    // reports that are not there. report_jobs.project_id is RESTRICT too, so a
    // control enabled on the report count alone would offer a removal the
    // server then refuses.
    expect(
      await screen.findByText(/upload for this project is still processing/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/reports\./i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /remove/i })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("takes two taps to remove an empty project, and sends nothing on the first", async () => {
    const user = await openPanel([
      project({ report_count: 0, active_upload_count: 0 }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));

    expect(
      await screen.findByText(/this cannot be undone/i),
    ).toBeInTheDocument();
    // The world, not the button state: a first tap that had already sent the
    // request would look identical from the confirmation's point of view.
    expect(fetchStub.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("sends the removal on the second tap", async () => {
    const user = await openPanel([
      project({ report_count: 0, active_upload_count: 0 }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));
    const confirm = await screen.findByRole("button", { name: /^remove$/i });
    await user.click(confirm);

    await waitFor(() => {
      const del = fetchStub.calls.find((c) => c.method === "DELETE");
      expect(del?.url).toContain("/api/projects/4");
    });
  });

  /**
   * The sentence at the destructive moment, in all three of its shapes.
   *
   * These are exact rather than matched on a fragment. The panel's whole job
   * is to say what the tap destroys, and the failure this card was opened for
   * was a sentence that was grammatical, calm and wrong: it said nothing was
   * filed under a jobsite that held a failed upload whose walkthrough was
   * still inside its retention hold. A regex on "cannot be undone" is green
   * for every one of those.
   */
  it("still says nothing is filed when nothing is", async () => {
    const user = await openPanel([
      project({ report_count: 0, active_upload_count: 0 }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));

    expect(
      await screen.findByText(
        "Remove Perry's - Cypress Wood? Nothing is filed under it. This cannot be undone.",
      ),
    ).toBeInTheDocument();
  });

  it("names the ONE failed upload the removal takes with it", async () => {
    const user = await openPanel([
      project({
        report_count: 0,
        active_upload_count: 0,
        failed_upload_count: 1,
      }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));

    expect(
      await screen.findByText(
        "Remove Perry's - Cypress Wood? Its 1 failed upload and any walkthrough still stored go with it. This cannot be undone.",
      ),
    ).toBeInTheDocument();
  });

  it("pluralises when there is more than one", async () => {
    const user = await openPanel([
      project({
        report_count: 0,
        active_upload_count: 0,
        failed_upload_count: 2,
      }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));

    expect(
      await screen.findByText(
        "Remove Perry's - Cypress Wood? Its 2 failed uploads and any walkthroughs still stored go with it. This cannot be undone.",
      ),
    ).toBeInTheDocument();
  });

  it("keeps Remove ENABLED when the only thing filed is a failed upload", async () => {
    // A failed upload is swept by the delete rather than refused by it, so
    // disabling here would strand the jobsite: the row it is blocked on can be
    // dismissed by nobody once its PM is gone. The panel's job is to say what
    // goes, not to refuse.
    await openPanel([
      project({
        report_count: 0,
        active_upload_count: 0,
        failed_upload_count: 2,
      }),
    ]);

    const remove = await screen.findByRole("button", { name: /remove/i });
    expect(remove).not.toHaveAttribute("aria-disabled", "true");
  });

  it("sends the count it showed, so the server can refuse a stale confirmation", async () => {
    const user = await openPanel([
      project({
        report_count: 0,
        active_upload_count: 0,
        failed_upload_count: 2,
      }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    await waitFor(() => {
      const del = fetchStub.calls.find((c) => c.method === "DELETE");
      // The number the PM actually read, not a fresh one: a count re-read at
      // tap time would agree with the server by construction and fence
      // nothing.
      expect(del?.url).toContain("failed_uploads_seen=2");
    });
  });

  it("sends the number the panel SHOWED, not one re-read at the tap", async () => {
    // The ONE state in which a frozen count and a fresh one differ, and the
    // whole reason the panel holds a number instead of a boolean. Without the
    // refetch in the middle, reading `project.failed_upload_count` at the tap
    // passes every other test here while fencing nothing: a count re-read at
    // the moment of the tap agrees with the server by construction.
    let failed = 1;
    fetchStub = stubFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "DELETE") return new Response(null, { status: 204 });
      return jsonResponse([
        project({
          report_count: 0,
          active_upload_count: 0,
          failed_upload_count: failed,
        }),
      ]);
    });
    const user = userEvent.setup();
    const { queryClient } = renderWithClient(
      <ManageProjectsSection onShowProject={noop} />,
    );
    await user.click(screen.getByRole("button", { name: /manage projects/i }));
    await user.click(await screen.findByRole("button", { name: /remove/i }));
    expect(
      await screen.findByText(/Its 1 failed upload and any walkthrough still/i),
    ).toBeInTheDocument();

    // The world moves under the open question.
    failed = 3;
    const getsBefore = fetchStub.calls.filter(
      (c) => (c.method ?? "GET") === "GET",
    ).length;
    void queryClient.refetchQueries({ queryKey: getListProjectsQueryKey() });
    // Asserted on the CALLS, not on the promise: refetchQueries resolves
    // without fetching in several states, so awaiting it proves nothing.
    await waitFor(() => {
      expect(
        fetchStub.calls.filter((c) => (c.method ?? "GET") === "GET").length,
      ).toBeGreaterThan(getsBefore);
    });

    // The sentence the PM is still reading has not changed under them,
    expect(
      screen.getByText(/Its 1 failed upload and any walkthrough still/i),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    // and neither has the number sent, so the server can still refuse.
    await waitFor(() => {
      const del = fetchStub.calls.find((c) => c.method === "DELETE");
      expect(del?.url).toContain("failed_uploads_seen=1");
    });
  });

  it("keeps focus on the row's own control when a removal is refused", async () => {
    // The confirm button unmounts in the same commit the request starts, so
    // without a catch focus falls to <body>. Asserted on the REFUSAL path
    // because that is where it costs something: the sentence explaining why
    // nothing happened is at the bottom of a row a keyboard user can no longer
    // reach by pressing Tab once, and this change makes that path reachable on
    // any removal rather than only when a report was filed.
    //
    // NOT inside waitFor. An "is not body" assertion is satisfied at t=0, on
    // the first check, before React has committed the unmount that would make
    // it false, so a waitFor around it passes against the broken component.
    fetchStub = stubFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "DELETE") return errorResponse(409);
      return jsonResponse([
        project({
          report_count: 0,
          active_upload_count: 0,
          failed_upload_count: 1,
        }),
      ]);
    });
    const user = userEvent.setup();
    renderWithClient(<ManageProjectsSection onShowProject={noop} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));
    await user.click(await screen.findByRole("button", { name: /remove/i }));
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    // The refusal has landed and the panel is closed: the DOM is settled.
    await screen.findByText(
      /was filed under this project while you were looking/i,
    );

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /remove/i }),
    );
  });

  it("describes the destructive control with the question, not a blocked reason", async () => {
    // Two paragraphs can hold the same id at once: the confirmation is open
    // while a report lands on the same jobsite, and the blocked reason mounts
    // ahead of it in document order. aria-describedby resolves to the FIRST
    // match, so the control that cannot be undone would be described as
    // "3 reports." and the sentence naming what the removal destroys would
    // never be announced.
    let live = project({
      report_count: 0,
      active_upload_count: 0,
      failed_upload_count: 2,
    });
    fetchStub = stubFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "DELETE") return new Response(null, { status: 204 });
      return jsonResponse([live]);
    });
    const user = userEvent.setup();
    const { queryClient } = renderWithClient(
      <ManageProjectsSection onShowProject={noop} />,
    );
    await user.click(screen.getByRole("button", { name: /manage projects/i }));
    await user.click(await screen.findByRole("button", { name: /remove/i }));

    live = { ...live, report_count: 3 };
    const getsBefore = fetchStub.calls.filter(
      (c) => (c.method ?? "GET") === "GET",
    ).length;
    void queryClient.refetchQueries({ queryKey: getListProjectsQueryKey() });
    await waitFor(() => {
      expect(
        fetchStub.calls.filter((c) => (c.method ?? "GET") === "GET").length,
      ).toBeGreaterThan(getsBefore);
    });
    await screen.findByText(/3 reports\./i);

    const confirm = screen.getByRole("button", { name: /^remove$/i });
    const describedBy = confirm.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy as string);
    expect(description?.textContent).toMatch(/This cannot be undone/i);
  });

  it("says the world moved when the server refuses a stale confirmation", async () => {
    fetchStub = stubFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "DELETE") {
        // Refused only for a STALE count, so reverting the parameter on either
        // end turns this red. `errorResponse(409)` regardless of the request
        // passes with the whole fence removed, and the name would still claim
        // otherwise.
        const seen = new URL(url, "http://localhost").searchParams.get(
          "failed_uploads_seen",
        );
        return seen !== null && Number(seen) < 2
          ? errorResponse(409)
          : new Response(null, { status: 204 });
      }
      return jsonResponse([
        project({
          report_count: 0,
          active_upload_count: 0,
          failed_upload_count: 1,
        }),
      ]);
    });
    const user = userEvent.setup();
    renderWithClient(<ManageProjectsSection onShowProject={noop} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));
    await user.click(await screen.findByRole("button", { name: /remove/i }));
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    expect(
      await screen.findByText(
        /was filed under this project while you were looking/i,
      ),
    ).toBeInTheDocument();
    // And the recovery it names has to be one that exists. "Refresh to see it"
    // was true while a 409 always meant a report or an upload the row then
    // rendered; the stale-count refusal changes nothing the row shows, so the
    // only way to see what moved is to open the question again.
    expect(
      screen.getByText(/check the jobsite again before removing it/i),
    ).toBeInTheDocument();
  });

  it("announces a removal, because the row it happened on is gone", async () => {
    const user = await openPanel([
      project({ report_count: 0, active_upload_count: 0 }),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove/i }));
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    await waitFor(() => {
      expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
        "Removed Perry's - Cypress Wood.",
      );
    });
    // And the row really is gone, which is the half the announcement claims.
    // Asserting only the text passes against a component that never refetches.
    await waitFor(() => {
      expect(
        screen.queryByText("Perry's - Cypress Wood"),
      ).not.toBeInTheDocument();
    });
  });

  it("offers a Retry when the list cannot be loaded", async () => {
    fetchStub = stubFetch(() => errorResponse(500));
    const user = userEvent.setup();
    renderWithClient(<ManageProjectsSection onShowProject={noop} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));

    // The failure mode here is jobsite cellular, so the copy names it and the
    // control is a real way out rather than a dead end.
    expect(await screen.findByText(/check your signal/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  /**
   * THE ONE REAL GAP FROM CARD 86bbetb9z, and the card overstated it.
   *
   * That card says all three destructive confirmations in this product are
   * silent to a screen reader, with no announcement and no focus change. Two of
   * them are not: the report delete and the finding delete both move focus into
   * their confirm button and point its `aria-describedby` at the question, and
   * both carry a note explaining that an assertive region on top of that would
   * either speak twice or be cancelled by the focus move. Only this one, the
   * jobsite removal, was left behind.
   *
   * It matters more than a missing announcement alone. The Remove trigger
   * UNMOUNTS when the confirmation replaces it, so focus does not merely stay
   * put, it falls to the document body. A keyboard user is dropped at the top
   * of the page, on the one action in this panel that cannot be undone.
   * Measured before the fix: the active element was the document body.
   */
  /**
   * The detail has to reach the DESTRUCTIVE MOMENT, not just the row. Raised by
   * review: the row carried the date while the Remove button's accessible name
   * stayed "Remove" for both colliding jobsites, the confirmation read the same
   * sentence for both, and so did the announcement. Anyone reading only the
   * question still got an identical sentence at the one step that cannot be
   * undone.
   *
   * The fixture uses two REMOVABLE colliding rows, which the disambiguation
   * test above does not: with reports filed, Remove is disabled and the
   * destructive path is never reached at all.
   */
  it("names which of two same-named jobsites is about to be removed", async () => {
    const user = await openPanel([
      project({
        id: 7,
        name: "Perry's",
        created_at: "2026-03-04T15:00:00.000Z",
        report_count: 0,
        active_upload_count: 0,
      }),
      project({
        id: 8,
        name: "Perry's",
        created_at: "2026-09-12T15:00:00.000Z",
        report_count: 0,
        active_upload_count: 0,
      }),
    ]);

    // Two Remove triggers, and they must not share one accessible name.
    const triggers = await screen.findAllByRole("button", { name: /^Remove/ });
    expect(triggers).toHaveLength(2);
    expect(triggers[0].getAttribute("aria-label")).not.toBe(
      triggers[1].getAttribute("aria-label"),
    );

    await user.click(triggers[0]);

    const question = await screen.findByText(/this cannot be undone/i);
    expect(question.textContent).toMatch(/added /i);
  });

  it("moves focus into the confirm button, so the question is announced", async () => {
    const user = await openPanel([
      project({ report_count: 0, active_upload_count: 0 }),
    ]);

    await user.click(await screen.findByRole("button", { name: /remove/i }));

    // The confirm button carries the same label as the trigger, so what
    // identifies it here is that it is described by the question.
    await waitFor(() => {
      const confirm = screen.getByRole("button", { name: /^remove$/i });
      expect(confirm).toHaveFocus();
      expect(confirm).toHaveAttribute("aria-describedby");
    });
  });

  it("does not drop focus to the document when the trigger unmounts", async () => {
    const user = await openPanel([
      project({ report_count: 0, active_upload_count: 0 }),
    ]);

    await user.click(await screen.findByRole("button", { name: /remove/i }));

    // The half that names the failure. Without the focus move this is exactly
    // where focus lands, and a test asserting only that the confirmation
    // appeared would pass while the keyboard user sat at the top of the page.
    await screen.findByText(/this cannot be undone/i);
    expect(document.activeElement).not.toBe(document.body);
  });

  /**
   * CARD 86bbetbae, the manage panel's half. Two jobsites may share a name by
   * design (the API contract says so), and this panel puts a Remove button next
   * to each, so a pair that reads identically is a pair where the wrong one can
   * be removed permanently.
   *
   * The fixture is the point: a list of uniquely named jobsites would pass with
   * the feature deleted.
   */
  it("tells two same-named jobsites apart, and leaves a unique one plain", async () => {
    await openPanel([
      project({
        id: 7,
        name: "Perry's",
        created_at: "2026-03-04T15:00:00.000Z",
      }),
      project({
        id: 8,
        name: "Perry's",
        created_at: "2026-09-12T15:00:00.000Z",
      }),
      project({
        id: 9,
        name: "Katy Mills",
        created_at: "2026-03-04T15:00:00.000Z",
      }),
    ]);

    const added = await screen.findAllByText(/^Added /);
    // Exactly the two that collide, and they do not read the same.
    expect(added).toHaveLength(2);
    expect(added[0].textContent).not.toBe(added[1].textContent);
  });
});

// A refusing control has two jobs a shared primitive cannot do for it: say WHY
// on screen, and reach that reason from the control itself. Both of these were
// broken in rename and correct in manage-projects on the same day, which is why
// they are tested here rather than assumed from the primitives.
describe("a control that refuses says why, and the refusal holds", () => {
  beforeEach(() => {
    fetchStub = stubFetch((url, init) => {
      if (url.startsWith(PROJECTS_URL) && (init?.method ?? "GET") === "GET") {
        return jsonResponse([project()]);
      }
      return jsonResponse(project());
    });
  });

  it("rename's refused Save is wired to the reason a PM can read", async () => {
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);
    await user.click(screen.getByRole("button", { name: /^rename$/i }));

    const save = await screen.findByRole("button", { name: /^save$/i });
    expect(save).toHaveAttribute("aria-disabled", "true");

    // The wiring, not just the presence of text. `blockedId` was declared and
    // never used for a day: the reason rendered, the button announced itself as
    // disabled, and nothing connected them.
    const describedBy = save.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const reason = document.getElementById(describedBy as string);
    expect(reason).toBeInTheDocument();
    expect(reason).toHaveTextContent(/name has not changed/i);
  });

  it("rename refuses the submit itself, not just with a class", async () => {
    // The utility that disables pointer events was removed so a tap gives the
    // PM a press tint instead of silence, which makes the handler's early
    // return the ONLY thing refusing the write. This is that test.
    //
    // IT PROVES THE RECORDER IS LIVE FIRST, and that is not ceremony. The
    // obvious version of this test clicks the refused Save and waits for "no
    // write happened", which is true the instant the click returns and long
    // before any request could have been sent. Written that way it passed with
    // the guard DELETED. So: make a real rename, watch it land, then go back to
    // the refused state and show the count does not move again.
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);
    await user.click(screen.getByRole("button", { name: /^rename$/i }));

    // RecordedCall carries `method` directly. Reading it off a nested `init`
    // yields undefined, defaults to "GET", and pins this counter at zero, which
    // is the second reason the first version of this test could never fail.
    const writes = () =>
      fetchStub.calls.filter((c) => c.method !== "GET").length;

    const field = await screen.findByLabelText(/project name/i);
    await user.clear(field);
    await user.type(field, "Perry's - Cypress Wood East");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(writes()).toBe(1));

    // Back into the refused state, with a recorder now known to work.
    await user.click(screen.getByRole("button", { name: /^rename$/i }));
    const field2 = await screen.findByLabelText(/project name/i);
    await user.clear(field2);
    await user.type(field2, "Perry's - Cypress Wood");
    const save = screen.getByRole("button", { name: /^save$/i });
    await waitFor(() => expect(save).toHaveAttribute("aria-disabled", "true"));
    await user.click(save);
    await waitFor(() => expect(writes()).toBe(1));
  });

  it("manage's refused Remove is wired to its reason and refuses the click", async () => {
    const user = userEvent.setup();
    renderWithClient(<ManageProjectsSection onShowProject={() => {}} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));

    const remove = await screen.findByRole("button", { name: /^remove$/i });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    const describedBy = remove.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toBeInTheDocument();

    // Same reasoning as rename: with pointer events restored, the guard in the
    // handler is what stops the confirmation appearing on a blocked jobsite.
    await user.click(remove);
    await waitFor(() => {
      expect(screen.queryByText(/this cannot be undone/i)).toBeNull();
    });
  });
});

// A refusal that changes nothing on screen is a broken control, not a refusal.
// These pin the ANSWER, which is the half the earlier version of this work got
// wrong: it delivered the tap and relied on a press tint that cannot fire,
// because both elevate utilities exclude aria-disabled controls.
describe("a refused tap answers rather than doing nothing", () => {
  beforeEach(() => {
    fetchStub = stubFetch((url, init) => {
      if (url.startsWith(PROJECTS_URL) && (init?.method ?? "GET") === "GET") {
        return jsonResponse([project()]);
      }
      return jsonResponse(project());
    });
  });

  it("rename moves focus to the reason when Save refuses", async () => {
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);
    await user.click(screen.getByRole("button", { name: /^rename$/i }));

    const save = await screen.findByRole("button", { name: /^save$/i });
    const reason = document.getElementById(
      save.getAttribute("aria-describedby") as string,
    );
    expect(reason).not.toBe(document.activeElement);

    await user.click(save);
    await waitFor(() => expect(document.activeElement).toBe(reason));
  });

  it("manage moves focus to the reason when Remove refuses", async () => {
    const user = userEvent.setup();
    renderWithClient(<ManageProjectsSection onShowProject={() => {}} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));

    const remove = await screen.findByRole("button", { name: /^remove$/i });
    const reason = document.getElementById(
      remove.getAttribute("aria-describedby") as string,
    );
    expect(reason).not.toBe(document.activeElement);

    await user.click(remove);
    await waitFor(() => expect(document.activeElement).toBe(reason));
  });

  it("manage does not point at a reason that is not on the page", async () => {
    // THE CASE THAT SEPARATES THE TWO SPELLINGS. Gating the attribute on
    // `disabled` looks equivalent, and is, everywhere except here: `disabled`
    // also covers the in-flight write, and no reason paragraph renders then.
    // So during a delete the button announced itself unavailable and pointed at
    // an id that was not in the document, and a screen reader read no reason.
    //
    // It needs a REMOVABLE project and a write that never lands. With a blocked
    // project the two spellings agree, which is why the first version of this
    // test passed against the old code.
    const user = userEvent.setup();
    fetchStub = stubFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (url.startsWith(PROJECTS_URL) && method === "GET") {
        return jsonResponse([project({ report_count: 0 })]);
      }
      if (method === "DELETE") return new Promise<Response>(() => {});
      return jsonResponse(project({ report_count: 0 }));
    });
    renderWithClient(<ManageProjectsSection onShowProject={() => {}} />);
    await user.click(screen.getByRole("button", { name: /manage projects/i }));

    // Both the row control and the confirm control are named "Remove", and the
    // row one is unmounted while confirming, so the same query drives both taps.
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));
    await screen.findByText(/this cannot be undone/i);
    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    // The write is in flight and never resolves, so the row is back to its
    // Remove control with isPending true.
    const remove = await screen.findByRole("button", { name: /^remove$/i });
    await waitFor(() =>
      expect(remove).toHaveAttribute("aria-disabled", "true"),
    );
    const described = remove.getAttribute("aria-describedby");
    if (described !== null) {
      expect(document.getElementById(described)).toBeInTheDocument();
    }
  });
});

// Focusing a conditionally rendered element creates a focus-LOSS path that did
// not exist before it. The repo has shipped that exact regression once already.
// The trigger here is ordinary: the query client refetches on window focus with
// no staleTime, so an upload finishing while the PM is in another app clears
// the block and unmounts the paragraph they are standing on.
describe("focus does not fall to the document when the reason clears", () => {
  it("manage hands focus back to Remove when the block lifts", async () => {
    const user = userEvent.setup();
    let uploads = 1;
    fetchStub = stubFetch((url, init) => {
      if (url.startsWith(PROJECTS_URL) && (init?.method ?? "GET") === "GET") {
        return jsonResponse([
          project({ report_count: 0, active_upload_count: uploads }),
        ]);
      }
      return jsonResponse(project({ report_count: 0 }));
    });
    const { queryClient } = renderWithClient(
      <ManageProjectsSection onShowProject={() => {}} />,
    );
    await user.click(screen.getByRole("button", { name: /manage projects/i }));

    const remove = await screen.findByRole("button", { name: /^remove$/i });
    await user.click(remove);
    const reason = document.getElementById(
      remove.getAttribute("aria-describedby") as string,
    );
    await waitFor(() => expect(document.activeElement).toBe(reason));

    // The upload finishes and the list refetches underneath the PM.
    uploads = 0;
    await queryClient.invalidateQueries();

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^remove$/i }),
      ).not.toHaveAttribute("aria-disabled", "true"),
    );
    // Not <body>. That is the whole assertion.
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /^remove$/i }),
    );
  });

  it("rename hands focus back to Save when the name becomes valid", async () => {
    const user = userEvent.setup();
    renderWithClient(<RenameProjectSection report={report()} />);
    await user.click(screen.getByRole("button", { name: /^rename$/i }));

    const save = await screen.findByRole("button", { name: /^save$/i });
    await user.click(save);
    const reason = document.getElementById(
      save.getAttribute("aria-describedby") as string,
    );
    await waitFor(() => expect(document.activeElement).toBe(reason));

    // Typing clears the block, which unmounts the paragraph holding focus.
    await user.type(await screen.findByLabelText(/project name/i), " East");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^save$/i }),
      ).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(document.activeElement).not.toBe(document.body);
  });
});
