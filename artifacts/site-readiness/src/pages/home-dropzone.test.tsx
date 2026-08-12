import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import { Toaster } from "@/components/ui/toaster";
import {
  renderWithClient,
  stubFetch,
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
    renderWithClient(<Home />);
    const zone = await waitFor(dropzoneButton);

    // Focusability is asserted through the platform rather than by reading
    // tabIndex: a negative tabIndex is focusable by script and NOT by Tab, so
    // an attribute check passes on a control the keyboard cannot reach.
    zone.focus();
    expect(zone).toHaveFocus();
    expect(zone.tabIndex).toBeGreaterThanOrEqual(0);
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
