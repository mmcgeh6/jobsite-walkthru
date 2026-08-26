import { GeminiDeadlineError } from "./gemini-errors";

/**
 * The SQLSTATEs Postgres raises when it enforces one of the pool's own bounds.
 *
 * `57014` is `query_canceled`, which `statement_timeout` raises. It is also
 * what an operator's `pg_cancel_backend` raises, and nothing else can produce
 * it here: no code in this product cancels a query, and no route exposes one,
 * so on this path it means the statement bound and nothing else.
 *
 * `25P03` is `idle_in_transaction_session_timeout`. Postgres closes the whole
 * session, so it arrives on the next statement of a transaction that sat still
 * too long rather than on the one that was slow.
 *
 * Held as codes rather than as messages. The wording of both is a third
 * party's and changes between server versions; the SQLSTATE is a documented
 * contract. That distinction is the whole reason the pool does not bound the
 * wait for a free connection: see `STATEMENT_TIMEOUT_MS`, whose comment
 * explains why an error with no code cannot be classified here at all.
 */
const RESOURCE_BOUND_SQLSTATES = new Set(["57014", "25P03"]);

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

function sqlStateOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const code = (value as { code?: unknown }).code;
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
    const code = sqlStateOf(current);
    if (code !== null && RESOURCE_BOUND_SQLSTATES.has(code)) return true;
    if (typeof current !== "object" || current === null) break;
    const next: unknown = (current as { cause?: unknown }).cause;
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
