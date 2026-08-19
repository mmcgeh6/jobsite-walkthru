/**
 * Pins the invariants of the workflow that ships production.
 *
 * `deploy.yml` now carries a security property that lives entirely in YAML: the
 * job holding a key with full access to the hosting account has read-only
 * access to this repository, and a SEPARATE job holds the write access needed
 * to name a release. Nothing in a compiler or a test suite can see that. Two
 * deleted lines would combine them, and every other check would stay green.
 *
 * This repository does not leave invariants like that unpinned: the hosting
 * configuration, the formatting exemptions and the migration journal each have
 * a check for the same reason.
 *
 * It reads the FILE only. Whether the live workflow permissions match what a
 * repository or organisation owner allows is a different question, answered
 * from the settings, and a green run here is not proof of it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { isMainModule } from "./is-main-module.js";

const WORKFLOW = ".github/workflows/deploy.yml";

/** The key whose exposure the split exists to bound. */
const HOSTING_SECRET = "RENDER_API_KEY";

export interface Failure {
  readonly rule: string;
  readonly detail: string;
}

interface Job {
  readonly permissions?: unknown;
  readonly steps?: unknown;
  readonly if?: unknown;
  readonly needs?: unknown;
}

/** Every string anywhere inside a value, so a secret cannot hide in nesting. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) strings(item, out);
  }
  return out;
}

/**
 * An expression with every space removed, so a comparison cannot be defeated by
 * reformatting.
 *
 * SUBSTRING CHECKS ON A CONDITION ARE NOT ENOUGH, and both rules below used to
 * be one. `github.ref != 'refs/heads/main'` contains the string
 * `refs/heads/main`, so the check that exists to require the guard was
 * satisfied by the expression that INVERTS it. Same for the skipped guard.
 * Comparing normalised text against the exact expected expression is what
 * closes that. (review: adversarial pass)
 */
function tight(expression: unknown): string {
  return String(expression ?? "").replace(/\s+/g, "");
}

function permissionEntries(permissions: unknown): [string, string][] {
  if (permissions === null || typeof permissions !== "object") return [];
  return Object.entries(permissions as Record<string, unknown>).map(
    ([scope, level]) => [scope, String(level)],
  );
}

/**
 * Checks one parsed workflow. Returns the failures, and the number of jobs it
 * actually examined, because a run that examined none must not report success.
 */
export function checkWorkflow(source: string): {
  failures: Failure[];
  jobsChecked: number;
} {
  const failures: Failure[] = [];
  const add = (rule: string, detail: string): void => {
    failures.push({ rule, detail });
  };

  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch (err) {
    return {
      failures: [
        {
          rule: "parses",
          detail: `could not parse: ${(err as Error).message}`,
        },
      ],
      jobsChecked: 0,
    };
  }

  const jobsValue = (parsed as { jobs?: unknown } | null)?.jobs;
  if (jobsValue === null || typeof jobsValue !== "object") {
    return {
      failures: [{ rule: "has jobs", detail: "the workflow declares no jobs" }],
      jobsChecked: 0,
    };
  }
  const jobs = jobsValue as Record<string, Job>;
  const names = Object.keys(jobs);

  // WORKFLOW-LEVEL `env` IS INHERITED BY EVERY JOB, and lives outside every
  // job object, so scanning jobs alone missed it entirely. One `env:` block at
  // the top would hand the hosting key to the job that can write here, with
  // the gate reporting nothing. This is the same bypass as the job-level one
  // found a commit earlier, one level further up. (review: codex)
  const workflowEnv = (parsed as { env?: unknown } | null)?.env;
  if (strings(workflowEnv).some((text) => text.includes(HOSTING_SECRET))) {
    add(
      "the hosting key is scoped to the job that deploys",
      `${HOSTING_SECRET} is declared at workflow level, where every job inherits it`,
    );
  }
  const workflowSecrets = strings(workflowEnv).flatMap((text) => [
    ...text.matchAll(/secrets[.[]/g),
  ]);
  if (workflowSecrets.length > 0) {
    add(
      "no secret is declared workflow-wide",
      "a secret is declared at workflow level, where every job inherits it",
    );
  }

  for (const required of ["deploy", "tag"]) {
    if (!names.includes(required)) {
      add("both jobs exist", `there is no job named ${required}`);
    }
  }

  for (const [name, job] of Object.entries(jobs)) {
    const entries = permissionEntries(job?.permissions);
    // THE WHOLE JOB, not only its steps. A job-level `env:` block holds a
    // secret just as effectively as a step-level one and does not live under
    // `steps`, so a scan of `steps` alone accepted the exact arrangement this
    // file exists to refuse. Proven before it was fixed: a workflow with the
    // hosting key in `jobs.tag.env` and `contents: write` on that same job
    // returned zero failures. (review: CodeRabbit)
    const holdsHostingKey = strings(job).some((text) =>
      text.includes(HOSTING_SECRET),
    );
    const writes = entries.filter(([, level]) => level === "write");

    // The property itself. A job that can deploy must not be able to write to
    // this repository, whatever else changes around it.
    if (holdsHostingKey && writes.length > 0) {
      add(
        "the deploying job cannot write to this repository",
        `job ${name} carries ${HOSTING_SECRET} and also ${writes
          .map(([scope]) => scope)
          .join(", ")}: write`,
      );
    }

    // Stated on the job rather than inherited, so raising the workflow default
    // later cannot quietly widen it.
    if (holdsHostingKey && entries.length === 0) {
      add(
        "the deploying job states its own permissions",
        `job ${name} carries ${HOSTING_SECRET} and inherits its permissions`,
      );
    }
  }

  const deploy = jobs["deploy"];
  if (deploy !== undefined) {
    const entries = permissionEntries(deploy.permissions);
    const isReadOnly =
      entries.length === 1 &&
      entries[0]?.[0] === "contents" &&
      entries[0]?.[1] === "read";
    if (!isReadOnly) {
      add(
        "the deploy job is read-only",
        `expected exactly contents: read, found ${JSON.stringify(deploy.permissions)}`,
      );
    }
  }

  if (deploy !== undefined) {
    // The guard that stops a manual run on a feature branch from shipping to
    // production. `workflow_dispatch` lets the caller pick any ref and the
    // deploy pins the host to that ref's commit, so without this the "Run
    // workflow" button is a one-click production release of whatever branch is
    // selected. It lives in the same file as the permission split and is just
    // as invisible to every other check. (review: CodeRabbit)
    // EQUALS, not contains. Three passes of review landed on this same rule and
    // the first two fixes were both too weak: a substring check accepted the
    // INVERSION (`!=`), and requiring the exact text as a SUBSTRING still
    // accepted the NULLIFICATION, because
    // `github.ref == 'refs/heads/main' || true` contains it and is always true.
    // A condition is only safe if the whole expression is one of the accepted
    // forms.
    const guard = tight(deploy.if);
    const wanted = [
      "github.ref=='refs/heads/main'",
      'github.ref=="refs/heads/main"',
      "${{github.ref=='refs/heads/main'}}",
      '${{github.ref=="refs/heads/main"}}',
    ];
    if (!wanted.includes(guard)) {
      add(
        "the deploy job only runs on the default branch",
        `expected github.ref == 'refs/heads/main', found ${String(deploy.if ?? "(absent)")}`,
      );
    }
  }

  const tag = jobs["tag"];
  if (tag !== undefined) {
    // EXACTLY contents: write, matching the strictness already applied to the
    // deploy job. The earlier version asked only whether contents: write was
    // among the entries, so `id-token: write` and `packages: write` alongside
    // it read as sound. A materially wider posture on the one job that can
    // write here is the thing this file is for.
    const entries = permissionEntries(tag.permissions);
    const isWriteOnly =
      entries.length === 1 &&
      entries[0]?.[0] === "contents" &&
      entries[0]?.[1] === "write";
    if (!isWriteOnly) {
      add(
        "the tag job holds exactly the write it needs",
        `expected exactly contents: write, found ${JSON.stringify(tag.permissions ?? null)}`,
      );
    }

    // It should hold nothing but the workflow's own token. A secret appearing
    // here is a secret in a job that can write to this repository.
    // ANY reference to the secrets context, in EITHER syntax. The dotted form
    // was all the earlier rule knew, so `secrets["EXTRA_SECRET"]` walked past
    // it. The allowance for GITHUB_TOKEN went with it: this job takes the
    // workflow token from `github.token`, which is not the secrets context at
    // all, so the correct rule is that it reaches for no secret whatsoever.
    // (review: codex)
    const secretRefs = strings(tag).flatMap((text) => [
      ...text.matchAll(
        /secrets\s*(?:\.\s*([A-Za-z0-9_-]+)|\[\s*['"]([^'"]+)['"]\s*\])/g,
      ),
    ]);
    if (secretRefs.length > 0) {
      const named = [...new Set(secretRefs.map((m) => m[1] ?? m[2]))];
      add(
        "the tag job holds no secret at all",
        `the tag job reaches into the secrets context for ${named.join(", ")}; it should use github.token`,
      );
    }

    // `always()` without this guard tries to name a deploy that was skipped.
    // The comparison is against the exact expression, not a substring: the
    // INVERSION, `needs.deploy.result == 'skipped'`, also contains the word.
    // The WHOLE expression, for the reason spelled out on the deploy guard
    // above: appending `|| true` to a condition that contains every required
    // clause makes the condition always true, and a contains-check cannot see
    // that. Both the skipped guard and the branch guard are checked here at
    // once, because they are one expression.
    const condition = tight(tag.if);
    const quotes = ["'", '"'];
    const wantedConditions = quotes.flatMap((q) =>
      quotes.flatMap((r) => {
        const body = `always()&&needs.deploy.result!=${q}skipped${q}&&github.ref==${r}refs/heads/main${r}`;
        return [body, `\${{${body}}}`];
      }),
    );
    if (!wantedConditions.includes(condition)) {
      add(
        "the tag job runs only after a real deploy on the default branch",
        `expected always() && needs.deploy.result != 'skipped' && github.ref == 'refs/heads/main', found ${String(tag.if ?? "(absent)")}`,
      );
    }

    // `needs: deploy` is what makes every guard above mean anything. Deleting
    // that one line would run this job in PARALLEL with the deploy and make the
    // skipped guard vacuous, and nothing read it.
    const needs = Array.isArray(tag.needs)
      ? tag.needs.map(String)
      : [String(tag.needs ?? "")];
    if (!needs.includes("deploy")) {
      add(
        "the tag job waits for the deploy",
        `expected needs to include deploy, found ${JSON.stringify(tag.needs ?? null)}`,
      );
    }

    // The default is to persist credentials, and in THIS job the credential can
    // write. Anything less explicit leaves it in the workspace.
    // EVERY checkout, not the first one that matches. A second checkout with
    // the default settings leaves a write-scoped credential in the workspace,
    // which is precisely what this rule is named for, and `find` could not see
    // it. Measured before the fix: a tag job with a sound checkout followed by
    // a bare one passed.
    const steps = Array.isArray(tag.steps) ? tag.steps : [];
    const checkouts = steps.filter(
      (step) =>
        step !== null &&
        typeof step === "object" &&
        String((step as { uses?: unknown }).uses ?? "").startsWith(
          "actions/checkout",
        ),
    ) as { with?: Record<string, unknown> }[];
    if (checkouts.length === 0) {
      add("the tag job checks out", "no checkout step found in the tag job");
    }
    for (const [index, checkout] of checkouts.entries()) {
      if (String(checkout.with?.["persist-credentials"]) !== "false") {
        add(
          "the tag job leaves no credential behind",
          `checkout ${index + 1} of ${checkouts.length} does not set persist-credentials: false`,
        );
      }
    }

    // The job must actually do the thing it is named for, and must not install
    // dependencies while holding write access: installing runs their lifecycle
    // scripts. Both were claimed in the documentation and enforced nowhere.
    // An EXACT command on some step, not the script name appearing anywhere.
    // `echo scripts/release-tag.mjs` satisfied a contains-check while running
    // nothing, and `npm --prefix scripts install` satisfied the install rule's
    // blind spot in the other direction. Requiring the exact command removes
    // both, and removes the need to enumerate every spelling of an installer.
    const RELEASE_COMMAND = "node scripts/release-tag.mjs";
    const commands = (Array.isArray(tag.steps) ? tag.steps : [])
      .filter((step) => step !== null && typeof step === "object")
      .map((step) => String((step as { run?: unknown }).run ?? "").trim())
      .filter((command) => command !== "");
    if (!commands.includes(RELEASE_COMMAND)) {
      add(
        "the tag job runs the release script",
        `expected a step whose whole command is "${RELEASE_COMMAND}", found ${JSON.stringify(commands)}`,
      );
    }

    // Every OTHER command is refused outright. An allowlist rather than a
    // denylist of installer spellings, because a denylist is a guess about
    // what somebody will type and this job should be running one thing.
    const stray = commands.filter((command) => command !== RELEASE_COMMAND);
    if (stray.length > 0) {
      add(
        "the tag job runs nothing else",
        `the tag job also runs ${JSON.stringify(stray)}; the job that can write here runs one command`,
      );
    }

    // And uses only the actions it needs, for the same reason.
    const ALLOWED_ACTIONS = ["actions/checkout", "actions/setup-node"];
    const uses = (Array.isArray(tag.steps) ? tag.steps : [])
      .filter((step) => step !== null && typeof step === "object")
      .map((step) => String((step as { uses?: unknown }).uses ?? ""))
      .filter((action) => action !== "");
    const unexpected = uses.filter(
      (action) =>
        !ALLOWED_ACTIONS.some((allowed) => action.startsWith(allowed)),
    );
    if (unexpected.length > 0) {
      add(
        "the tag job uses only the actions it needs",
        `unexpected action(s) in the tag job: ${unexpected.join(", ")}`,
      );
    }
  }

  return { failures, jobsChecked: names.length };
}

export function main(repoRoot: string, log = console.log): number {
  let source: string;
  try {
    source = readFileSync(path.join(repoRoot, WORKFLOW), "utf8");
  } catch (err) {
    log(`check-deploy-workflow: could not read ${WORKFLOW}: ${String(err)}`);
    return 2;
  }

  const { failures, jobsChecked } = checkWorkflow(source);

  // FAILS OPEN IS THE TRAP HERE. A run that examined no jobs has proven
  // nothing, and reporting success would be indistinguishable from a run that
  // proved everything. Exit 2 means "nothing was checked", which is neither a
  // pass nor an ordinary failure.
  if (jobsChecked === 0) {
    log(
      "check-deploy-workflow: examined no jobs at all, so nothing was checked",
    );
    for (const failure of failures) log(`  ${failure.rule}: ${failure.detail}`);
    return 2;
  }

  if (failures.length > 0) {
    log(`check-deploy-workflow: ${failures.length} problem(s) in ${WORKFLOW}`);
    for (const failure of failures) log(`  ${failure.rule}: ${failure.detail}`);
    return 1;
  }

  log(
    `check-deploy-workflow: the deploy job is read-only, the tag job holds the ` +
      `write permission alone, and neither holds the other's credential ` +
      `(${jobsChecked} jobs read).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
  );
}
