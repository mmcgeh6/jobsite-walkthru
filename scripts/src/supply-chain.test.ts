import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * What stands between a compromised release, of an npm package or of a
 * GitHub Action, and the build.
 *
 * Every property here lives in configuration that nothing else reads: a tag
 * reference is a valid workflow, an audit step with `|| true` is a green step,
 * and an ignore entry with its reason stripped (which `pnpm add` does to every
 * comment in pnpm-workspace.yaml) still ignores the advisory. Each rule below is
 * a pure function with a fixture that must fail it, and is then applied to the
 * committed files.
 */

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

const AUDIT = "pnpm audit --prod --audit-level=high";

/** A full commit id, then the release it was taken from as a trailing comment. */
const PINNED = /^\S+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+$/;

/** The value of every `uses:` line, read from the raw text so a comment survives. */
function usesLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => /^\s*(?:-\s+)?uses:\s*(.*?)\s*$/.exec(l)?.[1])
    .filter((v): v is string => v !== undefined);
}

function unpinned(text: string): string[] {
  return usesLines(text).filter((v) => !PINNED.test(v));
}

/**
 * Every `uses` key the parser sees, at job level and step level. Compared with
 * the raw line count, so a `uses` written in a form the line scan misses (flow
 * style, a quoted key) fails instead of escaping the pin rule.
 */
function parsedUsesCount(text: string): number {
  const doc = parse(text) as {
    jobs?: Record<string, { uses?: unknown; steps?: { uses?: unknown }[] }>;
  };
  let n = 0;
  for (const job of Object.values(doc.jobs ?? {})) {
    if (job.uses !== undefined) n += 1;
    for (const step of job.steps ?? []) if (step.uses !== undefined) n += 1;
  }
  return n;
}

interface Step {
  run?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
}
interface Job {
  "continue-on-error"?: unknown;
  steps?: Step[];
}

/** Why the audit step in `verify` would not block a merge, or [] when it would. */
function auditProblems(text: string): string[] {
  const doc = parse(text) as { jobs?: Record<string, Job> };
  const job = doc.jobs?.verify;
  if (!job) return ["there is no verify job"];
  const steps = job.steps ?? [];
  const audits = steps.filter((s) => s.run?.includes("pnpm audit"));
  if (audits.length !== 1) {
    return [`expected one audit step in verify, found ${audits.length}`];
  }
  const [step] = audits;
  const problems: string[] = [];
  if (step.run?.trim() !== AUDIT) problems.push(`it runs "${step.run}"`);
  if (step.if !== undefined) problems.push("it has an if:");
  if (step["continue-on-error"] !== undefined) {
    problems.push("the step has continue-on-error");
  }
  if (job["continue-on-error"] !== undefined) {
    problems.push("the job has continue-on-error");
  }
  const install = steps.findIndex(
    (s) => s.run?.trim() === "pnpm install --frozen-lockfile",
  );
  if (install === -1) problems.push("verify no longer installs frozen");
  else if (steps.indexOf(step) < install)
    problems.push("it runs before install");
  return problems;
}

/**
 * Each ignored advisory, with the reason written beside it. Parsed for the
 * list pnpm will act on, then matched to the raw line for the comment the
 * parser discards.
 */
function ignoreEntries(text: string): { id: string; reason: string }[] {
  const doc = parse(text) as { auditConfig?: { ignoreGhsas?: unknown } };
  const ids = doc.auditConfig?.ignoreGhsas;
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) throw new Error("ignoreGhsas is not a list");
  const lines = text.split("\n");
  return ids.map((id: unknown) => {
    const raw = lines.find((l) =>
      new RegExp(`^\\s*-\\s*["']?${String(id)}["']?(\\s|$)`).test(l),
    );
    return {
      id: String(id),
      reason: /#\s*(.*?)\s*$/.exec(raw ?? "")?.[1] ?? "",
    };
  });
}

const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;

function ignoreProblems(text: string): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const { id, reason } of ignoreEntries(text)) {
    if (!GHSA.test(id)) problems.push(`${id} is not an advisory id`);
    if (seen.has(id)) problems.push(`${id} is listed twice`);
    seen.add(id);
    if (!/\d+\.\d+\.\d+/.test(reason)) {
      problems.push(`${id} has no reason naming the version that fixes it`);
    }
  }
  return problems;
}

interface Update {
  "package-ecosystem"?: string;
  directory?: string;
  schedule?: { interval?: string };
  cooldown?: { "default-days"?: number };
  groups?: Record<string, { "applies-to"?: string; "update-types"?: string[] }>;
  "commit-message"?: { prefix?: string };
}

function dependabotProblems(text: string): string[] {
  const doc = parse(text) as { version?: number; updates?: Update[] };
  const problems: string[] = [];
  if (doc.version !== 2) problems.push("version is not 2");
  for (const ecosystem of ["npm", "github-actions"]) {
    const u = (doc.updates ?? []).find(
      (x) => x["package-ecosystem"] === ecosystem && x.directory === "/",
    );
    if (!u) {
      problems.push(`${ecosystem} at / is not covered`);
      continue;
    }
    if (u.schedule?.interval !== "weekly")
      problems.push(`${ecosystem}: not weekly`);
    if (u.cooldown?.["default-days"] !== 3) {
      problems.push(`${ecosystem}: cooldown is not 3 days`);
    }
    const grouped = Object.values(u.groups ?? {}).some(
      (g) =>
        g["applies-to"] === "version-updates" &&
        [...(g["update-types"] ?? [])].sort().join() === "minor,patch",
    );
    if (!grouped)
      problems.push(`${ecosystem}: minor and patch are not grouped`);
    // pr-title.yml lints every PR title as a conventional commit.
    if (u["commit-message"]?.prefix !== "chore(deps)") {
      problems.push(`${ecosystem}: commit prefix is not chore(deps)`);
    }
  }
  return problems;
}

const SHA = "11d5960a326750d5838078e36cf38b85af677262";

describe("the rules, against fixtures that must fail them", () => {
  it("a tag, a branch, a short sha or a missing version comment is unpinned", () => {
    const text = [
      "      - uses: actions/checkout@v4",
      "      - uses: actions/checkout@main",
      "      - uses: actions/checkout@11d5960",
      `      - uses: actions/checkout@${SHA}`,
      `      - uses: actions/checkout@${SHA} # v4`,
      `    uses: org/repo/.github/workflows/x.yml@v1`,
      `      - uses: actions/checkout@${SHA} # v4.4.0`,
    ].join("\n");
    expect(unpinned(text)).toHaveLength(6);
  });

  it("the raw scan and the parser count the same uses, or the gap is visible", () => {
    const hidden = `jobs:\n  a:\n    steps:\n      - { uses: actions/checkout@v4 }\n`;
    expect(usesLines(hidden)).toHaveLength(0);
    expect(parsedUsesCount(hidden)).toBe(1);
  });

  it("an audit step that cannot block is refused", () => {
    const base = (step: string, job = "") =>
      `jobs:\n  verify:\n${job}    steps:\n      - run: pnpm install --frozen-lockfile\n${step}`;
    expect(auditProblems(base(`      - run: ${AUDIT}\n`))).toEqual([]);
    expect(auditProblems(base(`      - run: ${AUDIT} || true\n`))).not.toEqual(
      [],
    );
    expect(
      auditProblems(
        base(`      - run: ${AUDIT}\n        continue-on-error: true\n`),
      ),
    ).not.toEqual([]);
    expect(
      auditProblems(
        base(`      - run: ${AUDIT}\n`, "    continue-on-error: true\n"),
      ),
    ).not.toEqual([]);
    expect(
      auditProblems(base(`      - if: false\n        run: ${AUDIT}\n`)),
    ).not.toEqual([]);
    expect(auditProblems(base(""))).not.toEqual([]);
  });

  it("an ignored advisory without a reason, or with a malformed id, is refused", () => {
    const ok = `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # fixed in 0.35.4\n`;
    expect(ignoreProblems(ok)).toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c\n`,
      ),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # later\n`,
      ),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - CVE-2026-1 # fixed in 1.0.0\n`,
      ),
    ).not.toEqual([]);
  });

  it("a dependabot file missing an ecosystem or the cooldown is refused", () => {
    expect(dependabotProblems("version: 2\nupdates: []\n")).toHaveLength(2);
  });
});

describe("the committed configuration", () => {
  const workflows = execFileSync(
    "git",
    ["ls-files", "--full-name", "--", ":/.github/workflows"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\n")
    .filter((f) => /\.ya?ml$/.test(f));

  it("reads the workflows it is meant to read", () => {
    expect(workflows.length).toBeGreaterThan(0);
    const total = workflows.reduce((n, f) => n + usesLines(read(f)).length, 0);
    expect(total).toBeGreaterThan(0);
  });

  it.each(workflows)("%s pins every action to a commit", (file) => {
    const text = read(file);
    expect(unpinned(text)).toEqual([]);
    expect(usesLines(text)).toHaveLength(parsedUsesCount(text));
  });

  it("verify runs the audit, and nothing lets it pass while red", () => {
    expect(auditProblems(read(".github/workflows/ci.yml"))).toEqual([]);
  });

  it("every ignored advisory carries a reason naming its fix", () => {
    const text = read("pnpm-workspace.yaml");
    expect(ignoreEntries(text).length).toBeGreaterThan(0);
    expect(ignoreProblems(text)).toEqual([]);
  });

  it("a release must be three days old before pnpm resolves to it", () => {
    const doc = parse(read("pnpm-workspace.yaml")) as {
      minimumReleaseAge?: number;
    };
    expect(doc.minimumReleaseAge).toBe(4320);
  });

  it("dependabot proposes grouped updates after a cooldown", () => {
    expect(dependabotProblems(read(".github/dependabot.yml"))).toEqual([]);
  });
});
