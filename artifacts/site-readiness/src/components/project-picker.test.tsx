import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project } from "@workspace/api-client-react";
import { ProjectPicker, type ProjectSelection } from "./project-picker";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  errorResponse,
  pendingForever,
} from "@/test/utils";

const PROJECTS_URL = "/api/projects";

function project(id: number, name: string): Project {
  // The counts are required by the contract and are not optional here even
  // though the picker never reads them: they exist so the manage section can
  // decide whether a jobsite is deletable. A fixture that omits them stops
  // compiling, which is how this file learned about them.
  return {
    id,
    name,
    created_at: "2026-07-01T12:00:00.000Z",
    report_count: 1,
    active_upload_count: 0,
    failed_upload_count: 0,
  };
}

const PROJECTS = [
  project(1, "Perry's - Cypress Wood"),
  project(2, "136 30th Street"),
];

/**
 * The picker's trigger.
 *
 * Queried by role plus the label text, not by the visible "Select a project".
 * role="combobox" does not take its accessible name from its own content, so
 * the name is whatever the associated <label for="project-picker"> says, which
 * is "Project *". The placeholder or the selected project name is text content
 * on the same element, asserted with toHaveTextContent.
 */
const TRIGGER = { name: /^project\s*\*?$/i } as const;

/**
 * Renders the picker in its uncontrolled-from-the-test form: a spy for
 * onChange, and no initial selection. Returns the spy, a user-event instance,
 * and a rerender that keeps the same QueryClient so the project list is not
 * refetched.
 */
function setup(options: { value?: ProjectSelection | null } = {}) {
  const onChange = vi.fn<(value: ProjectSelection | null) => void>();
  const user = userEvent.setup();
  const rendered = renderWithClient(
    <ProjectPicker value={options.value ?? null} onChange={onChange} />,
  );
  const rerenderPicker = (props: { disabled?: boolean } = {}) =>
    rendered.rerenderWithClient(
      <ProjectPicker
        value={options.value ?? null}
        onChange={onChange}
        {...props}
      />,
    );
  return { onChange, user, rerenderPicker, ...rendered };
}

/**
 * The trigger, once the project list has arrived.
 *
 * A bare findByRole would resolve immediately, because the trigger is in the
 * DOM during loading too and its accessible name does not change. It is only
 * `disabled` that does, so waiting on that is what actually waits for the
 * fetch. Clicking too early is a silent no-op on a disabled button, which
 * surfaces later as a confusing "cannot find option".
 */
async function findLoadedTrigger(): Promise<HTMLElement> {
  const trigger = await screen.findByRole("combobox", TRIGGER);
  await waitFor(() => expect(trigger).toBeEnabled());
  return trigger;
}

/**
 * The "New Project" action.
 *
 * A button in the popover footer, NOT an option in the listbox. It used to be a
 * cmdk item and that was the source of three defects; see the comment on it in
 * project-picker.tsx. Querying it by button role is therefore load-bearing: if
 * someone moves it back into CommandList it becomes an option and every test
 * that goes through here fails.
 */
function findNewProjectAction(): Promise<HTMLElement> {
  return screen.findByRole("button", { name: /new project/i });
}

/** Opens the popover and enters the inline create-project mode. */
async function enterCreateMode(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await findLoadedTrigger());
  await user.click(await findNewProjectAction());
  return screen.findByLabelText(/new project name/i);
}

describe("ProjectPicker", () => {
  describe("loading the project list", () => {
    it("shows a loading label and refuses to open until the list arrives", () => {
      stubFetch(() => pendingForever());
      setup();

      const trigger = screen.getByRole("combobox");
      expect(trigger).toBeDisabled();
      expect(trigger).toHaveTextContent("Loading projects");
      // A project is mandatory, so opening an empty dropdown mid-load would
      // read as "no projects exist".
      expect(trigger).toHaveAttribute("aria-expanded", "false");
    });

    it("replaces the loading label with the placeholder once loaded", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      setup();

      const trigger = await findLoadedTrigger();
      expect(trigger).not.toHaveTextContent("Loading projects");
      expect(trigger).toHaveTextContent("Select a project");
    });
  });

  describe("when the list fails to load", () => {
    it("offers a retry instead of an empty dropdown", async () => {
      stubFetch(() => errorResponse(503));
      setup();

      expect(
        await screen.findByText(/could not load the project list/i),
      ).toBeInTheDocument();
      // The dead end is the point: no combobox to open, so the PM cannot
      // mistake a failed fetch for an empty database.
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /retry/i })).toBeEnabled();
    });

    it("Retry issues a real second request and recovers on success", async () => {
      let attempt = 0;
      const fetchStub = stubFetch(() => {
        attempt += 1;
        return attempt === 1 ? errorResponse(503) : jsonResponse(PROJECTS);
      });
      const { user } = setup();

      await screen.findByRole("button", { name: /retry/i });
      expect(fetchStub.callsTo(PROJECTS_URL)).toHaveLength(1);

      await user.click(screen.getByRole("button", { name: /retry/i }));

      // The assertion that makes this test worth having: a second request
      // actually reached the network layer. A mocked hook could not show this.
      await waitFor(() =>
        expect(fetchStub.callsTo(PROJECTS_URL)).toHaveLength(2),
      );
      expect(await screen.findByRole("combobox", TRIGGER)).toBeInTheDocument();
      expect(
        screen.queryByText(/could not load the project list/i),
      ).not.toBeInTheDocument();
    });
  });

  describe("the empty and no-match messages", () => {
    it("tells a PM the database is empty when there are no projects", async () => {
      stubFetch(() => jsonResponse([]));
      const { user } = setup();

      await user.click(await findLoadedTrigger());

      expect(
        await screen.findByText(
          /no projects yet\. create the first one below/i,
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/no project matches that search/i),
      ).not.toBeInTheDocument();
    });

    it("says the search matched nothing when the list is not empty", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user } = setup();

      await user.click(await findLoadedTrigger());
      await user.type(
        await screen.findByPlaceholderText(/search projects/i),
        "zzzz",
      );

      expect(
        await screen.findByText(/no project matches that search/i),
      ).toBeInTheDocument();
      // The two messages are different on purpose. A fresh database and a bad
      // search need different next actions, so neither may stand in for the
      // other.
      expect(screen.queryByText(/no projects yet/i)).not.toBeInTheDocument();
    });

    it("keeps New Project reachable when the search matches nothing", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      await user.click(await findLoadedTrigger());
      await user.type(
        await screen.findByPlaceholderText(/search projects/i),
        "zzzz",
      );

      // The moment the escape hatch matters most: the PM searched for their
      // jobsite, it is not in the list, and creating it is the only way on.
      // Before 86bb4p734 the item was filtered out with everything else.
      await user.click(await findNewProjectAction());

      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(
        await screen.findByLabelText(/new project name/i),
      ).toBeInTheDocument();
    });

    it("announces the no-match message from a region that predates it", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user } = setup();

      await user.click(await findLoadedTrigger());
      const search = await screen.findByPlaceholderText(/search projects/i);

      // Present and empty before any message exists. That ordering is the
      // point: a live region announces reliably only if it was already in the
      // DOM when its contents changed, so this must not mount with the message.
      const region = document.querySelector("[aria-live]");
      expect(region).not.toBeNull();
      expect(region).toHaveAttribute("aria-live", "polite");
      expect(region).toBeEmptyDOMElement();

      await user.type(search, "zzzz");
      await waitFor(() =>
        expect(region).toHaveTextContent(/no project matches that search/i),
      );

      // Same node throughout, not a remount.
      expect(document.querySelector("[aria-live]")).toBe(region);
    });

    it("announces the empty-database message from that same region", async () => {
      stubFetch(() => jsonResponse([]));
      const { user } = setup();

      await user.click(await findLoadedTrigger());

      // Both wordings share one element, so both have to be inside the live
      // region. Asserting only the no-match one leaves a change that moves the
      // empty-database wording outside it completely unprotected.
      const region = document.querySelector("[aria-live]");
      expect(region).not.toBeNull();
      await waitFor(() =>
        expect(region).toHaveTextContent(
          /no projects yet\. create the first one below/i,
        ),
      );
    });

    it("shows New Project alongside the empty-database message", async () => {
      stubFetch(() => jsonResponse([]));
      const { user } = setup();

      await user.click(await findLoadedTrigger());

      // "Create the first one below" has to have something below it.
      expect(await screen.findByText(/no projects yet/i)).toBeInTheDocument();
      expect(await findNewProjectAction()).toBeInTheDocument();
    });

    it("keeps New Project keyboard reachable on an empty database", async () => {
      stubFetch(() => jsonResponse([]));
      const { user, onChange } = setup();

      await user.click(await findLoadedTrigger());
      await screen.findByPlaceholderText(/search projects/i);

      // With zero projects there is nothing in the listbox to arrow onto, so
      // Tab out of the search field is the only keyboard route to the action.
      // This is the case the previous forceMount approach broke silently: a
      // force-mounted cmdk item skips registration, so nothing was highlighted
      // and Enter, which dispatches on the highlighted item, did nothing.
      await user.tab();
      const action = await findNewProjectAction();
      expect(action).toHaveFocus();

      await user.keyboard("{Enter}");

      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(
        await screen.findByLabelText(/new project name/i),
      ).toBeInTheDocument();
    });
  });

  describe("picking an existing project", () => {
    it("reports the id, not just the name, and closes the popover", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      await user.click(await findLoadedTrigger());
      await user.click(
        await screen.findByRole("option", { name: /136 30th street/i }),
      );

      // Names are not unique, so the id is the part the API needs. A selection
      // carrying only the name would be silently wrong for two same-named
      // jobsites.
      expect(onChange).toHaveBeenCalledWith({
        kind: "existing",
        id: 2,
        name: "136 30th Street",
      });
      await waitFor(() =>
        expect(screen.getByRole("combobox")).toHaveAttribute(
          "aria-expanded",
          "false",
        ),
      );
    });

    it("keeps two same-named projects independently clickable", async () => {
      stubFetch(() =>
        jsonResponse([project(7, "Perry's"), project(9, "Perry's")]),
      );
      const { user, onChange } = setup();

      await user.click(await findLoadedTrigger());
      // Matched on the leading name rather than the whole accessible name.
      // Same-named rows now carry a detail after it, and that detail is part of
      // the accessible name ON PURPOSE: it is how a screen reader user tells
      // the two apart, so an anchored exact match would be asserting the defect.
      const options = await screen.findAllByRole("option", {
        name: /^Perry's/,
      });
      expect(options).toHaveLength(2);

      await user.click(options[1]);

      expect(onChange).toHaveBeenCalledWith({
        kind: "existing",
        id: 9,
        name: "Perry's",
      });
    });

    it("selects the highlighted one of two same-named projects by keyboard", async () => {
      stubFetch(() =>
        jsonResponse([project(7, "Perry's"), project(9, "Perry's")]),
      );
      const { user, onChange } = setup();

      await user.click(await findLoadedTrigger());
      await screen.findAllByRole("option", { name: /^Perry's/ });

      // Keyboard, not a click, and that distinction is the whole test. Clicking
      // works either way because onSelect is bound per item by React, so a
      // click-only test passes even when both items carry the same cmdk value.
      //
      // cmdk's Enter handler dispatches its select event on the one currently
      // highlighted element, which it finds with a query for the selected item.
      // Highlighting is tracked by VALUE, so two items sharing a value are both
      // marked selected and the query returns the first, making the second
      // project unreachable by keyboard. The component composes name and id
      // into the value to keep them distinct.
      await user.keyboard("{ArrowDown}{Enter}");

      expect(onChange).toHaveBeenCalledWith({
        kind: "existing",
        id: 9,
        name: "Perry's",
      });
    });
  });

  describe("creating a new project", () => {
    it("swaps to a name field and reports the typed name", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      const input = await enterCreateMode(user);

      // Entering create mode clears any previous selection, so a stale
      // project_id cannot ride along with a new_project_name.
      expect(onChange).toHaveBeenLastCalledWith(null);

      await user.type(input, "Willow Creek Bldg 3");

      expect(onChange).toHaveBeenLastCalledWith({
        kind: "new",
        name: "Willow Creek Bldg 3",
      });
    });

    it("trims the name and treats whitespace as no selection", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      const input = await enterCreateMode(user);

      await user.type(input, "  ");
      expect(onChange).toHaveBeenLastCalledWith(null);

      await user.type(input, "Willow  ");
      expect(onChange).toHaveBeenLastCalledWith({
        kind: "new",
        name: "Willow",
      });
    });

    it("Pick Existing leaves create mode and drops the draft", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      await user.type(await enterCreateMode(user), "Abandoned");
      await user.click(screen.getByRole("button", { name: /pick existing/i }));

      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(await screen.findByRole("combobox", TRIGGER)).toBeInTheDocument();
      expect(
        screen.queryByLabelText(/new project name/i),
      ).not.toBeInTheDocument();
    });

    it("does not re-enter create mode with the abandoned draft still in it", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user } = setup();

      await user.type(await enterCreateMode(user), "Abandoned");
      await user.click(screen.getByRole("button", { name: /pick existing/i }));

      // Leaving clears the draft, so coming back is a fresh field rather than
      // a name the PM already decided against.
      expect(await enterCreateMode(user)).toHaveValue("");
    });
  });

  describe("the duplicate-name warning", () => {
    it("warns about a collision and still commits the name", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      const input = await enterCreateMode(user);
      // Different case and padding from the stored name, because a PM retyping
      // a jobsite will not reproduce it exactly.
      await user.type(input, "  perry's - CYPRESS WOOD  ");

      const warning = await screen.findByRole("status");
      expect(warning).toHaveTextContent(/already exists/i);
      expect(warning).toHaveTextContent("Perry's - Cypress Wood");

      // Warn, never block. Two real jobsites can share a name, so the value
      // still has to reach the parent and the field must stay usable.
      expect(onChange).toHaveBeenLastCalledWith({
        kind: "new",
        name: "perry's - CYPRESS WOOD",
      });
      expect(input).toBeEnabled();
      expect(input).toHaveAttribute(
        "aria-describedby",
        "project-duplicate-warning",
      );
      expect(warning).toHaveAttribute("id", "project-duplicate-warning");
    });

    it("stays quiet for a name that collides with nothing", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, onChange } = setup();

      const input = await enterCreateMode(user);
      await user.type(input, "Perry's - Cypress Woodlands");

      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(input).not.toHaveAttribute("aria-describedby");
      expect(onChange).toHaveBeenLastCalledWith({
        kind: "new",
        name: "Perry's - Cypress Woodlands",
      });
    });
  });

  describe("as a phone tool", () => {
    it("puts touch-manipulation on every tap target", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user } = setup();

      // Asserting a class is normally testing the implementation, but here the
      // class IS the requirement: without it Safari holds every tap for ~300ms
      // waiting for a double-tap-to-zoom. This is a field tool used one-handed
      // on a jobsite, and the project rows shipped without it.
      const trigger = await findLoadedTrigger();
      expect(trigger).toHaveClass("touch-manipulation");

      await user.click(trigger);
      const options = await screen.findAllByRole("option");
      // One per jobsite. A regression on any single row fails here rather than
      // being averaged away.
      expect(options).toHaveLength(PROJECTS.length);
      for (const option of options) {
        expect(option).toHaveClass("touch-manipulation");
      }
      expect(
        await screen.findByPlaceholderText(/search projects/i),
      ).toHaveClass("touch-manipulation");
      expect(await findNewProjectAction()).toHaveClass("touch-manipulation");

      // Already open, so click the action directly rather than going through
      // enterCreateMode, which would click the trigger again and close it.
      await user.click(await findNewProjectAction());

      expect(await screen.findByLabelText(/new project name/i)).toHaveClass(
        "touch-manipulation",
      );
      expect(
        screen.getByRole("button", { name: /pick existing/i }),
      ).toHaveClass("touch-manipulation");
    });

    it("gives New Project a full 44px touch target", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user } = setup();

      await user.click(await findLoadedTrigger());

      // min-h-11 is 44px. The Button default carries that floor itself now, so
      // this no longer proves the class is load-bearing, only that it is still
      // there. It stays because `components/ui` is vendored: a re-vendor resets
      // the primitive, and this call-site token is what would still be holding
      // the escape hatch at 44 when it does. The floor on the primitive is
      // asserted separately, in interaction-feedback.test.ts.
      expect(await findNewProjectAction()).toHaveClass("min-h-11");
    });

    it("puts touch-manipulation on the error-state Retry too", async () => {
      stubFetch(() => errorResponse(503));
      setup();

      // The error state is a separate render path, so the tap-target rule has
      // to be asserted there separately. "Every tap target" in the test above
      // means every one it can reach, and it cannot reach this one.
      expect(await screen.findByRole("button", { name: /retry/i })).toHaveClass(
        "touch-manipulation",
      );
    });
  });

  describe("when the parent disables the picker", () => {
    it("disables the trigger", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { rerenderPicker } = setup();

      // Wait for the load to finish first, otherwise this passes on the
      // loading state's own disabled attribute and says nothing about the prop.
      expect(await findLoadedTrigger()).toBeEnabled();

      rerenderPicker({ disabled: true });
      expect(screen.getByRole("combobox")).toBeDisabled();
    });

    it("disables the name field and Pick Existing in create mode", async () => {
      stubFetch(() => jsonResponse(PROJECTS));
      const { user, rerenderPicker } = setup();

      // Create mode is internal state with no way in while disabled, so enter
      // it first and then disable, which is what the parent does while an
      // upload is in flight.
      const input = await enterCreateMode(user);
      expect(input).toBeEnabled();

      rerenderPicker({ disabled: true });

      expect(screen.getByLabelText(/new project name/i)).toBeDisabled();
      expect(
        screen.getByRole("button", { name: /pick existing/i }),
      ).toBeDisabled();
    });
  });
});

/**
 * CARD 86bbetbae. Two jobsites are allowed to carry the same name, and the API
 * contract says so in as many words, but nothing on screen told them apart, so
 * a project manager picking one in the upload flow was picking blind and a
 * report could be filed against the wrong site.
 *
 * DECIDED RATHER THAN ASKED: allow the duplicate and show a distinguishing
 * detail, because refusing would block a real case (two buildings sharing a
 * name on different streets) and is the harder thing to undo.
 *
 * The fixtures here are the point. A list of uniquely named projects would pass
 * every assertion below with the feature deleted, which is the shape of test
 * this repository has been caught writing before.
 */
describe("telling two jobsites with the same name apart", () => {
  const SAME_NAME: Project[] = [
    {
      id: 7,
      name: "Perry's",
      created_at: "2026-03-04T15:00:00.000Z",
      report_count: 1,
      active_upload_count: 0,
      failed_upload_count: 0,
    },
    {
      id: 8,
      name: "Perry's",
      created_at: "2026-09-12T15:00:00.000Z",
      report_count: 1,
      active_upload_count: 0,
      failed_upload_count: 0,
    },
    {
      id: 9,
      name: "Katy Mills",
      created_at: "2026-03-04T15:00:00.000Z",
      report_count: 1,
      active_upload_count: 0,
      failed_upload_count: 0,
    },
  ];

  it("gives each colliding row a detail that differs", async () => {
    stubFetch(() => jsonResponse(SAME_NAME));
    const { user } = setup();

    await user.click(await findLoadedTrigger());

    const options = await screen.findAllByRole("option");
    const colliding = options.filter((o) =>
      /Perry's/.test(o.textContent ?? ""),
    );
    expect(colliding).toHaveLength(2);

    // The assertion that matters: the two rows no longer read the same. Both
    // carry a date, and the dates are different, so the PM can choose.
    const texts = colliding.map((o) => o.textContent ?? "");
    expect(texts[0]).not.toBe(texts[1]);
    expect(texts[0]).toMatch(/Added /);
    expect(texts[1]).toMatch(/Added /);
  });

  it("leaves a uniquely named jobsite alone", async () => {
    stubFetch(() => jsonResponse(SAME_NAME));
    const { user } = setup();

    await user.click(await findLoadedTrigger());

    const unique = (await screen.findAllByRole("option")).find((o) =>
      /Katy Mills/.test(o.textContent ?? ""),
    );
    // On every row this would be noise in the control a PM uses most, and
    // vertical space on a 390px screen. Its absence here is what proves the
    // detail is conditional rather than decoration.
    expect(unique?.textContent).not.toMatch(/Added /);
  });

  it("keeps the mark when a search narrows the list to one of the pair", async () => {
    stubFetch(() => jsonResponse(SAME_NAME));
    const { user } = setup();

    await user.click(await findLoadedTrigger());
    // cmdk searches the item value, which is `${name} ${id}`, so this narrows
    // to exactly one of the colliding pair.
    await user.type(screen.getByPlaceholderText(/search/i), "Perry's 7");

    await waitFor(async () => {
      const visible = await screen.findAllByRole("option");
      expect(visible).toHaveLength(1);
    });

    // The collision set is computed over the WHOLE list on purpose. Computed
    // over the filtered view, the surviving row would lose its mark at exactly
    // the moment the PM can no longer see the other one to compare against, and
    // this is the assertion that makes that comment more than a claim.
    expect(screen.getByRole("option").textContent).toMatch(/Added /);
  });

  it("still shows which one was chosen after the dropdown closes", async () => {
    stubFetch(() => jsonResponse(SAME_NAME));
    const { user } = setup({
      value: { kind: "existing", id: 8, name: "Perry's" },
    });

    // The dropdown closes on selection, so without this the form sitting in
    // front of Generate reads just the shared name again and the PM cannot
    // check WHICH jobsite is about to receive the walkthrough.
    const trigger = await findLoadedTrigger();
    await waitFor(() => expect(trigger).toHaveTextContent(/added /i));
    expect(trigger).toHaveTextContent(/Sep 12, 2026/);

    await user.click(trigger);
  });

  it("still selects the right one of the two by id", async () => {
    stubFetch(() => jsonResponse(SAME_NAME));
    const { user, onChange } = setup();

    await user.click(await findLoadedTrigger());
    const options = await screen.findAllByRole("option");
    const second = options.filter((o) =>
      /Perry's/.test(o.textContent ?? ""),
    )[1];
    await user.click(second);

    // The disambiguator is useless if picking the row a PM can now identify
    // still sends the other id.
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        kind: "existing",
        id: 8,
        name: "Perry's",
      }),
    );
  });
});
