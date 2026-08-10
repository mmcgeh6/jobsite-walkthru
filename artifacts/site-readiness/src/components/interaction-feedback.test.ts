import { describe, it, expect, beforeAll } from "vitest";
import { compile } from "tailwindcss";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buttonVariants } from "@/components/ui/button";
import { badgeVariants } from "@/components/ui/badge";

/**
 * Guards for the hover and press feedback on the shared primitives.
 *
 * WHY THIS FILE EXISTS. The mechanism lives in `src/index.css`, and a stylesheet
 * is reachable by no compiler and no jsdom test. Before this, deleting the two
 * `@utility` blocks left `test`, `typecheck`, `build` and the required `verify`
 * check all green, and the only instrument that would have noticed was a manual
 * browser gate that runs a handful of times per card. That is how the utilities
 * went missing in the first place: they were vendored out and nothing said so
 * for months.
 *
 * WHAT THIS FILE CANNOT DO. jsdom has no layout and no cascade, so nothing here
 * proves anything is *visible*. That is `scripts/mobile-gate.mjs`, which drives
 * real Chromium, forces each state and reads pixels out of a screenshot. The
 * split is deliberate: this file asserts the stylesheet still says the right
 * thing, the gate asserts the browser still does the right thing, and neither
 * one claims the other's job.
 *
 * Every assertion below fails on the commit before this card.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "../..");
const read = (rel: string) => fs.readFileSync(path.join(pkgRoot, rel), "utf8");

/**
 * Compile the real stylesheet with the real Tailwind, in process.
 *
 * `@tailwindcss/node` and `@tailwindcss/oxide` are NOT reachable from this
 * package under pnpm's strict layout (they are transitive deps of
 * `@tailwindcss/vite`), so this uses `tailwindcss`'s own `compile`, which IS a
 * direct dependency, and hands it the candidate class names explicitly instead
 * of running the file scanner. Skipping the scanner is a feature here: the
 * input is fixed by this test rather than by whatever happens to be in the
 * source tree.
 *
 * The stylesheet resolver reads each package's manifest rather than using
 * `require.resolve`, because `tw-animate-css` declares only a `style` condition
 * on its `.` export and Node refuses to resolve that.
 */
async function compileStylesheet(candidates: string[]): Promise<string> {
  const req = createRequire(path.join(pkgRoot, "package.json"));
  const resolveCss = (id: string, basedir: string) => {
    if (id.startsWith(".")) return path.resolve(basedir, id);
    const dir = path.join(pkgRoot, "node_modules", id);
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    ) as {
      exports?: { "."?: { style?: string } };
      style?: string;
      main?: string;
    };
    const entry = pkg.exports?.["."]?.style ?? pkg.style ?? pkg.main;
    if (!entry) throw new Error(`no stylesheet entry for ${id}`);
    return path.resolve(dir, entry);
  };

  const compiler = await compile(read("src/index.css"), {
    base: pkgRoot,
    onDependency() {},
    loadStylesheet: async (id: string, basedir: string) => {
      const file = resolveCss(id, basedir);
      return {
        path: file,
        base: path.dirname(file),
        content: fs.readFileSync(file, "utf8"),
      };
    },
    loadModule: async (id: string, basedir: string) => {
      const mod = (await import(req.resolve(id))) as { default?: unknown };
      return { path: id, base: basedir, module: mod.default ?? mod };
    },
  });
  return compiler.build(candidates);
}

/** The body of one emitted utility rule, brace-matched. */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) return "";
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  return "";
}

let css = "";
let hover = "";
let active = "";

beforeAll(async () => {
  css = await compileStylesheet([
    "hover-elevate",
    "active-elevate-2",
    "[--elevate-1:0]",
    "[--elevate-2:0]",
  ]);
  hover = ruleBody(css, ".hover-elevate");
  active = ruleBody(css, ".active-elevate-2");
  // No timeout override. The package's 20s hook budget is the ceiling on
  // purpose, and this compile takes well under two seconds; raising it would
  // turn a hung compile into a slow one nobody notices.
});

describe("the tint utilities are actually emitted", () => {
  it("emits both rules", () => {
    // The failure this catches is silent by construction: Tailwind emits
    // nothing at all for a class it cannot build, so the class string stays in
    // button.tsx, the build succeeds, and the button does nothing. That is
    // exactly the state this card found the app in.
    expect(hover, ".hover-elevate was not emitted").not.toBe("");
    expect(active, ".active-elevate-2 was not emitted").not.toBe("");
  });

  it("tints with currentColor rather than a fixed colour", () => {
    // currentColor is what makes one rule correct on six different backgrounds
    // and on the call sites that override the background. A fixed colour cannot
    // be: black at any opacity is invisible on this theme's near-black primary
    // button, which is the button the card was opened about.
    for (const [name, body] of [
      ["hover", hover],
      ["active", active],
    ] as const) {
      expect(body, `${name} lost its currentColor tint`).toContain(
        "background-color: currentColor",
      );
    }
  });

  it("reads its strength from the elevate tokens", () => {
    expect(hover).toContain("opacity: var(--elevate-1)");
    expect(active).toContain("opacity: var(--elevate-2)");
  });

  it("resolves those tokens to opacities in a sane range and order", () => {
    // They shipped as rgba() literals and were never consumed. Fed to `opacity`
    // a colour is invalid, the overlay stays at 0, and nothing anywhere fails.
    //
    // "is a finite number" was the first version of this and it is not enough:
    // 0 leaves the feature dead, 1 paints the button solid in its own text
    // colour, and a hover stronger than the press inverts the whole point. The
    // exact values are NOT pinned here, because they are a tuning decision that
    // belongs to the browser gate's measured floors; the invariants are.
    const root = read("src/index.css");
    const value = (token: string) => {
      const raw = new RegExp(`^\\s*${token}:\\s*([^;]+);`, "m").exec(root)?.[1];
      expect(raw, `${token} is not defined`).toBeDefined();
      const n = Number(raw);
      expect(
        Number.isFinite(n),
        `${token} must be a number for opacity, got "${raw}"`,
      ).toBe(true);
      return n;
    };
    const hoverAlpha = value("--elevate-1");
    const pressAlpha = value("--elevate-2");
    expect(hoverAlpha).toBeGreaterThan(0);
    expect(pressAlpha).toBeGreaterThan(hoverAlpha);
    expect(pressAlpha).toBeLessThan(1);
  });
});

describe("the press beats the hover", () => {
  it("emits active before hover, which is why the guard below is needed", () => {
    // Tailwind sorts custom utilities alphabetically. Both rules write the same
    // property on the same pseudo-element at identical specificity, and a real
    // mouse press matches :hover AND :active at once, so whichever is emitted
    // later wins. This asserts the ordering that makes the problem real, so
    // that if Tailwind ever changes it the next assertion can be revisited
    // rather than cargo-culted.
    expect(css.indexOf(".active-elevate-2")).toBeLessThan(
      css.indexOf(".hover-elevate"),
    );
  });

  it("makes hover stand down while active", () => {
    // Remove this and a desktop press silently paints the weaker hover value.
    // Nothing else in the suite would notice, and neither would a reviewer.
    expect(hover).toContain(":hover:not(:active)");
  });
});

describe("the tint is suppressed where it would lie", () => {
  it("gates hover to devices that have one", () => {
    // On a touch screen :hover latches after a tap and stays until the next tap
    // elsewhere, so an ungated rule leaves the last button a PM touched looking
    // permanently selected.
    expect(hover).toContain("@media (hover: hover)");
  });

  it("does not gate the press, which is the only feedback a phone gets", () => {
    expect(active).not.toContain("@media (hover: hover)");
  });

  it("excludes both spellings of disabled, in both rules", () => {
    // aria-disabled is not redundant: report-editors.tsx uses it rather than
    // `disabled` so a busy button stays focusable, and the base's
    // `disabled:pointer-events-none` does not cover that spelling.
    for (const [name, body] of [
      ["hover", hover],
      ["active", active],
    ] as const) {
      expect(body, `${name} lost the :disabled guard`).toContain(
        ":not(:disabled)",
      );
      expect(body, `${name} lost the aria-disabled guard`).toContain(
        ':not([aria-disabled="true"])',
      );
    }
  });
});

describe("the opaque-fallback trap stays closed", () => {
  it("never emits a fully opaque currentColor gradient", () => {
    // The obvious way to write this tint is
    //   background-image: linear-gradient(color-mix(in srgb, currentColor 12%, transparent), ...)
    // A color-mix containing currentColor cannot be resolved at build time, so
    // the CSS pipeline emits a runtime fallback, and the fallback it generates
    // is `linear-gradient(currentColor, currentColor)` at FULL opacity: a
    // browser without color-mix paints the entire button in its own text colour
    // and the label vanishes. Declaring a safe fallback first does not help,
    // it gets replaced. Measured by building it, which is the only place it is
    // visible: nothing in the source hints at it.
    expect(css).not.toMatch(/linear-gradient\(\s*currentColor\s*,/);
  });

  it("keeps the source free of the construct that generates it", () => {
    // Comments are stripped first, and that is not fussiness. The first version
    // of this test scanned the raw file and failed on the paragraph in
    // index.css that explains why color-mix with currentColor is avoided: a
    // guard that greps source text will always match the prose describing the
    // guard. The same mistake broke the Badge assertion below in the same run.
    const declarations = read("src/index.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const offending = declarations
      .split("\n")
      .filter((l) => /color-mix/.test(l) && /currentColor/.test(l));
    expect(offending).toEqual([]);
  });
});

describe("the component contract", () => {
  it("opts the link variant out through the tokens", () => {
    // Via custom properties rather than a competing utility: an opt-out written
    // as an equally specific rule would be decided by emission order, which is
    // not a documented guarantee. A custom property is inherited, not sorted.
    const link = buttonVariants({ variant: "link" });
    expect(link).toContain("[--elevate-1:0]");
    expect(link).toContain("[--elevate-2:0]");
  });

  it("leaves every other variant tinted", () => {
    for (const variant of [
      "default",
      "destructive",
      "outline",
      "secondary",
      "ghost",
    ] as const) {
      expect(buttonVariants({ variant })).not.toContain("[--elevate-1:0]");
    }
  });

  it("keeps the browser gate's harness in step with the real component", () => {
    // Stated plainly: this pair does NOT fail on the code before this card, and
    // it is not pretending to. It exists because the browser gate cannot import
    // a .tsx module, so it renders its own buttons with the utility classes
    // written out by hand. That copy can drift: if the tint were removed from
    // the cva base, the gate would keep painting its own harness and keep
    // passing while every real button in the app went dead.
    //
    // So the two are tied together here, in the one place that can see both.
    const gate = read("scripts/mobile-gate.mjs");
    for (const utility of ["hover-elevate", "active-elevate-2"]) {
      expect(
        buttonVariants({ variant: "default" }),
        `the component stopped requesting ${utility}`,
      ).toContain(utility);
      expect(
        gate,
        `the browser gate harness stopped rendering ${utility}`,
      ).toContain(utility);
    }
  });

  it("gives destructive a border width so the variants share one box", () => {
    // It named a border colour and never set a width, so it rendered 36px tall
    // next to 38px for every bordered variant. Measured in the browser.
    expect(buttonVariants({ variant: "destructive" })).toMatch(
      /(^|\s)border(\s|$)/,
    );
  });

  it("does not tint the Badge, which cannot be interacted with", () => {
    // A bare div, no tabIndex, no role, no handler, one call site, and that call
    // site is a static status label. Tinting it would advertise an affordance
    // that does not exist, and on a phone the tint would latch after a tap.
    //
    // Asserted over the emitted class string rather than the source file: the
    // source explains in a comment why the utility was removed, so a text scan
    // matches the explanation and fails against correct code. Measured, on the
    // first run of this test.
    for (const variant of [
      "default",
      "secondary",
      "destructive",
      "outline",
    ] as const) {
      expect(badgeVariants({ variant })).not.toContain("elevate");
    }
  });
});

describe("focus rings appear for the keyboard, not for the mouse", () => {
  const RING_PRIMITIVES = [
    "src/components/ui/dialog.tsx",
    "src/components/ui/select.tsx",
    "src/components/ui/sheet.tsx",
    "src/components/ui/toast.tsx",
  ];

  it("uses focus-visible for every ring on the shared primitives", () => {
    for (const file of RING_PRIMITIVES) {
      const source = read(file);
      const bare = source
        .split("\n")
        .map((line, i) => [i + 1, line] as const)
        // Unanchored on purpose. The first version required the match to start
        // a line or follow whitespace or a quote, which let every variant-
        // prefixed ring through: `group-[.destructive]:focus:ring-destructive`,
        // `dark:focus:ring-ring`, `sm:focus:outline-none`. toast.tsx already
        // uses that exact shape, so the guard had a hole in the file it was
        // written for. `focus-visible:` cannot match this, because it spells
        // `focus-`, not `focus:`.
        .filter(([, line]) => /focus:(ring|outline)/.test(line))
        .map(([n]) => `${file}:${n}`);
      expect(bare, "a ring here shows on a mouse click too").toEqual([]);
    }
  });

  it("leaves the Radix menu-item highlights on plain focus", () => {
    // NOT an oversight. Radix moves focus between menu items with the keyboard
    // AND on pointer hover, so `focus:bg-accent` is the correct highlight hook
    // there. Converting these would remove the hover highlight from every menu
    // in the app, which is why this asserts they were left alone.
    const menus = [
      "src/components/ui/dropdown-menu.tsx",
      "src/components/ui/context-menu.tsx",
      "src/components/ui/menubar.tsx",
    ];
    for (const file of menus) {
      expect(read(file), `${file} lost its menu-item highlight`).toContain(
        "focus:bg-accent",
      );
    }
  });
});
