import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { MAX_WALKTHROUGH_LABEL } from "@workspace/video-upload";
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
  vi.restoreAllMocks();
  window.history.pushState({}, "", "/");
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
    // Against the constant, not the literal. The guide is the page a PM reads
    // BEFORE filming, so the ceiling is pre-flight information and stays here:
    // a 1:20 walkthrough measured 174MB, which makes 500MB roughly four
    // minutes, and a PM filming fifteen would blow it. Deriving it is what
    // stops the guide saying one number while the API enforces another.
    expect(film).toHaveTextContent(`MP4, MOV up to ${MAX_WALKTHROUGH_LABEL}`);
  });

  it("lands a forwarded link on the section it names", async () => {
    // The case the page exists for: somebody forwards /how-to#dropbox. The
    // browser's own hash scroll runs before the auth gate has rendered
    // anything, so without the effect the reader lands at the top and has to
    // find the section themselves.
    window.history.pushState({}, "", "/how-to#dropbox");
    const scrollIntoView = vi.fn();
    vi.spyOn(window.HTMLElement.prototype, "scrollIntoView").mockImplementation(
      scrollIntoView,
    );
    renderSignedIn(<HowTo />);
    await screen.findByRole("heading", { level: 1 });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    // The element it scrolled to, not merely that it scrolled.
    expect(scrollIntoView.mock.instances[0]).toBe(
      document.getElementById("dropbox"),
    );
  });

  it("ignores a hash that names no section, however it is spelt", async () => {
    // Two shapes, and both reach the same line. `#nope` is a name this page
    // does not have; `#%` is a malformed escape, which throws inside
    // `decodeURIComponent` rather than returning anything. A crafted hash must
    // not reach a selector and must not take the page down.
    // `#film-heading` is the case that pins the allowlist rather than the
    // `?.`: it names an element that really is in this page, so without the
    // nine-id check the effect scrolls to a heading nobody asked for, and with
    // an id that matches nothing the optional call would have swallowed it and
    // the check could have been deleted unnoticed.
    for (const hash of ["#nope", "#%", "#dropbox%E0", "#film-heading"]) {
      window.history.pushState({}, "", `/how-to${hash}`);
      const scrollIntoView = vi.fn();
      vi.spyOn(
        window.HTMLElement.prototype,
        "scrollIntoView",
      ).mockImplementation(scrollIntoView);
      const view = renderSignedIn(<HowTo />);
      await screen.findByRole("heading", { level: 1 });
      expect(scrollIntoView, `hash ${hash}`).not.toHaveBeenCalled();
      view.unmount();
      vi.restoreAllMocks();
    }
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
  // The dropzone hint states the upload ceiling, and that number is now derived
  // from MAX_WALKTHROUGH_BYTES rather than typed, so no literal of the whole
  // sentence is painted anywhere and only the template form can be matched.
  //
  // The KEY is derived too, and that is the half that matters. Left as a
  // literal, retuning the ceiling would leave this entry keyed on the old
  // string, the guide's own stale quote would still find it, the fragment would
  // still be present, and the scan would stay green over a page telling a PM
  // the wrong limit. Derived, the guide's quote no longer matches any key, so
  // it falls through to the equality check against what screens paint, and
  // fails there until the guide is corrected.
  [`MP4, MOV up to ${MAX_WALKTHROUGH_LABEL}`]: [
    "`MP4, MOV up to ${MAX_WALKTHROUGH_LABEL}`",
  ],
  "Save summary": ["`Save ${label}`", 'label="summary"'],
  "Save action items": ["`Save ${label}`", 'label="action items"'],
  "Save details": ["`Save ${label}`", 'label="details"'],
  "Save finding": ["`Save ${label}`", 'label="finding"'],
};

/**
 * What a screen paints, split into two collections, because they are matched
 * two different ways.
 *
 * `painted` is compared by EQUALITY, and substring matching is what it
 * replaces. A guide label found anywhere inside a longer rendered string
 * passes on text that is not the control: renaming the visible word on the
 * Edit button to "Change" left this green, because the button's accessible
 * name is built from `Edit ${label}` and that template's head still carried
 * the word. The accessible name is a real string, but it is not the word a
 * project manager reads on the button, which is what the guide quotes.
 *
 * `sourceForms` holds the source spelling of templates and JSX attributes,
 * which is the only exact shape a templated label has, and it is matched by
 * the allowlist alone.
 */
function renderedStrings(
  source: string,
  fileName: string,
): { painted: string[]; sourceForms: string[] } {
  const tree = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const painted: string[] = [];
  const sourceForms: string[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      painted.push(readable(node.text).trim());
    } else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node)
    ) {
      painted.push(node.text.trim());
    } else if (ts.isTemplateExpression(node)) {
      sourceForms.push(node.getText(tree));
    } else if (ts.isJsxAttribute(node) && node.initializer) {
      sourceForms.push(node.getText(tree));
    }
    ts.forEachChild(node, walk);
  };
  walk(tree);
  return { painted, sourceForms };
}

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

/**
 * The guide's LEDE sentence, which the dashboard now leads with too.
 *
 * This is the sentence the whole product turns on: `gemini.ts` treats narration
 * as the primary signal, so a walkthrough filmed in silence comes back sparse.
 * It is painted in two files, and nothing else in the package would notice one
 * of them being reworded. The `<Ui>` scan cannot cover it, because that
 * mechanism means "a control name a screen shows" and this is a sentence of
 * prose; wrapping it in `<Ui>` to satisfy the guard would be abusing the guard.
 *
 * Pinned as a literal here rather than read from either file, so a rename on
 * BOTH sides still goes red and has to be a decision rather than a diff.
 */
const NARRATION_LEDE =
  "Talk while you film. The report is built from what you say.";

describe("the narration lede is the same sentence on both screens", () => {
  // PARSED, never a substring of the raw file, and that is the whole strength
  // of this block. `home.tsx` carries a long comment about this very sentence
  // directly above the element that paints it, so a naive
  // `source.includes(NARRATION_LEDE)` is one careless quotation away from being
  // satisfied by prose about the sentence rather than the sentence. Same trap
  // the `<Ui>` scan below already fell into once and fixed the same way: only
  // JSX text and string literals count as painted, identifiers and comments are
  // nodes this never collects.
  const dashboard = renderedStrings(
    readFileSync(path.join(SRC, "pages", "home.tsx"), "utf8"),
    "home.tsx",
  );
  const guide = renderedStrings(readFileSync(PAGE, "utf8"), "how-to.tsx");
  const paints = (file: { painted: string[] }, sentence: string) =>
    file.painted.includes(sentence);

  it("is not satisfied by a comment that merely quotes it", () => {
    // The vacuity check, run against a file built for the purpose rather than
    // asserted in prose. If this ever passes, every assertion below is
    // meaningless and the two screens can drift in silence.
    const commentOnly = `// ${NARRATION_LEDE}\nexport const x = 1;\n`;
    expect(
      paints(renderedStrings(commentOnly, "probe.tsx"), NARRATION_LEDE),
    ).toBe(false);
    // The control for the control: the same sentence as real JSX text IS seen,
    // so a `renderedStrings` that returned nothing at all would not read as a
    // clean pass here.
    const jsxOnly = `export const y = <p>${NARRATION_LEDE}</p>;\n`;
    expect(paints(renderedStrings(jsxOnly, "probe.tsx"), NARRATION_LEDE)).toBe(
      true,
    );
  });

  it("is painted by the dashboard", () => {
    expect(
      paints(dashboard, NARRATION_LEDE),
      "home.tsx no longer paints the narration lede; the upload screen and the guide have drifted",
    ).toBe(true);
  });

  it("is painted by the guide", () => {
    // EQUALITY, not containment, and that is what makes this specific. The
    // guide says the sentence TWICE: the lede, and a longer variant in the Film
    // and narrate section continuing ", confirmed by what the camera sees". A
    // containment test for "Talk while you film" is satisfied by the long one
    // alone, so deleting the lede would leave this green.
    expect(
      paints(guide, NARRATION_LEDE),
      "how-to.tsx no longer paints the narration lede as its own sentence",
    ).toBe(true);
  });

  it("is rendered by the guide, not merely present in its source", () => {
    // Source parsing still cannot tell a painted sentence from one sitting in
    // a dead branch or an unrendered component. This one goes through the DOM.
    //
    // The dashboard's own DOM proof is in `home-dropzone.test.tsx`, which also
    // asserts the sentence's position; rendering <Home /> here would duplicate
    // a heavier fixture for a weaker claim.
    renderSignedIn(<HowTo />);
    return screen.findByText(NARRATION_LEDE).then((node) => {
      expect(node).toBeInTheDocument();
    });
  });

  it("carries the same treatment on both screens", () => {
    // Same words in two type treatments is the same drift in a weaker form,
    // and it is the one a reader notices before they notice a reworded
    // sentence. The class string is asserted rather than described because
    // "not muted, not mono" is not checkable.
    //
    // Matched against sourceForms, which is where a JSX attribute lands, so a
    // comment quoting the class string cannot satisfy it either.
    const treatment =
      'className="mt-2 text-base font-semibold text-foreground text-balance"';
    for (const [name, file] of [
      ["home.tsx", dashboard],
      ["how-to.tsx", guide],
    ] as const) {
      expect(
        file.sourceForms.some((form) => form === treatment),
        `${name} no longer gives the narration lede the shared treatment`,
      ).toBe(true);
    }
  });
});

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
    // package. UNIQUE labels, not occurrences: counting repeats let two
    // thirds of the quotes be deleted while the floor still held, because a
    // handful of labels are named in several sections.
    expect(new Set(labels).size).toBeGreaterThanOrEqual(45);
  });

  // WHAT THE SCREENS ACTUALLY RENDER, not their source text, and the
  // difference is the whole strength of this guard. Matching raw source made
  // it pass on identifiers and comments: `Edit` appears 131 times under
  // `src/`, `Project` 102, `Status` 50, so renaming the Edit button to
  // "Change" left this green on `onEdit` and `isEditing` alone, and the short
  // distinctive labels are exactly the ones a rename reaches first.
  //
  // So each corpus file is parsed and only rendered strings are kept: JSX
  // text, and string and template literals, which is where a label lives when
  // it is a toast field or a lookup table's `label:` rather than markup.
  // Identifiers and comments are nodes this never collects, so neither can
  // satisfy a label again.
  // `src/test/**` is out: its helpers render fixtures, so a label surviving
  // only there is a label no screen shows.
  const screens = sourceFiles(SRC)
    .filter((f) => f !== PAGE && !f.includes(`${path.sep}test${path.sep}`))
    .map((f) => renderedStrings(readFileSync(f, "utf8"), f));
  const painted = new Set(screens.flatMap((s) => s.painted));

  for (const label of [...new Set(labels)]) {
    it(`"${label}" exists on a screen`, () => {
      const fragments = RENDERED_FROM_TEMPLATE[label];
      if (fragments) {
        // ONE FILE MUST CARRY BOTH FRAGMENTS. Spread across the package they
        // pass while the button they describe no longer exists: the template
        // lives in one component and the label prop in another, so renaming
        // the prop left this green on an unrelated file's spelling.
        // `.toBe(true)` on the boolean rather than `toContain` on the
        // collection, so a failure names the label instead of printing every
        // source file in the package.
        expect(
          screens.some((screen) =>
            fragments.every((fragment) =>
              screen.sourceForms.some((form) => form.includes(fragment)),
            ),
          ),
          `the guide quotes "${label}", and no single file under src/ still renders it from ${fragments.join(" plus ")}`,
        ).toBe(true);
        return;
      }
      expect(
        painted.has(label),
        `the guide quotes "${label}" and no screen under src/ paints exactly that`,
      ).toBe(true);
    });
  }
});

/**
 * The one sentence the guide describes that no screen under `src/` writes.
 *
 * The `<Ui>` scan above cannot reach it: the refusal sentence is written by the
 * api-server, so the guide paraphrases it in prose instead of quoting it, and a
 * rewording there leaves the guide telling a PM to look for words the product
 * no longer shows. Nothing else pins the two together, because this package
 * does not depend on that one, which is why the source is read rather than
 * imported.
 */
describe("the guide's account of a refused walkthrough", () => {
  const PHRASE = "upload a new recording";
  const guide = renderedStrings(readFileSync(PAGE, "utf8"), "how-to.tsx");

  it("tells the PM the words the failed row will carry", () => {
    expect(
      guide.painted.some((s) => s.toLowerCase().includes(PHRASE)),
      "the guide no longer says what a refused row tells the PM to do",
    ).toBe(true);
  });

  it("matches what the server actually stores", () => {
    const stored = readFileSync(
      path.resolve(
        SRC,
        "..",
        "..",
        "api-server",
        "src",
        "lib",
        "refused-walkthrough.ts",
      ),
      "utf8",
    );
    // THE CURRENT DECLARATION, never the whole file. That list is append only,
    // so every sentence the product has ever stored stays in this file for
    // ever: a substring search over it is satisfied by a wording that was
    // retired two releases ago, and this test would keep passing while the
    // guide described a sentence no row will ever carry again.
    const current = stored.match(
      /export const REFUSED_WALKTHROUGH\s*=([\s\S]*?);/,
    );
    expect(current, "REFUSED_WALKTHROUGH is no longer declared here").not.toBe(
      null,
    );
    expect(
      current![1].toLowerCase().includes(PHRASE),
      "the stored refusal sentence no longer says what the guide promises it says",
    ).toBe(true);
  });
});
