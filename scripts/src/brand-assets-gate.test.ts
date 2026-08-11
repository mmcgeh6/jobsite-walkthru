import { describe, it, expect } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * What this file protects: the brand assets on disk still being what the
 * generator would produce.
 *
 * `scripts/brand/build-brand-assets.mjs` derives every mark, icon and link
 * preview in the product from one file Texas Metal supplied. Its outputs are
 * committed rather than built, which is the right call for a one-off asset
 * pipeline and has one failure mode: without a check, the generator is
 * documentation. Drop a new logo into `source/`, forget to run it, and every
 * derived asset stays stale while the whole suite goes green.
 *
 * This repo already has that lesson written down twice, in the codegen drift
 * gate and in PDF_LAYOUT_VERSION: an artifact a compiler cannot check needs its
 * own gate or it silently rots.
 *
 * It compares hashes rather than regenerating. Regenerating in CI would need
 * sharp in this package, and adding a dependency here means `pnpm add`, which
 * rewrites `pnpm-workspace.yaml` wholesale. A manifest costs nothing and fails
 * just as loudly.
 *
 * KNOWN LIMIT, stated because a gate nobody has bounded is worth little: the
 * link preview draws text with `Helvetica, Arial, sans-serif`, so regenerating
 * on a machine with different fonts produces different bytes. That does not
 * make this check wrong, it makes it loud in a case it should be loud in. If
 * you regenerate and only `opengraph.jpg` moves, that is the reason, and the
 * new bytes are what ships.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const MANIFEST = path.join(REPO, "scripts/brand/manifest.json");

type Manifest = {
  inputs: Record<string, string>;
  outputs: Record<string, string>;
};

const sha256 = (file: string) =>
  crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("the committed brand assets match their generator", () => {
  const manifest: Manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));

  it("records both the source artwork and the generator itself", () => {
    // Both, not just the source. A change to how the mark is derived is exactly
    // as capable of leaving the outputs stale as a change to the artwork.
    expect(Object.keys(manifest.inputs).sort()).toEqual([
      "scripts/brand/build-brand-assets.mjs",
      "scripts/brand/source/tme-logo-final.jpg",
    ]);
    expect(Object.keys(manifest.outputs).length).toBeGreaterThanOrEqual(6);
  });

  it.each(
    Object.entries({
      ...JSON.parse(fs.readFileSync(MANIFEST, "utf8")).inputs,
      ...JSON.parse(fs.readFileSync(MANIFEST, "utf8")).outputs,
    } as Record<string, string>),
  )("%s is unchanged since the assets were generated", (rel, expected) => {
    const file = path.join(REPO, rel);
    expect(fs.existsSync(file), `${rel} is missing`).toBe(true);
    expect(
      sha256(file),
      `${rel} does not match the manifest. If you changed the artwork or the\n` +
        `generator, run:  node scripts/brand/build-brand-assets.mjs\n` +
        `and commit the regenerated assets together with the manifest.`,
    ).toBe(expected);
  });

  it("covers every asset the product actually draws", () => {
    // Named explicitly so adding an output to the generator without adding it
    // here leaves a gap that is visible, rather than one that is merely absent.
    const covered = Object.keys(manifest.outputs);
    for (const required of [
      "artifacts/api-server/src/lib/brand-mark.ts",
      "artifacts/site-readiness/src/assets/tme-glyph.ts",
      "artifacts/site-readiness/public/favicon.png",
      "artifacts/site-readiness/public/icon-192.png",
      "artifacts/site-readiness/public/icon-512.png",
      "artifacts/site-readiness/public/opengraph.jpg",
    ]) {
      expect(covered, `${required} is not in the manifest`).toContain(required);
    }
  });
});
