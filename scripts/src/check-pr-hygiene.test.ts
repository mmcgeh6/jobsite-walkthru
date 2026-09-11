/**
 * Pins the gate for the surfaces a file scan cannot see.
 *
 * Two halves, and the second is the one that matters.
 *
 *   1. The branch rules and the prose-only rules behave as written, in BOTH directions.
 *      The near-misses matter as much as the catches: this runs inside the required
 *      job, so a rule people cannot live with gets deleted and then catches nothing at
 *      all. Every `leaves alone` case below is a shape this repository really contains.
 *
 *   2. It FAILS when it cannot look, and it reads all three surfaces INDEPENDENTLY.
 *      Those run the gate as a subprocess against a throwaway repository, because the
 *      merge-base resolution, the environment plumbing and the exit codes only exist
 *      together. A gate whose failure mode is "exit 0 having read nothing" is worse
 *      than no gate, which is the property the whole file is built around.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { clamp, VOCABULARY } from "./check-docs-hygiene.js";
import {
  BRANCH_RULES,
  PROSE_ONLY_RULES,
  RECORD_SEPARATOR,
  scanProse,
  type SurfaceRule,
} from "./check-pr-hygiene.js";

const commands = VOCABULARY.commands.split("|");
const stack = VOCABULARY.stack.split("|");

const SCRIPT = fileURLToPath(new URL("./check-pr-hygiene.ts", import.meta.url));
const TSX = path.resolve(path.dirname(SCRIPT), "../node_modules/.bin/tsx");

/** A repository with one commit on `main` and one on a feature branch. */
function throwawayRepo({
  featureMessage,
  branch = "work",
}: { featureMessage?: string; branch?: string } = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pr-hygiene-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "a.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base commit");
  git("checkout", "-q", "-b", branch);
  if (featureMessage !== undefined) {
    writeFileSync(path.join(dir, "b.txt"), "feature\n");
    git("add", "-A");
    git("commit", "-q", "-m", featureMessage);
  }
  return dir;
}

const runIn = (cwd: string, env: Record<string, string> = {}) =>
  spawnSync(TSX, [SCRIPT, "--base", "main"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PR_TITLE: "", PR_BODY: "", PR_BRANCH: "", ...env },
  });

const fires = (rules: readonly SurfaceRule[], text: string) =>
  rules.some((r) => r.pattern.test(text));

describe("branch rules", () => {
  it("catches a card id anywhere in the name", () => {
    for (const bad of [
      "chore/86bbmvmgv-sprint3",
      "86bafzpb6",
      "fix/86bbjne1a/retry",
    ]) {
      expect(fires(BRANCH_RULES, bad), bad).toBe(true);
    }
  });

  it("catches a scheduling label", () => {
    for (const bad of [
      "chore/sprint3-cleanup",
      "release/phase_4",
      "fix/wave-2-retry",
    ]) {
      expect(fires(BRANCH_RULES, bad), bad).toBe(true);
    }
  });

  it("leaves a branch name that describes the change alone", () => {
    // `batch` and `round` are ordinary words in this domain, so both rules need the
    // digit. A nine-character token that is not a card id must also pass.
    for (const ok of [
      "fix/never-record-a-built-report-as-failed",
      "feat/dropbox-namespace-probe",
      "fix/batch-the-sync-writes",
      "fix/round-the-footage-correctly",
      "chore/turbocharge",
      "fix/86-degrees",
    ]) {
      expect(fires(BRANCH_RULES, ok), ok).toBe(false);
    }
  });

  it("every branch rule says what to do instead", () => {
    // A finding with no remedy gets ignored, and then the rule gets deleted.
    for (const r of BRANCH_RULES)
      expect(r.message.length, r.id).toBeGreaterThan(40);
  });
});

describe("prose-only rules", () => {
  it("catches a bare pipeline command", () => {
    for (const bad of [
      `Ran /${commands[0]}, 8 findings`,
      `then /${commands[2]} on staging`,
      `/${commands[1]} on the diff`,
    ]) {
      expect(fires(PROSE_ONLY_RULES, bad), bad).toBe(true);
    }
  });

  it("leaves a quoted endpoint alone", () => {
    // This is why the rule is NOT in the shared table: on the file surface the same
    // shape is a route, and reporting this application's own routes would get the gate
    // turned off. The lookbehind requiring whitespace is what separates the two.
    for (const ok of [
      "Adds POST /api/visits/{id}/review",
      "the path is /visits/:id/review",
      "see artifacts/api-server/src/routes/review.ts",
    ]) {
      expect(fires(PROSE_ONLY_RULES, ok), ok).toBe(false);
    }
  });

  it("is absent from the shared file-scanning table", async () => {
    // If one of these leaked into the shared table it would report this application's
    // routes on every file scan.
    const { RULES } = await import("./check-docs-hygiene.js");
    const shared = new Set(RULES.map((r) => r.id));
    for (const r of PROSE_ONLY_RULES) {
      expect(shared.has(r.id), r.id).toBe(false);
    }
  });
});

describe("it reuses the shipped rule table", () => {
  it("applies the doc-only rules to prose, through violationsIn", () => {
    // The pseudo path is what makes this true. If it stopped ending in `.md` the
    // doc-only rules would silently stop applying to all three surfaces.
    const found = scanProse(
      "pull request body",
      `## ${stack[0].toUpperCase()} REVIEW REPORT\nSized at 8 SP.`,
    );
    const rules = found.map((f) => f.rule);
    expect(rules).toContain("review-report-heading");
    expect(rules).toContain("effort-estimate");
  });

  it("reports where, not only what", () => {
    const found = scanProse(
      "pull request body",
      "a clean line\nSized at 8 SP.",
    );
    expect(found[0]?.where).toBe("pull request body line 2");
  });

  it("bounds the excerpt like the sibling gate does", () => {
    // Output lands in an Actions log that is retained indefinitely, so no path that
    // content can take may be unbounded. `violationsIn` returns the line UNCLAMPED,
    // because the sibling gate bounds it at report time; this gate prints findings
    // itself, so it has to clamp. Measured before the fix: 515 characters through.
    //
    // The bound is asserted against `clamp` itself rather than a number typed here,
    // so raising the shared ceiling moves this with it instead of reddening it.
    const long = "x".repeat(500);
    const found = scanProse("pull request body", `Sized at 8 SP. ${long}`);
    expect(found[0]?.excerpt).toBe(clamp(`Sized at 8 SP. ${long}`));
    expect(found[0]?.excerpt.length).toBeLessThan(200);
  });
});

describe("it fails closed when it cannot look", () => {
  it("exits 2 on a base that does not resolve", () => {
    const dir = throwawayRepo({ featureMessage: "clean" });
    try {
      const r = spawnSync(TSX, [SCRIPT, "--base", "refs/nope"], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/GATE COULD NOT RUN/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses a record separator a commit message cannot contain", () => {
    // Splitting on a blank line would cut every message with a paragraph break, which
    // is most of them here. An empty separator splits on every character, which is
    // what a control character stripped by an editor silently produces.
    expect(RECORD_SEPARATOR).toHaveLength(1);
    expect(RECORD_SEPARATOR.charCodeAt(0)).toBeLessThan(0x20);
  });
});

describe("it reads all three surfaces", () => {
  it("names what it read on a clean branch", () => {
    const dir = throwawayRepo({
      featureMessage: "fix(api): record a committed report as succeeded",
    });
    try {
      const r = runIn(dir, {
        PR_TITLE: "fix(api): record a committed report as succeeded",
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/1 commit message\(s\)/);
      expect(r.stdout).toMatch(/pull request title/);
      expect(r.stdout).toMatch(/branch name 'work'/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads each surface independently of the others", () => {
    // Three runs, each dirty in exactly one surface. Without this a single reader
    // covering all three could be deleted and the other two would still report the
    // same finding, so nothing would go red.
    const dir = throwawayRepo({ featureMessage: "clean" });
    try {
      expect(
        runIn(dir, { PR_TITLE: "adds 8 SP of work" }).status,
        "title unread",
      ).toBe(1);
      expect(
        runIn(dir, { PR_BODY: "Sized at 8 SP." }).status,
        "body unread",
      ).toBe(1);
      expect(
        runIn(dir, { PR_BRANCH: "chore/sprint9" }).status,
        "branch unread",
      ).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the commit message and names the commit", () => {
    const dir = throwawayRepo({
      featureMessage: "fix: retry\n\nSized at 8 SP.",
    });
    try {
      const r = runIn(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/effort-estimate/);
      expect(r.stderr).toMatch(/commit [0-9a-f]{9} line/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honours a reasoned ignore, and refuses one with no reason", () => {
    const withReason = throwawayRepo({
      featureMessage:
        // Same line, not the line above: this repository's IGNORE reads only the line
        // the finding is on, which is a real difference from a sibling repository's.
        "fix: quote the client's wording\n\nSized at 8 SP. docs-hygiene-ignore: quoting their own sizing verbatim",
    });
    const without = throwawayRepo({
      featureMessage: "fix: x\n\nSized at 8 SP. docs-hygiene-ignore:",
    });
    try {
      expect(
        runIn(withReason).status,
        "a reasoned ignore did not suppress",
      ).toBe(0);
      expect(
        runIn(without).status,
        "an unexplained ignore suppressed a finding",
      ).toBe(1);
    } finally {
      rmSync(withReason, { recursive: true, force: true });
      rmSync(without, { recursive: true, force: true });
    }
  });
});
