/**
 * Tests for the documentation hygiene gate.
 *
 * This file is excluded from the gate's own scan, which is what lets it hold
 * literal examples of everything the gate looks for. That exclusion is asserted
 * below rather than assumed, because the day it stops applying this file
 * becomes 30 violations and the gate blocks every open pull request.
 *
 * TWO SHAPES OF ASSERTION, and the second one is why this file is long.
 *
 * A rule that CATCHES something proves the rule fires. It does not prove the
 * rule is narrow, and a rule that is not narrow is worse than no rule here: it
 * runs over every tracked file inside the required CI job, so one bad match
 * blocks every open pull request at once, and a rule people cannot work with
 * gets deleted, and then it catches nothing at all.
 *
 * So every rule is pinned in BOTH directions: a line it must catch, and a
 * neighbouring line it must NOT. The negative half is the one that would
 * otherwise go missing, and it is the half that describes the real risk.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  clamp,
  deadLinksIn,
  fencedLines,
  listTracked,
  report,
  RULES,
  SIZE_CEILINGS,
  scan,
  SELF,
  shouldScan,
  splitLines,
  trackedPaths,
  violationsIn,
  VOCABULARY,
  type ScanResult,
  type Violation,
} from "./check-docs-hygiene.js";
import { withFixtureRepo } from "./test-support.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** Fixture words, decoded for the reason `VOCABULARY` states in the gate. */
const decode = (encoded: string): string =>
  Buffer.from(encoded, "base64").toString("utf8");
const W = {
  cli: decode("Y29kZXg="),
  bot: decode("Q29kZVJhYmJpdA=="),
  bot2: decode("Z3JlcHRpbGU="),
  team: decode("cmVkIHRlYW0="),
  stack: VOCABULARY.stack.split("|"),
  phases: VOCABULARY.phases.split("|").map((p) => p.toUpperCase()),
  commands: VOCABULARY.commands.split("|"),
  botConfig: VOCABULARY.botConfig,
};

/** Rule ids only, so an assertion says which rule fired rather than how many did. */
const rulesFor = (
  file: string,
  line: string,
  tracked: ReadonlySet<string> = new Set<string>(),
): string[] => violationsIn(file, line, tracked).map((v) => v.rule);

/** Everything except dead-link, which most of these lines are not about. */
const patternRulesFor = (file: string, line: string): string[] =>
  rulesFor(file, line).filter((r) => r !== "dead-link");

describe("the committed repository", () => {
  // The point of the gate. If this ever goes red, the repository has a real
  // violation in it and the fix is the file, not this test.
  // `listTracked`, not a hand-rolled copy of its git invocation. A copy cannot
  // drift with its original, and it did not: dropping `--full-name -- :/` from
  // the real function left a hand-copied version of this test green.
  const trackedFiles = (): string[] => listTracked(repoRoot);

  // Scans every tracked file in-process. Alone it takes about 1s; under the
  // concurrent root `pnpm run test` it loses the CPU race and passes the 5s
  // default, the same way the two process tests further down do.
  it("passes its own check", { timeout: 20_000 }, () => {
    const files = trackedFiles();
    const result = scan(files, (file) =>
      readFileSync(path.join(repoRoot, file), "utf8"),
    );

    expect(result.violations).toEqual([]);

    // NOT a round-number floor. `toBeGreaterThan(300)` on a repository of ~470
    // files, only 7 of which are Markdown, had 167 files of slack: making
    // `shouldScan` reject every nested `.md` left this assertion green while
    // the dead-link rule and five of six pattern rules, all Markdown-only, read
    // nothing at all. The clean verdict above would then be vacuous.
    //
    // So pin the CLASS that carries the rules, by name.
    const markdown = files.filter((f) => f.endsWith(".md"));
    expect(markdown.length).toBeGreaterThan(3);
    expect(result.readPaths).toEqual(expect.arrayContaining(markdown));
    expect(result.readPaths).toContain("CLAUDE.md");
    // And nothing was listed and then quietly not opened.
    expect(result.missing).toEqual([]);
  });

  it("lists tracked files root-relative regardless of the process directory", () => {
    // The property `--full-name -- :/` and `cwd: root` exist for, stated as a
    // behaviour rather than as flags: where the caller happens to be standing
    // must not change which files come back.
    const before = process.cwd();
    try {
      process.chdir(path.join(repoRoot, "scripts/src"));
      const files = listTracked(repoRoot);
      expect(files).toContain("CLAUDE.md");
      expect(files).toContain("scripts/src/check-docs-hygiene.ts");
    } finally {
      process.chdir(before);
    }
  });

  it("excludes its own two files, which are full of the strings it looks for", () => {
    expect(shouldScan("")).toBe(false);
    expect(shouldScan(SELF)).toBe(false);
    expect(shouldScan(SELF.replace(/\.ts$/, ".test.ts"))).toBe(false);
    // And the exclusion is by the path this file actually has, not by a stale
    // constant that would silently stop matching after a rename.
    const selfRelative = path
      .relative(repoRoot, fileURLToPath(import.meta.url))
      .split(path.sep)
      .join("/");
    expect(shouldScan(selfRelative)).toBe(false);
  });
});

describe("local-path: a path into a specific machine or account", () => {
  it("catches a Linux home directory", () => {
    expect(
      patternRulesFor("a.md", "notes live in /home/alice/work/x.md"),
    ).toContain("local-path");
  });

  it("catches a macOS home directory", () => {
    expect(
      patternRulesFor("a.md", "notes live in /Users/Alice/work/x.md"),
    ).toContain("local-path");
  });

  it("catches a dotfile directory that carries a further segment", () => {
    expect(
      patternRulesFor("a.md", "artifacts live in ~/.sometool/projects/slug/"),
    ).toContain("local-path");
  });

  it("runs on code as well as prose, because a comment is read too", () => {
    expect(
      patternRulesFor("src/x.ts", "// see /home/alice/work/x.md"),
    ).toContain("local-path");
  });

  // The negative half. Each of these is a line somebody legitimately writes,
  // and flagging any of them is how the gate gets switched off.
  it("allows a container image home, which is the same on every machine", () => {
    expect(
      patternRulesFor("a.md", "the image WORKDIR is /home/node/app/ here"),
    ).toEqual([]);
  });

  it("allows a CI runner workspace, which turns up in every pasted log", () => {
    expect(
      patternRulesFor("a.md", "the log said /home/runner/work/repo/repo/x"),
    ).toEqual([]);
  });

  it("allows the XDG cache, which names no person and no proprietary tool", () => {
    expect(
      patternRulesFor(
        "a.md",
        "playwright keeps browsers under ~/.cache/ms-playwright",
      ),
    ).toEqual([]);
  });

  it("still catches ~/.config, which is where tools keep one account's state", () => {
    // Deliberately not allowed alongside the other two XDG directories. If this
    // ever needs to pass, it is a decision to make on purpose, not a regex tidy.
    expect(
      patternRulesFor("a.md", "the token sits in ~/.config/sometool/auth.env"),
    ).toContain("local-path");
  });

  it("allows a bare dotfile with no further segment", () => {
    expect(patternRulesFor("a.md", "your ~/.npmrc is not involved")).toEqual(
      [],
    );
  });

  it("reports the URL-stripped line, so an unrelated match cannot echo a secret", () => {
    // Measured: a line matched only because of a trailing machine path, and the
    // report printed the whole raw line, including the credentialed connection
    // string that this rule had already blanked before matching. `local-path` is
    // the one rule that runs over every tracked file, not just documents, and
    // its output lands in a log with its own audience and retention.
    const line =
      "DATABASE_URL=https://user:hunter2@db.example.invalid/x sits at /home/alice/certs/";
    const found = violationsIn(".env.example", line);
    expect(found).toHaveLength(1);
    expect(found[0].excerpt).not.toContain("hunter2");
    expect(found[0].excerpt).toContain("/home/alice/certs/");
  });

  it("allows a URL whose path happens to look like a home directory", () => {
    // The whole reason stripUrls exists. A GitHub blob link to a file called
    // `Users/kate/x.md` is not an instruction to open somebody's laptop.
    expect(
      patternRulesFor(
        "a.md",
        "see https://github.com/o/r/blob/main/Users/kate/x.md for the shape",
      ),
    ).toEqual([]);
  });

  // Four shapes of valid Markdown that the first cut got wrong. Three are
  // fail-CLOSED, which is the direction that blocks every open pull request at
  // once, and one is fail-open.
  it("does not read link syntax shown inside a code span as a link", () => {
    // Documentation about links is exactly the documentation this runs over. A
    // line explaining the syntax has to be able to show it.
    expect(
      deadLinksIn(
        "a.md",
        ["write it as `[label](./target.md)` in prose"],
        new Set(["."]),
      ),
    ).toEqual([]);
    // And the same target outside a code span is still checked.
    expect(
      deadLinksIn("a.md", ["see [label](./target.md)"], new Set(["."])),
    ).toHaveLength(1);
  });

  it("finds a fenced block inside a blockquote", () => {
    const lines = [
      "> ```md",
      "> [x](./nowhere.md)",
      "> ```",
      "[y](./nowhere.md)",
    ];
    expect(
      deadLinksIn("a.md", lines, new Set(["."])).map((v) => v.line),
    ).toEqual([4]);
  });

  it("checks a link target containing balanced parentheses", () => {
    // The bare-destination alternative rejected every parenthesis, so a link
    // like this never reached the resolver and a dead target passed unseen.
    const tracked = trackedPaths(["docs/foo(bar).md"]);
    expect(
      deadLinksIn("a.md", ["see [x](./docs/foo(bar).md)"], tracked),
    ).toEqual([]);
    expect(
      deadLinksIn("a.md", ["see [x](./docs/gone(bar).md)"], tracked),
    ).toHaveLength(1);
  });

  it("does not mistake a dot-prefixed filename for a climb out of the repository", () => {
    // `..notes.md` normalises to itself. A two-character prefix test called it
    // an escape attempt and refused a link to a tracked file.
    const tracked = trackedPaths(["..notes.md"]);
    expect(deadLinksIn("a.md", ["see [x](./..notes.md)"], tracked)).toEqual([]);
    expect(
      deadLinksIn("a.md", ["see [x](../outside.md)"], tracked)[0]?.message,
    ).toContain("outside the repository");
  });

  it("does not treat a lowercase directory called users as a macOS home", () => {
    expect(
      patternRulesFor("a.md", "the handlers live in lib/users/index.ts"),
    ).toEqual([]);
  });

  // The allowlist is per occurrence, not per line. Reading only the leftmost
  // match meant an allowed path at the start of a line waived the rule for
  // everything after it, which is the fail-open case this gate exists to
  // prevent.
  it("still reports a personal path that FOLLOWS an allowed one on the same line", () => {
    expect(
      patternRulesFor(
        "a.md",
        "copy /home/runner/work/x to /home/alice/notes/y",
      ),
    ).toContain("local-path");
  });

  it("still reports a personal path that PRECEDES an allowed one", () => {
    expect(
      patternRulesFor(
        "a.md",
        "copy /home/alice/notes/y to /home/runner/work/x",
      ),
    ).toContain("local-path");
  });

  it("stays quiet when every occurrence on the line is allowed", () => {
    expect(
      patternRulesFor("a.md", "copy /home/runner/work/x to /home/node/app/y"),
    ).toEqual([]);
  });

  it("reports the same rule on every consecutive line that breaks it", () => {
    // Named for what it checks. It used to be called "does not carry regex
    // state from one line to the next", which it could not fail: `matchAll`
    // clones its argument, so the hazard that name described is unreachable
    // through this code and the guard against it was dead.
    const text = ["/home/alice/x/", "/home/alice/y/", "/home/alice/z/"].join(
      "\n",
    );
    expect(violationsIn("a.md", text).map((v) => v.line)).toEqual([1, 2, 3]);
  });

  it("keeps every declared pattern non-global, which is what makes the clone safe", () => {
    for (const rule of RULES) expect(rule.pattern.global).toBe(false);
  });
});

describe("the authoring-scaffolding rules", () => {
  it("catches a pasted tool report heading, and leaves an ordinary review heading alone", () => {
    expect(patternRulesFor("a.md", "## AUTOMATED REVIEW REPORT")).toContain(
      "review-report-heading",
    );
    // Any team writes this meaning the ordinary activity. A rule that reports it
    // is a rule somebody turns off.
    expect(patternRulesFor("a.md", "## Design review")).toEqual([]);
  });

  it("catches a decision ledger", () => {
    expect(patternRulesFor("a.md", "### Decision audit trail")).toContain(
      "decision-audit",
    );
  });

  it("catches a scratch-state pointer, and leaves a database restore point alone", () => {
    expect(
      patternRulesFor("a.md", "<!-- restore point: ~/.sometool/x -->"),
    ).toContain("restore-pointer");
    // This product runs Postgres, where "restore point" is what a DBA calls a
    // point-in-time recovery target.
    expect(
      patternRulesFor(
        "a.md",
        "Create a restore point before the migration runs.",
      ),
    ).toEqual([]);
    // And the same sentence carrying an ordinary cross-reference. `.md` used to
    // be in this rule's context gate, which made every mention of a Markdown
    // file next to the phrase a violation, in a required job.
    expect(
      patternRulesFor(
        "docs/db.md",
        "Pick a restore point, then follow docs/runbook.md.",
      ),
    ).toEqual([]);
  });

  it("catches a reviewer tally, and leaves the ordinary word voice alone", () => {
    expect(
      patternRulesFor("a.md", "Both voices independently flagged the loop"),
    ).toContain("reviewer-voices");
    // This negative has to MATCH the pattern and miss the CONTEXT, or the gate
    // is not the thing keeping it quiet. "The brand voice is plain" fails at the
    // pattern, and proved it: deleting this rule's context gate left every test
    // green.
    expect(
      patternRulesFor("a.md", "Both voices in the mix were mastered flat."),
    ).toEqual([]);
    expect(
      patternRulesFor("a.md", "The brand voice is plain and direct."),
    ).toEqual([]);
  });

  it("catches an effort estimate", () => {
    expect(patternRulesFor("a.md", "the epic was sized at 5 pts")).toContain(
      "effort-estimate",
    );
    expect(
      patternRulesFor("a.md", "Story points: 8, scored against the anchor"),
    ).toContain("effort-estimate");
  });

  it("leaves typography and ordinary counting alone", () => {
    // Both of these are why the effort-estimate rule carries a context gate.
    // Without it, this repo's own UI prose fails the required CI job.
    expect(patternRulesFor("a.md", "a 12-point font in the heading")).toEqual(
      [],
    );
    // DIGITS, so the negative lookahead on a following "of" is what keeps this
    // quiet. Spelled "three" it never reaches the lookahead, and deleting the
    // lookahead left every test green.
    expect(patternRulesFor("a.md", "there are 3 points of contact")).toEqual(
      [],
    );
    expect(
      patternRulesFor("a.md", "there are three points of contact"),
    ).toEqual([]);
    expect(patternRulesFor("a.md", "the contrast floor is 4.50")).toEqual([]);
  });

  it("does not apply the docs-only rules to source files", () => {
    // A `.ts` file may legitimately contain any of these words, and none of the
    // scaffolding rules were tuned against source.
    expect(patternRulesFor("src/x.ts", "## Decision audit trail")).toEqual([]);
    expect(patternRulesFor("src/x.ts", "sized at 5 pts for the epic")).toEqual(
      [],
    );
  });
});

describe("the per-line opt out", () => {
  it("suppresses a line when a reason is given", () => {
    expect(
      patternRulesFor(
        "a.md",
        "/home/alice/x/ <!-- docs-hygiene-ignore: pasted from the vendor -->",
      ),
    ).toEqual([]);
  });

  it("suppresses NOTHING when the reason is missing", () => {
    // The half that matters. A bare marker is how a rule quietly stops applying,
    // and it is indistinguishable from a considered exception at review time.
    expect(
      patternRulesFor("a.md", "/home/alice/x/ <!-- docs-hygiene-ignore: -->"),
    ).toContain("local-path");
    expect(
      patternRulesFor("a.md", "/home/alice/x/ <!-- docs-hygiene-ignore -->"),
    ).toContain("local-path");
  });

  it("suppresses only the line it is on", () => {
    const text = [
      "/home/alice/x/ <!-- docs-hygiene-ignore: first line is fine -->",
      "/home/alice/y/",
    ].join("\n");
    const found = violationsIn("a.md", text);
    expect(found.map((v) => v.line)).toEqual([2]);
  });
});

describe("dead-link: a relative link that resolves to nothing tracked", () => {
  const tracked = trackedPaths([
    "docs/adr/0001-x.md",
    "README.md",
    "src/app.ts",
  ]);

  const links = (file: string, line: string): Violation[] =>
    deadLinksIn(file, [line], tracked);

  it("catches a link to a file that is not in the repository", () => {
    const found = links("CLAUDE.md", "read [the plans](./plans/README.md).");
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe("dead-link");
    // The message names the resolved target, because "./plans/README.md" alone
    // does not tell a reader in a subdirectory what was actually looked for.
    expect(found[0].message).toContain("plans/README.md");
  });

  it("allows a link to a tracked file", () => {
    expect(
      links("CLAUDE.md", "read [the record](./docs/adr/0001-x.md)."),
    ).toEqual([]);
  });

  it("allows a link to a directory that has tracked files under it", () => {
    expect(links("CLAUDE.md", "read [the records](./docs/adr/).")).toEqual([]);
  });

  it("resolves relative to the linking file, not the repository root", () => {
    // The bug this pins: resolving from the root makes every link in a
    // subdirectory either wrongly pass or wrongly fail.
    expect(links("docs/adr/index.md", "see [x](./0001-x.md)")).toEqual([]);
    expect(
      links("docs/adr/index.md", "see [readme](./README.md)"),
    ).toHaveLength(1);
    expect(links("docs/adr/index.md", "see [readme](../../README.md)")).toEqual(
      [],
    );
  });

  it("reports a link that climbs out of the repository as exactly that", () => {
    const found = links("README.md", "see [outside](../secrets.md)");
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("outside the repository");
  });

  it("ignores anchors and query strings when resolving", () => {
    expect(
      links("CLAUDE.md", "see [x](./docs/adr/0001-x.md#the-decision)"),
    ).toEqual([]);
    expect(links("CLAUDE.md", "see [x](./docs/adr/0001-x.md?plain=1)")).toEqual(
      [],
    );
  });

  it("decodes percent escapes", () => {
    const spaced = trackedPaths(["docs/a file.md"]);
    expect(
      deadLinksIn("README.md", ["see [x](./docs/a%20file.md)"], spaced),
    ).toEqual([]);
  });

  it("leaves absolute URLs, mail links, bare anchors and served routes alone", () => {
    expect(links("README.md", "see [x](https://example.com/a/b)")).toEqual([]);
    expect(links("README.md", "see [x](//example.com/a/b)")).toEqual([]);
    expect(
      links("README.md", "write to [us](mailto:someone@example.com)"),
    ).toEqual([]);
    expect(links("README.md", "jump to [the section](#the-section)")).toEqual(
      [],
    );
    // A root-absolute target is a served route rather than a file on disk, and
    // guessing which would produce false positives on any deployed docs site.
    expect(links("README.md", "open [the app](/reports/new)")).toEqual([]);
  });

  it("checks image links, because a broken image is a dead pointer too", () => {
    expect(links("README.md", "![the flow](./docs/flow.png)")).toHaveLength(1);
  });

  it("checks reference-style link definitions", () => {
    expect(links("README.md", "[plans]: ./plans/README.md")).toHaveLength(1);
    expect(links("README.md", "[adr]: ./docs/adr/0001-x.md")).toEqual([]);
  });

  // An angle-bracket destination is the only way to write a target containing a
  // space, and a pattern that forbids whitespace does not mangle such a link,
  // it fails to match it at all and lets a dead target through unchecked.
  describe("angle-bracket destinations", () => {
    const spaced = trackedPaths(["docs/site plan.md"]);
    const spacedLinks = (line: string): Violation[] =>
      deadLinksIn("README.md", [line], spaced);

    it("resolves a bracketed target that contains a space", () => {
      expect(spacedLinks("read [the plan](<./docs/site plan.md>)")).toEqual([]);
    });

    it("reports a bracketed target with a space that resolves to nothing", () => {
      expect(
        spacedLinks("read [the plan](<./docs/other plan.md>)"),
      ).toHaveLength(1);
    });

    it("resolves a bracketed reference definition containing a space", () => {
      // The old pattern truncated this at the first space, so it looked for
      // "docs/site" and failed a link that was perfectly valid.
      expect(spacedLinks("[plan]: <./docs/site plan.md>")).toEqual([]);
    });

    it("does not read a link title as part of the destination", () => {
      expect(
        links("CLAUDE.md", '[x](./docs/adr/0001-x.md "the record")'),
      ).toEqual([]);
      expect(
        links("CLAUDE.md", "[x](./docs/adr/0001-x.md 'the record')"),
      ).toEqual([]);
    });
  });

  it("resolves a link to the repository root, which exists by construction", () => {
    // `./` normalises to `.`, and the one directory guaranteed to be there was
    // the one reported dead.
    expect(links("README.md", "back to [the top](./)")).toEqual([]);
    expect(links("README.md", "back to [the top](.)")).toEqual([]);
    expect(links("docs/adr/index.md", "up to [the root](../../)")).toEqual([]);
  });

  it("does not run on source files, only on Markdown", () => {
    // The input must contain a REAL Markdown link, or it is empty whether or
    // not the isDoc guard exists. With `import x from './nowhere.js'` there is
    // no `](`, so removing the guard entirely left this green.
    expect(
      rulesFor("src/app.ts", "// see [the plan](./nowhere.md)", tracked),
    ).toEqual([]);
    // Same text in a document, to show the line itself is otherwise reportable.
    expect(rulesFor("a.md", "see [the plan](./nowhere.md)", tracked)).toEqual([
      "dead-link",
    ]);
  });

  it("checks no links at all when the caller passes no tracked set", () => {
    // An ABSENT set means "do not check links". It used to default to an empty
    // one, which meant "nothing is tracked", so every relative link in the file
    // came back dead. A default that fabricates violations is the fail-closed
    // shape this whole gate is built to avoid.
    expect(violationsIn("a.md", "see [the plan](./anywhere.md)")).toEqual([]);
  });

  it("honours the per-line opt out", () => {
    expect(
      links(
        "README.md",
        "[gone](./plans/README.md) <!-- docs-hygiene-ignore: added by the build -->",
      ),
    ).toEqual([]);
  });

  // Two independent bounds keep the link scan linear: a cap on the line length
  // and a bound on the label quantifier. Each is asserted SEPARATELY, because
  // either one alone is fast enough to make a timing test pass, so a timing
  // test is the one thing that cannot tell them apart. Two halves of a fix that
  // mask each other measure as one working fix and ship as neither.
  it("returns quickly on a pathological line instead of hanging the required job", () => {
    // Measured before the bounds: one tracked file holding a single 300,000
    // character line of `[` took 36.5 seconds, rising 4x per doubling, so about
    // a megabyte on one line reaches the CI job timeout. `verify` is required,
    // so one such file blocks every open pull request.
    const started = process.hrtime.bigint();
    const found = deadLinksIn("a.md", ["[".repeat(200_000)], tracked);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(found).toEqual([]);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("does not look at a line past the length cap, even for a real link", () => {
    // The cap's own observable behaviour, so removing it fails here rather than
    // relying on the label bound to keep the timing test green.
    const overCap = `${"x".repeat(4100)} [gone](./nowhere.md)`;
    expect(overCap.length).toBeGreaterThan(4000);
    expect(links("a.md", overCap)).toEqual([]);
  });

  it("still checks a line right up to the length cap", () => {
    // The cap must not become a way to smuggle a dead link past the gate in
    // ordinary prose, so the boundary is asserted rather than assumed.
    const padded = `${"x".repeat(3900)} [gone](./nowhere.md)`;
    expect(padded.length).toBeLessThan(4000);
    expect(links("a.md", padded)).toHaveLength(1);
  });

  it("does not treat an absurdly long label as a link, which is the label bound", () => {
    // The label bound's own observable behaviour. Under the cap, so the cap
    // cannot be what makes this pass.
    const longLabel = `[${"L".repeat(600)}](./nowhere.md)`;
    expect(longLabel.length).toBeLessThan(4000);
    expect(links("a.md", longLabel)).toEqual([]);
    // And a label just inside the bound is still a link.
    expect(links("a.md", `[${"L".repeat(500)}](./nowhere.md)`)).toHaveLength(1);
  });

  it("bounds the reported link target, not just the excerpt", () => {
    // The message interpolated the target twice, unbounded, and was measured
    // emitting a single 8,155-character line into a log kept indefinitely.
    // Well under the line cap and the destination bound, so neither is what
    // makes this pass. Unclamped this message is roughly 850 characters, since
    // the target is interpolated twice.
    const found = links("a.md", `[x](./${"z".repeat(400)}.md)`);
    expect(found).toHaveLength(1);
    expect(found[0].message.length).toBeLessThan(300);
  });
});

describe("fenced code blocks", () => {
  it("does not report a link inside a fence, because it is showing syntax", () => {
    const lines = ["```md", "[x](./nowhere.md)", "```"];
    expect(deadLinksIn("README.md", lines, new Set())).toEqual([]);
  });

  it("does report a link after the fence closes", () => {
    const lines = ["```md", "[x](./nowhere.md)", "```", "[y](./nowhere.md)"];
    const found = deadLinksIn("README.md", lines, new Set());
    expect(found.map((v) => v.line)).toEqual([4]);
  });

  it("still reports a machine path inside a fence", () => {
    // Deliberately asymmetric. A fenced link is illustrating link syntax; a
    // fenced path is a command this repository is telling somebody to run, and
    // it is exactly as unusable on another machine as one in prose.
    const text = ["```bash", "cd /home/alice/repo && ./x.sh", "```"].join("\n");
    expect(violationsIn("a.md", text).map((v) => v.rule)).toContain(
      "local-path",
    );
  });

  // CommonMark: a closing fence carries nothing but trailing whitespace. A
  // same-length fence WITH an info string is content. Reading it as a close
  // ends the block early and scans the rest of the example as prose, failing a
  // pull request over a link that was never a link.
  it("does not close a block on a same-length fence that carries an info string", () => {
    const lines = ["```md", "```js", "[x](./nowhere.md)", "```", "after"];
    expect(deadLinksIn("README.md", lines, new Set())).toEqual([]);
  });

  it("closes on a bare fence with only trailing whitespace", () => {
    const lines = ["```md", "[x](./nowhere.md)", "```   ", "[y](./nowhere.md)"];
    expect(
      deadLinksIn("README.md", lines, new Set()).map((v) => v.line),
    ).toEqual([4]);
  });

  it("lets a longer fence contain a shorter one", () => {
    const lines = [
      "````md",
      "```",
      "[x](./nowhere.md)",
      "```",
      "````",
      "[y](./nowhere.md)",
    ];
    expect(
      deadLinksIn("README.md", lines, new Set()).map((v) => v.line),
    ).toEqual([6]);
  });

  it("treats an unclosed fence as running to the end of the file", () => {
    expect(fencedLines(["```", "a", "b"])).toEqual(new Set([2, 3]));
  });

  it("does not confuse a tilde fence with a backtick fence", () => {
    // A ``` line inside a ~~~ block is content, not a close.
    expect(fencedLines(["~~~", "```", "x", "~~~", "after"])).toEqual(
      new Set([2, 3]),
    );
  });
});

describe("line endings", () => {
  // A trailing \r is invisible in every assertion in this file and disables
  // fence detection completely: `.` does not match \r, so FENCE's trailing
  // `(.*)$` fails on every fence line in a CRLF document. Measured on one
  // identical file: LF found the fence and reported nothing, CRLF found no
  // fence and reported a dead link sitting inside a code sample.
  //
  // That is the fail-CLOSED direction, on a file Git for Windows produces by
  // default, so it would be red for one developer and green in CI.
  const document = [
    "Some prose.",
    "```md",
    "[x](./nowhere.md)",
    "```",
    "More prose.",
  ].join("\n");

  it("splits on CR, LF and CRLF alike", () => {
    expect(splitLines("a\r\nb\rc\nd")).toEqual(["a", "b", "c", "d"]);
  });

  it("finds the same fenced block whatever the line endings are", () => {
    expect(fencedLines(splitLines(document))).toEqual(new Set([3]));
    expect(fencedLines(splitLines(document.replace(/\n/g, "\r\n")))).toEqual(
      new Set([3]),
    );
  });

  it("reports identically for a CRLF document and its LF twin", () => {
    const lf = violationsIn("a.md", document, new Set(["."]));
    const crlf = violationsIn(
      "a.md",
      document.replace(/\n/g, "\r\n"),
      new Set(["."]),
    );
    expect(lf).toEqual([]);
    expect(crlf.map((v) => `${v.line}:${v.rule}`)).toEqual(
      lf.map((v) => `${v.line}:${v.rule}`),
    );
  });

  it("does not leave a carriage return in a reported excerpt", () => {
    const found = violationsIn("a.md", "see /home/alice/x/ here\r\nnext");
    expect(found).toHaveLength(1);
    expect(found[0].excerpt).not.toContain("\r");
  });
});

describe("clamp", () => {
  it("bounds anything this program echoes from a file", () => {
    expect(clamp("y".repeat(500))).toHaveLength(103);
    expect(clamp("short")).toBe("short");
  });
});

describe("trackedPaths", () => {
  it("contributes every directory prefix, so directory links resolve", () => {
    expect(trackedPaths(["docs/adr/0001-x.md"])).toEqual(
      new Set([".", "docs", "docs/adr", "docs/adr/0001-x.md"]),
    );
  });

  it("seeds the repository root, which a link to ./ normalises to", () => {
    expect(trackedPaths([]).has(".")).toBe(true);
  });
});

describe("scan", () => {
  const read = (files: Record<string, string>) => (file: string) => {
    if (!(file in files)) {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }
    return files[file];
  };

  it("counts files READ, not files listed", () => {
    // The number in the report is the only signal a reader has that anything
    // happened, so it must not include the ones that were skipped.
    const result = scan(
      ["a.md", "logo.png", SELF],
      read({ "a.md": "fine", "logo.png": "x" }),
    );
    expect(result.scanned).toBe(1);
  });

  it("skips a staged deletion silently, because it is not a hole", () => {
    const result = scan(["gone.md"], read({}));
    expect(result.violations).toEqual([]);
    expect(result.scanned).toBe(0);
  });

  it("reports any OTHER read failure as a violation, because a hole that prints nothing is a pass", () => {
    const boom = () => {
      throw Object.assign(new Error("symlink"), { code: "ESYMLINK" });
    };
    const result = scan(["link.md"], boom);
    expect(result.violations.map((v) => v.rule)).toEqual(["unreadable"]);
    expect(result.violations[0].message).toContain("ESYMLINK");
  });

  it("skips binary content that slipped past the extension list", () => {
    const result = scan(["weird.md"], read({ "weird.md": "text\0more" }));
    expect(result.scanned).toBe(0);
  });

  it("sorts by file then line, so a report reads in file order", () => {
    const files = {
      "b.md": "/home/alice/x/",
      "a.md": ["ok", "/home/alice/y/"].join("\n"),
    };
    const result = scan(["b.md", "a.md"], read(files));
    expect(result.violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      "a.md:2",
      "b.md:1",
    ]);
  });

  it("sorts by code unit, not by the ambient locale", () => {
    // `localeCompare` reads collation from LANG, so the same violation set came
    // out in a different order on a developer machine than on the runner. The
    // report IS this check's artifact, so diffing two runs has to be reliable.
    // Byte order also matches what git itself prints.
    const files = {
      "Docs/a.md": "/home/alice/x/",
      "docs/a.md": "/home/alice/x/",
      "docs/Ä.md": "/home/alice/x/",
      "docs/z.md": "/home/alice/x/",
    };
    const order = scan(Object.keys(files), read(files)).violations.map(
      (v) => v.file,
    );
    expect(order).toEqual(["Docs/a.md", "docs/a.md", "docs/z.md", "docs/Ä.md"]);
  });

  it("resolves dead links against the files it was given", () => {
    const files = { "a.md": "[x](./b.md)", "b.md": "hello" };
    expect(scan(["a.md", "b.md"], read(files)).violations).toEqual([]);
    // Same document, and b.md is no longer tracked.
    expect(scan(["a.md"], read(files)).violations.map((v) => v.rule)).toEqual([
      "dead-link",
    ]);
  });
});

describe("report", () => {
  const collect = () => {
    const lines: string[] = [];
    return {
      lines,
      out: {
        log: (m: string) => lines.push(m),
        error: (m: string) => lines.push(m),
      },
    };
  };

  const violation: Violation = {
    file: "a.md",
    line: 1,
    rule: "local-path",
    message: "path into a specific machine or user account",
    excerpt: "x",
  };

  const result = (over: Partial<ScanResult> = {}): ScanResult => ({
    violations: [],
    scanned: 12,
    readPaths: [],
    missing: [],
    ...over,
  });

  // Exit codes are asserted exactly, never as `not.toBe(0)`. 1 and 2 mean
  // different things: 1 is "checked, found problems" and 2 is "checked
  // nothing". Collapsing them is how a gate that never ran reads as one that
  // passed, which this repository has already paid for once on the mobile gate.
  it("exits 0 and prints the count when clean", () => {
    const { lines, out } = collect();
    expect(report(result(), out)).toBe(0);
    expect(lines.join("\n")).toContain("12 files read");
  });

  it("exits 1 when there are violations", () => {
    const { out } = collect();
    expect(report(result({ violations: [violation] }), out)).toBe(1);
  });

  it("exits 2 when it read nothing at all, even with no violations", () => {
    const { lines, out } = collect();
    expect(report(result({ scanned: 0 }), out)).toBe(2);
    expect(lines.join("\n")).toContain("This is not a pass");
  });

  it("still prints the diagnostics when it read nothing", () => {
    // Whatever stopped it running is in that list, and it is the only thing the
    // operator gets.
    const { lines, out } = collect();
    report(
      result({
        violations: [{ ...violation, rule: "unreadable" }],
        scanned: 0,
      }),
      out,
    );
    expect(lines.join("\n")).toContain("unreadable");
  });

  it("truncates a long excerpt rather than echoing a whole line into a CI log", () => {
    const { lines, out } = collect();
    report(
      result({
        violations: [{ ...violation, excerpt: "y".repeat(500) }],
        scanned: 1,
      }),
      out,
    );
    expect(lines.join("\n")).toContain("...");
    expect(lines.join("\n")).not.toContain("y".repeat(200));
  });

  it("truncates a long MESSAGE too, which used to be the way round the cap", () => {
    // The excerpt was capped from the start. The dead-link message interpolated
    // an unbounded link target twice, and was measured emitting a single
    // 8,155-character line into a log that is kept indefinitely.
    const { lines, out } = collect();
    report(
      result({
        violations: [{ ...violation, message: `link "${"z".repeat(4000)}"` }],
        scanned: 1,
      }),
      out,
    );
    expect(lines.join("\n")).not.toContain("z".repeat(400));
  });

  it("prints a file that was listed and never opened, rather than dropping it", () => {
    // The silent version of this was a real hole: a filename this process could
    // not decode resolved to a path that did not exist, was skipped as though it
    // were a staged deletion, and the run reported clean.
    const { lines, out } = collect();
    report(result({ missing: ["docs/caf�.md"] }), out);
    const text = lines.join("\n");
    expect(text).toContain("could not be opened");
    expect(text).toContain("docs/caf�.md");
  });

  it("says so even on an otherwise clean run", () => {
    const { lines, out } = collect();
    expect(report(result({ missing: ["a.md"] }), out)).toBe(0);
    expect(lines.join("\n")).toContain("were NOT checked");
  });
});

/**
 * The gate as a process.
 *
 * Everything above imports the functions, so none of it can see main(), the
 * direct-invocation guard, or the exit code. Those are the only three things CI
 * actually reads. On the sibling gate, turning `process.exit(1)` into
 * `process.exit(0)` left the whole suite green while the CI step reported
 * success on a file with a real violation in it.
 */
describe("the gate as a process", () => {
  const tsx = path.join(repoRoot, "scripts/node_modules/.bin/tsx");
  const script = path.join(repoRoot, "scripts/src/check-docs-hygiene.ts");

  // The no-argument form must mean "the real repository", so the ambient value
  // is DELETED rather than merely not set. Inheriting it would make the
  // committed-repository assertions silently run against somebody else's tree
  // and pass, which is this file's own version of the failure it tests for.
  const envFor = (root?: string): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    if (root) env.DOCS_HYGIENE_ROOT = root;
    else delete env.DOCS_HYGIENE_ROOT;
    return env;
  };

  const run = (root?: string, entry = script) =>
    spawnSync(tsx, [entry], {
      encoding: "utf8",
      env: envFor(root),
      // Below the vitest budget on purpose: spawnSync blocks the worker, so
      // vitest cannot interrupt it, and a wedged child would be reported as
      // the budget rather than as the child. Killing it first says which.
      timeout: 15_000,
      killSignal: "SIGKILL",
    });

  // `withRepo` moved to `test-support.ts` when a third suite needed it. The
  // shared version also scrubs GIT_DIR and its siblings, which override `cwd`:
  // without that, a suite run from a git hook builds its fixture inside the real
  // repository and `git add -A` stages the developer's working tree.
  const withRepo = <T>(
    files: Record<string, string>,
    fn: (root: string) => T,
  ) => withFixtureRepo("docs-hygiene", files, fn);

  // Both process tests below spawn the gate over every tracked file. Alone
  // they take under 2s; under the concurrent root `pnpm run test` they lose
  // the CPU race and pass the 5s default, so they carry their own budget.
  const PROCESS_TEST_TIMEOUT_MS = 20_000;

  it(
    "runs main at all, and exits 0 on the committed repository",
    () => {
      const result = run();
      // The stdout assertion is the load-bearing half. A broken invocation
      // guard skips main() entirely, prints nothing and exits 0, so a
      // status-only assertion is a dead instrument for exactly the failure it
      // should catch.
      expect(result.stdout).toContain("check-docs-hygiene: clean");
      expect(result.status).toBe(0);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it("exits 1 and names the file and line on a real violation", () => {
    withRepo({ "a.md": "see /home/alice/notes/x.md\n" }, (root) => {
      const result = run(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("a.md:1");
      expect(result.stderr).toContain("local-path");
    });
  });

  it("exits 1 on a dead link, which is the case that started this", () => {
    withRepo(
      { "CLAUDE.md": "read [the plans](./plans/README.md)\n" },
      (root) => {
        const result = run(root);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("dead-link");
      },
    );
  });

  it("exits 2, not 0, when there is nothing to read", () => {
    // An empty repository is the reachable stand-in for every way the file list
    // can come back empty. Whatever the cause, "checked nothing" must not be
    // readable as "checked and found none".
    withRepo({}, (root) => {
      const result = run(root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("This is not a pass");
    });
  });

  it("exits 2 when it cannot list files at all, and prints no filesystem path", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docs-hygiene-nogit-"));
    try {
      const result = run(dir);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("NOTHING was checked");
      // This program's whole subject is that machine paths do not belong in
      // output other people read, so its own failure path must not print one.
      expect(result.stderr).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    "still runs when it is reached through a symlinked path",
    () => {
      // The worst failure this gate can have, and it had it. Node resolves
      // symlinks deriving `import.meta.url` and leaves `process.argv[1]` as
      // typed, so an unresolved comparison made the entry-point guard FALSE and
      // the process printed nothing and exited 0, having scanned no files. The
      // exit-2 guard cannot save that: `scan` is never called, so there is no
      // result to report. `/tmp` is a symlink on macOS, so this is ordinary use.
      const dir = mkdtempSync(path.join(tmpdir(), "docs-hygiene-link-"));
      try {
        const link = path.join(dir, "repo");
        symlinkSync(repoRoot, link, "dir");
        const result = run(
          undefined,
          path.join(link, "scripts/src/check-docs-hygiene.ts"),
        );
        // The BANNER, over both streams, rather than the clean verdict. What is
        // under test is whether main() ran; asserting "clean" couples that to
        // whether the repository currently passes, so a real violation in any
        // tracked file would fail this test under a heading about symlinks and
        // send the next reader after the wrong thing. Exit 2 is still rejected:
        // that is "nothing was checked", which is this defect in another form.
        expect(`${result.stdout}${result.stderr}`).toContain(
          "check-docs-hygiene:",
        );
        expect([0, 1]).toContain(result.status);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it("does nothing at all when the module is merely imported", () => {
    // The other half of the entry-point guard. If importing ran main(), this
    // test file's own import would scan the repository and, on a repository
    // with one violation, call process.exit(1) inside the vitest worker.
    const dir = mkdtempSync(path.join(tmpdir(), "docs-hygiene-import-"));
    try {
      // `.mts`, so tsx treats a file outside the workspace as ESM. A bare `.ts`
      // in a directory with no package.json is compiled as CommonJS and the
      // top-level await below fails to transform, which fails this test for a
      // reason that has nothing to do with the gate.
      const importer = path.join(dir, "importer.mts");
      writeFileSync(
        importer,
        `await import(${JSON.stringify(script)});\nconsole.log("IMPORTED-AND-STILL-HERE");\n`,
      );
      const result = run(undefined, importer);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("IMPORTED-AND-STILL-HERE");
      expect(result.stdout).not.toContain("check-docs-hygiene:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts a listed file it could not open, instead of passing over it", () => {
    // The silent version of this hid a real hole: a name this process could not
    // decode resolved to a path that did not exist, was treated as a staged
    // deletion, and the run reported clean with that file never read.
    withRepo({ "a.md": "fine\n", "gone.md": "also fine\n" }, (root) => {
      rmSync(path.join(root, "gone.md"));
      const result = run(root);
      expect(result.stderr).toContain("could not be opened");
      expect(result.stderr).toContain("gone.md");
    });
  });

  it("skips a tracked symlink rather than failing the repository for ever", () => {
    // Reading one scans something that is not this repository. Calling it a
    // violation would permanently fail a REQUIRED check for any repository that
    // legitimately tracks a symlink, so it is skipped and counted instead.
    withRepo({ "a.md": "fine\n" }, (root) => {
      symlinkSync("/etc/hostname", path.join(root, "link.md"));
      execFileSync("git", ["add", "-A"], { cwd: root });
      const result = run(root);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("link.md");
      expect(result.stdout).toContain("clean");
    });
  });

  it("refuses to read a tracked path that resolves outside the repository", () => {
    // The symlink check above only inspects the FINAL component, so a path
    // reached THROUGH a symlinked directory walks straight past it and the file
    // it reads is not this repository. `git add` refuses that shape ("beyond a
    // symbolic link"), but `git update-index --cacheinfo` puts it in the index
    // happily, so the shape is reachable and this is not a hypothetical guard.
    const outside = mkdtempSync(path.join(tmpdir(), "docs-hygiene-outside-"));
    try {
      // The target is OUTSIDE the repository, which is the case that matters. A
      // symlink pointing back inside resolves under the root and is fine.
      writeFileSync(path.join(outside, "x.md"), "/home/alice/secret/\n");
      withRepo({ "a.md": "fine\n" }, (root) => {
        symlinkSync(outside, path.join(root, "link"));
        const blob = execFileSync(
          "git",
          ["hash-object", "-w", path.join(outside, "x.md")],
          { cwd: root, encoding: "utf8" },
        ).trim();
        execFileSync(
          "git",
          ["update-index", "--add", "--cacheinfo", `100644,${blob},link/x.md`],
          { cwd: root },
        );

        const result = run(root);
        // Refused, named, and NOT reported as a violation of that file's
        // contents, which would have echoed text from another directory
        // entirely into a log this repository's readers see.
        expect(result.stderr).toContain("link/x.md");
        expect(result.stderr).toContain("EOUTSIDE");
        expect(result.stderr).not.toContain("/home/alice/secret/");
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reads the whole repository regardless of the working directory", () => {
    // The bug the reference implementation shipped first: listing files
    // relative to `cwd` made a run from a subdirectory report a clean full pass
    // with most of the tree never opened.
    const fromRoot = spawnSync(tsx, [script], {
      encoding: "utf8",
      cwd: repoRoot,
      env: envFor(),
    });
    const fromSub = spawnSync(tsx, [script], {
      encoding: "utf8",
      env: envFor(),
      cwd: path.join(repoRoot, "scripts/src"),
    });
    const count = (stdout: string) =>
      Number(/clean \((\d+) files read\)/.exec(stdout)?.[1] ?? -1);

    expect(count(fromRoot.stdout)).toBeGreaterThan(300);
    expect(count(fromSub.stdout)).toBe(count(fromRoot.stdout));
    // AN EXPLICIT TIMEOUT, because this test does more than any other here: two
    // full subprocess runs of the gate over every tracked file, each paying tsx
    // compilation on top. It was inside the 5s default only by margin, and adding
    // rules to the table pushed it out — measured, the scan itself went 0.51s to
    // 0.78s per run, so the failure was the budget rather than a regression. A CI
    // runner is slower than a workstation, so the number is generous on purpose:
    // this test should fail because the counts disagree, never because the clock
    // ran out.
  }, 30_000);
});

describe("windows-machine-path: the same fault in the other spelling", () => {
  // This rule exists because the shape was MEASURED passing. Before it, the line
  // below reported nothing at all, and that exact shape was found committed in a
  // sibling repository, naming a person and a folder nobody else has.
  it("catches a drive letter plus a user directory", () => {
    expect(
      patternRulesFor(
        "a.md",
        "the file is at C:\\Users\\someone\\Downloads\\x.xlsx",
      ),
    ).toContain("windows-machine-path");
  });

  it("catches the forward-slash spelling of the same path", () => {
    expect(
      patternRulesFor("a.md", "open C:/Users/someone/Desktop/report"),
    ).toContain("windows-machine-path");
  });

  it("runs on code as well as prose", () => {
    expect(
      patternRulesFor("src/x.ts", "// example: D:\\Users\\bob\\input.csv"),
    ).toContain("windows-machine-path");
  });

  // The negative half. A shared location is not a machine.
  it("allows a directory every Windows machine has", () => {
    expect(
      patternRulesFor("a.md", "installed under C:\\Program Files\\Node"),
    ).toEqual([]);
  });

  it("allows a drive root with no user directory", () => {
    expect(
      patternRulesFor("a.md", "the volume is mounted at C:\\ on the host"),
    ).toEqual([]);
  });

  it("allows a URL whose path merely contains the word", () => {
    expect(
      patternRulesFor(
        "a.md",
        "see https://example.invalid/Users/guide for the setup",
      ),
    ).toEqual([]);
  });
});

describe("review-phase-heading: a phase label from our pipeline", () => {
  it("catches the phase labels that mean nothing outside our pipeline", () => {
    for (const line of [
      `### ${W.phases[0]} review findings`,
      `## ${W.phases[1]}-review notes`,
    ]) {
      expect(patternRulesFor("a.md", line), line).toContain(
        "review-phase-heading",
      );
    }
  });

  // THE NEGATIVE HALF IS THE DESIGN. Any team writes these meaning the ordinary
  // activity, and a rule that reported them would be switched off inside a week.
  it("allows the review headings any team writes", () => {
    for (const line of [
      "## Design review",
      "## Engineering review",
      "## Code review checklist",
      "### Review",
    ]) {
      expect(patternRulesFor("a.md", line), line).toEqual([]);
    }
  });

  it("leaves the label alone outside a heading", () => {
    expect(
      patternRulesFor("a.md", `the ${W.phases[0]} review pass came back clean`),
    ).toEqual([]);
  });
});

describe("autonomous-marker: a tool talking to itself", () => {
  it("catches the marker", () => {
    expect(
      patternRulesFor("a.md", "<!-- autonomous decision: kept the guard -->"),
    ).toContain("autonomous-marker");
  });

  it("allows the words in ordinary prose", () => {
    expect(
      patternRulesFor("a.md", "the crew makes an autonomous decision on site"),
    ).toEqual([]);
  });
});

describe("pipeline-field: a template field about how a document was made", () => {
  it("catches the field", () => {
    for (const line of [
      "- **Pipeline:** build",
      "* **Stage in pipeline:** review",
    ]) {
      expect(patternRulesFor("a.md", line), line).toContain("pipeline-field");
    }
  });

  // THE BOLD MARKERS ARE THE FIELD'S REAL SHAPE. Without them this reads a line
  // of embedded YAML, and this repository has several.
  it("allows a YAML key of the same name", () => {
    for (const line of ["- pipeline: build", "  pipeline: deploy"]) {
      expect(patternRulesFor("a.md", line), line).toEqual([]);
    }
  });
});

describe("pipeline-command: our command named as a step", () => {
  it("catches a quoted command", () => {
    for (const line of [
      `run \`/${W.commands[0]}\` on the diff`,
      `the \`/${W.commands[2]}\` step runs on staging`,
    ]) {
      expect(patternRulesFor("a.md", line), line).toContain("pipeline-command");
    }
  });

  // THE BACKTICKS ARE THE WHOLE RULE, and this block is why. Every line here is
  // real content in this repository: the post-visit review route, its handler and
  // their tests. A rule that reported them would fire on ordinary source inside
  // the required job, which is the failure the header calls the worse one.
  it("allows this application's own review route in every form it is written", () => {
    for (const line of [
      "POST /api/visits/{id}/review returns the packet",
      "the path is /visits/:id/review",
      "see artifacts/api-server/src/routes/review.ts",
      "GET /qa is not a route we serve",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });

  it("allows the plain word in prose about the activity", () => {
    expect(
      patternRulesFor("a.md", "the review found the guard was vacuous"),
    ).toEqual([]);
  });
});

describe("our-tooling-name: a stack nobody inheriting this repository has", () => {
  it("catches the name, with no finding word needed", () => {
    // Gating this on a finding word was a defect in an earlier version: naming
    // the pipeline as the method carries no verb at all, which is the plainest
    // instance there is.
    for (const line of [
      `**Process:** ${W.stack[0]} sprint (Think -> Plan -> Build)`,
      `## ${W.stack[0].toUpperCase()} REVIEW REPORT`,
      `${W.stack[1]} is not used here`,
    ]) {
      expect(patternRulesFor("a.md", line), line).toContain("our-tooling-name");
    }
  });

  it("allows words that merely contain or resemble it", () => {
    for (const line of [
      "the ledger is a general stack of pending rows",
      "a full-stack change touches both packages",
      "this gives the reader superpower over the layout",
    ]) {
      expect(patternRulesFor("a.md", line), line).toEqual([]);
    }
  });

  it("never fires in the three files whose job is to carry the word", () => {
    // `exceptIn`, not a per-line ignore, because the reason is a property of the
    // file. Every one of the three is the fix rather than the leak: the ignore
    // entry is what keeps the scratch directory out of the repository, the
    // changelog replacement is what scrubs the word from the generated document,
    // and the test is what proves that replacement works.
    const line = `ignore the local ${W.stack[0]} working directory`;
    expect(patternRulesFor("a.md", line)).toContain("our-tooling-name");
    for (const file of [
      ".gitignore",
      "cliff.toml",
      "scripts/src/changelog-gate.test.ts",
    ]) {
      expect(violationsIn(file, line), file).toEqual([]);
    }
  });
});

describe("effort-sizing: how big the work was expected to be", () => {
  it("catches a size bound to the label, as a field or a table column", () => {
    for (const line of [
      "- **Effort**: M",
      "- **Effort**: S\u2013M",
      "  Effort:  XL      Risk: High (the credentials do not exist yet)",
      "| # | Expansion | Effort | Decision |",
    ]) {
      expect(patternRulesFor("a.md", line), line).toContain("effort-sizing");
    }
  });

  // THE NEGATIVE HALF, AND IT IS WHY THE LABEL HAS TO SIT ON THE SIZE. This
  // repository calls work it attempts and abandons "best effort", in the API
  // server, the frontend and their tests. A rule matching the bare word reports
  // every one of those lines and is deleted the same week.
  it("allows the word without a size beside it", () => {
    for (const line of [
      "  // safe. Best effort: some platforms refuse to open a file",
      "  // best effort and runs after the commit, so a 204 carries no meaning",
      " * Everything is best effort. A report is gone once the transaction commits.",
      "the effort to reach the roof is why this is scheduled",
      "| Measure | Owner | Due | Status |",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });
});

describe("process-scale: how many reviewers or passes were run", () => {
  it("catches a count bound to a plural actor", () => {
    for (const line of [
      "Finding refutation: 45 agents, 3 skeptics each",
      "every finding was checked by 3 independent skeptics",
      "8 parallel agents across 9 categories",
      `a cross-model pass, 4 specialist reviews and a ${W.team}`,
      "design approved, reviewed by 2 subagents",
    ]) {
      expect(patternRulesFor("a.md", line), line).toContain("process-scale");
    }
  });

  // The digit and the plural are the narrowing. Without both this reads ordinary
  // sentences about the software rather than about who reviewed it, and the word
  // this rule deliberately never touches is "adversarial": both senses are live
  // in this repository, in the same files.
  it("allows a count of something that is not a reviewer", () => {
    for (const line of [
      "2 agent turns are persisted per conversation",
      "4 specialist tools are configured for the client",
      "the agent router exposes an endpoint per tool",
      "quadratic backtracking on adversarial strings",
      "stays linear on a token run next to a URL",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });
});

describe("reviewer-credit: a credit standing alone in brackets", () => {
  it("catches a credit appended to a line that carries the finding", () => {
    for (const line of [
      `// the pinned text sits there unchanged. (review: ${W.cli})`,
      " * closes that. (review: adversarial pass)",
      "// moment tracing is enabled. (security specialist)",
      `// case-sensitive pattern reports clean. (review: ${W.bot})`,
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toContain(
        "reviewer-credit",
      );
    }
  });

  it("catches a comment line that is only the credit", () => {
    for (const line of [
      `// (performance specialist + ${W.team})`,
      `// (review: ${W.cli}, security)`,
      " * (review)",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toContain(
        "reviewer-credit",
      );
    }
  });

  // THE NEGATIVE HALF, AND IT IS THE LARGER ONE. This rule is the only one reading
  // source at volume, so a false positive here blocks every open pull request and
  // then the rule gets deleted. Each line below is a shape this repository really
  // contains.
  it("allows a parenthetical that carries a fact rather than a credit", () => {
    for (const line of [
      "// blob and goes quadratic (measured 17s on a 100k-char token run)",
      "// the walk is arbitrary-depth (both directions, not fixed at two)",
      "// answers 204 (succeeded, nothing to send) rather than a bodyless 200",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });

  it("allows a parenthesised expression, which is what a credit looks like in code", () => {
    // `const x = (review)` has every property the pattern looks for: whitespace
    // before the paren, all-credit content, line-final. The context gate is what
    // separates an annotation from an expression.
    for (const line of [
      "const handler = (review) => review.id;",
      `return (${W.cli});`,
      "await transform(review);",
      "if (review) {",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });

  it("allows the ordinary activity named in ordinary prose", () => {
    for (const line of [
      "// we meet Tuesday (design review) at 3pm and ship after",
      "// the review found the guard was passing vacuously",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });
});

describe("review-tool-attribution: the credit written into a sentence", () => {
  it("catches what the bracket rule structurally cannot see", () => {
    // The rule above requires the credit to stand ALONE inside brackets, so every
    // line here sails past it. That is why both rules exist rather than one.
    for (const line of [
      `// a camera clock slightly fast would lose its date. Found by ${W.bot}.`,
      `// Raised by the ${W.bot} CLI against the first version.`,
      ` * Two gaps ${W.bot2} found on the promotion diff, both the same shape.`,
      `Closes ten ${W.bot} findings raised on an earlier pull request`,
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toContain(
        "review-tool-attribution",
      );
    }
  });

  it("allows a reference to the committed configuration file", () => {
    // The negative lookahead on the extension. A filename ending in the tool's
    // name is a pointer at a file this repository carries, not a credit for a
    // finding, so the config can be discussed anywhere.
    for (const line of [
      `// the gate is configured in ${W.botConfig}`,
      `// \`${W.botConfig}\` excludes the lockfile from review`,
      `      - "${W.botConfig}"`,
      `// tuning lives in ${W.botConfig.replace(/\.yaml$/, ".yml")} and nowhere else`,
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });

  it("allows the rewrite this rule is asking for", () => {
    // What the cleanup produced. The timing survives, which is the fact worth
    // keeping: the defect was caught before release rather than in production.
    for (const line of [
      "// a camera clock slightly fast would lose its date. Found in review.",
      "// Raised in review on PR #45.",
      "// The first version used a bodyless 200.",
    ]) {
      expect(patternRulesFor("src/x.ts", line), line).toEqual([]);
    }
  });

  it("never fires in the file whose job is to name its own tool", () => {
    const line = `# keep ${W.bot} scoped to review findings`;
    expect(patternRulesFor("a.md", line)).toContain("review-tool-attribution");
    expect(violationsIn(W.botConfig, line)).toEqual([]);
  });
});

describe("size-ceiling: a file that is read in full must stay small", () => {
  it("ships a ceiling for the file every session reads", () => {
    // If this entry ever disappears, the file it protects can grow without limit
    // again and nothing goes red. A sibling repository was measured clean, shipped
    // without a ceiling, and was back to 21 violations eight days later.
    expect(SIZE_CEILINGS.has("CLAUDE.md")).toBe(true);
  });

  it("reports the file when it is over, with the numbers in the message", () => {
    const ceiling = SIZE_CEILINGS.get("CLAUDE.md")!;
    const over = "x".repeat(ceiling.maxChars + 1);
    const result = scan(["CLAUDE.md"], () => over);
    const found = result.violations.filter((v) => v.rule === "size-ceiling");
    expect(found).toHaveLength(1);
    // The excerpt has to carry both numbers. A finding that says only "too long"
    // cannot be acted on without going and measuring the file by hand.
    expect(found[0].excerpt).toMatch(/chars against a ceiling of/);
    expect(found[0].message).toMatch(/read in full/);
  });

  it("leaves the file alone when it is under", () => {
    const ceiling = SIZE_CEILINGS.get("CLAUDE.md")!;
    const result = scan(["CLAUDE.md"], () => "x".repeat(ceiling.maxChars - 1));
    expect(result.violations.filter((v) => v.rule === "size-ceiling")).toEqual(
      [],
    );
  });

  it("FAILS when a ceilinged file is tracked but never read", () => {
    // The half that matters. The likeliest reason a tracked file is skipped is that
    // it grew past the byte cap, which is exactly what the ceiling is for, so a run
    // that reports clean there would be deleting its own most useful finding.
    const result = scan(["CLAUDE.md"], () => {
      const err = new Error("gone") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    });
    const found = result.violations.filter(
      (v) => v.rule === "size-ceiling-unmeasured",
    );
    expect(found).toHaveLength(1);
    expect(found[0].message).toMatch(/never read it/);
  });

  it("reports a ceiling through the same list as every other finding", () => {
    // Not a list of its own. A separate list needs its own term in the exit
    // condition, and a mutation deleting that term printed the finding and then
    // reported the run clean. One list means there is no term to forget.
    const ceiling = SIZE_CEILINGS.get("CLAUDE.md")!;
    const result = scan(["CLAUDE.md"], () => "x".repeat(ceiling.maxChars + 1));
    expect(result.violations.some((v) => v.rule === "size-ceiling")).toBe(true);
  });
});

describe("the rule set itself", () => {
  it("gives every rule a distinct id and its own message", () => {
    // A report says which rule fired. Two rules sharing an id or a message make
    // that line a lie, and the fix for a violation depends on which rule it is.
    const ids = RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    const messages = RULES.map((r) => r.message);
    expect(new Set(messages).size).toBe(messages.length);
  });

  it("names every rule it ships somewhere in this file", () => {
    // THE GUARD THAT WAS MISSING. Six rules were added at once and the whole suite
    // stayed green while none of them was pinned, because nothing here compared the
    // rule set against the tests. A rule nothing names can be neutered to match
    // nothing and no run goes red.
    //
    // IT MATCHES THE QUOTED ID, not a `describe` title, and the reason is this
    // file's real shape: five rules are pinned inside one grouped block rather than
    // in a section of their own, and a guard that demanded a section per rule failed
    // against tests that exist. Measured, after writing the stricter version first.
    //
    // WHAT IT PROVES AND WHAT IT DOES NOT. It proves no rule ships unnamed by any
    // test. It cannot prove the assertions pin BOTH directions, because that lives
    // in the assertions and not in the id. The convention every block here follows
    // is a line the rule must catch and a line it must leave alone, and the second
    // half is what keeps the gate switched on rather than deleted.
    const source = readFileSync(
      new URL("./check-docs-hygiene.test.ts", import.meta.url),
      "utf8",
    );
    const unnamed = RULES.map((r) => r.id).filter(
      (id) => !source.includes(`"${id}"`),
    );
    expect(unnamed, "rules no test names").toEqual([]);
  });

  it("keeps every rule anchored to a line rather than the whole file", () => {
    // A rule carrying the `m` flag but not `g` behaves differently under
    // `.match` than the author expects, and the scanner feeds it single lines.
    for (const rule of RULES) {
      expect(rule.pattern.global).toBe(false);
    }
  });
});
