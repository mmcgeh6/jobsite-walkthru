import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * What this file protects: the hostname the product answers on being ONE
 * string, written identically everywhere a reader can find it.
 *
 * `check:render-config` cannot do this. It reads `render.yaml` alone, takes no
 * credential, and has no allowlist of service keys, so a `domains:` entry with
 * a typo in it passes that gate untouched and is exactly what a future
 * blueprint sync would hand to the hosting service. Nothing else compares the
 * file to the runbook either, and the runbook is what somebody follows at
 * three in the morning.
 *
 * Hermetic, like the other gates in this directory: it asks the committed
 * files whether they agree with each other, never a live service. Whether the
 * domain actually resolves is a question only production can answer, and a
 * test that needed the network would skip in CI, which is the same as not
 * existing.
 */

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), "utf8");

type RenderService = { name?: string; domains?: unknown };

/** The custom hostnames the blueprint would attach to the static site. */
function declaredDomains(): string[] {
  const blueprint = parse(read("render.yaml")) as {
    services?: RenderService[];
  };
  const site = blueprint.services?.find((s) => s.name === "tme-site-visit-web");
  if (site === undefined) {
    throw new Error("render.yaml declares no tme-site-visit-web service");
  }
  const domains = site.domains;
  expect(
    Array.isArray(domains) && domains.length > 0,
    "render.yaml must declare the static site's custom domains",
  ).toBe(true);
  return domains as string[];
}

describe("the custom domain is written the same way everywhere", () => {
  const domains = declaredDomains();

  it.each(domains)("the operations runbook names %s", (domain) => {
    expect(read("docs/OPERATIONS.md")).toContain(domain);
  });

  it.each(domains)("the README names %s", (domain) => {
    expect(read("README.md")).toContain(domain);
  });

  /**
   * A mismatch is most likely to be repaired by pasting the platform hostname
   * back over the custom one, which reads as agreement while undoing the card.
   */
  it("declares a hostname of the client's own, not the platform's", () => {
    for (const domain of domains) {
      expect(domain.endsWith(".onrender.com")).toBe(false);
    }
  });
});
