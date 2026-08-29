import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { Home } from "./home";
import { Toaster } from "@/components/ui/toaster";
import {
  VIDEO_ACCEPT_ATTRIBUTE,
  VIDEO_EXTENSION_MIME_TYPES,
} from "@workspace/video-upload";
import { VIDEO_UPLOAD_CASES } from "@workspace/video-upload/cases";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  type FetchStub,
} from "@/test/utils";

/**
 * The front-end half of "the two ends agree".
 *
 * This file and reports-video-upload-gate.test.ts in the API package drive the
 * SAME hand-written case table through their own real seam. Relaxing one end
 * alone turns the other package's suite red, and the root `pnpm run test` runs
 * both. That pairing is the acceptance criterion; neither file proves it alone.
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
        expect(await screen.findByText(testCase.filename)).toBeInTheDocument();
        expect(
          screen.queryByText(/invalid file type/i),
        ).not.toBeInTheDocument();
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
    expect(accept).toBe(VIDEO_ACCEPT_ATTRIBUTE);
    expect(accept).toContain("video/*");
    for (const extension of Object.keys(VIDEO_EXTENSION_MIME_TYPES)) {
      expect(accept).toContain(`.${extension}`);
    }
  });
});

describe("the refusal says what is actually wrong", () => {
  it("names the extension requirement, because the refusal is about the name", async () => {
    stubAll();
    renderWithClient(
      <>
        <Home />
        <Toaster />
      </>,
    );
    await waitFor(dropzoneButton);

    // A real video whose phone labelled nothing AND whose name carries no
    // extension is refused, and this is the case the old copy got wrong: it
    // said "please upload a video file", which is what the PM just did. The
    // message has to point at the name.
    chooseInPicker([new File(["fake-bytes"], "walkthrough", { type: "" })]);

    const toast = await screen.findByText(/invalid file type/i);
    const body = toast.closest("li") ?? toast.parentElement;
    expect(body?.textContent ?? "").toMatch(/\.mov/);
    expect(body?.textContent ?? "").toMatch(/name/i);
  });
});
