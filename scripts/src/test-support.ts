/**
 * Helpers shared by the checks' test suites.
 *
 * WHY THIS EXISTS. Three suites in this directory needed the same two things: a
 * throwaway git repository to point a gate at, and the ability to read the steps
 * of a job out of a workflow file. Both had been written twice, and the sibling
 * suite records what that costs, with a measurement: a hand-copied version of
 * `listTracked`'s git invocation stayed green while the real function lost the
 * flags that made it correct. A copy cannot drift with its original.
 *
 * Everything here is for tests. Nothing imports it at run time, which is why it
 * defines no `main()`.
 */

import {
  execFileSync,
  spawnSync,
  type SpawnSyncReturns,
} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Git's own environment, scrubbed.
 *
 * `git init` and `git add` obey `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE`
 * over `cwd`, so a suite run from a git hook, or in a shell that exports any of
 * them, would build its fixture inside the REAL repository: the child's
 * `git ls-files` would then list the actual tree and the fixture assertions would
 * measure the wrong thing, while `git add -A` staged the developer's working
 * tree as a side effect of running tests.
 */
export function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
  ]) {
    delete env[key];
  }
  return env;
}

/**
 * A throwaway git repository holding `files`, removed afterwards.
 *
 * The gates take their file list from `git ls-files`, so a fixture has to be a
 * real repository with the files STAGED; writing them to a directory is not
 * enough.
 */
export function withFixtureRepo<T>(
  prefix: string,
  files: Record<string, string>,
  fn: (root: string) => T,
): T {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  const env = scrubbedGitEnv();
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir, env });
    for (const [name, contents] of Object.entries(files)) {
      const abs = path.join(dir, name);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, contents);
    }
    if (Object.keys(files).length > 0) {
      execFileSync("git", ["add", "-A"], { cwd: dir, env });
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run one of these gates as a PROCESS, which is the only way to see `main()`,
 * the direct-invocation guard and the exit code. Those are the only things CI
 * reads, and no imported function can reach them.
 *
 * `rootVar` is the gate's own root override, and it is DELETED rather than left
 * alone when no root is given: inheriting an ambient value would make an
 * assertion about the committed repository silently run against a fixture.
 *
 * Three guards the plain call does not have, each recorded next door as having
 * cost a confusing failure: the interpreter's existence is asserted, because
 * `spawnSync` reports a missing binary as `error` with a NULL stdout and every
 * assertion afterwards then fails on a null dereference instead of saying what
 * happened; a timeout with an explicit kill signal, because `spawnSync` is
 * synchronous and vitest cannot interrupt a wedged child; and `error`/`signal`
 * are surfaced, so a killed child is diagnosable from the first assertion.
 */
export function spawnGate(options: {
  repoRoot: string;
  script: string;
  rootVar: string;
  root?: string;
  timeoutMs?: number;
  /** Extra child env, merged last. For gates with more seams than the root. */
  extraEnv?: Record<string, string>;
}): SpawnSyncReturns<string> {
  const tsx = path.join(options.repoRoot, "scripts/node_modules/.bin/tsx");
  if (!existsSync(tsx)) {
    throw new Error(
      "the tsx interpreter is missing; run pnpm install before this suite",
    );
  }
  const env = { ...process.env };
  if (options.root) env[options.rootVar] = options.root;
  else delete env[options.rootVar];
  Object.assign(env, options.extraEnv ?? {});

  const result = spawnSync(tsx, [path.join(options.repoRoot, options.script)], {
    encoding: "utf8",
    env,
    timeout: options.timeoutMs ?? 20000,
    killSignal: "SIGKILL",
  });
  if (result.error) throw result.error;
  if (result.signal) {
    throw new Error(
      `the gate was killed by ${result.signal} rather than exiting`,
    );
  }
  return result;
}

/**
 * The `run:` commands of each step of one job, in order.
 *
 * Parsed rather than loaded through a YAML library because these suites assert
 * on the text a step runs, and a block scalar has to be reassembled to be
 * searched at all.
 */
export function stepCommands(workflow: string, jobName: string): string[][] {
  const lines = workflow.split("\n");
  const start = lines.findIndex((l) =>
    new RegExp(`^ {2}${jobName}:\\s*$`).test(l),
  );
  if (start === -1) return [];

  const steps: string[][] = [];
  let current: string[] | null = null;

  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // A non-blank line at two-space indent starts the next job.
    if (/^ {2}\S/.test(line)) break;
    if (/^\s*-\s/.test(line)) {
      current = [];
      steps.push(current);
    }
    // `- run: x` and a `run: x` belonging to a named step both land here.
    const m = /^(\s*)(?:-\s*)?run:\s*(.*?)\s*$/.exec(line);
    if (!m || current === null) continue;

    const [, indent, rawValue] = m;
    if (/^[|>]/.test(rawValue)) {
      // Block scalar: every following line indented past the key belongs to it.
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === "") continue;
        const deeper = /^(\s*)/.exec(lines[j])?.[1].length ?? 0;
        if (deeper <= indent.length) break;
        current.push(lines[j].trim());
      }
    } else {
      current.push(rawValue.replace(/^["'](.*)["']$/, "$1"));
    }
  }
  return steps;
}

/** Index of the step of `jobName` that runs `command`, or -1. */
export function stepRunning(
  workflow: string,
  jobName: string,
  command: string,
): number {
  return stepCommands(workflow, jobName).findIndex((cmds) =>
    cmds.includes(command),
  );
}
