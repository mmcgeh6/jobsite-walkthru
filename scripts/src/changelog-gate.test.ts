import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Guards the changelog pipeline against the two ways it can quietly start
 * shipping the wrong thing.
 *
 * Hermetic on purpose. git-cliff is not a repository dependency and is not
 * installed in CI, so a test that shells out to it would skip there, which is
 * the same as not existing. These read the committed config and the committed
 * artifact instead, and both are exactly what a reader of the repository gets.
 */

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const CONFIG = fs.readFileSync(path.join(ROOT, "cliff.toml"), "utf8");
const CHANGELOG = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");

/** The `body = """ ... """` block, which is what decides what gets rendered. */
function bodyTemplate(config: string): string {
  const match = config.match(/^body = """([\s\S]*?)"""/m);
  if (match === null) throw new Error("cliff.toml has no body template");
  return match[1];
}

/**
 * Settings with the comments removed.
 *
 * Not tidiness. The first version of this file asserted against the raw config
 * and went red on its own documentation: cliff.toml explains why a group is
 * grouped rather than skipped, and the sentence contains the very string the
 * assertion was looking for. A scan that reads prose as configuration reports
 * the explanation as the violation.
 */
const SETTINGS = CONFIG.replace(/^\s*#.*$/gm, "");

describe("cliff.toml renders subjects, never bodies", () => {
  // THIS IS THE ONE THAT MATTERS, and it is here because the naive version
  // shipped a real leak before it was caught. `commit.message` is only the
  // subject for a commit that PARSES as a conventional commit. With
  // filter_unconventional = false, an unparsed commit keeps its whole raw
  // message. Rendering it bare put the prototype's trailers into the changelog:
  // agent session ids, checkpoint event ids, and signed URLs into a third-party
  // storage bucket. Taking the first line is what stops that.
  it("takes the first line of the message", () => {
    expect(bodyTemplate(CONFIG)).toMatch(
      /commit\.message\s*\|\s*split\(pat="\\n"\)\s*\|\s*first/,
    );
  });

  it("never references the commit body", () => {
    expect(bodyTemplate(CONFIG)).not.toContain("commit.body");
  });
});

describe("cliff.toml never silently drops a commit", () => {
  // A commit missing from a "what did we ship" document is a correctness bug,
  // not a formatting one. Both of these flipping to true would make the
  // changelog quieter and wrong, with nothing else failing.
  it("keeps unrecognised commits", () => {
    expect(SETTINGS).toMatch(/^filter_commits\s*=\s*false$/m);
  });

  it("keeps commits that are not conventional, which the prototype ones are not", () => {
    expect(SETTINGS).toMatch(/^filter_unconventional\s*=\s*false$/m);
  });

  it("has a catch-all parser so nothing falls through ungrouped", () => {
    expect(SETTINGS).toMatch(/message\s*=\s*"\.\*"/);
  });

  it("skips no commit group", () => {
    expect(SETTINGS).not.toMatch(/skip\s*=\s*true/);
  });

  // The setting that strips internal card ids out of subjects before they reach
  // a file the client receives. Emptying it to `[]` left every other assertion
  // here green, because the card-id check below runs against the ALREADY
  // committed artifact: the leak would only appear on the next regeneration, by
  // which point this gate had already called the config fine.
  // (review: testing specialist, proven by mutation)
  it("keeps a non-empty preprocessor list", () => {
    const block = SETTINGS.match(/commit_preprocessors\s*=\s*\[([\s\S]*?)\]/);
    expect(block).not.toBeNull();
    expect(block![1].trim()).not.toBe("");
  });

  it("targets the card-id form this repository actually carries", () => {
    const block = SETTINGS.match(
      /commit_preprocessors\s*=\s*\[([\s\S]*?)\]/,
    )![1];
    expect(block).toContain("86");
    expect(block).toMatch(/pattern\s*=/);
  });
});

describe("the committed CHANGELOG.md is safe to hand over", () => {
  // The config assertions above prove the template is right. These prove the
  // ARTIFACT is, which is a different claim: a changelog generated before the
  // config was fixed, or by hand, would pass the ones above and fail these.
  it("carries no co-authorship or agent trailers", () => {
    expect(CHANGELOG).not.toMatch(
      /Co-Authored-By|Replit-Commit|Session-Id|Checkpoint-Type/i,
    );
  });

  it("carries no internal card ids", () => {
    expect(CHANGELOG).not.toMatch(/\b86[a-z0-9]{7,}\b/);
  });

  it("carries no path into somebody's machine", () => {
    expect(CHANGELOG).not.toMatch(/\/home\/|\/Users\/|~\/\./);
  });

  // The keepachangelog.com reference in the header is the only link that
  // belongs here. Anything else means a commit body leaked through, because
  // subjects in this repository do not carry URLs.
  it("links nowhere except the changelog format it declares", () => {
    const urls = CHANGELOG.match(/https?:\/\/[^\s)]+/g) ?? [];
    expect(urls.every((u) => u.startsWith("https://keepachangelog.com/"))).toBe(
      true,
    );
  });

  // NOT a freshness check, and the name says so because the first version of
  // this test did not. It read "accounts for every commit, so nothing was
  // dropped", while asserting only a floor on the bullet count. That is the
  // failure this project keeps repeating: a name promising what the assertion
  // never checks. A floor can never go red for a stale changelog, because the
  // file grows monotonically and the commit that adds it can never be in it.
  //
  // Freshness cannot be proven here at all: git-cliff is not installed in CI,
  // so nothing hermetic can regenerate and diff. It is a manual step, recorded
  // in CLAUDE.md. What this DOES catch is a truncated or half-written file,
  // which is the failure a wholesale regeneration actually produces.
  it("is not obviously truncated", () => {
    const entries = (CHANGELOG.match(/^- /gm) ?? []).length;
    expect(entries).toBeGreaterThanOrEqual(97);
  });

  // The oldest commits are the ones a wrongly-spelled range silently drops: a
  // two-dot range excludes its left boundary, so a changelog generated from
  // `<first>..HEAD` loses exactly the entry a reader would never miss. Pinning
  // the root commit's subject is what makes "starts at the beginning" a claim
  // that can fail.
  it("reaches back to the first commit in the repository", () => {
    expect(CHANGELOG).toContain("- Initial commit");
  });

  it("keeps the prototype entries it says it keeps", () => {
    expect(CHANGELOG).toContain("- Published your App");
  });
});
