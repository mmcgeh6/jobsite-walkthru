import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { HowTo } from "./how-to";
import { jsonResponse, renderSignedIn, stubFetch } from "@/test/utils";

/**
 * Two things about the guide, and the second is the one that matters.
 *
 * The first is that it renders what a project manager needs: a heading, the
 * sections in the order the work happens, a way to jump to each, and the one
 * instruction the whole product depends on, narrating while filming.
 *
 * The second is that every on-screen name the guide quotes still exists on a
 * screen. The page marks each one with `<Ui>`; this file reads the page's
 * source, extracts them, and looks for each verbatim in the rest of `src/`.
 * A button renamed in one component and not in the guide goes red here, in
 * CI, which is the only place that comparison can be made: no browser test
 * renders the guide and every other screen at once.
 */

const SRC = path.resolve(import.meta.dirname, "..");
const PAGE = path.join(SRC, "pages", "how-to.tsx");

function stubStats() {
  return stubFetch((url) => {
    if (url.includes("/api/reports/stats")) {
      return jsonResponse({ total_reports: 0, total_findings: 0 });
    }
    return jsonResponse({});
  });
}

beforeEach(() => {
  stubStats();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the how to page", () => {
  it("walks the job in the order it happens", async () => {
    renderSignedIn(<HowTo />);
    expect(
      await screen.findByRole("heading", { level: 1, name: /how to/i }),
    ).toBeInTheDocument();

    const titles = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent?.trim());
    expect(titles).toEqual([
      "Film and narrate",
      "Sign in",
      "Upload",
      "Wait",
      "Read the report",
      "Fix the report",
      "Delivery to Dropbox",
      "Rename, move, delete",
      "When something goes wrong",
    ]);
  });

  it("lets a PM jump to any section, and every jump lands somewhere", async () => {
    renderSignedIn(<HowTo />);
    const nav = await screen.findByRole("navigation", { name: /sections/i });
    const links = within(nav).getAllByRole("link");
    expect(links).toHaveLength(9);
    for (const link of links) {
      const href = link.getAttribute("href") ?? "";
      expect(href).toMatch(/^#[a-z-]+$/);
      const target = document.getElementById(href.slice(1));
      expect(target, `nothing has the id ${href}`).not.toBeNull();
      expect(target?.tagName).toBe("SECTION");
    }
  });

  it("tells the PM to narrate, because the analysis is built from the narration", async () => {
    // `gemini.ts` says "Treat narration as the primary signal". A silent
    // walkthrough produces an empty report and the PM blames the app, so
    // this is the one sentence the guide cannot lose.
    renderSignedIn(<HowTo />);
    const film = await screen.findByRole("region", {
      name: /film and narrate/i,
    });
    expect(film).toHaveTextContent(/talk while you film/i);
    expect(film).toHaveTextContent(/built from what you say/i);
    expect(film).toHaveTextContent(/MP4, MOV up to 500MB/);
  });

  it("addresses the PM, not a developer", async () => {
    renderSignedIn(<HowTo />);
    await screen.findByRole("heading", { level: 1 });
    expect(document.body.textContent).not.toMatch(
      /router|developer|component|endpoint|API\b/,
    );
  });
});

/**
 * Labels the app renders from a template, so the rendered form the guide
 * quotes never appears as one literal anywhere. Each entry names the fragments
 * that must all be present in the source instead, so renaming either half of
 * the template still goes red.
 */
const RENDERED_FROM_TEMPLATE: Record<string, string[]> = {
  "Save summary": ["`Save ${label}`", 'label="summary"'],
  "Save action items": ["`Save ${label}`", 'label="action items"'],
  "Save details": ["`Save ${label}`", 'label="details"'],
  "Save finding": ["`Save ${label}`", 'label="finding"'],
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

/** JSX text as a reader sees it: one space between words, entities decoded. */
function readable(source: string): string {
  return source
    .replace(/\{"\s*"\}/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&rsquo;|&#39;|&apos;/g, "’")
    .replace(/\s+/g, " ");
}

describe("every name the guide quotes is a name a screen shows", () => {
  // Comments stripped first: the page's own docblock talks about `<Ui>`, and
  // a mention is not a use.
  const page = readFileSync(PAGE, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const labels = [...page.matchAll(/<Ui>([^<]+)<\/Ui>/g)].map((m) =>
    readable(m[1]).trim(),
  );

  it("extracts every <Ui> the page renders", () => {
    // `<Ui>{someExpression}</Ui>` compiles and renders, and the regex above
    // walks straight past it, so without this the guard could be sidestepped
    // by the one form it cannot read.
    const opened = page.match(/<Ui>/g)?.length ?? 0;
    expect(labels.length).toBe(opened);
  });

  it("quotes enough of them for this check to mean something", () => {
    // A vacuous scan is the failure mode of every source test in this
    // package. Fewer than this and either the extraction broke or the guide
    // stopped naming the buttons, and both are worth a red run.
    expect(labels.length).toBeGreaterThanOrEqual(40);
  });

  const corpus = sourceFiles(SRC)
    .filter((f) => f !== PAGE)
    .map((f) => readable(readFileSync(f, "utf8")))
    .join("\n");

  for (const label of [...new Set(labels)]) {
    it(`"${label}" exists on a screen`, () => {
      const fragments = RENDERED_FROM_TEMPLATE[label];
      if (fragments) {
        for (const fragment of fragments) {
          // `.toBe(true)` on the boolean rather than `toContain` on the
          // corpus, so a failure names the label instead of printing every
          // source file in the package.
          expect(
            corpus.includes(fragment),
            `the guide quotes "${label}", rendered from a template whose fragment ${fragment} is gone from src/`,
          ).toBe(true);
        }
        return;
      }
      expect(
        corpus.includes(label),
        `the guide quotes "${label}" and no screen under src/ shows it`,
      ).toBe(true);
    });
  }
});
