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

/**
 * Parses the `commit_parsers` list, in order, into { pattern, group }.
 *
 * Hand-rolled rather than through a TOML library on purpose: adding a
 * dependency here would rewrite `pnpm-workspace.yaml` wholesale, which is a
 * documented trap in this repository and a much larger cost than the twenty
 * lines below.
 *
 * TOML basic strings escape a backslash, so `"^\\w+"` in the file is the regex
 * `^\w+`. Unescaping is what makes these real regexes rather than a substring
 * comparison that would agree with a broken config.
 */
function commitParsers(config: string): { pattern: RegExp; group: string }[] {
  const block = config.match(/commit_parsers\s*=\s*\[([\s\S]*?)\n\]/);
  if (block === null) throw new Error("cliff.toml has no commit_parsers list");
  const entries = block[1].replace(/^\s*#.*$/gm, "");
  const out: { pattern: RegExp; group: string }[] = [];
  const row =
    /\{\s*message\s*=\s*"((?:[^"\\]|\\.)*)"\s*,\s*group\s*=\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = row.exec(entries)) !== null) {
    out.push({ pattern: new RegExp(m[1].replace(/\\\\/g, "\\")), group: m[2] });
  }
  if (out.length === 0) throw new Error("commit_parsers parsed to nothing");
  return out;
}

/** The group git-cliff would actually choose: these are FIRST MATCH WINS. */
function groupFor(subject: string): string | undefined {
  return commitParsers(CONFIG).find((p) => p.pattern.test(subject))?.group;
}

describe("cliff.toml groups a commit the way git-cliff would", () => {
  // Every assertion here is about ORDER, which is the half that a matcher-only
  // fix leaves broken. The security rule was changed from a type match to a
  // scope match and left sitting below `^fix`, so `fix(security): ...` still
  // matched `^fix` first and the Security group stayed exactly as unreachable
  // as before. Measured against the real git-cliff, not reasoned about.
  // (review: CodeRabbit)
  it("puts a scoped security fix under Security, not Fixed", () => {
    expect(groupFor("fix(security): pin the token check")).toContain(
      "Security",
    );
    expect(groupFor("fix(sec): tighten a header")).toContain("Security");
  });

  it("puts a scoped security feature under Security too", () => {
    expect(groupFor("feat(security): require a second factor")).toContain(
      "Security",
    );
  });

  // A revert outranks everything, including a security scope. A revert of a
  // shipped change is the entry a reader most needs to see as a revert.
  //
  // The subject here is the one where the ordering actually decides something,
  // and picking it was not obvious. An earlier version used
  // `revert: feat(security): ...`, which passed with the revert rule moved
  // BELOW the security rule: the security pattern needs an opening bracket
  // straight after the type, and that subject has a colon there, so the two
  // rules never competed for it and the assertion measured nothing. Only the
  // scoped spelling puts both rules in play. (mutation-tested)
  it("keeps reverts above every other rule", () => {
    expect(groupFor("revert(security): undo the token pin")).toContain(
      "Reverted",
    );
  });

  // The spelling a merge button produces, which is the one that actually turns
  // up in this history.
  it("catches the revert form a merge produces", () => {
    expect(groupFor('Revert "fix(security): pin the token check"')).toContain(
      "Reverted",
    );
  });

  // The ordinary cases, so the fix above cannot have swallowed them.
  it("still groups the ordinary types where they belong", () => {
    expect(groupFor("feat(api): add an endpoint")).toContain("Added");
    expect(groupFor("fix(ui): stop a button jumping")).toContain("Fixed");
    expect(groupFor("refactor(db): hoist a query")).toContain("Changed");
  });

  it("leaves nothing ungrouped, which is what the catch-all is for", () => {
    expect(groupFor("Published your App")).toBeDefined();
    expect(groupFor("Initial commit")).toBeDefined();
  });
});

/**
 * The preprocessors, in order, as real find-and-replace pairs.
 *
 * Both TOML quote styles appear in the file: literal strings (single quotes,
 * no escaping) for the regexes, and a basic string for the prose replacement.
 */
function preprocessors(config: string): { pattern: RegExp; replace: string }[] {
  const block = config.match(/commit_preprocessors\s*=\s*\[([\s\S]*?)\n\]/);
  if (block === null) throw new Error("cliff.toml has no commit_preprocessors");
  const entries = block[1].replace(/^\s*#.*$/gm, "");
  const out: { pattern: RegExp; replace: string }[] = [];
  const row =
    /\{\s*pattern\s*=\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*,\s*replace\s*=\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = row.exec(entries)) !== null) {
    const pattern = m[1] ?? (m[2] ?? "").replace(/\\\\/g, "\\");
    out.push({
      pattern: new RegExp(pattern, "g"),
      replace: m[3] ?? m[4] ?? "",
    });
  }
  if (out.length === 0)
    throw new Error("commit_preprocessors parsed to nothing");
  return out;
}

function preprocess(subject: string): string {
  return preprocessors(CONFIG).reduce(
    (s, p) => s.replace(p.pattern, p.replace),
    subject,
  );
}

describe("cliff.toml's preprocessors actually strip what they claim to", () => {
  // The earlier version of this checked that the block CONTAINED "86" and the
  // word pattern. A preprocessor whose regex had drifted to something that
  // matches nothing would pass that happily, because the card-id assertion
  // further up reads the ALREADY committed artifact: the leak would appear only
  // on the next regeneration, by which point this gate had called the config
  // fine. Running the patterns is the difference. (review: CodeRabbit)
  it("removes a bracketed card id and keeps the sentence", () => {
    expect(preprocess("fix(ui): stop a jump [86bb8wxjp]")).toBe(
      "fix(ui): stop a jump",
    );
  });

  it("removes several card ids in one bracket", () => {
    expect(preprocess("feat: dates [86bb8wxjp, 86bb8wxbu]")).toBe(
      "feat: dates",
    );
  });

  it("removes a card id from inside a trailing parenthesis, keeping the PR number", () => {
    expect(preprocess("fix(ui): a thing (#53, 86bb8wxjp)")).toBe(
      "fix(ui): a thing (#53)",
    );
  });

  it("removes a parenthesised card id standing on its own", () => {
    expect(preprocess("fix(ui): a thing (86bb8wxjp)")).toBe("fix(ui): a thing");
  });

  // The one that names our own tooling in a subject. The docs hygiene gate
  // cannot catch this class by design, so this file is the only thing that can.
  it("rewrites the tooling name out of a subject", () => {
    const out = preprocess("chore: ignore local gstack working directory");
    expect(out).not.toContain("gstack");
    expect(out).toContain("a local agent tooling directory");
  });

  it("leaves an ordinary subject completely alone", () => {
    const subject = "feat(api): say what build is running";
    expect(preprocess(subject)).toBe(subject);
  });
});
