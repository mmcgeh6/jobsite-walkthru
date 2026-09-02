import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CompressionLab, { paintSynthetic } from "./compression-lab";
import { renderSignedIn, stubFetch, jsonResponse } from "@/test/utils";

/**
 * The screen's states, driven through the real component.
 *
 * WHAT THESE CAN AND CANNOT SHOW. jsdom has no `VideoEncoder`, no `VideoFrame`
 * and no canvas 2d context, and none of them are shimmed globally on purpose:
 * they are the subject under measurement, and a process-wide fake would make
 * every later test in this package run in a browser that does not exist, as
 * well as deleting the one state that matters most here, the device with no
 * encoder at all.
 *
 * So jsdom's own absence of `VideoEncoder` is USED rather than worked around.
 * It is exactly the "no encoder on this device" case, and it is the state the
 * tester will meet if the wrong browser opens the page.
 */

function stubStats() {
  return stubFetch((url) => {
    if (url.includes("/api/reports/stats")) {
      return jsonResponse({ total: 0, pending: 0, failed: 0 });
    }
    return jsonResponse({});
  });
}

const originalSecure = window.isSecureContext;

beforeEach(() => {
  stubStats();
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, "isSecureContext", {
    value: originalSecure,
    configurable: true,
  });
  window.localStorage.clear();
});

describe("the empty state carries the whole brief", () => {
  it("says what the page is and that it changes nothing", async () => {
    renderSignedIn(<CompressionLab />);
    expect(
      await screen.findByRole("heading", { name: /compression check/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/not part of the app/i)).toBeInTheDocument();
    expect(
      screen.getByText(/changes nothing and sends nothing/i),
    ).toBeInTheDocument();
  });

  it("tells the tester to turn Auto-Lock off BEFORE anything else", async () => {
    // The instruction is the actual mechanism for keeping the screen awake:
    // the wake lock is unavailable on several browsers and is released the
    // moment the page hides, which is the case it would be needed for. A run
    // whose screen locks can report that it cannot be trusted, so this line
    // is what stops the one favour we get being wasted.
    renderSignedIn(<CompressionLab />);
    const steps = await screen.findByRole("list");
    expect(steps).toHaveTextContent(/Turn Auto-Lock off first/i);
    expect(steps).toHaveTextContent(/Settings/i);
    // First in the list, not buried at the end.
    const items = steps.querySelectorAll("li");
    expect(items[0].textContent).toMatch(/Auto-Lock/i);
  });

  it("warns that a long video takes a long time", async () => {
    renderSignedIn(<CompressionLab />);
    expect(
      await screen.findByText(/4 minute video takes\s+about 4 minutes/i),
    ).toBeInTheDocument();
  });

  it("says it is a diagnostic that will be removed", async () => {
    renderSignedIn(<CompressionLab />);
    expect(await screen.findByText(/will be removed/i)).toBeInTheDocument();
  });
});

describe("the disabled state gives a visible reason", () => {
  it("names the missing encoder rather than just greying the control out", async () => {
    // jsdom has no VideoEncoder, which is exactly the device-with-no-encoder
    // case. A control that is merely dim tells the tester nothing.
    renderSignedIn(<CompressionLab />);
    const button = await screen.findByRole("button", { name: /^measure$/i });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByText(/does not offer the video encoder/i),
    ).toBeInTheDocument();
  });

  it("uses aria-disabled and NOT the disabled attribute", async () => {
    // A disabled element cannot hold focus, so disabling it under the finger
    // that just pressed it drops focus to the document body. This repository
    // made that decision once already, in delete-report.tsx.
    renderSignedIn(<CompressionLab />);
    const button = await screen.findByRole("button", { name: /^measure$/i });
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
  });

  it("also blocks pointer events, which is what the source sweep looks for", async () => {
    renderSignedIn(<CompressionLab />);
    const button = await screen.findByRole("button", { name: /^measure$/i });
    expect(button.className).toContain("pointer-events-none");
  });

  it("points at the reason with aria-describedby", async () => {
    renderSignedIn(<CompressionLab />);
    const button = await screen.findByRole("button", { name: /^measure$/i });
    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      /video encoder/i,
    );
  });

  it("names the https requirement when that is what is missing", async () => {
    // WebCodecs is absent outside a secure context: measured in real Chromium,
    // present on http://localhost and absent on about:blank.
    vi.stubGlobal("VideoEncoder", class {});
    vi.stubGlobal("VideoFrame", class {});
    Object.defineProperty(window, "isSecureContext", {
      value: false,
      configurable: true,
    });
    renderSignedIn(<CompressionLab />);
    expect(
      await screen.findByText(/only available over https/i),
    ).toBeInTheDocument();
  });

  it("asks for a file once the encoder is there", async () => {
    vi.stubGlobal("VideoEncoder", class {});
    vi.stubGlobal("VideoFrame", class {});
    Object.defineProperty(window, "isSecureContext", {
      value: true,
      configurable: true,
    });
    renderSignedIn(<CompressionLab />);
    expect(
      await screen.findByText(/choose a walkthrough video first/i),
    ).toBeInTheDocument();
  });
});

describe("the file picker reuses the app's own rule", () => {
  it("offers the same accept attribute the real upload uses", async () => {
    renderSignedIn(<CompressionLab />);
    const input = await screen.findByLabelText(/walkthrough video/i);
    // video/* stays first so the attribute can never be narrower than before.
    expect(input.getAttribute("accept")).toMatch(/^video\/\*/);
    expect(input.getAttribute("accept")).toContain(".mov");
  });

  it("refuses a file that is not a video, in the same words as elsewhere", async () => {
    renderSignedIn(<CompressionLab />);
    const input = await screen.findByLabelText(/walkthrough video/i);
    const notVideo = new File(["x"], "budget.xlsx", {
      type: "application/vnd.ms-excel",
    });
    // applyAccept:false because userEvent ENFORCES the accept attribute and a
    // real picker does not: accept is a filter the OS dialog offers, not a
    // rule it imposes, so a person genuinely can hand this input a
    // spreadsheet. Leaving the default on would make the guard unreachable
    // here and the test would pass by never exercising it.
    await userEvent.upload(input, notVideo, { applyAccept: false });
    expect(
      await screen.findByText(/not a video this app accepts/i),
    ).toBeInTheDocument();
  });

  it("accepts a .mov whose type label the phone left blank", async () => {
    // The case lib/video-upload exists for: several pickers hand over a .mov
    // with the label empty, and the extension is what saves it.
    renderSignedIn(<CompressionLab />);
    const input = await screen.findByLabelText(/walkthrough video/i);
    const unlabelled = new File(["x".repeat(2048)], "walkthrough.mov", {
      type: "",
    });
    await userEvent.upload(input, unlabelled);
    expect(await screen.findByText(/walkthrough\.mov/)).toBeInTheDocument();
    expect(
      screen.queryByText(/not a video this app accepts/i),
    ).not.toBeInTheDocument();
  });

  it("shows the picked file's size, so a substituted file is visible", async () => {
    // iOS can hand the page a system-converted file rather than the original.
    renderSignedIn(<CompressionLab />);
    const input = await screen.findByLabelText(/walkthrough video/i);
    const file = new File([new Uint8Array(3 * 1024 * 1024)], "walk.mov", {
      type: "video/quicktime",
    });
    await userEvent.upload(input, file);
    expect(await screen.findByText(/3\.0\s*MB/)).toBeInTheDocument();
  });
});

describe("a run that died leaves evidence on the next load", () => {
  it("reports where the previous run stopped", async () => {
    // Tab survival is half the question this instrument answers, and a killed
    // tab that reports nothing answers none of it. localStorage rather than
    // sessionStorage precisely because the tab is the thing that died.
    window.localStorage.setItem(
      "compression-lab.partial.v1",
      JSON.stringify({
        at: "2026-09-02T12:00:00.000Z",
        phase: "file",
        framesEncoded: 4211,
        framesExpected: 7500,
      }),
    );
    renderSignedIn(<CompressionLab />);
    const panel = await screen.findByTestId("recovered-partial");
    expect(panel).toHaveTextContent(/previous run stopped early/i);
    expect(panel).toHaveTextContent(/4211 of 7500 frames/);
    expect(panel).toHaveTextContent(/screen locked or the tab was closed/i);
  });

  it("can be discarded without a confirmation dialog", async () => {
    window.localStorage.setItem(
      "compression-lab.partial.v1",
      JSON.stringify({
        at: "2026-09-02T12:00:00.000Z",
        phase: "ceiling",
        framesEncoded: 3,
        framesExpected: 120,
      }),
    );
    renderSignedIn(<CompressionLab />);
    await userEvent.click(
      await screen.findByRole("button", { name: /discard/i }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("recovered-partial")).not.toBeInTheDocument();
    });
    expect(
      window.localStorage.getItem("compression-lab.partial.v1"),
    ).toBeNull();
  });

  it("POSITIVE CONTROL: shows no panel when there is no stored run", async () => {
    // Without this, the assertions above would pass against a component that
    // never rendered the panel under any circumstances.
    renderSignedIn(<CompressionLab />);
    await screen.findByRole("heading", { name: /compression check/i });
    expect(screen.queryByTestId("recovered-partial")).not.toBeInTheDocument();
  });

  it("ignores a stored value of the wrong shape rather than throwing", async () => {
    window.localStorage.setItem("compression-lab.partial.v1", "not json");
    renderSignedIn(<CompressionLab />);
    await screen.findByRole("heading", { name: /compression check/i });
    expect(screen.queryByTestId("recovered-partial")).not.toBeInTheDocument();
  });
});

describe("the result never gets stranded", () => {
  it("shows no report area before a run", async () => {
    renderSignedIn(<CompressionLab />);
    await screen.findByRole("heading", { name: /compression check/i });
    expect(screen.queryByTestId("report-text")).not.toBeInTheDocument();
  });

  it("offers nothing to copy for a REJECTED PICK, which has nothing to report", async () => {
    // Worth separating from the invariant below. A refused file produced no
    // measurement, so there is no block to send and rendering an empty one
    // would be worse than rendering none.
    renderSignedIn(<CompressionLab />);
    const input = await screen.findByLabelText(/walkthrough video/i);
    await userEvent.upload(
      input,
      new File(["x"], "notes.txt", { type: "text/plain" }),
      { applyAccept: false },
    );
    expect(
      await screen.findByText(/not a video this app accepts/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("report-text")).not.toBeInTheDocument();
  });

  it.todo(
    "a measurement that fails part way still carries a copyable block",
    () => {
      // Stated rather than faked. Reaching that path needs measure() to run,
      // which needs a real VideoEncoder, and then to fail inside the video
      // source, which needs real media loading. jsdom implements neither: it
      // dispatches no media events at all, so load() would sit until its 20
      // second timeout and outlive the test budget.
      //
      // The invariant it would check is that the `failed` phase builds its own
      // report string ending in CROSSOVER: NOT REPORTED, so a terminal state
      // never strands its own answer. That is verified by reading the branch and
      // by the tester's real run, and asserting it against a fake video element
      // would only prove the fake failed on cue.
      //
      // it.todo rather than a passing assertion: a green tick for an invariant
      // nothing exercises is the reporter telling a small lie every run.
    },
  );
});

describe("a failed copy says so", () => {
  it("renders no copy-failure notice before a run", async () => {
    renderSignedIn(<CompressionLab />);
    await screen.findByRole("heading", { name: /compression check/i });
    expect(screen.queryByTestId("copy-failed")).not.toBeInTheDocument();
  });

  it.todo("shows the notice when the clipboard write rejects", () => {
    // The defect this WOULD cover: the failure state was written in three
    // places and rendered nowhere, so the button kept its Copy label and the
    // tester got no signal. Adding unread state and calling the finding fixed
    // is worse than not fixing it.
    //
    // Not reachable here, and the first draft of this test pretended
    // otherwise by asserting the notice was absent twice, which is exactly the
    // hollow shape the rest of this suite exists to avoid. The notice renders
    // only inside the report block, the report block needs a completed or
    // failed run, and a run needs a real VideoEncoder plus real media loading.
    // jsdom has neither: its media load is unimplemented, so the pass would
    // sit until its 20 second timeout and outlive the test budget.
    //
    // Covered instead by the live run in production, where the clipboard can
    // actually refuse.
  });
});

describe("paintSynthetic", () => {
  it("does nothing rather than throwing when there is no 2d context", () => {
    // jsdom's canvas has no context. The guard is what keeps this from being
    // the reason a real run dies on a browser with a locked-down canvas.
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    expect(() =>
      paintSynthetic(canvas as unknown as { width: number; height: number }, 0),
    ).not.toThrow();
  });

  it("paints something different on each frame", () => {
    // A flat fill would compress to almost nothing and report a throughput no
    // real footage could reach. The index has to change what is drawn.
    const calls: string[] = [];
    const fake = {
      width: 48,
      height: 48,
      getContext: () => ({
        set fillStyle(value: string) {
          calls.push(value);
        },
        fillRect: () => {},
      }),
    };
    paintSynthetic(fake as unknown as { width: number; height: number }, 0);
    const first = [...calls];
    calls.length = 0;
    paintSynthetic(fake as unknown as { width: number; height: number }, 1);
    expect(calls).not.toEqual(first);
    expect(calls.length).toBeGreaterThan(0);
  });
});
