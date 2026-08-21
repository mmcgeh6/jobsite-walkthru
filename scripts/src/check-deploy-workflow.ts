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

/**
 * The step that refuses to ship a commit that is no longer the tip.
 *
 * Compared as a WHOLE command, like the release command below, for the reason
 * written on that one: anything appended to it wins.
 */
const GUARD_COMMAND = "node scripts/deploy-commit-guard.mjs";

/**
 * This gate, run by the deploy job itself.
 *
 * A pull request is gated on it; a direct push to the default branch is gated
 * on nothing. Running it there is what makes every rule in this file apply to
 * the file that is about to execute.
 */
const SELF_CHECK_COMMAND =
  "pnpm --filter @workspace/scripts run check:deploy-workflow";

/**
 * What actually changes the hosting service, and with which argument.
 *
 * VERBATIM COPIES of the `run:` lines in the workflow, and the same three
 * literals appear a third time in the `SOUND` fixture of this file's test. That
 * is deliberate: exactness is what makes the rules unbypassable. The cost is
 * that a legitimate workflow edit, adding a flag, renaming a script, or turning
 * a `run:` into a multi-line block, has to change this file and that fixture
 * too, and a multi-line block will not match at all. Say so here rather than
 * leaving the next person to discover it as a red required check.
 */
const DEPLOY_SCRIPT = "scripts/render-deploy.sh";

/**
 * Environment names that change what the guard believes or how long it waits.
 *
 * The api base decides which host it trusts to answer "you are the branch", and
 * the tunables decide whether a comparison gets a chance to finish at all.
 */
const SENSITIVE_GUARD_ENV = /^(GITHUB_API_URL|DEPLOY_GUARD_)/;

/**
 * The one other step allowed to hold the hosting key.
 *
 * It reads the key only to fail immediately on a missing secret, rather than
 * several minutes later inside a request that 401s, and it never spends it.
 */
const CREDENTIAL_PREFLIGHT = `if [ -z "$RENDER_API_KEY" ]; then
  echo "::error::RENDER_API_KEY repository secret is not set. Add it in Settings > Secrets and variables > Actions."
  exit 1
fi`;
const EXPECTED_DEPLOYS = [
  './scripts/render-deploy.sh "$API_SERVICE_ID" api "$GITHUB_SHA"',
  './scripts/render-deploy.sh "$WEB_SERVICE_ID" web "$GITHUB_SHA"',
];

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

/**
 * Whether a value reaches for the secrets context.
 *
 * THE CONTEXT ITSELF, not only a property of it. `secrets.` and `secrets[` were
 * the two spellings an earlier version knew, and `${{ toJSON(secrets) }}`
 * evaluates to every secret at once while matching neither. Requiring the
 * expression delimiter alongside the word is what keeps the looser match from
 * firing on prose that merely contains it. (review: codex)
 */
function referencesSecrets(text: string): boolean {
  // CASE-INSENSITIVE. Actions context names, expression functions and string
  // comparisons are all case-insensitive, so `${{ toJSON(SECRETS) }}` and
  // `${{ Secrets.X }}` evaluate exactly like the lower-case spellings while a
  // case-sensitive pattern reports clean. (review: CodeRabbit)
  return text.includes("${{") && /\bsecrets\b/i.test(text);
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
  if (strings(workflowEnv).some(referencesSecrets)) {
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

    // A JOB-LEVEL env BLOCK IS THE WHOLE JOB'S ENVIRONMENT, including
    // `pnpm install`, which runs dependency lifecycle scripts, plus the test
    // run and the build. The deploy job's own comment scopes the hosting key to
    // the deploy steps for exactly that reason, and the workflow-level scan
    // above refuses the same thing one level up, but nothing refused it at job
    // level for any secret other than the hosting key. (review: security)
    const jobEnv = (job as { env?: unknown })?.env;
    if (strings(jobEnv).some(referencesSecrets)) {
      add(
        "no secret is declared job-wide",
        `job ${name} declares a secret at job level, where every step inherits it, including the dependency install`,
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

    // THE FRESHNESS GUARD, and the rules below are all about the ways a step
    // can be present and do nothing. The deploy pins Render to $GITHUB_SHA,
    // which is fixed when the run is created, so a re-run of an older run ships
    // that commit unless something refuses first. That refusal is one step in
    // this file, and "a step named like this exists" is satisfied by a step
    // that cannot fail.
    const deploySteps = (
      Array.isArray(deploy.steps) ? deploy.steps : []
    ).filter((step) => step !== null && typeof step === "object") as Record<
      string,
      unknown
    >[];
    const command = (step: Record<string, unknown>): string =>
      String(step["run"] ?? "").trim();

    // EXACTLY ONE, and its whole command compared against the literal. Not a
    // substring: `node scripts/deploy-commit-guard.mjs || true` contains the
    // command and always succeeds, which is the same bypass the branch guard
    // above already paid for twice. Not the step NAME either, because a rename
    // is free and this rule would not notice.
    const guardIndexes = deploySteps
      .map((step, index) => (command(step) === GUARD_COMMAND ? index : -1))
      .filter((index) => index >= 0);
    if (guardIndexes.length !== 1) {
      add(
        "the deploy job refuses a superseded commit",
        `expected exactly one step whose whole command is "${GUARD_COMMAND}", found ${guardIndexes.length}`,
      );
    }

    // The deploy commands, also whole and also exact. Without this the guard
    // could go on validating $GITHUB_SHA while the deploy below was changed to
    // pin something else, and the guard would be checking a value nothing
    // ships. Same class as the rule above: correct today, silently pointless
    // after one edit.
    const deployIndexes = deploySteps
      .map((step, index) =>
        command(step).includes(DEPLOY_SCRIPT) ? index : -1,
      )
      .filter((index) => index >= 0);
    const deployCommands = deployIndexes.map((index) =>
      command(deploySteps[index] as Record<string, unknown>),
    );
    // THE WHOLE SET, IN ORDER, not "the expected ones are present". A subset
    // check passes on a workflow that keeps both expected commands and ADDS a
    // third call pinning something else, which redeploys or re-migrates a
    // commit this guard never validated. The tag job below already refuses
    // stray commands for the same reason; leaving the two jobs asymmetric here
    // was an omission rather than a decision. (review: codex, maintainability)
    const sameDeploys =
      deployCommands.length === EXPECTED_DEPLOYS.length &&
      deployCommands.every((found, index) => found === EXPECTED_DEPLOYS[index]);
    if (!sameDeploys) {
      add(
        "the deploy job deploys the commit the guard checked",
        `expected exactly ${JSON.stringify(EXPECTED_DEPLOYS)}, found ${JSON.stringify(deployCommands)}`,
      );
    }

    // F3: THIS GATE'S OWN STEP. The deploy job runs it because a direct push to
    // the default branch is gated on nothing, which is the one path where the
    // guard could be deleted and shipped before anything said so. Deleting that
    // step left everything green, so the step that exists to catch a deletion
    // was itself deletable. Before the guard, so a bad workflow is refused
    // before anything is compared.
    const selfCheckAt = deploySteps.findIndex(
      (step) => command(step) === SELF_CHECK_COMMAND,
    );
    if (selfCheckAt < 0) {
      add(
        "the deploy job checks this workflow before trusting it",
        `expected a step whose whole command is "${SELF_CHECK_COMMAND}"`,
      );
    } else if (guardIndexes.length === 1 && selfCheckAt > guardIndexes[0]!) {
      add(
        "the deploy job checks this workflow before trusting it",
        `it runs at step ${selfCheckAt + 1}, after the guard at step ${guardIndexes[0]! + 1}`,
      );
    }

    // AND BEFORE EVERY STEP THAT HOLDS THE HOSTING KEY. Before the guard is not
    // enough: the credential preflight held the key at step 1 while this check
    // reported at step 8, so a tampered preflight ran with the credential in
    // scope and the check that would have caught it had not happened yet.
    // (review: CodeRabbit)
    if (selfCheckAt >= 0) {
      const early = deploySteps
        .map((step, index) =>
          index < selfCheckAt &&
          strings(step).some(
            (text) => text.includes(HOSTING_SECRET) || referencesSecrets(text),
          )
            ? index + 1
            : 0,
        )
        .filter((position) => position > 0);
      if (early.length > 0) {
        add(
          "nothing holds the hosting key before this workflow is checked",
          `step(s) ${early.join(", ")} hold ${HOSTING_SECRET} before the self-check at step ${selfCheckAt + 1}`,
        );
      }
    }

    // EVERY STEP WHOSE EXECUTION IS NOT OPTIONAL, in one loop.
    //
    // Three separate rules used to say this about three separate steps, and
    // each was added only after somebody found the bypass on that particular
    // one: a condition, a `continue-on-error`, or a shell that exits without
    // running the command leaves the command text and the position untouched,
    // so every check keyed on those still passes.
    //
    // The deploy steps are the worst case. The guard refuses, its step goes
    // red, and the deploy runs anyway with its migration, so the run reads as
    // failed rather than as having shipped the wrong commit. But the guard and
    // this file's own self-check are the same shape, and enumerating them one
    // at a time is how the third one got missed.
    const preflightAt = deploySteps.findIndex(
      (step) => command(step) === CREDENTIAL_PREFLIGHT,
    );
    const mustRun: [string, number[]][] = [
      ["the guard", guardIndexes],
      ["a deploy", deployIndexes],
      ["the workflow self-check", selfCheckAt >= 0 ? [selfCheckAt] : []],
      // The preflight holds the hosting key and is allowed to only because its
      // command is pinned. A shell override that ignores `{0}` runs something
      // else entirely with that key in scope, before the guard, while the
      // pinned text sits there unchanged. (review: codex)
      ["the credential preflight", preflightAt >= 0 ? [preflightAt] : []],
    ];
    for (const [what, indexes] of mustRun) {
      for (const index of indexes) {
        const step = deploySteps[index] as Record<string, unknown>;
        for (const key of ["if", "continue-on-error", "shell"]) {
          if (step[key] !== undefined) {
            add(
              "nothing makes a required step optional",
              `${what} step (${index + 1}) sets ${key}: ${String(step[key])}, so it can be skipped or its failure ignored`,
            );
          }
        }
      }
    }

    if (guardIndexes.length === 1 && deployIndexes.length > 0) {
      // IMMEDIATELY BEFORE THE FIRST ONE, and before every one of them.
      //
      // Two separate rules, because each catches something the other cannot.
      // "Before every deploy" alone accepts a guard wedged between the API
      // deploy and the static site deploy, which is after production has
      // already changed. "Immediately before the first" alone would accept a
      // guard that runs first and then a stray deploy earlier in a later
      // reordering. Adjacency is the one the window depends on: any step
      // inserted between the answer and the deploy widens the gap in which the
      // branch can advance, and this file and CLAUDE.md both promise it is
      // seconds. (review: codex)
      const guardAt = guardIndexes[0] as number;
      const firstDeploy = Math.min(...deployIndexes);
      if (firstDeploy !== guardAt + 1) {
        add(
          "nothing runs between the guard and the deploy",
          `the guard is step ${guardAt + 1} and the first deploy is step ${firstDeploy + 1}; they must be adjacent`,
        );
      }
      const early = deployIndexes.filter((index) => index < guardAt);
      if (early.length > 0) {
        add(
          "nothing reaches the hosting service before the guard",
          `${early.length} deploy step(s) run before the guard at step ${guardAt + 1}`,
        );
      }
    }

    for (const index of guardIndexes) {
      const step = deploySteps[index] as Record<string, unknown>;
      // It reads a branch through the API, so it needs the workflow token, and
      // it must take it from `github.token` rather than the secrets context:
      // this is the job holding the hosting key, and the whole file is about
      // what that job is allowed to hold.
      //
      // THE ENV ENTRY, not any string in the step. An earlier version asked
      // whether `github.token` appeared anywhere inside the step, and
      // `strings()` walks the step's NAME too, so renaming the step after the
      // token satisfied it with the env block deleted. The guard then gets no
      // token, answers 404 on a private repository, and exits 2 on every
      // re-run and dispatch: every deploy blocked, by a gate that was green.
      // (review: codex, security)
      const stepEnv =
        step["env"] !== null && typeof step["env"] === "object"
          ? (step["env"] as Record<string, unknown>)
          : {};
      // THE EXPRESSION FORM ONLY. An earlier version also accepted a bare
      // `github.token`, which is fine in an `if:` and is literal text in an
      // `env:` block: the guard would send `Bearer github.token`, answer 401 or
      // 404 on every run, block every re-run and send every merge down the
      // fail-open path. (review: codex)
      const tokenValue = tight(stepEnv["GITHUB_TOKEN"]);
      if (tokenValue !== "${{github.token}}") {
        add(
          "the guard can read the branch it checks",
          `expected env GITHUB_TOKEN to be \${{ github.token }}, found ${String(stepEnv["GITHUB_TOKEN"] ?? "(absent)")}`,
        );
      }

      // AND NOTHING ELSE IN ITS ENVIRONMENT. Two of the guard's variables are
      // load-bearing in a way that is invisible here: `GITHUB_API_URL` is the
      // base of the request it trusts, so pointing it at any host that answers
      // with the run's own sha turns the refusal into an approval, and the
      // `DEPLOY_GUARD_*` knobs are test tunables that can stretch one attempt
      // long enough to hold the deploy concurrency group. The runner sets the
      // api base itself; nothing in this workflow has a reason to. (review:
      // security)
      const injected = Object.keys(stepEnv).filter(
        (key) => key !== "GITHUB_TOKEN",
      );
      if (injected.length > 0) {
        add(
          "the guard's environment is the runner's",
          `the guard step also sets ${injected.join(", ")}; it takes nothing but the workflow token`,
        );
      }

      // EVERY SCOPE THE STEP INHERITS, not only its own block. A step's
      // environment is the workflow's, then the job's, then its own, so
      // `DEPLOY_GUARD_TEST` plus a one millisecond deadline under
      // `jobs.deploy.env` passed the rule above while making every comparison
      // abort. First-attempt pushes then deploy unchecked and every re-run is
      // blocked, which is the guard defeated from a scope it never read.
      // (review: codex)
      const container = (deploy as { container?: unknown }).container;
      const inherited = [
        ["workflow", workflowEnv],
        ["the deploy job", (deploy as { env?: unknown }).env],
        // A job container's env reaches its run steps too, and is a third
        // place none of the above reads. (review: codex)
        [
          "the deploy job's container",
          container !== null && typeof container === "object"
            ? (container as { env?: unknown }).env
            : undefined,
        ],
      ] as const;
      // F6: and a shell override moves up the same way. Lower stakes than on
      // the step, because a shell that swallows the guard swallows the deploy
      // commands too, but it is the same shape as the variables above and the
      // rule that refuses it on the step says why.
      const defaultShell = (value: unknown): unknown =>
        value !== null && typeof value === "object"
          ? (value as { run?: unknown }).run !== null &&
            typeof (value as { run?: unknown }).run === "object"
            ? ((value as { run: { shell?: unknown } }).run.shell ?? undefined)
            : undefined
          : undefined;
      const shellScopes = [
        [
          "workflow",
          defaultShell((parsed as { defaults?: unknown })?.defaults),
        ],
        [
          "the deploy job",
          defaultShell((deploy as { defaults?: unknown }).defaults),
        ],
      ] as const;
      for (const [where, shell] of shellScopes) {
        if (shell !== undefined) {
          add(
            "the guard runs in the default shell",
            `${where} sets a default run shell (${String(shell)}), which the guard step inherits`,
          );
        }
      }
      for (const [where, scope] of inherited) {
        if (scope === null || typeof scope !== "object") continue;
        const sensitive = Object.keys(scope as Record<string, unknown>).filter(
          (key) => SENSITIVE_GUARD_ENV.test(key),
        );
        if (sensitive.length > 0) {
          add(
            "the guard's environment is the runner's",
            `${where} sets ${sensitive.join(", ")}, which the guard step inherits`,
          );
        }
      }
      if (strings(step).some((text) => text.includes(HOSTING_SECRET))) {
        add(
          "the guard holds no hosting credential",
          `the guard step references ${HOSTING_SECRET}; it runs before the deploy and needs nothing from the hosting account`,
        );
      }
    }
  }

  // F2: EVERY RULE ABOVE IS SCOPED to `jobs.deploy` and to a run line naming one
  // script, so "nothing reaches the hosting service before the guard" actually
  // meant "no run line containing that filename, in this one job". Measured to
  // pass: a second job holding the hosting key and calling the deploy script
  // with no guard at all, an action given the key before the guard, and a raw
  // curl to the hosting API before the guard.
  //
  // What every one of those needs is the KEY, so bound the key instead of
  // enumerating the ways to spend it. It belongs to one job, and inside that
  // job to the two steps the rules above pin.
  // `secrets: inherit` HANDS OVER EVERY SECRET while the literal name appears
  // nowhere: a reusable-workflow job carrying it receives the hosting key and
  // can deploy with no guard in front of it, and a name search saw only the
  // word "inherit". (review: codex)
  const inheritsSecrets = (job: Job): boolean => {
    const secrets = (job as { secrets?: unknown })?.secrets;
    if (secrets === "inherit") return true;
    return secrets !== null && typeof secrets === "object";
  };
  const keyJobs = Object.entries(jobs).filter(
    ([, job]) =>
      strings(job).some((text) => text.includes(HOSTING_SECRET)) ||
      inheritsSecrets(job),
  );
  const keyJobNames = keyJobs.map(([name]) => name);
  if (keyJobNames.length > 1 || (keyJobNames[0] ?? "deploy") !== "deploy") {
    add(
      "only the deploy job can reach the hosting service",
      `${HOSTING_SECRET} appears in ${JSON.stringify(keyJobNames)}; it belongs to the deploy job alone, which is the only one the guard protects`,
    );
  }
  if (deploy !== undefined) {
    const steps = (Array.isArray(deploy.steps) ? deploy.steps : []).filter(
      (step) => step !== null && typeof step === "object",
    ) as Record<string, unknown>[];
    // BY NAME OR BY THE WHOLE CONTEXT. `ALL: ${{ toJSON(secrets) }}` hands the
    // step the hosting key without the key's name appearing anywhere in it, so
    // a literal search excluded the step and it could reach the host before the
    // guard. (review: codex)
    const holders = steps
      .map((step, index) =>
        strings(step).some(
          (text) => text.includes(HOSTING_SECRET) || referencesSecrets(text),
        )
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
    // The preflight is allowed to hold it and is pinned by exact command like
    // the deploy pair, because it reads the key to fail fast on a missing
    // secret and never spends it. Editing that step means editing this
    // constant, which is the same cost the deploy commands already carry and is
    // documented there.
    const allowed = [...EXPECTED_DEPLOYS, CREDENTIAL_PREFLIGHT];
    const pinned = steps
      .map((step, index) =>
        allowed.includes(String(step["run"] ?? "").trim()) ? index : -1,
      )
      .filter((index) => index >= 0);
    const unpinned = holders.filter((index) => !pinned.includes(index));
    if (unpinned.length > 0) {
      add(
        "only the pinned deploy steps hold the hosting key",
        `step(s) ${unpinned.map((i) => i + 1).join(", ")} in the deploy job hold ${HOSTING_SECRET} without being one of the commands this file pins (the two deploys, or the credential preflight)`,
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
    if (strings(tag).some(referencesSecrets)) {
      add(
        "the tag job holds no secret at all",
        "the tag job reaches for the secrets context; it takes the workflow token from github.token and nothing else",
      );
    }
    const secretRefs = strings(tag).flatMap((text) => [
      ...text.matchAll(
        // The `i` is load-bearing: `${{ SECRETS.FOO }}` evaluates, because
        // context names are case-insensitive. (review: CodeRabbit)
        /secrets\s*(?:\.\s*([A-Za-z0-9_-]+)|\[\s*['"]([^'"]+)['"]\s*\])/gi,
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
    // F5: AS A SET, not as one ordered string. Every accepted spelling below
    // fixes the order of the three conjuncts, so moving the branch guard next
    // to the other ref check, which is semantically identical and is exactly
    // the tidy-up somebody makes, failed a REQUIRED check and blocked all
    // shipping. `|| true` still fails, because it lands inside a conjunct that
    // matches nothing, and an inverted operator still fails for the same
    // reason.
    const conjuncts = tight(tag.if)
      .replace(/^\$\{\{/, "")
      .replace(/\}\}$/, "")
      .split("&&")
      .filter((part) => part !== "");
    const acceptable = new Set([
      "always()",
      "needs.deploy.result!='skipped'",
      'needs.deploy.result!="skipped"',
      "github.ref=='refs/heads/main'",
      'github.ref=="refs/heads/main"',
    ]);
    const required = [
      ["always()"],
      ["needs.deploy.result!='skipped'", 'needs.deploy.result!="skipped"'],
      ["github.ref=='refs/heads/main'", 'github.ref=="refs/heads/main"'],
    ];
    const sound =
      conjuncts.length === 3 &&
      conjuncts.every((part) => acceptable.has(part)) &&
      required.every((forms) => forms.some((form) => conjuncts.includes(form)));
    if (!sound) {
      add(
        "the tag job runs only after a real deploy on the default branch",
        `expected always(), needs.deploy.result != 'skipped' and github.ref == 'refs/heads/main' in any order, found ${String(tag.if ?? "(absent)")}`,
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
