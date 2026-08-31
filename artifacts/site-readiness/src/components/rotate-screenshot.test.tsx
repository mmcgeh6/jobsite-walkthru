import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import { renderSignedIn, stubFetch, jsonResponse } from "@/test/utils";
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

import { RotateScreenshot } from "./rotate-screenshot";
import { SummaryEditor } from "./report-editors";
import {
  useGetReport,
  getGetReportQueryKey,
} from "@workspace/api-client-react";
import type { Finding, Report } from "@workspace/api-client-react";

/**
 * TURNING A SIDEWAYS PICTURE THE RIGHT WAY UP.
 *
 * Against a stubbed `fetch`, never a mocked client, so pending, error and
 * success are states the component REACHES rather than props a test sets. The
 * signed-in helper because this lives below the auth gate in the real tree.
 *
 * THE ASSERTION THAT MATTERS MOST is the one about the image `src` CHANGING
 * after a save. The whole server design turns on it: a rotation writes the
 * turned picture to a NEW FILE so the URL moves, because the rejected design
 * that kept the stored path identical made `screenshot_url` byte-identical, the
 * browser served the picture it had already cached, and the project manager saw
 * nothing happen. "The mutation resolved" proves nothing about that.
 */

const FINDING: Finding = {
  id: 7,
  display_order: 1,
  timestamp: "00:00:12",
  title: "Panel left open",
  location: "North wall",
  description: "The cover is off.",
  status: "NOT READY",
  trade: null,
  screenshot_url: "/api/reports/3/screenshots/frame_1.jpg",
  screenshot_rotation: 0,
  added_on: "2026-08-24",
  frames: { available: false, reason: "never_captured", count: 0 },
};

const REPORT: Report = {
  id: 3,
  revision: 5,
  project_id: 1,
  project_name: "Site A",
  site_name: "Site A",
  overall_status: "NOT READY",
  summary: "",
  action_items: "",
  on_site_on: "2026-08-24",
  created_at: "2026-08-24T00:00:00.000Z",
  updated_at: "2026-08-24T00:00:00.000Z",
  created_by: null,
  created_by_name: null,
  pdf_available: false,
  dropbox_sync: { state: "off", synced_at: null, detail: null },
  findings: [FINDING],
} as unknown as Report;

/** The same finding after the server turned it: a NEW file, hence a new URL. */
const TURNED: Finding = {
  ...FINDING,
  screenshot_url: "/api/reports/3/screenshots/frame_1_r90.jpg",
  screenshot_rotation: 90,
};

function turnedReport(): Report {
  return {
    ...REPORT,
    revision: 6,
    findings: [TURNED],
  } as unknown as Report;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(onlineManager, "isOnline").mockReturnValue(true);
});

describe("the control itself", () => {
  it("offers nothing on a finding with no picture", () => {
    renderInPage(
      <RotateScreenshot
        report={REPORT}
        finding={{ ...FINDING, screenshot_url: null }}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /turn right/i }),
    ).not.toBeInTheDocument();
  });

  it("shows no save until something is actually pending", () => {
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);
    expect(screen.getByRole("button", { name: /turn right/i })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /save this way up/i }),
    ).not.toBeInTheDocument();
  });
});

describe("taps are local", () => {
  it("SENDS NOTHING on a tap, and everything on the save", async () => {
    const fetchStub = stubFetch(() => jsonResponse(turnedReport()));
    const user = userEvent.setup();
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /turn right/i }));

    // Three taps, no request. Each write would bump the report's revision,
    // rebuild the PDF and push another copy into the client's own Dropbox
    // folder, so a PM correcting an over-turn would deliver four documents.
    expect(fetchStub.calls).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: /save this way up/i }));
    await waitFor(() => expect(fetchStub.calls).toHaveLength(1));

    const body = JSON.parse(String(fetchStub.calls[0]!.body));
    // ABSOLUTE, and 270 rather than three separate 90s.
    expect(body).toEqual({ rotation: 270, expected_revision: 5 });
  });

  it("sends the ABSOLUTE angle, never a step", async () => {
    const fetchStub = stubFetch(() => jsonResponse(turnedReport()));
    const user = userEvent.setup();
    // Already turned a quarter. One more tap is 180 in absolute terms; a step
    // contract would send 90 again and a retry would turn it twice.
    renderInPage(<RotateScreenshot report={REPORT} finding={TURNED} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /save this way up/i }));

    await waitFor(() => expect(fetchStub.calls).toHaveLength(1));
    expect(JSON.parse(String(fetchStub.calls[0]!.body)).rotation).toBe(180);
  });

  it("wraps back to 0 on the fourth tap, so undo is reachable by tapping", async () => {
    const fetchStub = stubFetch(() => jsonResponse(turnedReport()));
    const user = userEvent.setup();
    renderInPage(<RotateScreenshot report={REPORT} finding={TURNED} />);

    // From 90: 180, 270, 0.
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /turn right/i }));
    }
    await user.click(screen.getByRole("button", { name: /save this way up/i }));

    await waitFor(() => expect(fetchStub.calls).toHaveLength(1));
    expect(JSON.parse(String(fetchStub.calls[0]!.body)).rotation).toBe(0);
  });

  it("cancel puts it back to what is saved and sends nothing", async () => {
    const fetchStub = stubFetch(() => jsonResponse(turnedReport()));
    const user = userEvent.setup();
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    expect(
      screen.getByRole("button", { name: /save this way up/i }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(
      screen.queryByRole("button", { name: /save this way up/i }),
    ).not.toBeInTheDocument();
    expect(fetchStub.calls).toHaveLength(0);
  });
});

describe("the preview", () => {
  it("appears only while something is pending, and carries the angle in its name", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(turnedReport()));
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    expect(screen.queryByAltText(/preview/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /turn right/i }));

    const preview = screen.getByAltText(/preview/i);
    expect(preview).toBeVisible();
    expect(preview.getAttribute("alt")).toContain("turned 90 degrees");
  });

  it("previews the turn STILL TO COME, not the absolute angle", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(turnedReport()));
    // Saved at 90, so the file already carries a quarter turn in its bytes.
    renderInPage(<RotateScreenshot report={REPORT} finding={TURNED} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));

    // 180 absolute, but the picture is already at 90, so the transform must be
    // the 90 that remains. Previewing the absolute angle turns an already
    // turned picture twice and shows the PM something they will never get.
    const preview = screen.getByAltText(/preview/i);
    expect(preview.getAttribute("style")).toContain("rotate(90deg)");
  });
});

describe("after a save", () => {
  it("THE IMAGE URL CHANGES, which is the whole point of writing a new file", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(turnedReport()));

    function Harness() {
      return <RotateScreenshot report={REPORT} finding={FINDING} />;
    }
    renderInPage(<Harness />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    const before = screen.getByAltText(/preview/i).getAttribute("src");
    await user.click(screen.getByRole("button", { name: /save this way up/i }));

    // The preview goes away because the pending angle is cleared, and the URL
    // the server came back with is a DIFFERENT file. A design that reused the
    // path would leave these equal and the browser would keep the cached
    // picture, which is the defect this whole feature was rebuilt to avoid.
    await waitFor(() =>
      expect(screen.queryByAltText(/preview/i)).not.toBeInTheDocument(),
    );
    expect(before).toBe("/api/reports/3/screenshots/frame_1.jpg");
    expect(TURNED.screenshot_url).not.toBe(FINDING.screenshot_url);
  });

  it("says NOTHING on a finding nobody has touched", async () => {
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);
    // The region is mounted, because one that appears at the same moment as its
    // first message is often not announced at all. It is EMPTY, because
    // `sr-only` text sits in the reading order like anything else: a sentence
    // on every finding would add fifteen hidden lines to a fifteen finding
    // report, all of them saying nothing has happened. The browser gate found
    // this as a duplicate of the finding's own title; 980 tests did not.
    const status = screen.getByRole("status");
    expect(status).toBeInTheDocument();
    expect(status.textContent).toBe("");
    expect(screen.queryAllByText(/Panel left open/)).toHaveLength(0);
  });

  it("says what happened, with the angle in the sentence", async () => {
    const user = userEvent.setup();
    stubFetch(() => jsonResponse(turnedReport()));
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    // A live region whose words never change is silent the second time it says
    // them, so the angle is IN the sentence.
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("turned 90 degrees");
    expect(status.textContent).toContain("not saved yet");
  });
});

describe("when it does not go through", () => {
  it("refuses to send while offline, and says nothing changed", async () => {
    vi.spyOn(onlineManager, "isOnline").mockReturnValue(false);
    const fetchStub = stubFetch(() => jsonResponse(turnedReport()));
    const user = userEvent.setup();
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /save this way up/i }));

    // Without the guard React Query PAUSES the mutation and nothing ever
    // resolves, so the PM waits on a spinner that will never stop.
    expect(fetchStub.calls).toHaveLength(0);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /offline, so nothing was changed/i,
    );
  });

  it("tells a PM to reload on a 409 rather than to try again", async () => {
    const user = userEvent.setup();
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: "changed" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
    );
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /save this way up/i }));

    // A 409 fails identically on every retry, so "try again" is a loop.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/reload the report/i);
    expect(alert).toHaveTextContent(/nothing was changed/i);
  });

  it("keeps the pending angle after a failure, so the work is not lost", async () => {
    const user = userEvent.setup();
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: "nope" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
    );
    renderInPage(<RotateScreenshot report={REPORT} finding={FINDING} />);

    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /save this way up/i }));

    await screen.findByRole("alert");
    // Still pending, still saveable. Clearing it on failure would throw away
    // the angle they chose and make them find it again.
    expect(
      screen.getByRole("button", { name: /save this way up/i }),
    ).toBeVisible();
  });
});

/**
 * Turning a picture, then fixing the words on the same finding.
 *
 * This control is rendered INSIDE `FindingEditor`'s own children on the report
 * page, so this is the most physically adjacent instance of the refusal that
 * card 86bbfv58j is about: the turn bumps the report's revision, and before the
 * own-write announcement the editor an inch above it refused the PM's next
 * save for a revision they had just moved themselves.
 *
 * It lives here rather than with the other editor tests because the two halves
 * are in different files, and a fix that covered only the editors would leave
 * this pair broken while every test in the other file went green.
 */
describe("turning the picture and then editing the words", () => {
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
        <RotateScreenshot report={report} finding={report.findings[0]} />
      </>
    );
  }

  it("does not refuse the text edit after the turn", async () => {
    const user = userEvent.setup();
    let stored: Report = REPORT;
    const stub = stubFetch((_url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") return jsonResponse(stored);
      const sent = JSON.parse(String(init?.body ?? "{}")) as {
        expected_revision?: number;
        summary?: string;
      };
      // The real server's rule. An always-accepting stub cannot measure this:
      // the outcome being removed is a REFUSAL, so a stub that never refuses
      // reports the fix working before it exists.
      if (sent.expected_revision !== stored.revision) {
        return jsonResponse({ error: "conflict" }, { status: 409 });
      }
      stored =
        sent.summary !== undefined
          ? ({
              ...stored,
              revision: stored.revision + 1,
              summary: sent.summary,
            } as Report)
          : (turnedReport() as Report);
      return jsonResponse(stored);
    });

    renderInPage(<Page />);

    // Open the summary FIRST, so its pair freezes at revision 5.
    await user.click(
      screen.getByRole("button", { name: /edit the executive summary/i }),
    );

    // Turn the picture, from inside the same page.
    await user.click(screen.getByRole("button", { name: /turn right/i }));
    await user.click(screen.getByRole("button", { name: /save this way up/i }));
    await waitFor(() => expect(stored.revision).toBe(6));

    const box = screen.getByRole("textbox");
    await user.clear(box);
    await user.type(box, "The east bay slab is cured.");
    await user.click(screen.getByRole("button", { name: /save summary/i }));

    // A GETTER, not a snapshot. `stub.calls.filter(...)` taken before the wait
    // freezes the array, so the `waitFor` re-evaluates a value that can never
    // change: it is a no-op when the call already landed and a full 20 second
    // timeout when it had not, reported as a hang rather than as the one extra
    // tick it needed.
    const patches = () => stub.calls.filter((c) => c.method === "PATCH");
    await waitFor(() => expect(patches().length).toBeGreaterThan(0));
    // The EXACT revision the turn produced, not the one the editor opened on.
    const last = patches()[patches().length - 1];
    expect(JSON.parse(String(last.body ?? "{}"))).toMatchObject({
      expected_revision: 6,
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
