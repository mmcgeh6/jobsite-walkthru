import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import { Toaster } from "@/components/ui/toaster";
import {
  MAX_WALKTHROUGH_BYTES,
  VIDEO_ACCEPT_ATTRIBUTE,
  VIDEO_EXTENSION_MIME_TYPES,
} from "@workspace/video-upload";
import { EXPECTED_ACCEPT_ATTRIBUTE } from "@workspace/video-upload/test-cases";
import { VIDEO_UPLOAD_CASES } from "@workspace/video-upload/test-cases";
import {
  renderWithClient,
  stubFetch,
  stubXhr,
  jsonResponse,
  type FetchStub,
} from "@/test/utils";

/**
 * The front-end half of "the two ends agree".
 *
 * This file and reports-video-upload-gate.test.ts in the API package drive the
 * SAME hand-written case table through their own real seam, so each end is
 * independently pinned to the shared rule: relaxing one consumer turns that
 * consumer's own suite red, and relaxing the shared rule turns both red. One
 * table drives both, which is what makes "the two ends agree" measured rather
 * than hoped. The root `pnpm run test` runs both packages.
 *
 * home-dropzone.test.tsx already owns the dropzone's semantics and the picker
 * return path. This file owns only the VERDICT: which files are taken.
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
      return jsonResponse({ total: 0, ready: 0, needs_attention: 0 });
    return jsonResponse([]);
  });
}

const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

const dropzoneButton = () =>
  screen.getByRole("button", { name: /choose or drag a video here/i });

/** Same mechanism home-dropzone.test.tsx documents: jsdom will not let
 * userEvent.upload touch a display:none input, so the property is redefined. */
const chooseInPicker = (files: File[]) => {
  const input = fileInput();
  Object.defineProperty(input, "files", { value: files, configurable: true });
  fireEvent.change(input);
};

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("which walkthroughs the page takes", () => {
  for (const testCase of VIDEO_UPLOAD_CASES) {
    const verb = testCase.accept ? "accepts" : "refuses";
    const label = testCase.label === "" ? "no label at all" : testCase.label;

    it(`${verb} ${testCase.filename} with ${label} — ${testCase.why}`, async () => {
      stubAll();
      renderWithClient(
        <>
          <Home />
          <Toaster />
        </>,
      );
      await waitFor(dropzoneButton);

      chooseInPicker([
        new File(["fake-bytes"], testCase.filename, { type: testCase.label }),
      ]);

      if (testCase.accept) {
        // The filename rendering IS the acceptance: it means setFile ran. No
        // assertion on the toast's absence here, because the toast store is a
        // module-level singleton that outlives a render, so an earlier test's
        // refusal is still in the DOM. home-dropzone.test.tsx asserts acceptance
        // the same way for the same reason.
        expect(await screen.findByText(testCase.filename)).toBeInTheDocument();
      } else {
        expect(
          await screen.findByText(/invalid file type/i),
        ).toBeInTheDocument();
        expect(screen.queryByText(testCase.filename)).not.toBeInTheDocument();
      }
    });
  }
});

describe("the picker offers the files this page can take", () => {
  it("carries the explicit extensions, not only the wildcard", async () => {
    stubAll();
    renderWithClient(<Home />);
    await waitFor(dropzoneButton);

    const accept = fileInput().getAttribute("accept") ?? "";

    // Not a literal. On Android the picker filters by the OS's own type
    // determination, which is the determination failing for the files this
    // whole change exists to accept, so a PM whose .mov carries no label could
    // not SELECT it with `video/*` alone. Nothing else in the suite can see a
    // JSX attribute regress, and the extension fallback would be dead on the
    // one device that needs it.
    // Against the hand-written literal, not against the constant that built it:
    // comparing the attribute to VIDEO_ACCEPT_ATTRIBUTE alone proves the wiring
    // and never the content.
    expect(accept).toBe(EXPECTED_ACCEPT_ATTRIBUTE);
    expect(accept).toBe(VIDEO_ACCEPT_ATTRIBUTE);
    expect(accept.split(",")[0]).toBe("video/*");
    for (const extension of Object.keys(VIDEO_EXTENSION_MIME_TYPES)) {
      expect(accept).toContain(`.${extension}`);
    }
  });
});

describe("the refusal says what is actually wrong", () => {
  it("does not tell the PM to rename the file", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    // The population that reaches this message with a generic label is exactly
    // the files whose extension we refuse, and its headline member is .mkv,
    // kept out because there is no truthful type to declare for it. Copy that
    // says "rename it to .mov" would walk the PM through the gate and into a
    // failure at the analysis minutes later.
    chooseInPicker([
      new File(["fake-bytes"], "walkthrough.mkv", {
        type: "application/octet-stream",
      }),
    ]);

    const toast = await screen.findByText(/invalid file type/i);
    const body =
      (toast.closest("li") ?? toast.parentElement)?.textContent ?? "";
    expect(body).toMatch(/could not read this as a video/i);
    expect(body).not.toMatch(/rename/i);
    // No extension is named, so the message cannot be wrong about the nine
    // accepted extensions it would otherwise have left out.
    expect(body).not.toMatch(/\.mp4|\.mov/);
  });
});

/**
 * A File whose reported size is set without allocating the bytes.
 *
 * `size` is a read-only accessor on File, so it is redefined. Two real
 * half-gigabyte Files across the cases below would allocate about a gigabyte
 * inside jsdom, in a package whose test timeouts already document
 * cross-package CPU contention as a live source of flakes.
 */
const sizedFile = (name: string, bytes: number): File => {
  const f = new File(["x"], name, { type: "video/mp4" });
  Object.defineProperty(f, "size", { value: bytes, configurable: true });
  return f;
};

const dropOn = (el: Element, files: File[]) =>
  fireEvent.drop(el, { dataTransfer: { files, types: ["Files"] } });

describe("a walkthrough too big to upload is refused before it is sent", () => {
  /**
   * The boundary is `>`, and the assertions on both sides of it are the point
   * of this block rather than decoration.
   *
   * multer hands busboy `fileSize + 1`, so the server takes a file whose length
   * is exactly the ceiling and refuses one byte over. A client written `>=`
   * would refuse a file the server accepts; one that disagreed the other way
   * would let a file through, upload it in full over jobsite cellular, and
   * have it refused. reports-video-upload-gate.test.ts drives a real multer and
   * is what proves the server half of that claim.
   */
  it("takes a file of exactly the ceiling, because the server does too", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    chooseInPicker([
      sizedFile("exactly-at-the-limit.mp4", MAX_WALKTHROUGH_BYTES),
    ]);

    // The chosen dropzone IS the acceptance: it means setFile ran. The
    // filename alone would not do, because the refusal panel names it too.
    await waitFor(() =>
      expect(document.querySelector('[data-dropzone="chosen"]')).not.toBeNull(),
    );
    expect(screen.queryByTestId("oversized-refusal")).not.toBeInTheDocument();
  });

  it("refuses a file one byte over the ceiling", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    chooseInPicker([
      sizedFile("one-byte-over.mp4", MAX_WALKTHROUGH_BYTES + 1),
    ]);

    expect(await screen.findByTestId("oversized-refusal")).toBeInTheDocument();
    // The dropzone staying EMPTY is what proves the file was not selected.
    // Asserting the filename is absent would be wrong now, and wrong in the
    // direction that hides a bug: the refusal panel names the file on purpose.
    expect(document.querySelector('[data-dropzone="chosen"]')).toBeNull();
  });

  it("takes a file one byte under the ceiling", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    chooseInPicker([
      sizedFile("one-byte-under.mp4", MAX_WALKTHROUGH_BYTES - 1),
    ]);

    // The filename rendering IS the acceptance: it means setFile ran.
    expect(await screen.findByText("one-byte-under.mp4")).toBeInTheDocument();
    expect(screen.queryByTestId("oversized-refusal")).not.toBeInTheDocument();
  });

  it("refuses an oversized file dropped on the dropzone, not only picked", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    const zone = await waitFor(dropzoneButton);

    dropOn(zone, [sizedFile("dropped-too-big.mp4", MAX_WALKTHROUGH_BYTES * 2)]);

    expect(await screen.findByTestId("oversized-refusal")).toBeInTheDocument();
    expect(document.querySelector('[data-dropzone="chosen"]')).toBeNull();
  });

  /**
   * The absence half and its POSITIVE CONTROL, in one test on purpose.
   *
   * "No request was made" resolves at t=0 and would pass just as happily
   * against a page that can never upload anything at all, against a broken
   * stub, or against a render that threw before the form existed. The control
   * is what makes the absence mean something: the same harness, the same
   * project, a good file, and a request that really does arrive.
   */
  it("sends nothing for a refused file, and does send for an accepted one", async () => {
    const stub = stubAll();
    const xhr = stubXhr();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    // Counted on the transport that actually carries a walkthrough now. The
    // fetch count is kept as well and asserted to stay at zero, because a
    // refusal test whose only instrument is the transport the upload no longer
    // uses would report a clean pass whatever the picker did.
    const uploads = () => xhr.instances;
    const fetchUploads = () =>
      stub.calls.filter(
        (c) => c.url.startsWith("/api/reports") && c.method === "POST",
      );

    chooseInPicker([sizedFile("way-too-big.mp4", MAX_WALKTHROUGH_BYTES + 1)]);
    await screen.findByTestId("oversized-refusal");
    expect(uploads()).toHaveLength(0);

    // Positive control: the same page, a file under the ceiling, and the
    // upload the assertion above claims did not happen.
    chooseInPicker([sizedFile("small-enough.mp4", 1024)]);
    await screen.findByText("small-enough.mp4");

    // Located by id, not by role: the filter bar renders three more
    // comboboxes, so getByRole("combobox") throws on multiple matches and the
    // failure reads as a missing control. Same note as generate-in-flight.
    const user = userEvent.setup();
    const picker = document.querySelector("#project-picker");
    if (!picker) throw new Error("no project picker rendered");
    await user.click(picker);
    await user.click(
      await screen.findByRole("option", { name: /Cypress Wood/i }),
    );
    await user.click(screen.getByRole("button", { name: /generate report/i }));

    await waitFor(() => expect(uploads().length).toBeGreaterThan(0));
    expect(fetchUploads()).toHaveLength(0);
  });
});
