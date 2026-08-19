import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkWorkflow, main } from "./check-deploy-workflow.js";

/**
 * The gate that pins the permission split in the workflow that ships
 * production, tested in both directions.
 *
 * Asserting only that the committed file passes would be half a test: it goes
 * green for a gate that has been quietly weakened into accepting everything,
 * which is the failure mode this repository has already recorded more than once.
 * Every rule below therefore has a fixture that must FAIL it.
 */

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const COMMITTED = readFileSync(
  path.join(ROOT, ".github/workflows/deploy.yml"),
  "utf8",
);

/** A minimal workflow with the property intact, to mutate per case. */
const SOUND = `
name: Deploy
permissions:
  contents: read
jobs:
  deploy:
    if: github.ref == 'refs/heads/main'
    permissions:
      contents: read
    steps:
      - name: deploy
        env:
          RENDER_API_KEY: \${{ secrets.RENDER_API_KEY }}
        run: ./scripts/render-deploy.sh
  tag:
    needs: deploy
    if: always() && needs.deploy.result != 'skipped' && github.ref == 'refs/heads/main'
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - name: Name this release
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release-tag.mjs
`;

const rules = (source: string): string[] =>
  checkWorkflow(source).failures.map((f) => f.rule);

describe("the committed workflow", () => {
  it("passes", () => {
    const { failures, jobsChecked } = checkWorkflow(COMMITTED);
    expect(failures).toEqual([]);
    expect(jobsChecked).toBeGreaterThanOrEqual(2);
  });

  it("exits 0 as a process", () => {
    expect(main(ROOT, () => {})).toBe(0);
  });
});

describe("the fixture itself", () => {
  // Without this, every assertion below could be passing because the fixture is
  // broken in some unrelated way rather than because of the mutation.
  it("passes before anything is changed", () => {
    expect(rules(SOUND)).toEqual([]);
  });
});

describe("it catches the split being undone", () => {
  // THE PROPERTY. Giving the deploying job write access is the single change
  // this file exists to prevent, and it is a two-line edit.
  it("refuses write access on the job that holds the hosting key", () => {
    const broken = SOUND.replace(
      `  deploy:
    if: github.ref == 'refs/heads/main'
    permissions:
      contents: read`,
      `  deploy:
    if: github.ref == 'refs/heads/main'
    permissions:
      contents: write`,
    );
    expect(rules(broken)).toContain(
      "the deploying job cannot write to this repository",
    );
  });

  it("refuses a deploying job that inherits its permissions", () => {
    const broken = SOUND.replace(
      `  deploy:
    if: github.ref == 'refs/heads/main'
    permissions:
      contents: read
`,
      `  deploy:
    if: github.ref == 'refs/heads/main'
`,
    );
    expect(rules(broken)).toContain(
      "the deploying job states its own permissions",
    );
  });

  it("refuses extra scopes on the deploy job, not only write", () => {
    const broken = SOUND.replace(
      `    permissions:
      contents: read
    steps:
      - name: deploy`,
      `    permissions:
      contents: read
      packages: read
    steps:
      - name: deploy`,
    );
    expect(rules(broken)).toContain("the deploy job is read-only");
  });

  // A secret nested deeper than a top-level step key is still a secret in a job
  // that can write here, so the scan walks the whole structure.
  it("finds the hosting key however deeply it is nested", () => {
    const broken = SOUND.replace(
      `      - uses: actions/checkout@v4`,
      `      - name: sneaky
        with:
          args:
            - \${{ secrets.RENDER_API_KEY }}
      - uses: actions/checkout@v4`,
    );
    expect(rules(broken)).toContain("the tag job holds no other secret");
  });
});

describe("it catches the hosting key moving somewhere else", () => {
  // PROVEN BEFORE IT WAS FIXED: this exact workflow returned zero failures,
  // because the scan read `steps` only. A job-level env block holds the key
  // just as effectively and sits outside `steps`, so the gate that exists to
  // refuse the combination accepted it.
  it("refuses the hosting key in a job-level env, not only in a step", () => {
    const broken = SOUND.replace(
      `    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4`,
      `    permissions:
      contents: write
    env:
      RENDER_API_KEY: \${{ secrets.RENDER_API_KEY }}
    steps:
      - uses: actions/checkout@v4`,
    );
    const found = rules(broken);
    expect(found).toContain(
      "the deploying job cannot write to this repository",
    );
    expect(found).toContain("the tag job holds no other secret");
  });

  it("refuses the hosting key in a job-level env on the deploy job too", () => {
    const broken = SOUND.replace(
      `    permissions:
      contents: read
    steps:`,
      `    permissions:
      contents: write
    env:
      RENDER_API_KEY: \${{ secrets.RENDER_API_KEY }}
    steps:`,
    );
    // The fixture really did change, so a silently failed replacement cannot
    // make this pass by leaving a sound workflow in place.
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain(
      "the deploying job cannot write to this repository",
    );
  });
});

describe("it catches the deploy job losing its branch guard", () => {
  // `workflow_dispatch` lets the caller pick any ref, and the deploy pins the
  // host to that ref's commit. Without this condition the "Run workflow" button
  // is a one-click production release of whichever branch is selected.
  it("refuses a deploy job with no condition", () => {
    const broken = SOUND.replace(
      `  deploy:
    if: github.ref == 'refs/heads/main'
    permissions:`,
      `  deploy:
    if: always()
    permissions:`,
    );
    expect(rules(broken)).toContain(
      "the deploy job only runs on the default branch",
    );
  });

  it("accepts the committed spelling of the guard", () => {
    // The committed fixture already carries it, so this asserts the rule does
    // not fire on the shape the repository actually has.
    const withGuard = SOUND;
    expect(rules(withGuard)).not.toContain(
      "the deploy job only runs on the default branch",
    );
  });
});

describe("it catches the tag job losing its guards", () => {
  it("refuses a tag job that cannot write", () => {
    const broken = SOUND.replace(
      `    permissions:
      contents: write`,
      `    permissions:
      contents: read`,
    );
    expect(rules(broken)).toContain(
      "the tag job holds exactly the write it needs",
    );
  });

  it("refuses another secret in the tag job", () => {
    const broken = SOUND.replace(
      `          GITHUB_TOKEN: \${{ github.token }}`,
      `          GITHUB_TOKEN: \${{ github.token }}
          RENDER_API_KEY: \${{ secrets.RENDER_API_KEY }}`,
    );
    expect(rules(broken)).toContain("the tag job holds no other secret");
  });

  // `always()` alone fires when the deploy was skipped by its own branch guard,
  // which would try to name a deploy that never happened.
  it("refuses a condition with no skipped guard", () => {
    const broken = SOUND.replace(
      `    if: always() && needs.deploy.result != 'skipped' && github.ref == 'refs/heads/main'`,
      `    if: always() && github.ref == 'refs/heads/main'`,
    );
    expect(rules(broken)).toContain("the tag job skips when the deploy did");
  });

  it("refuses a tag job with no condition at all", () => {
    const broken = SOUND.replace(
      `    if: always() && needs.deploy.result != 'skipped' && github.ref == 'refs/heads/main'
`,
      ``,
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job skips when the deploy did");
  });

  // The checkout default is to persist credentials, and here the credential can
  // write. Deleting one line leaves it in the workspace.
  it("refuses a checkout that persists credentials", () => {
    const broken = SOUND.replace(
      `        with:
          persist-credentials: false`,
      ``,
    );
    expect(rules(broken)).toContain("the tag job leaves no credential behind");
  });

  it("refuses persist-credentials set to true outright", () => {
    const broken = SOUND.replace(
      `          persist-credentials: false`,
      `          persist-credentials: true`,
    );
    expect(rules(broken)).toContain("the tag job leaves no credential behind");
  });

  it("refuses a tag job that never checks out", () => {
    const broken = SOUND.replace(
      `      - uses: actions/checkout@v4
        with:
          persist-credentials: false
`,
      ``,
    );
    expect(rules(broken)).toContain("the tag job checks out");
  });
});

describe("it notices a job going missing", () => {
  it.each([["deploy"], ["tag"]])(
    "refuses a workflow with no %s job",
    (name) => {
      const broken = SOUND.replace(
        new RegExp(`\\n  ${name}:[\\s\\S]*?(?=\\n  [a-z]+:|$)`),
        "",
      );
      expect(rules(broken)).toContain("both jobs exist");
    },
  );
});

describe("a condition cannot satisfy the rule by inverting it", () => {
  // BOTH of these rules used to be substring checks, and both accepted the
  // expression that DISABLES them: `github.ref != 'refs/heads/main'` contains
  // `refs/heads/main`, and `needs.deploy.result == 'skipped'` contains
  // `skipped`. The branch guard is the worse one, because it is the only thing
  // between a manual run on a feature branch and a production release.
  // (review: adversarial pass)
  it("refuses an INVERTED branch guard on the deploy job", () => {
    const broken = SOUND.replace(
      "github.ref == 'refs/heads/main'\n    permissions:\n      contents: read",
      "github.ref != 'refs/heads/main'\n    permissions:\n      contents: read",
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain(
      "the deploy job only runs on the default branch",
    );
  });

  it("refuses an INVERTED skipped guard on the tag job", () => {
    const broken = SOUND.replace(
      "needs.deploy.result != 'skipped'",
      "needs.deploy.result == 'skipped'",
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job skips when the deploy did");
  });

  // Reformatting must not defeat it either, in the other direction: the real
  // file may gain or lose spaces and stay correct.
  it("accepts the guards written with different spacing", () => {
    const respaced = SOUND.replace(
      "needs.deploy.result != 'skipped'",
      "needs.deploy.result   !=   'skipped'",
    );
    // A no-op replace would make this pass vacuously, which is the same trap
    // already guarded against in the fixtures above. (review: CodeRabbit)
    expect(respaced).not.toBe(SOUND);
    expect(rules(respaced)).not.toContain(
      "the tag job skips when the deploy did",
    );
  });
});

describe("the tag job's other invariants", () => {
  // Deleting one line would run this job in PARALLEL with the deploy, which
  // makes every guard above vacuous, and nothing read it.
  it("refuses a tag job that does not wait for the deploy", () => {
    const broken = SOUND.replace("    needs: deploy\n", "");
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job waits for the deploy");
  });

  it("refuses a tag job with no branch guard of its own", () => {
    const broken = SOUND.replace(
      " && github.ref == 'refs/heads/main'\n    permissions:\n      contents: write",
      "\n    permissions:\n      contents: write",
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job states its own branch guard");
  });

  // EXACTLY contents: write. The earlier rule asked only whether it was among
  // the entries, so a materially wider posture on the one job that can write
  // here read as sound.
  it("refuses extra write scopes alongside contents", () => {
    const broken = SOUND.replace(
      `    permissions:
      contents: write`,
      `    permissions:
      contents: write
      id-token: write`,
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain(
      "the tag job holds exactly the write it needs",
    );
  });

  // A second checkout with the defaults leaves a write-scoped credential in the
  // workspace, which is the thing the rule is named for. `find` could not see
  // it: first match wins.
  it("refuses a SECOND checkout that persists credentials", () => {
    const broken = SOUND.replace(
      `      - name: Name this release
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release-tag.mjs`,
      `      - uses: actions/checkout@v4
      - name: Name this release
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release-tag.mjs`,
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job leaves no credential behind");
  });

  it("refuses a tag job that never runs the release script", () => {
    const broken = SOUND.replace(
      `      - name: Name this release
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release-tag.mjs`,
      "      - run: echo nothing",
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job runs the release script");
  });

  // Installing dependencies runs their lifecycle scripts, in the one job that
  // holds write access to this repository. The documentation claimed this was
  // enforced before anything enforced it.
  it.each([
    ["      - run: pnpm install --frozen-lockfile"],
    ["      - run: pnpm i --frozen-lockfile"],
    ["      - run: npm i"],
    ["      - run: yarn add something"],
    ["      - run: corepack enable"],
    ["      - uses: pnpm/action-setup@v4"],
    ["      - run: npm ci"],
  ])("refuses %s in the tag job", (step) => {
    const broken = SOUND.replace(
      `      - name: Name this release
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release-tag.mjs`,
      `${step}\n      - name: Name this release
        env:
          GITHUB_TOKEN: \${{ github.token }}
        run: node scripts/release-tag.mjs`,
    );
    expect(broken).not.toBe(SOUND);
    expect(rules(broken)).toContain("the tag job installs nothing");
  });
});

describe("a run that checked nothing is not a pass", () => {
  // The failure this whole class of gate keeps repeating: reading nothing and
  // exiting 0, which is indistinguishable from having proven everything.
  it("exits 2 when the file cannot be read", () => {
    expect(main(path.join(ROOT, "no-such-directory"), () => {})).toBe(2);
  });

  it("reports zero jobs checked for a workflow with none", () => {
    const { jobsChecked, failures } = checkWorkflow("name: Deploy\n");
    expect(jobsChecked).toBe(0);
    expect(failures.map((f) => f.rule)).toContain("has jobs");
  });

  it("reports zero jobs checked for something that is not YAML", () => {
    const { jobsChecked } = checkWorkflow("jobs: [unclosed\n  - {");
    expect(jobsChecked).toBe(0);
  });

  // THE SECOND EXIT-2 PATH, which the file-missing test does not reach. Found
  // by mutation: turning this branch into a 0 left all twenty assertions green,
  // because one test called `checkWorkflow` directly and the other exercised
  // the unreadable-file branch instead. A gate that reads a real file, finds no
  // jobs in it, and reports success is the precise failure this file exists to
  // prevent, so it needs a fixture that goes all the way through `main`.
  it("exits 2 when the file is readable but declares no jobs", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deploy-workflow-gate-"));
    try {
      mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
      writeFileSync(
        path.join(dir, ".github/workflows/deploy.yml"),
        "name: Deploy\npermissions:\n  contents: read\n",
      );
      const messages: string[] = [];
      expect(main(dir, (m) => messages.push(m))).toBe(2);
      expect(messages.join("\n")).toContain("examined no jobs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 1, not 2, when it read jobs and found a real problem", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deploy-workflow-gate-"));
    try {
      mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
      writeFileSync(
        path.join(dir, ".github/workflows/deploy.yml"),
        SOUND.replace(
          `    permissions:
      contents: read
    steps:`,
          `    permissions:
      contents: write
    steps:`,
        ),
      );
      expect(main(dir, () => {})).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes nothing-checked from a real failure", () => {
    // Exit 1 is "read the file, found a problem". Exit 2 is "could not check".
    // Collapsing them loses the only signal that separates a broken gate from a
    // broken workflow.
    const messages: string[] = [];
    expect(
      main(path.join(ROOT, "no-such-directory"), (m) => messages.push(m)),
    ).toBe(2);
    expect(messages.join("\n")).toContain("could not read");
  });
});
