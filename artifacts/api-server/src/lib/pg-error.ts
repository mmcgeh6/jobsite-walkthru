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
 * ONE COPY, because the two readers of this must not drift. They ask different
 * questions and share one mechanism: a route asks which delete refusal fired so
 * it can answer 409 rather than 500, and the job runner asks whether one named
 * check fired so it can land there the way it lands on a WHERE miss. Written as
 * two private walks they stay identical until the day one of them is fixed.
 *
 * The POLICY stays with each caller. This returns whatever the driver said and
 * decides nothing: which codes are refusals, and which constraint names matter,
 * are questions only the caller can answer, and a shared answer to them would
 * be the coupling this split exists to avoid.
 *
 * Bounded rather than a `while (err.cause)`: a cycle in a cause chain is rare
 * but a hang in an error path is worse than a missed classification.
 */
export function driverError(
  err: unknown,
): { code: string; constraint: string | null } | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== "object" || current === null) return null;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") {
      const constraint = (current as { constraint?: unknown }).constraint;
      return {
        code,
        constraint: typeof constraint === "string" ? constraint : null,
      };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** A row violated a CHECK constraint. */
export const CHECK_VIOLATION = "23514";
