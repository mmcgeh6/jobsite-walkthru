/**
 * The driver's own error, WALKING THE CAUSE CHAIN.
 *
 * drizzle wraps what the driver threw. What a caller catches is a plain `Error`
 * reading "Failed query: ..." with no `code` and no `constraint`, and the real
 * `pg` `DatabaseError` hangs off `.cause`. Reading only the top error therefore
 * finds nothing, which is how every refusal in this product once answered 500.
 *
 * That is measured, not defensive, and it is worth stating because a review of
 * the change that found it asserted the opposite: that drizzle's node-postgres
 * session never wraps and the raw error propagates. True of some versions,
 * false of the one installed here. `projects.live-test.ts` is what settled it,
 * by running a real route against a real driver.
 *
 * ONE COPY, and it is three readers rather than two. The delete route asks
 * which refusal fired so it can answer 409 instead of 500; the job runner asks
 * whether one named check fired so it can land there the way it lands on a
 * WHERE miss; and the run classifier asks whether a statement was cut short by
 * a bound, because the answer decides whether a walkthrough that cannot be
 * re-filmed is kept or deleted. Three private walks had already drifted in
 * three ways before this was one function, which is what a review found: two
 * different depth caps, a getter guard in one of them, a cycle guard in one of
 * them.
 *
 * THE POLICY STAYS WITH EACH CALLER, through `accepts`. Which codes count is a
 * question only the caller can answer, and a shared answer to it would be the
 * coupling this split exists to avoid.
 *
 * `accepts` IS ALSO WHAT MAKES THE WALK CORRECT, not just configurable, and
 * that is the half an earlier version of this file got wrong. A walk that stops
 * at the first link carrying ANY string `code` and leaves the caller to judge
 * it is not the same function: a wrapper carrying its own code (a socket
 * `ECONNRESET`, a node `ERR_*`, a future drizzle version that stamps one) would
 * hide the driver error underneath it, and every refusal below would go
 * unrecognised. That is inert against drizzle 0.45.2, whose `DrizzleQueryError`
 * carries only `query`, `params` and `cause`, and it is inert silently, which
 * is the reason it is written this way rather than left to the version. Asking
 * the caller's question AT each link means an unrecognised code is something to
 * walk past rather than something to stop on.
 */

/** A row violated a CHECK constraint. */
export const CHECK_VIOLATION = "23514";

/**
 * How far down the `cause` chain to look.
 *
 * Bounded rather than unbounded because a `cause` chain can be cyclic, and a
 * classifier that loops for ever inside a failure handler is a worse bug than
 * the one it is classifying. Four is well past anything observed: drizzle wraps
 * once.
 *
 * READ THAT NUMBER AS ERRORS INSPECTED, INCLUDING THE TOP-LEVEL ONE, not as the
 * deepest `cause` index reached. Four means the thrown error plus three links,
 * so a code four links down is NOT found. A cross-model review read the name
 * the other way and called that a defect, which is the reason this paragraph
 * exists rather than a change: the query builder wraps exactly once, so the
 * product's real shape is one link and this leaves three spare. The behaviour is
 * pinned by margin tests rather than by the literal, so raising it is free if a
 * future wrapper ever nests deeper.
 */
const MAX_CAUSE_DEPTH = 4;

/**
 * Reads a property without ever throwing.
 *
 * This runs INSIDE a catch block in `job-runner.ts`. A getter that throws, or a
 * proxy that does, would escape that catch and leave the job row stuck as
 * `running` with nothing recording an outcome, which is a worse failure than
 * the one being classified. Nothing attacker-shaped reaches here today, so this
 * is hardening rather than a fix, and it is cheap enough to be worth having in
 * a function whose whole job is to behave during a failure.
 */
function readProp(
  value: unknown,
  key: "code" | "constraint" | "cause",
): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * The first error in the chain whose `code` the caller accepts, or null.
 *
 * `accepts` IS REQUIRED, and an earlier version made it optional with a default
 * that accepted nothing. That was defended as the safe direction on the grounds
 * that every caller's null path is conservative, and it is not: null in the job
 * runner means `throw err`, which lands in the finalize catch that leaves the row
 * `running`, disarms both disk reclaimers, pins a walkthrough on a 10GB disk and
 * blocks the jobsite from being deleted. A default turns forgetting the argument
 * into a call that silently matches nothing for ever; requiring it turns the same
 * mistake into a compile error, and all three call sites already pass one.
 */
export function driverError(
  err: unknown,
  accepts: (code: string) => boolean,
): { code: string; constraint: string | null } | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    const code = readProp(current, "code");
    if (typeof code === "string" && accepts(code)) {
      const constraint = readProp(current, "constraint");
      return {
        code,
        constraint: typeof constraint === "string" ? constraint : null,
      };
    }
    if (typeof current !== "object" || current === null) break;
    const next: unknown = readProp(current, "cause");
    if (next === undefined || next === current) break;
    current = next;
  }
  return null;
}

/**
 * The walk's depth cap, exported so a boundary test can move with it rather
 * than restate it. A test that hard-codes 4 passes on the day somebody changes
 * this to 2, which is the drift that matters: drizzle wrapping one level deeper
 * than the cap allows means a refusal goes unrecognised, and on the classifier's
 * path that deletes an upload.
 */
export const MAX_CAUSE_DEPTH_FOR_TESTS = MAX_CAUSE_DEPTH;
