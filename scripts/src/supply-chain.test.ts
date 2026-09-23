import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isScalar, isSeq, parse, parseDocument, type Scalar } from "yaml";
import { listTracked } from "./check-docs-hygiene.js";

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

/** Every `uses` value the parser sees, at job level and step level. */
function parsedUses(text: string): string[] {
  const doc = parse(text) as {
    jobs?: Record<string, { uses?: unknown; steps?: { uses?: unknown }[] }>;
  };
  const found: string[] = [];
  for (const job of Object.values(doc.jobs ?? {})) {
    if (job.uses !== undefined) found.push(String(job.uses));
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined) found.push(String(step.uses));
    }
  }
  return found;
}

/**
 * Compared with the raw line count, so a `uses` written in a form the line scan
 * misses (flow style, a quoted key) fails instead of escaping the comment rule.
 */
const parsedUsesCount = (text: string) => parsedUses(text).length;

/**
 * The references GitHub will actually run, judged on the parsed value: the raw
 * scan can be shown a pinned-looking line inside a string while a quoted key
 * carries the tag.
 */
function parsedUnpinned(text: string): string[] {
  return parsedUses(text).filter((v) => !/^[^@\s]+@[0-9a-f]{40}$/.test(v));
}

interface Step {
  run?: string;
  if?: unknown;
  shell?: unknown;
  "continue-on-error"?: unknown;
}
interface Defaults {
  defaults?: { run?: { shell?: unknown } };
}
interface Job extends Defaults {
  if?: unknown;
  "continue-on-error"?: unknown;
  steps?: Step[];
}

/** Why the audit step in `verify` would not block a merge, or [] when it would. */
function auditProblems(text: string): string[] {
  const doc = parse(text) as Defaults & { jobs?: Record<string, Job> };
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
  // A shell that ignores its script keeps the command text and runs nothing.
  if (step.shell !== undefined) problems.push("it sets a shell");
  if (job.defaults?.run?.shell !== undefined) {
    problems.push("the job sets a default shell");
  }
  if (doc.defaults?.run?.shell !== undefined) {
    problems.push("the workflow sets a default shell");
  }
  if (step["continue-on-error"] !== undefined) {
    problems.push("the step has continue-on-error");
  }
  // A required job skipped by its own condition reports as passing.
  if (job.if !== undefined) problems.push("the job has an if:");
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
 * Each item of the list at `keyPath`, with the comment written beside it. The
 * comment is read from the parsed item node, so a commented copy of the list
 * somewhere else in the file (inside a string, under another key) cannot
 * lend its reason to the real entry.
 */
function withReasons(
  text: string,
  keyPath: string[],
): { item: string; reason: string }[] {
  const list = parseDocument(text).getIn(keyPath, true);
  if (list === undefined) return [];
  if (!isSeq(list)) throw new Error(`${keyPath.join(".")} is not a list`);
  return list.items.map((node) => ({
    item: String(isScalar(node) ? node.value : node),
    reason: isScalar(node) ? ownLineComment(text, node) : "",
  }));
}

/** yaml also hands an item the comment lines below it; only its own line counts. */
function ownLineComment(text: string, node: Scalar): string {
  const comment = node.comment ?? "";
  if (node.range == null) return "";
  const end = text.indexOf("\n", node.range[0]);
  const line = text.slice(node.range[0], end === -1 ? undefined : end);
  return line.includes(`#${comment}`) ? comment.trim() : "";
}

const ignoreEntries = (text: string) =>
  withReasons(text, ["auditConfig", "ignoreGhsas"]);

const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;

function ignoreProblems(text: string): string[] {
  const doc = parse(text) as { auditConfig?: Record<string, unknown> };
  const problems = Object.keys(doc.auditConfig ?? {})
    .filter((k) => k !== "ignoreGhsas")
    .map((k) => `auditConfig.${k} ignores advisories with no reason rule`);
  const seen = new Set<string>();
  for (const { item: id, reason } of ignoreEntries(text)) {
    if (!GHSA.test(id)) problems.push(`${id} is not an advisory id`);
    if (seen.has(id)) problems.push(`${id} is listed twice`);
    seen.add(id);
    if (
      !/(?:^|[.!?]\s+)fixed in \S+ \d+\.\d+\.\d+$|\bno fix released as of \d{4}-\d{2}-\d{2}\b/i.test(
        reason,
      )
    ) {
      problems.push(
        `${id} has no reason naming the version that fixes it, or saying none is released`,
      );
    }
  }
  return problems;
}

/** pnpm also reads settings from the root manifest, where no rule here looks. */
function manifestProblems(json: string): string[] {
  const pnpm = (JSON.parse(json) as { pnpm?: Record<string, unknown> }).pnpm;
  return ["auditConfig", "minimumReleaseAge", "minimumReleaseAgeExclude"]
    .filter((k) => pnpm?.[k] !== undefined)
    .map((k) => `package.json sets pnpm.${k}`);
}

function releaseAgeProblems(text: string): string[] {
  const doc = parse(text) as { minimumReleaseAge?: unknown };
  const problems: string[] = [];
  if (doc.minimumReleaseAge !== 4320) {
    problems.push(`minimumReleaseAge is ${String(doc.minimumReleaseAge)}`);
  }
  for (const { item, reason } of withReasons(text, [
    "minimumReleaseAgeExclude",
  ])) {
    if (item.includes("*")) problems.push(`${item} excludes by wildcard`);
    if (reason === "") problems.push(`${item} is excluded with no reason`);
  }
  return problems;
}

/**
 * Packages the repository says must move only in a change of their own: the
 * genai uploader is pinned by gemini.test.ts, multer's fix changes how uploads
 * are received, prettier and pdfkit move the PDF layout digest, an orval bump
 * rewrites every generated client header, and react/react-dom are exact catalog
 * pins that must match each other. Inside the group, one red bump (a genai
 * release fails gemini.test.ts) holds back every other update.
 */
const DELIBERATE = [
  "@google/genai",
  "multer",
  "prettier",
  "pdfkit",
  "orval",
  "react",
  "react-dom",
];

/**
 * Dependabot puts a dependency in the FIRST group that matches it, so a group
 * added ahead of these (a catch-all, say) would take every update, excluded
 * ones included, while these still looked right. The set is pinned instead.
 */
const GROUPS: Record<string, string[]> = {
  npm: ["minor-patch", "react"],
  "github-actions": ["minor-patch"],
};

interface Update {
  "package-ecosystem"?: string;
  directory?: string;
  schedule?: { interval?: string };
  cooldown?: Record<string, unknown>;
  "open-pull-requests-limit"?: number;
  ignore?: unknown;
  allow?: unknown;
  "exclude-paths"?: unknown;
  groups?: Record<
    string,
    {
      "applies-to"?: string;
      "update-types"?: string[];
      patterns?: string[];
      "exclude-patterns"?: string[];
    }
  >;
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
    // Any other key (a per-semver period, include, exclude) narrows the cooldown.
    if (
      Object.keys(u.cooldown ?? {}).join() !== "default-days" ||
      u.cooldown?.["default-days"] !== 3
    ) {
      problems.push(`${ecosystem}: cooldown is not exactly 3 days`);
    }
    // Zero turns version updates off.
    const limit = u["open-pull-requests-limit"];
    if (limit !== undefined && !(limit > 0)) {
      problems.push(`${ecosystem}: open-pull-requests-limit is ${limit}`);
    }
    // Each of these narrows which dependencies are updated at all.
    for (const key of ["ignore", "allow", "exclude-paths"] as const) {
      if (u[key] !== undefined) problems.push(`${ecosystem}: has ${key}`);
    }
    if (Object.keys(u.groups ?? {}).join() !== GROUPS[ecosystem].join()) {
      problems.push(
        `${ecosystem}: groups are ${Object.keys(u.groups ?? {}).join()}`,
      );
    }
    const groups = Object.values(u.groups ?? {}).filter(
      (g) =>
        g["applies-to"] === "version-updates" &&
        [...(g["update-types"] ?? [])].sort().join() === "minor,patch",
    );
    if (groups.length === 0)
      problems.push(`${ecosystem}: minor and patch are not grouped`);
    if (groups.some((g) => g.patterns !== undefined)) {
      problems.push(`${ecosystem}: the minor and patch group is narrowed`);
    }
    if (ecosystem === "npm") {
      for (const name of DELIBERATE) {
        if (!groups.some((g) => g["exclude-patterns"]?.includes(name))) {
          problems.push(`npm: ${name} is not excluded from the group`);
        }
      }
      // Narrowed by update type or exclusion, the group splits the pair again.
      const paired = Object.values(u.groups ?? {}).some(
        (g) =>
          g.patterns?.includes("react") &&
          g.patterns.includes("react-dom") &&
          (g["applies-to"] ?? "version-updates") === "version-updates" &&
          g["update-types"] === undefined &&
          g["exclude-patterns"] === undefined,
      );
      if (!paired) problems.push("npm: react and react-dom are not grouped");
    }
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

  it("a pinned-looking line cannot disguise the reference that runs", () => {
    const disguised = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - name: |",
      `          uses: actions/checkout@${SHA} # v4.4.0`,
      '        "uses": actions/checkout@main',
    ].join("\n");
    expect(unpinned(disguised)).toEqual([]);
    expect(usesLines(disguised)).toHaveLength(parsedUsesCount(disguised));
    expect(parsedUnpinned(disguised)).toEqual(["actions/checkout@main"]);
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
    expect(
      auditProblems(base(`      - run: ${AUDIT}\n`, "    if: false\n")),
    ).not.toEqual([]);
    expect(
      auditProblems(
        `jobs:\n  verify:\n    steps:\n      - run: ${AUDIT}\n      - run: pnpm install --frozen-lockfile\n`,
      ),
    ).not.toEqual([]);
    expect(
      auditProblems(
        `jobs:\n  verify:\n    steps:\n      - run: pnpm install\n      - run: ${AUDIT}\n`,
      ),
    ).not.toEqual([]);
    expect(
      auditProblems(`jobs:\n  test:\n    steps:\n      - run: ${AUDIT}\n`),
    ).not.toEqual([]);
    // A shell that never runs the command keeps the command text intact.
    expect(
      auditProblems(
        base(`      - run: ${AUDIT}\n        shell: bash -c "exit 0" {0}\n`),
      ),
    ).not.toEqual([]);
    expect(
      auditProblems(
        base(
          `      - run: ${AUDIT}\n`,
          "    defaults:\n      run:\n        shell: 'true {0}'\n",
        ),
      ),
    ).not.toEqual([]);
    expect(
      auditProblems(
        `defaults:\n  run:\n    shell: 'true {0}'\n` +
          base(`      - run: ${AUDIT}\n`),
      ),
    ).not.toEqual([]);
  });

  it("an ignored advisory without a reason, or with a malformed id, is refused", () => {
    const ok = `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # fixed in sharp 0.35.4\n`;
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
    // Naming only the affected version is not naming the fix.
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # sharp 0.35.3, accepted\n`,
      ),
    ).not.toEqual([]);
    // An advisory with no fixed release yet can be accepted by saying so.
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # sharp, no fix released as of 2026-09-22; HEIF loader blocked\n`,
      ),
    ).toEqual([]);
    // Undated, so nothing says when to look again.
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # sharp, no fix released\n`,
      ),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # sharp, not fixed in sharp 0.35.4\n`,
      ),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # sharp, not yet fixed in sharp 0.35.4\n`,
      ),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # sharp. Fixed in sharp 0.35.4 only on Linux\n`,
      ),
    ).not.toEqual([]);
    expect(ignoreProblems("minimumReleaseAge: 4320\n")).toEqual([]);
    // A commented copy of the list inside a string is not the list pnpm reads.
    expect(
      ignoreProblems(
        `note: |\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # fixed in sharp 0.35.4\nauditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c\n`,
      ),
    ).not.toEqual([]);
    // A comment on the next line belongs to no entry, however it is indented.
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c\n      # fixed in sharp 0.35.4\n`,
      ),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-rgj7-g3m4-5g8c # later\n      # fixed in sharp 0.35.4\n`,
      ),
    ).not.toEqual([]);
    // Any other ignore list skips the reason rule entirely.
    expect(
      ignoreProblems(`auditConfig:\n  ignoreCves:\n    - CVE-2026-0001\n`),
    ).not.toEqual([]);
    expect(
      ignoreProblems(
        `auditConfig:\n  ignoreGhsas:\n    - GHSA-(rgj7 # fixed in sharp 0.35.4\n`,
      ),
    ).not.toEqual([]);
  });

  it("the root manifest cannot carry its own audit or age settings", () => {
    expect(manifestProblems(`{"name":"x"}`)).toEqual([]);
    expect(
      manifestProblems(`{"pnpm":{"auditConfig":{"ignoreCves":["CVE-1"]}}}`),
    ).not.toEqual([]);
    expect(manifestProblems(`{"pnpm":{"minimumReleaseAge":0}}`)).not.toEqual(
      [],
    );
  });

  it("a lower age, or an exclusion that is a wildcard or has no reason, is refused", () => {
    expect(releaseAgeProblems("minimumReleaseAge: 4320\n")).toEqual([]);
    expect(
      releaseAgeProblems(
        "minimumReleaseAge: 4320\nminimumReleaseAgeExclude:\n  - react # urgent fix, remove after 2026-10-01\n",
      ),
    ).toEqual([]);
    expect(releaseAgeProblems("minimumReleaseAge: 1440\n")).not.toEqual([]);
    expect(
      releaseAgeProblems(
        "minimumReleaseAge: 4320\nminimumReleaseAgeExclude:\n  - react\n",
      ),
    ).not.toEqual([]);
    expect(
      releaseAgeProblems(
        "minimumReleaseAge: 4320\nminimumReleaseAgeExclude:\n  - '@types/*' # noise\n",
      ),
    ).not.toEqual([]);
    // A reason on the same name in another list is not this entry's reason.
    expect(
      releaseAgeProblems(
        "onlyBuiltDependencies:\n  - esbuild # built\nminimumReleaseAge: 4320\nminimumReleaseAgeExclude:\n  - esbuild\n",
      ),
    ).not.toEqual([]);
    expect(
      releaseAgeProblems(
        "onlyBuiltDependencies:\n  - esbuild\nminimumReleaseAge: 4320\nminimumReleaseAgeExclude:\n  - esbuild # urgent fix, remove after 2026-10-01\n",
      ),
    ).toEqual([]);
  });

  it("every way of weakening the dependabot file is refused", () => {
    const committed = read(".github/dependabot.yml");
    expect(dependabotProblems(committed)).toEqual([]);
    expect(dependabotProblems("version: 2\nupdates: []\n")).toHaveLength(2);
    const mutants: [string, string][] = [
      ["version: 2", "version: 1"],
      ["interval: weekly", "interval: monthly"],
      ["default-days: 3", "default-days: 1"],
      ["default-days: 3", "default-days: 3\n      semver-patch-days: 0"],
      ["default-days: 3", "default-days: 3\n      exclude:\n        - '*'"],
      ["applies-to: version-updates", "applies-to: security-updates"],
      ["          - patch\n", ""],
      ["prefix: chore(deps)", "prefix: deps"],
      ["    schedule:", "    open-pull-requests-limit: 0\n    schedule:"],
      ['          - "@google/genai"\n', ""],
      [
        "    schedule:",
        '    ignore:\n      - dependency-name: "*"\n    schedule:',
      ],
      [
        "    schedule:",
        '    allow:\n      - dependency-name: "none"\n    schedule:',
      ],
      ["    schedule:", '    exclude-paths:\n      - "**"\n    schedule:'],
      [
        "    groups:\n",
        '    groups:\n      everything:\n        patterns:\n          - "*"\n',
      ],
      ["          - pdfkit\n", ""],
      ["          - orval\n", ""],
      [
        "        update-types:",
        "        patterns:\n          - none\n        update-types:",
      ],
      [
        "        patterns:\n          - react\n          - react-dom\n",
        "        patterns:\n          - react\n",
      ],
      [
        "        patterns:\n          - react\n",
        "        update-types:\n          - major\n        patterns:\n          - react\n",
      ],
      [
        "        patterns:\n          - react\n",
        "        exclude-patterns:\n          - react-dom\n        patterns:\n          - react\n",
      ],
      [
        "      react:\n        applies-to: version-updates",
        "      react:\n        applies-to: security-updates",
      ],
    ];
    for (const [from, to] of mutants) {
      const mutated = committed.replace(from, to);
      expect(mutated, `mutant did not apply: ${from}`).not.toBe(committed);
      expect(dependabotProblems(mutated), `${from} -> ${to}`).not.toEqual([]);
    }
  });
});

describe("the committed configuration", () => {
  const workflows = listTracked(repoRoot).filter((f) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f),
  );

  it("reads the workflows it is meant to read", () => {
    expect(workflows.length).toBeGreaterThan(0);
    const total = workflows.reduce((n, f) => n + usesLines(read(f)).length, 0);
    expect(total).toBeGreaterThan(0);
  });

  it.each(workflows)("%s pins every action to a commit", (file) => {
    const text = read(file);
    expect(unpinned(text)).toEqual([]);
    expect(parsedUnpinned(text)).toEqual([]);
    expect(usesLines(text)).toHaveLength(parsedUsesCount(text));
  });

  it("verify runs the audit, and nothing lets it pass while red", () => {
    expect(auditProblems(read(".github/workflows/ci.yml"))).toEqual([]);
  });

  it("every ignored advisory carries a reason naming its fix", () => {
    expect(ignoreProblems(read("pnpm-workspace.yaml"))).toEqual([]);
  });

  it("a release must be three days old before pnpm resolves to it", () => {
    expect(releaseAgeProblems(read("pnpm-workspace.yaml"))).toEqual([]);
    expect(manifestProblems(read("package.json"))).toEqual([]);
  });

  it("dependabot proposes grouped updates after a cooldown", () => {
    expect(dependabotProblems(read(".github/dependabot.yml"))).toEqual([]);
  });
});
