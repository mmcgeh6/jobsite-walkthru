import { describe, it, expect, beforeAll } from "vitest";
import { compile } from "tailwindcss";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { VariantProps } from "class-variance-authority";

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
 * WHAT IS RED BEFORE THIS CARD, precisely. Most assertions here fail on the
 * previous commit. Three do not, and they are marked `NOT-RED-BEFORE` where they
 * appear, because an unqualified "everything here is red first" is the one
 * sentence a reader trusts when deciding whether to believe the suite:
 * the gate-harness drift guard, "leaves every other variant tinted", and
 * "leaves the Radix menu-item highlights on plain focus". All three are
 * regression guards for things that were already correct, which is a legitimate
 * reason for a test to be green on both sides, but it has to be said.
 *
 * WHAT THE COMPILED CSS HERE IS NOT. `compile()` produces Tailwind's own output,
 * before the lightningcss pass Vite runs during a real build. Anything that only
 * appears after optimisation, vendor fallbacks in particular, is out of reach of
 * this file and belongs to the browser gate or to a source-level check.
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
    // Both checks exist so the failure names itself. `main` is JavaScript for
    // most packages, and handing a .js file to the CSS parser surfaces as a
    // syntax error in someone else's file rather than as "this package ships no
    // stylesheet". The directory check matters under pnpm's strict layout: only
    // DIRECT dependencies of this package are present here, so the day
    // tailwindcss or tw-animate-css becomes transitive this is a bare ENOENT
    // with no hint about why.
    if (!fs.existsSync(dir)) {
      throw new Error(
        `${id} is not resolvable from artifacts/site-readiness/node_modules. ` +
          "Under pnpm's strict layout it has to stay a DIRECT dependency of " +
          "this package for the stylesheet compile to reach it.",
      );
    }
    if (!entry?.endsWith(".css")) {
      throw new Error(
        `${id} resolved to "${entry}", which is not a stylesheet. ` +
          "Checked exports['.'].style, then style, then main.",
      );
    }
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

  it("keeps every declaration the overlay needs to exist and behave", () => {
    // This is the assertion the first version of this suite was missing, and
    // the hole was measured rather than imagined: with only "the rule is
    // emitted" and "it tints with currentColor" asserted, deleting the single
    // line `content: ""` from index.css left the whole suite green. Without
    // `content` the pseudo-element is never generated at all, so every Button
    // goes straight back to acknowledging a tap in no way at all, with CI
    // reporting success. The same held for inset, position, pointer-events and
    // border-radius.
    //
    // Mutating the block as a whole is not the same as mutating the lines
    // inside it. Each of these does a distinct job and each can be deleted on
    // its own, so each gets its own assertion.
    const REQUIRED = [
      ['content: ""', "without it the pseudo-element is never generated"],
      ["position: absolute", "otherwise it is laid out in flow and moves text"],
      ["inset: 0", "otherwise it has no size and paints nothing"],
      ["pointer-events: none", "otherwise the overlay swallows the tap"],
      ["border-radius: inherit", "otherwise it squares off a rounded control"],
    ] as const;
    for (const [declaration, why] of REQUIRED) {
      for (const [name, body] of [
        ["hover", hover],
        ["active", active],
      ] as const) {
        expect(body, `${name} lost "${declaration}": ${why}`).toContain(
          declaration,
        );
      }
    }
    // On the host, not the pseudo-element: the overlay is absolutely positioned
    // and needs the control to be its containing block.
    expect(hover).toContain("position: relative");
    expect(active).toContain("position: relative");
  });

  it("emits the link variant's opt-out as a real rule", () => {
    // The opt-out is checked as a substring of the cva output further down, but
    // that only proves the component asks for it. This proves Tailwind actually
    // builds it: if arbitrary-property utilities stopped being emitted, the link
    // variant would start tinting and nothing else here would notice.
    for (const token of ["1", "2"]) {
      const rule = ruleBody(css, `.\\[--elevate-${token}\\:0\\]`);
      expect(rule, `the --elevate-${token} opt-out was not emitted`).toContain(
        `--elevate-${token}: 0`,
      );
    }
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
    // The positive half first, and it is not decoration. `ruleBody` returns ""
    // when the selector is absent, and `"".not.toContain(anything)` passes, so
    // written as a bare negative this assertion goes green when BOTH utilities
    // have been deleted. Measured: with the two @utility blocks removed it was
    // one of four tests still passing. A negative needs a live recorder.
    expect(active).toContain(":active");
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
  // WHERE THIS TRAP LIVES, and where it does not.
  //
  // The obvious way to write this tint is
  //   background-image: linear-gradient(color-mix(in srgb, currentColor 12%, transparent), ...)
  // A color-mix containing currentColor cannot be resolved at build time, so
  // the CSS pipeline emits a runtime fallback, and the fallback it generates is
  // `linear-gradient(currentColor, currentColor)` at FULL opacity: a browser
  // without color-mix paints the entire button in its own text colour and the
  // label vanishes. Declaring a safe fallback first does not help, it gets
  // replaced. Measured by running a real build.
  //
  // That fallback is generated by lightningcss during the Vite build, which
  // `compile()` above does NOT run. So the only assertion here that can fail is
  // the source scan; a check over the compiled output would be a tautology
  // dressed as a guard. Keeping the trap closed at the source is the honest
  // place to do it, because the construct is what summons the fallback.
  it("keeps the source free of the construct that summons it", () => {
    // Comments are stripped first, and that is not fussiness. The first version
    // of this test scanned the raw file and failed on the paragraph in
    // index.css that explains why color-mix with currentColor is avoided: a
    // guard that greps source text will always match the prose describing the
    // guard. The same mistake broke the Badge assertion below in the same run.
    //
    // Matched over the whole text with whitespace collapsed, NOT line by line.
    // The per-line version could not see the construct when the declaration
    // wrapped, which is the normal shape for a value that long: with
    // `color-mix` and `currentColor` on different lines it stayed green.
    // `expect([]).toEqual([])` over a filter that cannot match is the
    // empty-array-passes shape.
    const declarations = read("src/index.css")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ");
    expect(declarations).not.toMatch(/color-mix\([^)]*currentColor/);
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

  it("leaves every other variant tinted, and asks for the tint", () => {
    // The first version of this asserted only the ABSENCE of the opt-out, under
    // a name that promises the presence of the tint. Measured: it passed on a
    // tree where no Button variant was tinted at all, because nothing carried
    // the opt-out there either. The name was writing a cheque the assertion
    // never cashed, which is this repo's signature defect.
    for (const variant of [
      "default",
      "destructive",
      "outline",
      "secondary",
      "ghost",
    ] as const) {
      const classes = buttonVariants({ variant });
      expect(classes, `${variant} stopped asking for the tint`).toContain(
        "hover-elevate",
      );
      expect(classes, `${variant} stopped asking for the press`).toContain(
        "active-elevate-2",
      );
      expect(classes, `${variant} picked up the link opt-out`).not.toContain(
        "[--elevate-1:0]",
      );
    }
  });

  it("puts every Button size at the 44px touch floor", () => {
    // 44 is this repo's own number, not an opinion introduced here:
    // `scripts/mobile-gate.mjs` sets MIN_TOUCH_TARGET_PX = 44 and asserts it on
    // the controls it drives.
    //
    // `min-h-*` rather than `h-*`, and that is load-bearing rather than
    // stylistic. `cn` is twMerge (see `src/lib/utils.ts`), which resolves
    // same-group conflicts BEFORE the cascade ever sees them, and `h-*` and
    // `min-h-*` are different groups. Measured against the installed
    // tailwind-merge: `twMerge("min-h-11 px-4 py-2", "h-10")` keeps both, so the
    // floor holds; with `h-11` on the variant the call site would win and this
    // assertion would still pass while the control stayed at 40px. An explicit
    // `min-h-0 min-w-0` is the way out. Nothing in the app uses it today; it is
    // the documented protocol, not an exercised precedent.
    //
    // The width floor is not decoration. `sm` is `px-3` around a 16px icon,
    // which is 40px wide when the label is hidden below `md`, and a call site
    // carrying `p-0` removes `px-3` entirely: measured, merging the `sm` string
    // with a call site's own `p-0` leaves no width and no padding at all, so
    // the control collapses to the width of its icon. Putting the floor on the
    // variant fixes the class instead of the two call sites that hit it today.
    //
    // The size list is exhaustive at TYPECHECK time, not by hand. Test files
    // are typechecked in this package, so adding a size to the cva without
    // classifying it here fails `pnpm run typecheck` rather than shipping a
    // sub-44 control with this test still green. A hand-written array cannot
    // notice a new variant, and this is the only guard holding the floor for
    // every Button in the app.
    const SIZES = {
      default: true,
      sm: true,
      lg: true,
      icon: true,
    } satisfies Record<
      NonNullable<VariantProps<typeof buttonVariants>["size"]>,
      true
    >;
    for (const size of Object.keys(SIZES) as (keyof typeof SIZES)[]) {
      const classes = buttonVariants({ size });
      expect(classes, `${size} is below the 44px height floor`).toContain(
        "min-h-11",
      );
      expect(classes, `${size} has no width floor`).toContain("min-w-11");
      // No size may pin a fixed box. A fixed height and a call site's own
      // height both survive the merge and settle it in the cascade, which is
      // the failure the minimum exists to prevent, and it makes the documented
      // opt-out inert on that size.
      expect(classes, `${size} pins a fixed box`).not.toMatch(
        /(^|\s)(size|h|w)-\d/,
      );
    }
  });

  it("scales the icon glyph with the box it sits in", () => {
    // A 16px glyph centred in a 44px box is 13% ink and reads as a mis-sized
    // control next to a 44px text button whose label fills it. The base sets
    // `[&_svg]:size-4` for text buttons, where the glyph sits beside a label;
    // `icon` overrides it. Measured: twMerge resolves the arbitrary-variant
    // pair, so `[&_svg]:size-5` on the size wins over `[&_svg]:size-4` on the
    // base rather than both being emitted and the cascade deciding.
    expect(buttonVariants({ size: "icon" })).toContain("[&_svg]:size-5");
    expect(buttonVariants({ size: "default" })).toContain("[&_svg]:size-4");
  });

  it("keeps the tap from waiting out the double-tap-zoom window", () => {
    // `touch-manipulation` shipped in this card with no coverage at all:
    // removing it from the base left the frontend suite at 301/301. It is not
    // cosmetic here. Without it a tap on a phone waits out the zoom window
    // before anything happens, so the press state can be pixel-perfect and
    // still feel late, which is the complaint the card was opened about.
    expect(buttonVariants({ variant: "default" })).toContain(
      "touch-manipulation",
    );
  });

  // NOT-RED-BEFORE, and not pretending to be. It exists because the browser
  // gate cannot import a .tsx module, so it writes the button classes out by
  // hand. That copy drifts: it had already lost `touch-manipulation` by the
  // time this guard was written. When it drifts, the gate keeps painting its
  // own harness, prints contrast numbers for a button that no longer exists,
  // and passes.
  it("keeps the browser gate's harness in step with the real component", () => {
    // Comments stripped first. Matching raw text is the mistake this file
    // records twice elsewhere: the day someone writes a comment about
    // `hover-elevate` while deleting it from the harness, a raw match keeps
    // passing.
    // Scoped to the button harness, not the whole file. Matching the file was
    // silently disarmed the day a SECOND harness was added for the dropdown
    // separation check: its markup carries `min-h-11` too, which satisfied
    // every token of this claim on its own, and stripping the real button
    // harness stayed green. Measured, not theorised.
    const raw = read("scripts/mobile-gate.mjs");
    const start = raw.indexOf("// BUTTON-HARNESS-START");
    const end = raw.indexOf("// BUTTON-HARNESS-END");
    expect(
      start >= 0 && end > start,
      "the gate lost its BUTTON-HARNESS markers, so this guard has nothing to scope to",
    ).toBe(true);
    const gate = raw
      .slice(start, end)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    // Every class of the base, not just the two utility names. A harness that
    // renders the right utility on the wrong background measures the wrong
    // thing and still reports a pass.
    for (const token of buttonVariants({ variant: "default" }).split(/\s+/)) {
      expect(gate, `the gate harness is missing "${token}"`).toContain(token);
    }
    for (const variant of [
      "destructive",
      "outline",
      "secondary",
      "ghost",
    ] as const) {
      const distinguishing = buttonVariants({ variant })
        .split(/\s+/)
        .filter((c) => c.startsWith("bg-") || c.startsWith("text-"));
      for (const token of distinguishing) {
        expect(gate, `the gate harness ${variant} lost "${token}"`).toContain(
          token,
        );
      }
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
  // An allowlist over a glob, not a hand-written list of the files this card
  // touched. The list version was a denylist on a set that grows: it silently
  // omitted button.tsx (so reverting its ring to `focus:` passed) and badge.tsx
  // (touched by this very card), and every primitive vendored in later would
  // have been outside the guard by default. The repo's own rule is that a guard
  // on a growing set has to be closed by default, with each exception carrying
  // its reason.
  const EXEMPT = new Map([
    ["dropdown-menu.tsx", "Radix roving focus: focus: IS the hover highlight"],
    ["context-menu.tsx", "same Radix roving focus"],
    ["menubar.tsx", "same Radix roving focus"],
    ["badge.tsx", "a non-focusable div; its ring is dead either way"],
    ["navigation-menu.tsx", "Radix roving focus on the trigger"],
    [
      "calendar.tsx",
      "vendored, not imported anywhere; convert when first used",
    ],
    ["radio-group.tsx", "vendored, not imported anywhere"],
  ]);

  it("uses focus-visible for every ring on the shared primitives", () => {
    const dir = path.join(pkgRoot, "src/components/ui");
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".tsx") && !EXEMPT.has(f))
      .map((f) => `src/components/ui/${f}`);
    expect(
      files.length,
      "the glob found no primitives to check",
    ).toBeGreaterThan(10);
    for (const file of files) {
      const source = read(file);
      const bare = source
        .split("\n")
        .map((line, i) => [i + 1, line] as const)
        // Unanchored on purpose. The first version required the match to start
        // a line or follow whitespace or a quote, which let every variant-
        // prefixed ring through: `group-[.destructive]:focus:ring-destructive`,
        // `dark:focus:ring-ring`, `sm:focus:outline-none`. toast.tsx USED TO
        // carry that exact shape, which is how the hole in the guard was found
        // in the file it was written for; the dismiss-control card removed the
        // last of it, so do not go looking for one there now. Past tense on
        // purpose: the reason the regex is unanchored outlives the example
        // that motivated it. `focus-visible:` cannot match this, because it
        // spells `focus-`, not `focus:`.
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
