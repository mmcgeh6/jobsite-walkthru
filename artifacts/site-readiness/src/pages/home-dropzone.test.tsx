import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  MAX_WALKTHROUGH_BYTES,
  MAX_WALKTHROUGH_LABEL,
} from "@workspace/video-upload";
import { Home } from "./home";
import { Toaster } from "@/components/ui/toaster";
import {
  renderWithClient,
  stubFetch,
  stubXhr,
  jsonResponse,
  type FetchStub,
} from "@/test/utils";

/**
 * The upload dropzone, as an operable control.
 *
 * WHAT THIS FILE COVERS AND WHY IT IS SEPARATE FROM home-filters.test.tsx.
 * The dropzone used to be a bare div carrying an onClick. That is invisible to
 * a screen reader and unreachable by Tab, and it is the ONLY way a walkthrough
 * enters the product: there is no second path to the file picker on this
 * screen. Nothing was broken for a PM on a phone, which is exactly why it went
 * unnoticed for months.
 *
 * WHAT THIS FILE CANNOT DO. jsdom implements no layout and paints nothing, so
 * nothing here proves the control is 44px, that the focus ring is visible, or
 * that a ring appears on Tab and not on a mouse click. Those are
 * `scripts/mobile-gate.mjs`, which drives real Chromium and reads pixels. The
 * split is the same one interaction-feedback.test.ts documents: this file
 * asserts the semantics, the gate asserts the rendering, and neither claims
 * the other's job.
 *
 * WHAT IS RED BEFORE THIS CHANGE. Every assertion in "the empty dropzone is a
 * real button" fails on the previous commit, because there was no button to
 * find. The drag-and-drop cases are regression guards and pass on both sides;
 * they are here because the restructure moved the drag handlers onto a
 * different element and "unchanged" is a claim that needs an instrument.
 */

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };

function stubAll(): FetchStub {
  return stubFetch((url) => {
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects"))
      return jsonResponse([
        { id: 4, name: "Perry's - Cypress Wood", created_at: "2026-07-01" },
      ]);
    if (url.startsWith("/api/reports/owners"))
      return jsonResponse({ owners: [], has_unowned: false });
    if (url.startsWith("/api/reports/stats"))
      return jsonResponse({
        total_reports: 0,
        not_ready_count: 0,
        partially_ready_count: 0,
        complete_count: 0,
        total_findings: 0,
      });
    if (url.startsWith("/api/jobs")) return jsonResponse([]);
    return jsonResponse([]);
  });
}

/**
 * The hidden <input type="file">. Located by tag rather than by role, because
 * a file input has no implicit ARIA role and `display: none` hides it from
 * every accessible query anyway. That is fine: it is the mechanism, not the
 * control. The BUTTON is the control, and it is what the rest of this file
 * asserts against.
 */
const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

const dropzoneButton = () =>
  screen.getByRole("button", { name: /choose or drag a video here/i });

/** A file the drop handler will accept, and one it must reject. */
const videoFile = () =>
  new File(["fake-bytes"], "walkthrough.mp4", { type: "video/mp4" });
const textFile = () => new File(["notes"], "notes.txt", { type: "text/plain" });

/**
 * Fire a real `drop` with a DataTransfer carrying `files`.
 *
 * `fireEvent.drop(el, { dataTransfer: { files } })` is the documented shape and
 * it is what this uses: jsdom has no DataTransfer constructor, so building one
 * is not an option and the plain object is the only way to reach the handler.
 */
const dropFiles = (el: Element, files: File[]) =>
  fireEvent.drop(el, { dataTransfer: { files, types: ["Files"] } });

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("the empty dropzone is a real button", () => {
  it("exposes itself as a button whose name says what it does", async () => {
    stubAll();
    renderWithClient(<Home />);

    const zone = await waitFor(dropzoneButton);
    // An implicit button, not role="button" bolted onto a div: only the real
    // element brings Enter, Space and the focus ring with it, and advertising
    // the role without the behaviour is worse than leaving the div alone.
    expect(zone.tagName).toBe("BUTTON");
    // Not `type="submit"`. This sits inside a page with other forms and a
    // submit button that reaches a form is a page reload, not a file picker.
    expect(zone).toHaveAttribute("type", "button");
  });

  it("is reachable by keyboard", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    // Reached by actually pressing Tab, not by calling .focus(). Scripted focus
    // lands on controls the keyboard cannot reach at all: an element with
    // tabIndex={-1} focuses happily and is skipped by every Tab press, so a
    // .focus()-based assertion passes on precisely the defect this card exists
    // for. userEvent.tab() walks the real tab order.
    //
    // Bounded rather than while(true): a tab order that never reaches the
    // dropzone would otherwise hang the suite instead of failing it.
    let reached = false;
    for (let presses = 0; presses < 30 && !reached; presses += 1) {
      await user.tab();
      reached = document.activeElement === zone;
    }
    expect(reached, "Tab never reached the dropzone in 30 presses").toBe(true);
  });

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("opens the file picker on %s", async (_name, keys) => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    // Spy on the input's own click, which is what the handler calls. This is
    // the handoff the feature rests on, and it is the thing a "the button
    // exists" assertion would never touch.
    const clickSpy = vi
      .spyOn(fileInput(), "click")
      .mockImplementation(() => {});

    zone.focus();
    await user.keyboard(keys);

    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("still opens the file picker on a plain click", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);
    const clickSpy = vi
      .spyOn(fileInput(), "click")
      .mockImplementation(() => {});

    await user.click(zone);

    expect(clickSpy).toHaveBeenCalledTimes(1);
  });
});

describe("the file picker path, from the dialog back into the page", () => {
  /**
   * Fire a real `change` on the hidden input with `files` set.
   *
   * jsdom will not let userEvent.upload set files on a display:none input, and
   * assigning `input.files` directly is a no-op on a real FileList, so the
   * property is redefined. This is the only way to reach `handleFileSelect`,
   * and until it existed the whole picker return path had no coverage:
   * deleting the onChange binding entirely left the suite green.
   */
  const chooseInPicker = (files: File[]) => {
    const input = fileInput();
    Object.defineProperty(input, "files", { value: files, configurable: true });
    fireEvent.change(input);
  };

  it("takes the file back from the picker, not just opens it", async () => {
    stubAll();
    renderWithClient(<Home />);
    await waitFor(dropzoneButton);

    chooseInPicker([videoFile()]);

    expect(await screen.findByText("walkthrough.mp4")).toBeInTheDocument();
  });

  it("rejects a non-video chosen in the picker, the way a dropped one is rejected", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    // The `accept` attribute is a filter the OS dialog offers, not a rule it
    // enforces: every file dialog has an "All files" escape. Before the shared
    // check, this path accepted the .txt silently and let the API reject it
    // after a 500MB upload, while the drop path raised a toast immediately.
    chooseInPicker([textFile()]);

    expect(await screen.findByText(/invalid file type/i)).toBeInTheDocument();
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
  });

  it("clears the input after a rejection so the same file can be re-picked", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    chooseInPicker([textFile()]);
    await screen.findByText(/invalid file type/i);

    // A file input that still holds the rejected file fires no change event
    // when the same file is chosen again, which reads as a dead control.
    expect(fileInput().value).toBe("");
  });
});

describe("the drag and drop path survives the restructure", () => {
  it("accepts a dropped video", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [videoFile()]);

    expect(await screen.findByText("walkthrough.mp4")).toBeInTheDocument();
  });

  it("rejects a dropped non-video and says so", async () => {
    stubAll();
    // The Toaster is mounted by App, not by Home, so a page rendered on its own
    // reaches the toast store and paints nothing. Mounting it HERE and nowhere
    // else in this file is deliberate: the store is module-global, so a toast
    // raised by this case would otherwise turn up in the DOM of every case
    // that ran after it.
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [textFile()]);

    expect(await screen.findByText(/invalid file type/i)).toBeInTheDocument();
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
  });

  it("keeps accepting a drop after a file is already chosen", async () => {
    stubAll();
    renderWithClient(<Home />);
    dropFiles(await waitFor(dropzoneButton), [videoFile()]);
    expect(await screen.findByText("walkthrough.mp4")).toBeInTheDocument();

    // The chosen-file state is a different element from the button, and it
    // carries the drag handlers too. Losing them there is the specific
    // regression this restructure could have introduced and no other
    // assertion in this file would notice.
    const chosen = document.querySelector('[data-dropzone="chosen"]');
    expect(chosen).not.toBeNull();
    dropFiles(chosen as Element, [
      new File(["b"], "second.mp4", { type: "video/mp4" }),
    ]);

    expect(await screen.findByText("second.mp4")).toBeInTheDocument();
  });
});

describe("focus survives the swap between the two states", () => {
  /**
   * WHY THIS BLOCK EXISTS. The two dropzone states are different element
   * TYPES, so React unmounts one and mounts the other rather than patching in
   * place. A keyboard user standing on the button when it disappears is left
   * on a detached node, and the browser's fallback is document.body: measured,
   * not feared. Tabbing from body restarts at the top of the page, so the step
   * after choosing a video was hunting for the project picker from the header.
   *
   * Nothing was broken before this card, because an unfocusable div had no
   * focus to lose. That is why it belongs to this card rather than to a
   * pre-existing-defect list.
   */
  const chosenContainer = () =>
    document.querySelector('[data-dropzone="chosen"]') as HTMLElement | null;

  it("lands focus on the chosen-file state after the picker returns", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);
    vi.spyOn(fileInput(), "click").mockImplementation(() => {});

    // Through the button, because that is the path where focus is lost. The
    // click both opens the picker and arms the restore.
    await user.click(zone);
    const input = fileInput();
    Object.defineProperty(input, "files", {
      value: [videoFile()],
      configurable: true,
    });
    fireEvent.change(input);

    await screen.findByText("walkthrough.mp4");
    await waitFor(() => expect(chosenContainer()).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("returns focus to the dropzone after the file is removed", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    dropFiles(await waitFor(dropzoneButton), [videoFile()]);
    await screen.findByText("walkthrough.mp4");

    await user.click(
      await screen.findByRole("button", { name: /remove file/i }),
    );

    await waitFor(() => expect(dropzoneButton()).toHaveFocus());
  });

  it("does not steal focus when the file arrived by drag and drop", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    // A drop leaves focus wherever the PM had it. Moving it to the dropzone
    // would be a worse bug than the one being fixed, so the restore is armed
    // by the button and by Remove File, never by a drop.
    const search = document.querySelector("#report-search") as HTMLElement;
    search.focus();
    dropFiles(zone, [videoFile()]);
    await screen.findByText("walkthrough.mp4");

    expect(search).toHaveFocus();
  });

  it("leaves focus alone when something else already claimed it", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);
    vi.spyOn(fileInput(), "click").mockImplementation(() => {});

    // Arms the restore, then moves focus somewhere real before the swap. This
    // is the half of the guard the armed flag does NOT cover, and it is
    // asserted separately so the two halves cannot mask each other going
    // missing.
    await user.click(zone);
    const search = document.querySelector("#report-search") as HTMLElement;
    search.focus();

    const input = fileInput();
    Object.defineProperty(input, "files", {
      value: [videoFile()],
      configurable: true,
    });
    fireEvent.change(input);
    await screen.findByText("walkthrough.mp4");

    expect(search).toHaveFocus();
  });

  it("does not carry a stale restore across a rejected pick", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    const zone = await waitFor(dropzoneButton);
    vi.spyOn(fileInput(), "click").mockImplementation(() => {});

    // Arm through the button, then pick something invalid. `file` never
    // changes, so the restore effect never runs and the arm is left standing
    // unless it is cleared here. Without the disarm it would be spent on the
    // NEXT swap, which is a drag-and-drop that must never move focus.
    await user.click(zone);
    const input = fileInput();
    Object.defineProperty(input, "files", {
      value: [textFile()],
      configurable: true,
    });
    fireEvent.change(input);
    await screen.findByText(/invalid file type/i);

    const search = document.querySelector("#report-search") as HTMLElement;
    search.focus();
    search.blur();
    expect(document.activeElement).toBe(document.body);

    dropFiles(dropzoneButton(), [videoFile()]);
    await screen.findByText("walkthrough.mp4");

    // A drop never restores focus. If the stale arm survived the rejection,
    // this drop would consume it and pull focus to the chosen container.
    expect(document.activeElement).toBe(document.body);
  });

  it("does not carry a stale restore across a dismissed dialog", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);
    vi.spyOn(fileInput(), "click").mockImplementation(() => {});

    // Same shape as the rejected-pick case, different trigger: dismissing the
    // dialog fires `cancel` and changes no state, so the arm has to be cleared
    // by the listener or it survives until something else spends it.
    await user.click(zone);
    fireEvent(fileInput(), new Event("cancel"));

    const search = document.querySelector("#report-search") as HTMLElement;
    search.focus();
    search.blur();
    expect(document.activeElement).toBe(document.body);

    dropFiles(dropzoneButton(), [videoFile()]);
    await screen.findByText("walkthrough.mp4");

    expect(document.activeElement).toBe(document.body);
  });

  it("does not add a second tab stop for the chosen-file container", async () => {
    stubAll();
    renderWithClient(<Home />);
    dropFiles(await waitFor(dropzoneButton), [videoFile()]);
    await screen.findByText("walkthrough.mp4");

    // Programmatically focusable so focus has a landing place, but NOT a tab
    // stop: it is not a control and must not sit between the PM and the
    // project picker on every pass through the form.
    expect(chosenContainer()).toHaveAttribute("tabindex", "-1");
  });
});

describe("the two states never nest one control inside another", () => {
  it("puts Remove File outside any button once a file is chosen", async () => {
    stubAll();
    renderWithClient(<Home />);
    dropFiles(await waitFor(dropzoneButton), [videoFile()]);

    const remove = await screen.findByRole("button", { name: /remove file/i });
    // A button inside a button is invalid HTML and browsers recover from it by
    // discarding the inner one, so this is not pedantry: it is whether Remove
    // File exists at all. It is also the reason the dropzone renders as two
    // elements rather than one always-interactive container.
    //
    // `parentElement` first, because `closest` starts at the element itself and
    // would happily return Remove File as its own ancestor button.
    expect(remove.parentElement?.closest("button") ?? null).toBeNull();
    expect(
      screen.queryByRole("button", { name: /choose or drag a video here/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps the file input out of the button", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    // An input nested in a button is the same class of invalid nesting, and it
    // is what keeping the input where it used to live would have produced.
    expect(zone.querySelector('input[type="file"]')).toBeNull();
    expect(fileInput()).toBeInTheDocument();
  });
});

describe("the screen says what the PM has to do, and what it will take", () => {
  it("leads with the narration instruction, above the pipeline description", async () => {
    // The product's primary signal is what the PM says while filming
    // (`gemini.ts`: "Treat narration as the primary signal"). This screen used
    // to describe only the pipeline, which is the half a PM has no lever on.
    //
    // It cannot help the walkthrough already filmed and is not judged on that:
    // it is here so the PM sees it on every upload and narrates the next one.
    stubAll();
    renderWithClient(<Home />);

    const lede = await screen.findByText(
      "Talk while you film. The report is built from what you say.",
    );
    expect(lede).toBeInTheDocument();

    // OUTSIDE AND ABOVE the whole two-column grid, not merely above the
    // protocol box. Placement is the decision this card actually made, and
    // "above the protocol box" is too weak to express it: the bottom of the
    // left column is also above that box in document order, and on a phone it
    // sits below a 300px dropzone, which is the outcome being rejected.
    //
    // jsdom paints nothing, so this is the strongest form available here. The
    // pixel claim, that the sentence is on the first screen at 390px, is not
    // testable in this file and is not claimed by it.
    const grid = document.querySelector(".grid.md\\:grid-cols-2");
    expect(grid, "the two-column upload grid is gone").not.toBeNull();
    // The exact mask, not truthiness: PRECEDING|CONTAINS would also be
    // truthy, and that is the case where the lede has been moved INSIDE the
    // grid, which is exactly what this forbids.
    expect(lede.compareDocumentPosition(grid as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("states the size ceiling the API actually enforces", async () => {
    // Derived, so this cannot be the assertion that pins "500MB": the whole
    // point is that retuning MAX_WALKTHROUGH_BYTES moves the copy with it.
    // `video-upload.test.ts` pins the label's own spelling once.
    stubAll();
    renderWithClient(<Home />);

    expect(
      await screen.findByText(`MP4, MOV up to ${MAX_WALKTHROUGH_LABEL}`),
    ).toBeInTheDocument();
  });

  it("no longer describes the pipeline where the instruction belongs", async () => {
    // The line this replaced. Asserted as an absence because a merge that
    // restored it would otherwise leave two subtitles and no failure.
    stubAll();
    renderWithClient(<Home />);
    await waitFor(dropzoneButton);

    expect(
      screen.queryByText(
        "Upload video walkthrough for automated readiness analysis",
      ),
    ).toBeNull();
  });
});

/** A File reporting `bytes` without allocating them. See the note in
 * home-video-upload-gate.test.tsx: two real half-gigabyte Files would allocate
 * about a gigabyte inside jsdom. */
const sizedVideo = (name: string, bytes: number): File => {
  const f = new File(["x"], name, { type: "video/mp4" });
  Object.defineProperty(f, "size", { value: bytes, configurable: true });
  return f;
};

const oversizedRefusal = () => screen.getByTestId("oversized-refusal");

describe("the refusal a PM has to act on after leaving the app", () => {
  /**
   * WHY THIS IS NOT A TOAST, asserted rather than commented.
   *
   * The recovery for an oversized walkthrough is to leave the application,
   * trim in the phone's camera roll and come back. `Toaster` renders
   * `<ToastProvider>` with no `duration`, so Radix's 5000ms default applies,
   * and TOAST_LIMIT is 1 so any later toast evicts it: the instruction would
   * be gone before the PM reached Photos.
   *
   * Rendering Home with NO Toaster at all is the instrument. If someone
   * converts this refusal back to a toast, nothing paints and this goes red,
   * without the test having to sit through a five second timer.
   */
  it("is rendered by the page itself, not by the toast system", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("site-3.mov", MAX_WALKTHROUGH_BYTES * 2)]);

    // The assertion is that it painted with no Toaster mounted at all.
    expect(await screen.findByTestId("oversized-refusal")).toBeInTheDocument();
  });

  it("names the file, the ceiling and the size of the file itself", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    // 612 MiB, comfortably above the ceiling and not on any rounding edge.
    dropFiles(zone, [sizedVideo("site-3.mov", 612 * 1024 * 1024)]);

    const panel = await screen.findByTestId("oversized-refusal");
    expect(panel).toHaveTextContent("site-3.mov");
    expect(panel).toHaveTextContent(
      `Video exceeds the ${MAX_WALKTHROUGH_LABEL} upload limit`,
    );
    expect(panel).toHaveTextContent("This one is 612MB");
  });

  /**
   * The rounding trap, and the reason `ceilMibLabel` exists at all.
   *
   * `mibLabel` rounds, so every refused file below 500.5 MiB renders as
   * "500MB" and the panel would read "exceeds the 500MB upload limit. This one
   * is 500MB." That is the band where trimming ten seconds is enough, which is
   * exactly the case the second number was added for. A 612MB fixture alone
   * would let a ceil-to-round mutation survive.
   */
  it("never reports a refused file AS the ceiling", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("just-over.mov", MAX_WALKTHROUGH_BYTES + 1)]);

    const panel = await screen.findByTestId("oversized-refusal");
    expect(panel).toHaveTextContent("This one is 501MB");
    expect(panel).not.toHaveTextContent(`This one is ${MAX_WALKTHROUGH_LABEL}`);
  });

  it("says that trimming costs findings, because the report is the narration", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("site-3.mov", MAX_WALKTHROUGH_BYTES * 2)]);

    const panel = await screen.findByTestId("oversized-refusal");
    expect(panel).toHaveTextContent(/trim it in your camera roll/i);
    expect(panel).toHaveTextContent(/not in the report/i);
  });

  it("keeps a walkthrough that was already chosen", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [videoFile()]);
    const chosen = await screen.findByText("walkthrough.mp4");

    dropFiles(chosen.closest("[data-dropzone='chosen']")!, [
      sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1),
    ]);

    // The refusal appears and the good file is still selected. Naming the
    // refused file in the panel is what keeps those two readable side by side.
    expect(await screen.findByTestId("oversized-refusal")).toHaveTextContent(
      "too-big.mov",
    );
    expect(screen.getByText("walkthrough.mp4")).toBeInTheDocument();
  });

  /**
   * Two refusals about two different files must never be on screen together.
   * The clear at the top of acceptVideoFile is what prevents it, and deleting
   * that line is invisible to every other test in this file.
   */
  it("is replaced by a later wrong-type refusal, not left beside it", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1)]);
    await screen.findByTestId("oversized-refusal");

    dropFiles(dropzoneButton(), [textFile()]);

    expect(await screen.findByText(/invalid file type/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByTestId("oversized-refusal")).not.toBeInTheDocument(),
    );
  });

  /**
   * clearSelectedFile is shared by Remove File and by the form clear that runs
   * on a successful upload, so without its line here a finished report leaves
   * a stale panel describing a file the PM dealt with minutes ago.
   */
  it("is cleared when the chosen file is removed", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [videoFile()]);
    const chosen = await screen.findByText("walkthrough.mp4");
    dropFiles(chosen.closest("[data-dropzone='chosen']")!, [
      sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1),
    ]);
    await screen.findByTestId("oversized-refusal");

    await user.click(screen.getByRole("button", { name: /remove file/i }));

    await waitFor(() =>
      expect(screen.queryByTestId("oversized-refusal")).not.toBeInTheDocument(),
    );
  });

  /**
   * The `return false` in the size branch, observed where it actually does
   * something.
   *
   * That boolean has one consumer, `handleFileSelect`, and it drives two
   * invisible effects: disarming the focus restore and clearing the file
   * input. Neither shows up in an assertion about the panel, so every other
   * test here passes just as well with the branch returning true, which would
   * leave a stale arm standing and make re-picking the same file a dead
   * control. This is the twin of the wrong-type case above, for the size path.
   */
  it("does not carry a stale focus restore across a size refusal", async () => {
    stubAll();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);
    vi.spyOn(fileInput(), "click").mockImplementation(() => {});

    // Arm through the button, then pick something too big. `file` never
    // changes, so the restore effect never runs and the arm is left standing
    // unless the false return clears it.
    await user.click(zone);
    const input = fileInput();
    Object.defineProperty(input, "files", {
      value: [sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1)],
      configurable: true,
    });
    fireEvent.change(input);
    await screen.findByTestId("oversized-refusal");

    const search = document.querySelector("#report-search") as HTMLElement;
    search.focus();
    search.blur();
    expect(document.activeElement).toBe(document.body);

    dropFiles(dropzoneButton(), [videoFile()]);
    await screen.findByText("walkthrough.mp4");

    // A drop never restores focus. A stale arm surviving the refusal would be
    // spent here and pull focus to the chosen container.
    expect(document.activeElement).toBe(document.body);
  });

  /**
   * The nonce, observed the only way it can be.
   *
   * Refusing the SAME file twice writes state that compares equal in every
   * field a person can see, so with a fixed key React reuses the DOM node,
   * nothing changes, and role="alert" does not announce again: the PM taps,
   * picks their video, and the app appears not to have noticed. A new key
   * remounts the element, which is what a new node identity here proves.
   */
  it("announces again when the same oversized file is chosen twice", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("same.mov", MAX_WALKTHROUGH_BYTES + 1)]);
    const first = await screen.findByTestId("oversized-refusal");

    dropFiles(dropzoneButton(), [
      sizedVideo("same.mov", MAX_WALKTHROUGH_BYTES + 1),
    ]);

    await waitFor(() =>
      expect(screen.getByTestId("oversized-refusal")).not.toBe(first),
    );
  });

  /**
   * The mirror of the case above, and the direction that was NOT guarded.
   *
   * The clear at the top of acceptVideoFile stops a size panel outliving a
   * later type refusal. Nothing stopped the reverse: the type refusal is a
   * toast with Radix's 5000ms default, so a .mkv refused four seconds ago is
   * still on screen when the panel mounts, and the PM reads two refusals about
   * two different files at once. That is the same failure, and it needed its
   * own dismiss and its own test.
   */
  it("does not leave a wrong-type toast beside a later size refusal", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [textFile()]);
    expect(await screen.findByText(/invalid file type/i)).toBeInTheDocument();

    dropFiles(dropzoneButton(), [
      sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1),
    ]);
    await screen.findByTestId("oversized-refusal");

    await waitFor(() =>
      expect(screen.queryByText(/invalid file type/i)).not.toBeInTheDocument(),
    );
  });

  /**
   * The OTHER half of clearSelectedFile, which its docblock claimed and no
   * test drove.
   *
   * That function is shared by Remove File and by the form clear a finished
   * upload runs. Only the first was exercised, so replacing the shared call in
   * the success path with an inline setFile(null) would leave a stale panel
   * beside an empty dropzone with nothing red. A docblock naming a defect is
   * not a test for it.
   */
  it("is cleared by the form reset that a finished upload runs", async () => {
    stubAll();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [videoFile()]);
    const chosen = await screen.findByText("walkthrough.mp4");
    dropFiles(chosen.closest("[data-dropzone='chosen']")!, [
      sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1),
    ]);
    await screen.findByTestId("oversized-refusal");

    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(
      await screen.findByRole("option", { name: /Cypress Wood/i }),
    );
    await user.click(screen.getByRole("button", { name: /generate report/i }));

    // The upload is XHR now, so the test has to answer it. Waiting for the
    // instance first: `mutate` is async, and responding before the request
    // exists would assert against a page that never started one.
    await waitFor(() => expect(xhr.instances).toHaveLength(1));
    xhr.last().respond(202, { job_id: 1, status: "queued" });

    // The form clears itself on success, and the panel has to go with it.
    await waitFor(
      () =>
        expect(
          screen.queryByTestId("oversized-refusal"),
        ).not.toBeInTheDocument(),
      { timeout: 5000 },
    );
  });

  /**
   * The panel scrolls itself into view, asserted on the CALL because jsdom
   * lays nothing out.
   *
   * It matters on the device this is used on: the panel renders under a 300px
   * dropzone, so a PM who had scrolled before tapping the picker can get no
   * visible change when it returns, which reads as a dead control on the only
   * path a walkthrough enters the product. `src/test/setup.ts` stubs
   * scrollIntoView as an empty no-op, so without this spy the call is made and
   * discarded with nothing watching, and deleting it leaves every other test
   * here green. The browser gate cannot cover it either: its viewport is
   * 390x844 with no browser chrome, so the panel already fits without any
   * scrolling and the check stays green too.
   *
   * Asserts the ELEMENT it scrolled to, not merely that something scrolled.
   */
  it("scrolls itself into view, because it renders below the control that raised it", async () => {
    stubAll();
    const scrollIntoView = vi.fn();
    vi.spyOn(window.HTMLElement.prototype, "scrollIntoView").mockImplementation(
      scrollIntoView,
    );
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1)]);
    const panel = await screen.findByTestId("oversized-refusal");

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(panel);
  });

  it("is announced, so a PM using a screen reader hears the verdict", async () => {
    stubAll();
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    dropFiles(zone, [sizedVideo("too-big.mov", MAX_WALKTHROUGH_BYTES + 1)]);

    expect(await screen.findByRole("alert")).toBe(oversizedRefusal());
  });
});

describe("the upload screen does not retype the API's refusal", () => {
  /**
   * The frontend half of the same property. Every other assertion in this file
   * compares rendered text, which stays green if the sentence is inlined here
   * and drifts from what the API returns.
   */
  it("home.tsx imports the shared sentence", () => {
    // Resolved from the package root rather than from import.meta.url: under
    // the jsdom environment this file runs in, that URL carries no file
    // scheme and new URL() throws. The existence assertion below is what
    // stops a wrong path passing as an empty scan.
    const src = readFileSync(
      path.resolve(process.cwd(), "src/pages/home.tsx"),
      "utf8",
    );
    // Positive control: this is the file, and it is the refusal path.
    expect(src).toContain("oversized-refusal");
    expect(src).toContain("OVERSIZED_WALKTHROUGH_MESSAGE");
    expect(src).not.toMatch(/Video exceeds the \$\{/);
  });
});
