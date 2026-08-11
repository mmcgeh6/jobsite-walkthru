import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * The 44px touch floor on the primitives that do not export a class string.
 *
 * WHY THIS FILE EXISTS SEPARATELY. `interaction-feedback.test.ts` asserts the
 * Button floor directly against `buttonVariants({ size })`, because Button
 * exports its cva. `Input`, `SelectTrigger`, `SelectItem`, `CommandInput` and
 * `CommandItem` keep their classes as inline literals inside `cn(...)` and
 * export only components, so there is nothing to read without rendering one.
 * That file is a `.ts` with no JSX and no testing-library import; this is the
 * `.tsx` it cannot be.
 *
 * WHAT THIS PROVES, precisely: the floor token survives twMerge on a render,
 * including when a call site sends a competing height or strips the padding.
 * jsdom has no layout, so nothing here measures a pixel.
 *
 * WHAT IT DOES NOT. The pixels are `scripts/mobile-gate.mjs`, in real Chromium,
 * and that split has one real hole worth naming rather than implying away: the
 * gate never renders cmdk, so the two Command primitives covered here have no
 * pixel measurement in any layer. Saying "the other file handles that" would be
 * two halves each looking complete because each defers to the other.
 *
 * Do not replace this with a compiled-stylesheet assertion that the floor token
 * emits a min-height. That is true of every Tailwind v4 install regardless of
 * what these files say, and `interaction-feedback.test.ts` writes its own
 * candidate list rather than scanning the source, so such an assertion would be
 * green before and after any change here.
 *
 * A minimum rather than a fixed height is asserted deliberately, and the two
 * are not interchangeable. `cn` is twMerge, which resolves same-group conflicts
 * before the cascade sees them, and heights and minimums are different groups.
 * Measured against the installed tailwind-merge, a minimum and a call site's
 * height both survive, so the floor holds; two heights collapse to the call
 * site's. A future edit that "simplifies" these to a fixed height silently
 * reopens the defect, which is what the call-site cases below exist to catch.
 */

const FLOOR = "min-h-11";
const ROW_SEPARATION = "[&_[role=option]+[role=option]]:mt-2";
const CMDK_ROW_SEPARATION = "[&_[cmdk-group-items]>*+*]:mt-2";

describe("the 44px touch floor on the shared primitives", () => {
  it("puts Input at the floor", () => {
    render(<Input aria-label="Project name" />);
    expect(screen.getByLabelText("Project name")).toHaveClass(FLOOR);
  });

  it("puts SelectTrigger at the floor", () => {
    render(
      <Select>
        <SelectTrigger aria-label="Status">
          <SelectValue placeholder="Pick one" />
        </SelectTrigger>
      </Select>,
    );
    expect(screen.getByLabelText("Status")).toHaveClass(FLOOR);
  });

  it("puts SelectItem at the floor, which is the row a wrong tap writes data from", () => {
    render(
      <Select defaultOpen>
        <SelectTrigger aria-label="Status">
          <SelectValue placeholder="Pick one" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="ready">Ready</SelectItem>
          <SelectItem value="blocked">Blocked</SelectItem>
        </SelectContent>
      </Select>,
    );
    for (const option of screen.getAllByRole("option")) {
      expect(option).toHaveClass(FLOOR);
    }
  });

  it("puts CommandInput and CommandItem at the floor", () => {
    render(
      <Command>
        <CommandInput placeholder="Search projects" />
        <CommandList>
          <CommandGroup>
            <CommandItem value="north">North Yard</CommandItem>
            <CommandItem value="south">South Yard</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>,
    );
    expect(screen.getByPlaceholderText("Search projects")).toHaveClass(FLOOR);
    for (const option of screen.getAllByRole("option")) {
      expect(option).toHaveClass(FLOOR);
    }
  });

  it("separates rows by targeting an option that follows an option", () => {
    // Two 44px rows sharing an edge still put the seam where the thumb lands,
    // so height alone does not close the mis-tap.
    //
    // The selector matters more than the number. The first version was a
    // direct-child sibling rule, which spaces the viewport's DIRECT children.
    // A select group renders a wrapper between the viewport and its items, so
    // in a grouped select that version spaced the groups and left the rows
    // inside them touching. Every select in this product is ungrouped, so it
    // measured green on every screen while the exported primitive was wrong.
    //
    // A direct-child rule would satisfy this assertion too, which is why the
    // pixels are measured in `scripts/mobile-gate.mjs` against both shapes.
    // What this pins is that the rule still targets options rather than
    // children. Class names are described rather than quoted throughout this
    // file: Tailwind v4 scans it as plain text, comments included, so quoting a
    // rejected class ships it as a real rule in the stylesheet.
    const { container } = render(
      <Select defaultOpen>
        <SelectTrigger aria-label="Status">
          <SelectValue placeholder="Pick one" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="ready">Ready</SelectItem>
        </SelectContent>
      </Select>,
    );
    const viewport = container.ownerDocument.querySelector(
      "[data-radix-select-viewport]",
    );
    expect(viewport).not.toBeNull();
    expect(viewport).toHaveClass(ROW_SEPARATION);
  });

  it("separates cmdk rows at the items wrapper, not the group's direct children", () => {
    // The same rule, one level deeper, and by this file's own argument the
    // higher-consequence one: these are the project picker's jobsite rows, and
    // a mis-tap files a walkthrough against the wrong customer's project.
    //
    // A group's direct children are the heading and the items wrapper, so the
    // naive `>*+*` shape spaces those two and leaves every row touching. The
    // second assertion is what tells the two apart: it pins that the rule's
    // targets live inside the wrapper, so a rule written against the group's
    // own children is provably aimed at the wrong elements.
    const { container } = render(
      <Command>
        <CommandInput placeholder="Search projects" />
        <CommandList>
          <CommandGroup heading="Recent">
            <CommandItem value="north">North Yard</CommandItem>
            <CommandItem value="south">South Yard</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>,
    );
    expect(container.querySelector("[cmdk-group]")).toHaveClass(
      CMDK_ROW_SEPARATION,
    );
    expect(container.querySelectorAll("[cmdk-group-items] > *")).toHaveLength(
      2,
    );
  });

  it("puts both select scroll buttons at the floor", () => {
    // These two resist every other instrument here, so this one reads the
    // source. Radix mounts them only when the viewport is actually scrollable,
    // and jsdom has no layout, so a render test finds nothing: the components
    // return null and a query by test id fails.
    //
    // The browser gate cannot cover them either, and the reason is not the one
    // it looks like. It is not that the fixture's list is too short. Radix's
    // scroll buttons carry no locatable attribute at all, so a gate loop built
    // on the obvious one matches nothing however long the list gets, records
    // zero checks, and reads as a pass. Enlarging the fixture would not help.
    //
    // Raising the row height is precisely what makes them appear, so shipping
    // the rows without them would have put a fresh sub-44 control on the screen
    // this change exists to fix. Comments are stripped before matching for the
    // usual reason: the file explains this rule in prose right above the code,
    // and a raw match would keep passing on the explanation alone.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs
      .readFileSync(path.resolve(here, "ui/select.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const scrollButtonClasses = [
      ...source.matchAll(/ScrollUpButton|ScrollDownButton/g),
    ];
    expect(scrollButtonClasses.length).toBeGreaterThan(0);
    expect(
      source.match(new RegExp(`flex ${FLOOR} cursor-default`, "g")) ?? [],
      "both select scroll buttons must carry the floor",
    ).toHaveLength(2);
  });

  it.each([
    ["a fixed height", "h-10"],
    ["an auto height", "h-auto"],
    ["no padding", "p-0"],
  ])("keeps the floor when a call site sends %s", (_label, cls) => {
    // The load-bearing claim behind every `min-h-*` in this change is that the
    // floor survives a call site. It was measured once against tailwind-merge
    // and then repeated in four comments; comments are not assertions. This
    // renders the real component with the real `cn` and checks the token is
    // still there afterwards.
    render(<Input aria-label="Project name" className={cls} />);
    expect(screen.getByLabelText("Project name")).toHaveClass(FLOOR);
  });

  it("keeps the browser gate's dropdown harness in step with the real viewport", () => {
    // The gate cannot import a .tsx module, so its grouped-select harness
    // hand-writes this class. That copy drifts, and when it does the gate keeps
    // measuring its own markup, reports 8px, and passes while the component it
    // stands for went back to spacing the wrong elements.
    //
    // Comments stripped first, and matched against the harness ELEMENT rather
    // than the bare token. Both matter: the gate discusses this selector in
    // prose directly above the markup, so a raw file match keeps passing after
    // the class is deleted from the viewports and only the prose remains. That
    // is the mistake the sibling guard in interaction-feedback.test.ts records
    // avoiding, and this guard shipped with it anyway on the first pass.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const gate = fs
      .readFileSync(path.resolve(here, "../../scripts/mobile-gate.mjs"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(gate).toContain(
      `data-radix-select-viewport class="p-2 ${ROW_SEPARATION}"`,
    );
  });
});
