import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * What this file protects: the hostname the product answers on being ONE
 * string, written identically in the blueprint, the runbook and the README.
 *
 * `check:render-config` cannot do this. It reads `render.yaml` alone and has
 * no allowlist of service keys, so a `domains:` entry with a typo passes it
 * untouched and is what a future blueprint sync would hand to the host.
 *
 * It reads the ONE line in each document that states the address, never the
 * whole file. Searching a whole document proves only that the host is
 * mentioned somewhere, and both documents mention it twice: reverting the
 * runbook's Domain row to its old text left a green suite because the
 * password-reset paragraph still carried the name.
 *
 * Hermetic, like the other gates here. Whether the domain resolves and whether
 * its certificate is current are questions only production answers, and the
 * runbook says plainly that nothing checks them.
 */

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), "utf8");

/**
 * Whether a document names this exact host.
 *
 * A substring search is not enough, and it fails on the one mutant this file
 * exists to catch: `"app.tmeco.com".includes("app.tmeco.co")` is true, so a
 * `domains:` entry with the last letter missing would read as agreement with
 * docs naming the real host. The match has to end where a hostname ends, and
 * the dots have to be escaped or they stand for any character.
 */
export function names(document: string, host: string): boolean {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`).test(document);
}

/** The one line of the runbook's systems table that states the address. */
function runbookDomainRow(): string {
  const row = /^\| Domain\b.*$/m.exec(read("docs/OPERATIONS.md"));
  if (row === null) throw new Error("docs/OPERATIONS.md has no Domain row");
  return row[0];
}

/** The README paragraph that states where production is. */
function readmeProductionParagraph(): string {
  const para = /^Production:[\s\S]*?(?=\n\n)/m.exec(read("README.md"));
  if (para === null) throw new Error("README.md has no Production paragraph");
  return para[0];
}

/** The custom hostnames the blueprint would attach to the static site. */
function declaredDomains(): string[] {
  const blueprint = parse(read("render.yaml")) as {
    services?: { name?: string; domains?: unknown }[];
  };
  const site = blueprint.services?.find((s) => s.name === "tme-site-visit-web");
  if (site === undefined) {
    throw new Error("render.yaml declares no tme-site-visit-web service");
  }
  const domains = site.domains;
  // A throw, not an expect: an `expect` in a describe body is what a lint rule
  // tells the next person to delete, and deleting it would turn an empty list
  // into zero registered tests, which reads as a pass.
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error("render.yaml declares no domains for tme-site-visit-web");
  }
  return domains as string[];
}

describe("the custom domain is written the same way everywhere", () => {
  const domains = declaredDomains();

  /**
   * Without these, `names` can be mutated to `document.includes(host)`, or to
   * `return true`, and every assertion below still passes. The comment above
   * `names` describes a bug; only these lines prove it is fixed.
   */
  describe("names() matches a whole hostname", () => {
    it("accepts the host as written in prose and in a URL", () => {
      expect(names("see `app.tmeco.com` here", "app.tmeco.com")).toBe(true);
      expect(names("at https://app.tmeco.com, then", "app.tmeco.com")).toBe(
        true,
      );
    });

    it("rejects a host that is only a prefix of the one written", () => {
      expect(names("see app.tmeco.com here", "app.tmeco.co")).toBe(false);
    });

    it("rejects a host that is only a suffix of the one written", () => {
      expect(names("see myapp.tmeco.com here", "app.tmeco.com")).toBe(false);
    });

    it("treats a dot as a dot, not as any character", () => {
      expect(names("see app-tmeco-com here", "app.tmeco.com")).toBe(false);
    });
  });

  /**
   * Pinned, not derived. Without this the whole file is satisfied by any
   * hostname written consistently in three places, so renaming the product's
   * address everywhere at once would pass. This is the address the client
   * published; changing it should cost a deliberate edit here.
   */
  it("declares exactly the address this project serves", () => {
    expect(domains).toEqual(["app.tmeco.com"]);
  });

  it.each(domains)("is a bare hostname, not a URL: %s", (domain) => {
    expect(domain).toMatch(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/);
  });

  it.each(domains)("the runbook's Domain row names %s", (domain) => {
    expect(names(runbookDomainRow(), domain)).toBe(true);
  });

  it.each(domains)("the README's production line names %s", (domain) => {
    expect(names(readmeProductionParagraph(), domain)).toBe(true);
  });

  /**
   * A mismatch is most likely to be repaired by pasting the platform hostname
   * back over the custom one, which reads as agreement while undoing the card.
   */
  it.each(domains)("is a hostname of the client's own: %s", (domain) => {
    expect(domain.endsWith(".onrender.com")).toBe(false);
  });
});
