import { useState } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import {
  renderSignedIn,
  stubFetch,
  jsonResponse,
  errorResponse,
  pendingForever,
} from "@/test/utils";
import { FramePicker, RestoreOriginalFrame } from "./frame-picker";
import type { Finding, Report } from "@workspace/api-client-react";

/**
 * THE PICKER'S SURFACE.
 *
 * Against a stubbed `fetch`, never a mocked client, so loading, error and
 * success are states the component REACHES rather than props a test sets. The
 * signed-in helper, because these components live below the auth gate in the
 * real tree and several of this repo's editors were silently inert for a while
 * when rendered bare.
 *
 * The assertion that matters most here is the one about the image `src`
 * CHANGING after a choice. The rejected server design kept the finding's stored
 * path identical, which made `screenshot_url` byte-identical, which meant the
 * browser served the old picture from cache and the PM saw nothing change after
 * an irreversible action. "The mutation resolved" proves nothing about that.
 */

const REPORT = {
  id: 7,
  revision: 5,
  project_id: 4,
  project_name: "Perry's",
  summary: "s",
  overall_status: "NOT READY",
  action_items_for_gc: [],
  created_at: "2026-08-01T00:00:00Z",
  findings: [],
} as unknown as Report;

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: 11,
    display_order: 1,
    timestamp: "00:35",
    title: "Walk-in pit",
    location: "Bay 2",
    description: "d",
    status: "NOT READY",
    added_on: "2026-08-01",
    screenshot_url: "/api/reports/7/screenshots/frame_1.jpg",
    frames: { available: true, count: 3 },
    ...over,
  } as unknown as Finding;
}

const STRIP = {
  frames: [
    {
      frame_index: 1,
      offset_ms: 30_000,
      relative_ms: -5000,
      thumb_url: "/api/reports/7/findings/11/frames/1/thumbnail",
      full_url: "/api/reports/7/findings/11/frames/1/image",
    },
    {
      frame_index: 2,
      offset_ms: 35_000,
      relative_ms: 0,
      thumb_url: "/api/reports/7/findings/11/frames/2/thumbnail",
      full_url: "/api/reports/7/findings/11/frames/2/image",
    },
    {
      frame_index: 3,
      offset_ms: 38_000,
      relative_ms: 3000,
      thumb_url: "/api/reports/7/findings/11/frames/3/thumbnail",
      full_url: "/api/reports/7/findings/11/frames/3/image",
    },
  ],
};

const FRAMES_URL = "/api/reports/7/findings/11/frames";
const CHOOSE_URL = "/api/reports/7/findings/11/frame";

beforeEach(() => {
  onlineManager.setOnline(true);
});

describe("the control on a finding with nothing to offer", () => {
  // FOUR REASONS, FOUR SENTENCES. Hiding the control on these would make every
  // one of them unreachable, and most of the board answers `never_captured` for
  // the first weeks after this ships.
  it.each([
    ["never_captured", /no other frames were captured/i],
    ["manual_photo", /this is a photo/i],
    ["extraction_failed", /no screenshot could be taken/i],
    ["expired", /released after seven days/i],
    ["chosen", /already replaced this picture/i],
  ])(
    "renders %s as a visible reason on a disabled control",
    async (reason, copy) => {
      stubFetch(() => jsonResponse({}));
      renderSignedIn(
        <FramePicker
          report={REPORT}
          finding={finding({
            frames: { available: false, count: 0, reason } as never,
          })}
        />,
      );

      const control = screen.getByRole("button");
      expect(control).toBeDisabled();
      expect(control).toHaveTextContent(copy);
    },
  );

  it("asks the server for nothing", async () => {
    const fetchStub = stubFetch(() => jsonResponse({}));
    renderSignedIn(
      <FramePicker
        report={REPORT}
        finding={finding({
          frames: { available: false, count: 0, reason: "never_captured" },
        } as never)}
      />,
    );
    expect(fetchStub.calls).toEqual([]);
  });
});

describe("opening the strip", () => {
  it("does not fetch until it is opened", async () => {
    const fetchStub = stubFetch(() => jsonResponse(STRIP));
    renderSignedIn(<FramePicker report={REPORT} finding={finding()} />);

    expect(fetchStub.callsTo(FRAMES_URL)).toHaveLength(0);

    await userEvent.click(
      screen.getByRole("button", { name: /show 3 other frames/i }),
    );
    await waitFor(() =>
      expect(fetchStub.callsTo(FRAMES_URL).length).toBeGreaterThan(0),
    );
  });

  it("draws a loading state while the strip is in flight", async () => {
    stubFetch(() => pendingForever());
    renderSignedIn(<FramePicker report={REPORT} finding={finding()} />);

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    expect(await screen.findByText(/loading frames/i)).toBeInTheDocument();
  });

  it("offers a retry when the strip fails, and a real second request arrives", async () => {
    let attempts = 0;
    const fetchStub = stubFetch(() => {
      attempts += 1;
      return errorResponse(500);
    });
    renderSignedIn(<FramePicker report={REPORT} finding={finding()} />);

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    const retry = await screen.findByRole("button", { name: /try again/i });

    const before = fetchStub.callsTo(FRAMES_URL).length;
    await userEvent.click(retry);
    await waitFor(() =>
      expect(fetchStub.callsTo(FRAMES_URL).length).toBeGreaterThan(before),
    );
    expect(attempts).toBeGreaterThan(before);
  });

  // OFFLINE IS DRAWN, not spun. React Query PAUSES a query when the browser is
  // offline, so the query function is never called: there is no error and no
  // resolution, and a spinner would spin for ever on the connection this
  // product is actually used on.
  it("says it is offline rather than spinning for ever", async () => {
    stubFetch(() => pendingForever());
    onlineManager.setOnline(false);
    renderSignedIn(<FramePicker report={REPORT} finding={finding()} />);

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));

    expect(await screen.findByText(/you are offline/i)).toBeInTheDocument();
    expect(screen.queryByText(/loading frames/i)).not.toBeInTheDocument();
  });
});

describe("the strip itself", () => {
  async function openStrip() {
    const fetchStub = stubFetch((url) =>
      url === FRAMES_URL ? jsonResponse(STRIP) : jsonResponse({}),
    );
    renderSignedIn(<FramePicker report={REPORT} finding={finding()} />);
    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await screen.findByRole("radiogroup");
    return fetchStub;
  }

  it("is one radiogroup, not eleven buttons", async () => {
    await openStrip();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
  });

  // RELATIVE OFFSETS, and the moment described named as such. An absolute
  // MM:SS here would sit beside the finding's own timestamp and its added-on
  // date, a collision this product has already had to fix once.
  it("labels each frame relative to the moment described", async () => {
    await openStrip();
    const radios = screen.getAllByRole("radio");
    expect(radios[0]).toHaveAccessibleName(/frame 1, -5s/i);
    expect(radios[1]).toHaveAccessibleName(/frame 2, the moment described/i);
    expect(radios[2]).toHaveAccessibleName(/frame 3, \+3s/i);
  });

  // FROM THE FOCUSED TILE, not from the selection. With nothing selected yet,
  // computing from `selected` gives -1 and the first arrow press lands back on
  // the tile that already had focus: the rail looks frozen on exactly the
  // keystroke that decides whether somebody keeps using the keyboard.
  it("moves to the NEXT frame on the first arrow press, with nothing selected", async () => {
    await openStrip();
    screen.getAllByRole("radio")[0].focus();
    await userEvent.keyboard("{ArrowRight}");

    await waitFor(() =>
      expect(screen.getAllByRole("radio")[1]).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(screen.getAllByRole("radio")[0]).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  // Focus travels with the selection, or the next Tab leaves the rail from a
  // tile whose tabIndex has already flipped to -1.
  it("keeps focus on the frame it selected", async () => {
    await openStrip();
    screen.getAllByRole("radio")[0].focus();
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getAllByRole("radio")[1]).toHaveFocus());
    expect(screen.getAllByRole("radio")[1]).toHaveAttribute("tabindex", "0");
  });

  it("walks the rail and stops at both ends", async () => {
    await openStrip();
    screen.getAllByRole("radio")[0].focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    await waitFor(() =>
      expect(screen.getAllByRole("radio")[2]).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    await userEvent.keyboard("{Home}");
    await waitFor(() =>
      expect(screen.getAllByRole("radio")[0]).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
  });

  it("previews the full frame, not the thumbnail", async () => {
    await openStrip();
    await userEvent.click(screen.getAllByRole("radio")[2]);

    const preview = await screen.findByAltText(/frame at \+3s/i);
    expect(preview).toHaveAttribute(
      "src",
      "/api/reports/7/findings/11/frames/3/image",
    );
  });

  // THE COMPARISON. There is no rail tile that is the picture the contractor is
  // holding: the incumbent comes from a one second window at eight frames a
  // second and the strip samples ten seconds at one. The toggle is the only
  // honest way to see them against each other.
  it("swaps to the current picture in the same rectangle", async () => {
    await openStrip();
    await userEvent.click(screen.getAllByRole("radio")[0]);
    const toggle = screen.getByRole("button", {
      name: /compare with the picture/i,
    });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggle);
    // THE LABEL DOES NOT CHANGE. A toggle that renames itself is announced as a
    // different control on every press, and `aria-pressed` already carries the
    // state. Which image is showing is said by the chip on the picture.
    expect(
      screen.getByRole("button", { name: /compare with the picture/i }),
    ).toHaveAttribute("aria-pressed", "true");

    const preview = await screen.findByAltText(
      /picture this finding shows now/i,
    );
    expect(preview).toHaveAttribute(
      "src",
      "/api/reports/7/screenshots/frame_1.jpg",
    );
  });

  it("loads thumbnails lazily at a fixed size", async () => {
    await openStrip();
    const thumb = screen
      .getAllByRole("radio")[0]
      .querySelector("img") as HTMLImageElement;
    expect(thumb).toHaveAttribute("loading", "lazy");
    // Intrinsic dimensions, so eleven tiles arriving over LTE do not reflow the
    // rail under the PM's thumb as each one lands.
    expect(thumb).toHaveAttribute("width");
    expect(thumb).toHaveAttribute("height");
  });
});

describe("committing a choice", () => {
  async function openAndSelect(
    handler?: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) {
    const fetchStub = stubFetch(
      handler ??
        ((url) =>
          url === FRAMES_URL ? jsonResponse(STRIP) : jsonResponse(REPORT)),
    );
    renderSignedIn(<FramePicker report={REPORT} finding={finding()} />);
    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await screen.findByRole("radiogroup");
    await userEvent.click(screen.getAllByRole("radio")[2]);
    return fetchStub;
  }

  it("needs two taps, and the first one sends nothing", async () => {
    const fetchStub = await openAndSelect();

    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: /tap again to replace/i }),
    ).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );
    await waitFor(() => expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(1));
  });

  it("names both consequences before it commits", async () => {
    await openAndSelect();
    // Not just "the other frames go". The PM's model of this button is "fix my
    // picture"; its actual effect includes sending the contractor a new copy.
    expect(
      screen.getByText(/PDF the contractor receives/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/releases the other frames/i)).toBeInTheDocument();
  });

  it("sends the frame index and the revision it was looking at", async () => {
    const fetchStub = await openAndSelect();
    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );

    await waitFor(() => expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(1));
    const sent = JSON.parse(fetchStub.callsTo(CHOOSE_URL)[0].body ?? "{}");
    expect(sent).toEqual({ frame_index: 3, expected_revision: 5 });
  });

  it("does not send while offline, and says why", async () => {
    const fetchStub = await openAndSelect();
    onlineManager.setOnline(false);

    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/offline/i);
    // THE ASSERTION THE NAME PROMISES. Without it the test passes on a
    // component that posts anyway and merely also says "offline", which is the
    // worse of the two failures: React Query would hold that mutation and fire
    // it on reconnect, replacing a delivered picture minutes after the PM
    // walked away from the screen.
    expect(fetchStub.callsTo(CHOOSE_URL)).toEqual([]);
  });

  it("keeps the panel open and explains when the write fails", async () => {
    await openAndSelect((url) =>
      url === FRAMES_URL ? jsonResponse(STRIP) : errorResponse(409),
    );

    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /nothing was changed/i,
    );
    // The strip is still there, so the PM can try again rather than losing
    // their place.
    expect(screen.getByRole("radiogroup")).toBeInTheDocument();
  });

  it("disables the commit while the write is in flight", async () => {
    await openAndSelect((url) =>
      url === FRAMES_URL ? jsonResponse(STRIP) : pendingForever(),
    );

    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );

    const busy = await screen.findByRole("button", { name: /replacing/i });
    expect(busy).toHaveAttribute("aria-disabled", "true");
  });
});

describe("after the choice lands", () => {
  // THE FOCUS TARGET, and the reason it is not the trigger. A successful choice
  // flips this finding's frames to `chosen`, so the branch holding the trigger
  // unmounts on the next render: focusing it would put focus on `body`, which
  // is a state this repository has three separate notes about. The outcome line
  // is rendered by the branch that REPLACES it, so it is still there.
  it("moves focus to a line that says what happened", async () => {
    const fetchStub = stubFetch((url) =>
      url === FRAMES_URL ? jsonResponse(STRIP) : jsonResponse(REPORT),
    );
    // A harness that swaps the prop from INSIDE the provider tree. Calling
    // `rerender` here would re-render without the wrapper renderSignedIn
    // supplies, and the component would throw for a missing QueryClient rather
    // than telling us anything about focus.
    function Harness() {
      const [chosen, setChosen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setChosen(true)}>
            server answered
          </button>
          <FramePicker
            report={REPORT}
            finding={
              chosen
                ? finding({
                    frames: { available: false, count: 0, reason: "chosen" },
                  } as never)
                : finding()
            }
          />
        </>
      );
    }
    renderSignedIn(<Harness />);

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await screen.findByRole("radiogroup");
    await userEvent.click(screen.getAllByRole("radio")[2]);
    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );
    await waitFor(() => expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(1));

    // The server has answered, so the parent re-renders this finding with the
    // frames block the server now reports. That is what unmounts the trigger.
    await userEvent.click(
      screen.getByRole("button", { name: /server answered/i }),
    );

    const outcome = await screen.findByRole("status");
    expect(outcome).toHaveTextContent(/was replaced/i);
    await waitFor(() => expect(outcome).toHaveFocus());
    // The control that was focused before is genuinely gone, so this is not a
    // test that would pass by accident with the old behaviour.
    expect(
      screen.queryByRole("button", { name: /show 3 other frames/i }),
    ).not.toBeInTheDocument();
  });
});

describe("putting the original back", () => {
  it("renders nothing on a finding that was never changed", () => {
    stubFetch(() => jsonResponse({}));
    const { container } = renderSignedIn(
      <RestoreOriginalFrame report={REPORT} finding={finding()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("offers a two-step restore on a chosen finding", async () => {
    const fetchStub = stubFetch(() => jsonResponse(REPORT));
    renderSignedIn(
      <RestoreOriginalFrame
        report={REPORT}
        finding={finding({
          frames: { available: false, count: 0, reason: "chosen" },
        } as never)}
      />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(0);

    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );
    await waitFor(() => expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(1));
    expect(JSON.parse(fetchStub.callsTo(CHOOSE_URL)[0].body ?? "{}")).toEqual({
      restore_original: true,
      expected_revision: 5,
    });
  });
});
