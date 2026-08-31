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

import { FramePicker, RestoreOriginalFrame } from "./frame-picker";
import { SummaryEditor } from "./report-editors";
import {
  useGetReport,
  getGetReportQueryKey,
} from "@workspace/api-client-react";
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
    screenshot_rotation: 0 as const,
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

/** A finding a PM has already resolved, with an original still on disk. */
function chosenFinding(): Finding {
  return finding({
    frames: {
      available: false,
      count: 0,
      reason: "chosen",
      can_restore: true,
    },
  } as never);
}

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
    ["expired", /frames have been released/i],
    ["chosen", /this picture was already replaced/i],
  ])("renders %s as visible, reachable text", async (reason, copy) => {
    stubFetch(() => jsonResponse({}));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({
          frames: { available: false, count: 0, reason } as never,
        })}
      />,
    );

    // TEXT, not a disabled button. `disabled` takes an element out of the tab
    // order, so the one thing here whose whole purpose is to explain WHY would
    // have been the one thing a keyboard or screen reader user cannot reach.
    expect(screen.getByText(copy)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("asks the server for nothing", async () => {
    const fetchStub = stubFetch(() => jsonResponse({}));
    renderInPage(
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
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);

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
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    expect(await screen.findByText(/loading frames/i)).toBeInTheDocument();
  });

  it("offers a retry when the strip fails, and a real second request arrives", async () => {
    let attempts = 0;
    const fetchStub = stubFetch(() => {
      attempts += 1;
      return errorResponse(500);
    });
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);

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
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);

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
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);
    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await screen.findByRole("radiogroup");
    return fetchStub;
  }

  it("is one radiogroup, not one tab stop per frame", async () => {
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
    // Intrinsic dimensions, so a rail of tiles arriving over LTE does not reflow the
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
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);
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

  // THE WAY OUT. A single full-width button that renames itself in place
  // commits on a double tap or a slip, and what it commits deletes the
  // alternates for ever. Cancel also moves the confirm off the pixel that
  // armed it.
  it("offers a cancel once armed, and cancelling sends nothing", async () => {
    const fetchStub = await openAndSelect();

    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(screen.getByRole("button", { name: /^cancel$/i }));

    expect(fetchStub.callsTo(CHOOSE_URL)).toEqual([]);
    expect(
      screen.getByRole("button", { name: /use this frame/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /tap again to replace/i }),
    ).not.toBeInTheDocument();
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
            // The revision advances too, exactly as the seeded cache advances
            // it. The outcome line is keyed to the revision it describes, so
            // that it cannot outlive its own change: a PM who replaces a
            // picture and then puts the original back was left reading "was
            // replaced" above a control that had just undone it.
            report={chosen ? { ...REPORT, revision: 6 } : REPORT}
            finding={
              chosen
                ? finding({
                    frames: {
                      available: false,
                      count: 0,
                      reason: "chosen",
                      can_restore: true,
                    },
                  } as never)
                : finding()
            }
          />
        </>
      );
    }
    renderInPage(<Harness />);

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
  // THE CONTROL FOLLOWS `can_restore`, not the reason. Without this case the
  // guard's other half is unfalsifiable: gating on the reason alone passes both
  // the positive test and the never-changed one, and then offers "Put the
  // original picture back" on every expired, never-captured, manual-photo and
  // extraction-failed finding, where every tap 404s.
  it.each(["expired", "never_captured", "manual_photo", "extraction_failed"])(
    "renders nothing for %s, which has nothing to put back",
    (reason) => {
      stubFetch(() => jsonResponse({}));
      const { container } = renderInPage(
        <RestoreOriginalFrame
          report={REPORT}
          finding={finding({
            frames: { available: false, count: 0, reason, can_restore: false },
          } as never)}
        />,
      );
      expect(container).toBeEmptyDOMElement();
    },
  );

  // And the case the whole column exists for: chosen, but the original is gone
  // because the finding never had a screenshot to begin with.
  it("renders nothing on a chosen finding with no original recorded", () => {
    stubFetch(() => jsonResponse({}));
    const { container } = renderInPage(
      <RestoreOriginalFrame
        report={REPORT}
        finding={finding({
          frames: {
            available: false,
            count: 0,
            reason: "chosen",
            can_restore: false,
          },
        } as never)}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  // THE NEGATIVE PATHS, ported from the picker. The identical guards live on
  // this control and deleting either left this block green. The offline one
  // matters most: without the guard React Query holds the mutation and fires it
  // on reconnect, putting a PM's original picture back minutes after they
  // walked away, on a report already delivered.
  it("does not send while offline, and says why", async () => {
    const fetchStub = stubFetch(() => jsonResponse(REPORT));
    onlineManager.setOnline(false);
    renderInPage(
      <RestoreOriginalFrame report={REPORT} finding={chosenFinding()} />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/offline/i);
    expect(fetchStub.callsTo(CHOOSE_URL)).toEqual([]);
  });

  it("explains a conflict rather than telling the PM to try again", async () => {
    stubFetch(() => errorResponse(409));
    renderInPage(
      <RestoreOriginalFrame report={REPORT} finding={chosenFinding()} />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );

    // A 409 fails identically on every retry, so "try again" would send the PM
    // into a loop against a report that has moved.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /changed while you had it open/i,
    );
    expect(
      screen.getByRole("button", { name: /put the original picture back/i }),
    ).toBeInTheDocument();
  });

  it("switches the control off while the write is in flight", async () => {
    stubFetch(() => pendingForever());
    renderInPage(
      <RestoreOriginalFrame report={REPORT} finding={chosenFinding()} />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );

    const busy = await screen.findByRole("button", {
      name: /putting it back/i,
    });
    expect(busy).toHaveAttribute("aria-disabled", "true");
  });

  // THE SAME FAILURE THE PICKER SOLVES, on the control that undoes it. A
  // successful restore clears the recorded original, so `can_restore` goes
  // false and this component returns null: the button holding focus unmounts
  // and focus lands on `body` with nothing announced. The outcome line is
  // rendered by the branch that replaces it.
  it("announces the outcome and takes focus once the control is gone", async () => {
    const fetchStub = stubFetch(() => jsonResponse(REPORT));

    function Harness() {
      const [done, setDone] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setDone(true)}>
            server answered
          </button>
          <RestoreOriginalFrame
            report={done ? { ...REPORT, revision: 6 } : REPORT}
            finding={
              done
                ? finding({
                    frames: {
                      available: false,
                      count: 0,
                      reason: "chosen",
                      can_restore: false,
                    },
                  } as never)
                : chosenFinding()
            }
          />
        </>
      );
    }
    renderInPage(<Harness />);

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );
    await waitFor(() => expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(1));

    await userEvent.click(
      screen.getByRole("button", { name: /server answered/i }),
    );

    const outcome = await screen.findByRole("status");
    expect(outcome).toHaveTextContent(/original picture is back/i);
    await waitFor(() => expect(outcome).toHaveFocus());
    // The control it replaced is genuinely gone, so this cannot pass by
    // accident on the old behaviour.
    expect(
      screen.queryByRole("button", { name: /put the original picture back/i }),
    ).not.toBeInTheDocument();
  });

  // ANNOUNCED THE MOMENT THE WRITE LANDS, before any refetch. At that instant
  // the props still say the control is available, so a line rendered only in
  // the branch the control disappears into is computed and discarded, the ref
  // is null and the focus call is a silent no-op. The announcement then depends
  // on the refetch landing at all, and offline or a 5xx on the GET ends with the
  // restore done and nothing said.
  it("announces before the report has refetched", async () => {
    const fetchStub = stubFetch(() => jsonResponse(REPORT));
    renderInPage(
      <RestoreOriginalFrame report={REPORT} finding={chosenFinding()} />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );
    await waitFor(() => expect(fetchStub.callsTo(CHOOSE_URL)).toHaveLength(1));

    // The props have NOT changed: this is still the branch with the control on
    // it, which is exactly the render the earlier version had nothing on.
    const outcome = await screen.findByRole("status");
    expect(outcome).toHaveTextContent(/original picture is back/i);
    await waitFor(() => expect(outcome).toHaveFocus());
  });

  // AND IT EXPIRES. An earlier version recorded the revision and then gated on
  // "not null", which is the boolean its own comment called wrong: the line
  // stayed on screen through every later edit to the report.
  it("stops showing the outcome once the report moves on", async () => {
    stubFetch(() => jsonResponse(REPORT));

    function Harness() {
      const [rev, setRev] = useState(5);
      return (
        <>
          <button type="button" onClick={() => setRev((r) => r + 1)}>
            somebody else edited
          </button>
          <RestoreOriginalFrame
            report={{ ...REPORT, revision: rev }}
            finding={chosenFinding()}
          />
        </>
      );
    }
    renderInPage(<Harness />);

    await userEvent.click(
      screen.getByRole("button", { name: /put the original picture back/i }),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /tap again to put the original back/i,
      }),
    );
    expect(await screen.findByRole("status")).toBeInTheDocument();

    // Two unrelated edits later, the sentence about a restore is stale.
    await userEvent.click(
      screen.getByRole("button", { name: /somebody else edited/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /somebody else edited/i }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("status")).not.toBeInTheDocument(),
    );
  });

  it("renders nothing on a finding that was never changed", () => {
    stubFetch(() => jsonResponse({}));
    const { container } = renderInPage(
      <RestoreOriginalFrame report={REPORT} finding={finding()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("offers a two-step restore on a chosen finding", async () => {
    const fetchStub = stubFetch(() => jsonResponse(REPORT));
    renderInPage(
      <RestoreOriginalFrame
        report={REPORT}
        finding={finding({
          frames: {
            available: false,
            count: 0,
            reason: "chosen",
            can_restore: true,
          },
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

describe("showing alternates at the angle the PM already chose", () => {
  // THE POINT OF THE CARD. The alternates are raw frames straight off the
  // strip, so a finding a PM has turned shows every candidate on its side next
  // to an upright current picture, and picking one used to undo the turn.
  it("turns a rail thumbnail to the finding's angle", async () => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({ screenshot_rotation: 90 } as Partial<Finding>)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));

    // BY ITS SOURCE, because the thumbnail carries an empty alt on purpose:
    // the tile around it already names the frame and its offset, and a
    // duplicate description would be announced twice.
    const thumb = await screen.findByTestId("rail-thumb-1");
    expect(thumb).toHaveStyle({ transform: "rotate(90deg)" });
  });

  // THE SECOND ROTATION IS THE BUG. One image element is toggled between a
  // candidate and the finding's own picture, and the finding's picture is
  // already turned IN ITS BYTES on disk. A transform applied to both turns that
  // one twice, and it would do so for exactly the findings this feature exists
  // to serve. Two independent reviewers found this in the plan before it was
  // written; this is what keeps it found.
  it("never turns the picture the finding already shows", async () => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({ screenshot_rotation: 90 } as Partial<Finding>)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    // Before anything is picked the preview is already showing "Now".
    const now = await screen.findByAltText(
      "The picture this finding shows now",
    );
    expect(now.style.transform).toBe("");
  });

  // THE STATE THE PREVIOUS TEST CANNOT SEE, and the one a PM actually reaches.
  // With nothing picked, the condition that separates the two images is never
  // put to work: there is no candidate, so `!current` alone decides it. Pick a
  // frame and press Compare and the toggle is what decides, which is the half
  // that double-turns the PM's own picture if it is dropped.
  it("still never turns it after a frame is picked and Compare is pressed", async () => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({ screenshot_rotation: 90 } as Partial<Finding>)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await userEvent.click(await screen.findByTestId("rail-thumb-1"));

    // The candidate is showing, and IT is turned.
    const candidate = await screen.findByAltText(/^Frame at /);
    expect(candidate).toHaveStyle({ transform: "rotate(90deg)" });
    // Both axes bounded, on the full preview rather than only the square rail:
    // this is the box that is not square, so it is the one a quarter turn can
    // push outside its container.
    expect(candidate.style.maxWidth).not.toBe("");
    expect(candidate.style.maxHeight).not.toBe("");

    await userEvent.click(
      screen.getByRole("button", { name: /compare with the picture/i }),
    );

    const now = await screen.findByAltText(
      "The picture this finding shows now",
    );
    expect(now.style.transform).toBe("");
    expect(now.style.maxWidth).toBe("");
  });

  // A QUARTER TURN IS BOUNDED ON BOTH AXES, and a half turn is not.
  //
  // A transform runs after layout and does not exchange the element's width and
  // height, so turning a picture that was fitted wide leaves it sticking out of
  // a preview box that is not square. Bounding both axes by the same value makes
  // the turn map the box onto itself. A half turn changes no dimension, so
  // bounding it there would shrink a picture for no reason.
  //
  // jsdom performs NO LAYOUT, so this asserts the declared bound rather than the
  // painted result. Whether the picture actually stays inside its container is a
  // real-browser question, and it is checked by opening a turned finding's
  // picker in production, which is where this product is tested.
  it.each([
    [90, true],
    [270, true],
    [180, false],
  ])("bounds a %i turn on both axes: %s", async (angle, bounded) => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({
          screenshot_rotation: angle,
        } as unknown as Partial<Finding>)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));

    const thumb = await screen.findByTestId("rail-thumb-1");
    expect(thumb).toHaveStyle({ transform: `rotate(${angle}deg)` });
    expect(thumb.style.maxWidth !== "").toBe(bounded);
    expect(thumb.style.maxHeight !== "").toBe(bounded);

    // THE UNIT, not just the presence, and this is the assertion that would
    // have caught what production did. A percentage max-height resolves against
    // the parent's height; the preview box is sized by its contents, so the cap
    // computes to none and vanishes. Measured in a browser: the same markup
    // painted 508px wide inside a 286px box with a percentage, and 286px with a
    // container unit. jsdom performs no layout, so the unit is the only part of
    // this a component test can see.
    if (bounded) {
      expect(thumb.style.maxWidth).toContain("cqw");
      expect(thumb.style.maxHeight).toContain("cqw");
      expect(thumb.style.maxWidth).not.toContain("%");
      expect(thumb.style.maxHeight).not.toContain("%");
    }
  });

  // AND THE CONTAINMENT THE UNIT MEASURES AGAINST. Without it `cqw` falls back
  // to an ancestor that does declare one, or to the viewport, and the bound
  // stops describing the box the picture has to fit inside.
  it("declares the containment the bound is measured against", async () => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({
          screenshot_rotation: 90,
        } as unknown as Partial<Finding>)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    const preview = (
      await screen.findByAltText("The picture this finding shows now")
    ).parentElement!;
    expect(preview.style.containerType).toBe("inline-size");
  });

  // THE SECOND DEFENCE, and it is not redundant with the envelope above. The
  // envelope is arithmetic and arithmetic can be broken by a later edit; the
  // clip is what decides whether breaking it puts a picture across the controls
  // underneath or just crops it at the edge of the black box.
  it("clips the preview box", async () => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(
      <FramePicker
        report={REPORT}
        finding={finding({
          screenshot_rotation: 90,
        } as unknown as Partial<Finding>)}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await userEvent.click(await screen.findByTestId("rail-thumb-1"));

    // Around the CANDIDATE, which is the image that carries a turn, so the clip
    // is asserted on the box that a turn can overflow rather than on the one it
    // never touches.
    const preview = (await screen.findByAltText(/^Frame at /)).parentElement!;
    expect(preview.className).toContain("overflow-hidden");
  });

  // A finding nobody has turned is untouched, so the attribute is absent rather
  // than set to a zero turn: `rotate(0deg)` still creates a stacking context and
  // a containing block, which is a rendering change for every finding in the
  // product to no purpose.
  it("leaves an unturned finding's frames alone", async () => {
    stubFetch(() => jsonResponse(STRIP));
    renderInPage(<FramePicker report={REPORT} finding={finding()} />);

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));

    // BY ITS SOURCE, because the thumbnail carries an empty alt on purpose:
    // the tile around it already names the frame and its offset, and a
    // duplicate description would be announced twice.
    const thumb = await screen.findByTestId("rail-thumb-1");
    expect(thumb.style.transform).toBe("");
  });
});

/**
 * Choosing a frame, then editing text on the same report.
 *
 * The frame chooser bumps the report's revision from the report page, exactly
 * as the section editors do, so before the own-write announcement it refused
 * the PM's next save in any editor they had left open. It has the source rule
 * keeping it on the announcing helper, and this is the behavioural half:
 * measured, the rule alone was the ONLY thing that failed when this call site
 * was reverted, and a rule with nothing behind it is one careless edit from
 * silence.
 */
describe("choosing a frame and then editing the summary", () => {
  it("does not refuse the text edit after the frame is chosen", async () => {
    let stored: Report = REPORT;
    const stub = stubFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === FRAMES_URL) return jsonResponse(STRIP);
      if (method === "GET") return jsonResponse(stored);
      const sent = JSON.parse(String(init?.body ?? "{}")) as {
        expected_revision?: number;
        summary?: string;
      };
      // The real server's rule. A stub that always accepts cannot measure this:
      // what is being removed is a REFUSAL.
      if (sent.expected_revision !== stored.revision) {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      stored = {
        ...stored,
        revision: stored.revision + 1,
        ...(sent.summary !== undefined ? { summary: sent.summary } : {}),
      } as Report;
      return jsonResponse(stored);
    });

    function Page() {
      const { data } = useGetReport(REPORT.id, {
        query: {
          queryKey: getGetReportQueryKey(REPORT.id),
          initialData: REPORT,
        },
      });
      const report = (data ?? REPORT) as Report;
      return (
        <>
          <SummaryEditor report={report} />
          <FramePicker report={report} finding={finding()} />
        </>
      );
    }

    renderInPage(<Page />);

    // Open the summary FIRST, so its pair freezes at revision 5.
    await userEvent.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    await userEvent.click(screen.getByRole("button", { name: /show 3/i }));
    await screen.findByRole("radiogroup");
    await userEvent.click(screen.getAllByRole("radio")[2]);
    await userEvent.click(
      screen.getByRole("button", { name: /use this frame/i }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /tap again to replace/i }),
    );
    await waitFor(() => expect(stored.revision).toBe(6));

    const box = screen.getByRole("textbox");
    await userEvent.clear(box);
    await userEvent.type(box, "The east bay slab is cured.");
    await userEvent.click(
      screen.getByRole("button", { name: /save summary/i }),
    );

    // A GETTER, not a snapshot. `stub.calls.filter(...)` taken before the wait
    // freezes the array, so the `waitFor` re-evaluates a value that can never
    // change: it is a no-op when the call already landed and a full 20 second
    // timeout when it had not, reported as a hang rather than as the one extra
    // tick it needed.
    const patches = () => stub.calls.filter((c) => c.method === "PATCH");
    await waitFor(() => expect(patches().length).toBeGreaterThan(0));
    // The EXACT revision the frame choice produced, not the one the editor
    // opened on.
    const last = patches()[patches().length - 1];
    expect(JSON.parse(String(last.body ?? "{}"))).toMatchObject({
      expected_revision: 6,
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
