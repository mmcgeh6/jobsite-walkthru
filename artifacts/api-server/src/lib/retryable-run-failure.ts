import { GeminiDeadlineError } from "./gemini-errors";

/**
 * The SQLSTATE Postgres raises when it enforces the pool's statement bound.
 *
 * `57014` is `query_canceled`. Nothing in this product cancels a query and no
 * route exposes one, so in practice it means this bound. It is deliberately
 * not stated as a guarantee: an operator's `pg_cancel_backend`, a managed
 * platform's maintenance tooling, or a pooler in front of Postgres can raise
 * it too. That costs nothing, because the answer for every one of those is the
 * answer this module already gives, which is to retry rather than to destroy
 * the upload.
 *
 * A SET rather than a comparison because this is the kind of list that grows,
 * and it is held as a CODE rather than a message: the wording is a third
 * party's and changes between server versions, while the SQLSTATE is a
 * documented contract. That distinction is load-bearing rather than stylistic.
 * It is the reason the pool bounds only the statement: the neighbouring bounds
 * that were considered all fail with a bare `Error` carrying no code at all,
 * and a failure this module cannot recognise is treated as terminal, which
 * deletes a walkthrough that cannot be re-filmed. The pool's own comment
 * carries that reasoning in full.
 */
const RESOURCE_BOUND_SQLSTATES = new Set(["57014"]);

/**
 * How far down the `cause` chain to look, and why looking at all is required.
 *
 * DRIZZLE WRAPS THE DRIVER ERROR. A statement aborted by Postgres reaches this
 * module as a drizzle error whose `code` is undefined, with the driver's error
 * and its SQLSTATE one level down on `cause`. Reading the top-level `code`
 * finds nothing and classifies a bounded statement as an ordinary failure,
 * which is the outcome this module exists to prevent: terminal means the
 * project manager's walkthrough is deleted. The same wrapping already cost
 * this repository a shipped defect on a different path, where a refusal that
 * knew exactly why it refused answered 500 instead.
 *
 * Bounded rather than unbounded because a `cause` chain can be cyclic, and an
 * error classifier that can loop for ever inside a failure handler is a worse
 * bug than the one it is classifying. Four is well past anything observed:
 * drizzle wraps once.
 */
const MAX_CAUSE_DEPTH = 4;

/**
 * READ THAT NUMBER AS ERRORS INSPECTED, INCLUDING THE TOP-LEVEL ONE, not as
 * the deepest `cause` index reached. Four means the thrown error plus three
 * links, so a code four links down is NOT found. A cross-model review read the
 * name the other way and called that a defect, which is the reason this
 * paragraph exists rather than a change: the query builder wraps exactly once,
 * so the product's real shape is one link and this leaves three spare. The
 * behaviour is pinned by the margin tests rather than by the literal, so
 * raising it is free if a future wrapper ever nests deeper.
 */

/**
 * Reads a property without ever throwing.
 *
 * This module runs INSIDE `job-runner.ts`'s catch block. A getter that throws,
 * or a proxy that does, would escape that catch and leave the job row stuck as
 * `running` with nothing recording an outcome, which is a worse failure than
 * the one being classified. Nothing attacker-shaped reaches here today, so this
 * is hardening rather than a fix, and it is cheap enough to be worth having in
 * a function whose whole job is to behave during a failure.
 */
function readProp(value: unknown, key: "code" | "cause"): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function boundCodeOf(value: unknown): string | null {
  const code = readProp(value, "code");
  return typeof code === "string" ? code : null;
}

/**
 * Was this run cut short by a bound rather than by its work?
 *
 * ONE PREDICATE FOR ALL OF THEM, deliberately, and this is the same argument
 * `gemini-errors.ts` makes about not branching on its phase. The right answer
 * is identical whichever bound fired: requeue, keep the video, spend one
 * attempt. A second condition that told them apart would be a second policy,
 * and a second policy is one that can drift from the first while both look
 * correct in isolation.
 *
 * What it must NOT match is the failure this product is actually made of: a
 * malformed finding, a missing file, a constraint refusing a write. Those are
 * statements about the data and retrying reproduces them exactly, so they stay
 * terminal. The test file carries a control for each.
 */
export function isRetryableRunFailure(err: unknown): boolean {
  if (err instanceof GeminiDeadlineError) return true;

  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    const code = boundCodeOf(current);
    if (code !== null && RESOURCE_BOUND_SQLSTATES.has(code)) return true;
    if (typeof current !== "object" || current === null) break;
    const next: unknown = readProp(current, "cause");
    if (next === undefined || next === current) break;
    current = next;
  }
  return false;
}

/**
 * Exported for the tests alone, so a check can name the codes it is driving
 * without restating them. A test that restates a constant passes when the
 * constant is wrong.
 */
export const RESOURCE_BOUND_SQLSTATES_FOR_TESTS: ReadonlySet<string> =
  RESOURCE_BOUND_SQLSTATES;

/**
 * The walk's depth cap, exported so a boundary test can move with it rather
 * than restate it. A test that hard-codes 4 passes on the day somebody changes
 * this to 2, which is the drift that matters: drizzle wrapping one level
 * deeper than the cap allows means a bounded statement goes unrecognised and
 * the upload is deleted.
 */
export const MAX_CAUSE_DEPTH_FOR_TESTS = MAX_CAUSE_DEPTH;
