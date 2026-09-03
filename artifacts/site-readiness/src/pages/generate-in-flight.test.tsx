import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Home } from "./home";
import {
  renderWithClient,
  stubFetch,
  stubXhr,
  jsonResponse,
  pendingForever,
  type FetchStub,
} from "@/test/utils";

// The Generate Report button, which starts the longest wait in the product.
//
// WHY THIS FILE EXISTS SEPARATELY. The sweep that converted the editors off the
// `disabled` attribute was scoped to `report-editors.tsx`, and its own source
// scan was scoped to the same file, so both agreed with each other and both
// missed this control. A review caught it. The scan in
// `components/in-flight-focus.test.tsx` now walks every component for that
// reason, and this file is the rendered half of the same guarantee.
//
// WHY IT IS THE WORST INSTANCE. A save is seconds. This is a video upload plus
// a Gemini analysis, minutes on jobsite cellular. With `disabled` the tap that
// starts a report handed focus back to `<body>` and left a PM on a phone or a
// screen reader at the top of the document for all of it, with the one control
// that could tell them anything sitting unreachable below.

const CURRENT_USER = { id: 3, email: "pm@texasmetal.test", name: "Dana Cruz" };
const PROJECT = {
  id: 4,
  name: "Perry's - Cypress Wood",
  created_at: "2026-07-01",
};

/**
 * Everything the home screen asks for, with the report POST left to the caller.
 *
 * The generate request is the one under test, so it is the only leg a test
 * chooses. Everything else answers in the SHAPES the page expects; a single
 * catch-all crashes the page outright, which presents as a missing element
 * rather than as a wrong fixture.
 */
function stubHome(): FetchStub {
  return stubFetch((url, _init) => {
    if (url.startsWith("/api/auth/me"))
      return jsonResponse({ user: CURRENT_USER });
    if (url.startsWith("/api/projects")) return jsonResponse([PROJECT]);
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

const generateButton = () =>
  screen.getByRole("button", { name: /generate report|uploading|finishing/i });

/** The hidden file input. It has no implicit role and is display:none. */
const fileInput = (): HTMLInputElement => {
  const el = document.querySelector('input[type="file"]');
  if (!el) throw new Error("no file input rendered");
  return el as HTMLInputElement;
};

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

/** Attach a walkthrough and choose a jobsite, which is what unblocks Generate. */
async function readyToGenerate(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(fileInput()).toBeInTheDocument());
  fireEvent.change(fileInput(), {
    target: {
      files: [
        new File(["fake-bytes"], "walkthrough.mp4", { type: "video/mp4" }),
      ],
    },
  });

  // The jobsite picker is a Radix popover over cmdk. Opening it and choosing
  // the one option is the only way to satisfy the mandatory project, and it is
  // the flow a PM actually uses.
  //
  // Located by id, not by role: the filter bar above renders three more
  // comboboxes (project, owner, sort), so `getByRole("combobox")` throws on
  // "found multiple elements" and the failure reads as a missing control.
  const picker = document.querySelector("#project-picker");
  if (!picker) throw new Error("no project picker rendered");
  await user.click(picker);
  await user.click(
    await screen.findByRole("option", { name: /Cypress Wood/i }),
  );
}

describe("the Generate Report button", () => {
  it("keeps focus for the whole analysis, rather than dropping the PM at the top of the page", async () => {
    stubHome();
    stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    await readyToGenerate(user);

    const generate = generateButton();
    await user.click(generate);

    await waitFor(() => expect(generate).toHaveAttribute("aria-busy", "true"));
    // Focus is ON the button, not merely "not on body". activeElement === body
    // is true both for a focused body and for nothing focused at all, so the
    // weaker assertion passes on the broken build.
    expect(generate).toHaveFocus();
    expect(generate).toHaveAttribute("aria-disabled", "true");
    expect(generate).not.toHaveAttribute("disabled");
  });

  it("refuses a second press while one analysis is running", async () => {
    const fetchStub = stubHome();
    const xhr = stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    await readyToGenerate(user);

    const generate = generateButton();
    await user.click(generate);
    await waitFor(() => expect(generate).toHaveAttribute("aria-busy", "true"));

    // The keyboard path, which is the one `pointer-events-none` cannot cover
    // and therefore the one that measures the guard by itself. A second upload
    // here is not a cosmetic problem: it is a second multi-hundred-megabyte
    // POST from a phone on site cellular.
    await user.keyboard("{Enter}");
    await user.keyboard(" ");

    expect(xhr.instances).toHaveLength(1);
    // Pins the OLD instrument's silence too. Without this line the fetch stub
    // would sit here recording nothing for ever while looking like coverage,
    // which is exactly how a test survives the transport underneath it being
    // replaced.
    expect(
      fetchStub.calls.filter(
        (c) => c.method === "POST" && c.url.startsWith("/api/reports"),
      ),
    ).toHaveLength(0);
  });

  it("sends nothing when it is blocked, and says so without claiming to be busy", async () => {
    const fetchStub = stubHome();
    const user = userEvent.setup();
    renderWithClient(<Home />);

    // No video attached, so the button is blocked. Before this change the
    // `disabled` attribute made this unreachable for free; now only the guard
    // stands between an Enter key and a request with nothing to analyse.
    const generate = await waitFor(generateButton);
    expect(generate).toHaveAttribute("aria-disabled", "true");
    // Blocked is not busy, and saying otherwise is a lie to a screen reader.
    expect(generate).not.toHaveAttribute("aria-busy", "true");

    // The two classes that now carry what `disabled:opacity-50` and
    // `disabled:pointer-events-none` used to. Nothing else pins them, and
    // dropping the dim leaves a blocked Generate looking completely live.
    expect(generate).toHaveClass("opacity-50");
    expect(generate).toHaveClass("pointer-events-none");

    generate.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");

    expect(
      fetchStub.calls.filter(
        (c) => c.method === "POST" && c.url.startsWith("/api/reports"),
      ),
    ).toHaveLength(0);
  });

  it("does not dim the button while the analysis is actually running", async () => {
    // The busy state keeps full contrast on purpose: the spinner and the
    // changed label carry the signal, and dimming the one control that explains
    // a several-minute wait is exactly backwards on a sunlit jobsite phone.
    // Without this, moving opacity-50 onto the busy branch measures green.
    stubHome();
    stubXhr();
    const user = userEvent.setup();
    renderWithClient(<Home />);
    await readyToGenerate(user);

    const generate = generateButton();
    expect(generate).not.toHaveClass("opacity-50");

    await user.click(generate);
    await waitFor(() => expect(generate).toHaveAttribute("aria-busy", "true"));
    expect(generate).toHaveClass("pointer-events-none");
    expect(generate).not.toHaveClass("opacity-50");
  });
});
