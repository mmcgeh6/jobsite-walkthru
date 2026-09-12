import type { Request, Response, NextFunction } from "express";
import type { ZodType } from "zod";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /**
       * The query string after it has been parsed and coerced by the schema
       * generated from openapi.yaml. Present only on routes that run
       * validateQuery, so handlers narrow it exactly like they narrow req.user.
       */
      validatedQuery?: unknown;
    }
  }
}

/**
 * Validate req.query against a schema generated from openapi.yaml, making the
 * spec enforced at runtime rather than merely documented.
 *
 * The parsed result is attached to req.validatedQuery rather than written back
 * to req.query. That is not a style choice: on Express 5 `query` is installed
 * with a getter and no setter, so assigning to it throws a TypeError, and this
 * package bundles as ESM (build.mjs sets format: "esm") where strict mode makes
 * that throw rather than silently no-op. Attaching a new property is fine, and
 * is the same thing require-auth.ts does for req.user.
 *
 * Read the result through a typed helper rather than casting at each call site:
 *
 *   const { project_id } = readValidatedQuery(req, ListReportsQueryParams);
 */
export interface ValidateQueryOptions {
  /**
   * Parameters the schema coerces to a number. They are additionally required
   * to be written as plain decimal integers.
   *
   * This closes a gap the generated schema leaves open. `z.coerce.number()` is
   * `Number()`, which happily accepts spellings the wire contract never
   * promised: `?project_id=0x10` becomes 16 and `?owner=1e2` becomes 100, so a
   * caller asking for one id silently gets a different, entirely valid one.
   * `?project_id=3.5` is the same class, declared as an integer in the spec and
   * accepted as a float by the generated schema.
   *
   * Listed by name rather than inferred, and applied only to these keys, so a
   * genuine text search for something like "1e2" is not rejected as a
   * malformed number.
   *
   * **This list is hand-maintained and nothing ties it to the schema.** Adding
   * a fifth numeric parameter to openapi.yaml and forgetting it here silently
   * reopens the hole. `validate-query.test.ts` asserts the inverse against the
   * live schema, so the drift fails a test rather than shipping.
   *
   * The check is `/^\d+$/`, so it is non-negative only, and a future SIGNED
   * parameter would be rejected here before its schema ever ran. Do not read
   * that as a statement about the minimums the schemas declare: they differ,
   * and `failed_uploads_seen` declares 0 where the two report filters declare
   * 1. The empty string is handled below rather than here for that reason.
   */
  integerParams?: readonly string[];
}

export function validateQuery(
  schema: ZodType,
  { integerParams = [] }: ValidateQueryOptions = {},
) {
  return function validateQueryMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    // Runs BEFORE the schema, and rejects rather than resolves. Express turns a
    // repeated key into an array, and the generated schema coerces: `search`
    // is z.coerce.string(), so ?search=a&search=b would parse successfully as
    // the string "a,b". A filter that quietly matches something the caller did
    // not ask for is worse than one that refuses.
    //
    // The net is deliberately wider than "reject arrays" in two directions.
    // Every key is checked, not just the schema's own, because an unknown
    // repeated key would otherwise reach a non-strict zod object that strips it
    // silently. And any non-string value is rejected, not just arrays, because
    // "array" is only the complete set of bad shapes while Express's default
    // `simple` query parser is in use; under `extended`, ?search[x]=1 arrives as
    // an object, Array.isArray misses it, and String({}) is "[object Object]",
    // which is the same silent join wearing a different hat.
    for (const value of Object.values(req.query)) {
      if (typeof value !== "string") {
        res.status(400).json({ error: "Invalid query parameters" });
        return;
      }
    }

    // Only for the declared numeric parameters, and only when the value would
    // survive as a number: a non-numeric string here is legitimate (owner
    // accepts the literal "none") and is left to the schema to accept or
    // reject.
    for (const key of integerParams) {
      const value = req.query[key];
      // The typeof check is for the compiler, not for the logic: the loop above
      // has already rejected every non-string, but req.query is typed as
      // string | string[] | ParsedQs and TypeScript cannot carry that across.
      // Do not "simplify" it away.
      if (typeof value !== "string") continue;
      // AN EMPTY VALUE IS NOT AN ABSENT ONE, and it used to be skipped here.
      // `z.coerce.number()` reads "" as 0, so `?x=` reaches the handler as a
      // number nobody typed. That was invisible while every parameter using
      // this list declared `minimum: 1`: the coerced 0 failed the schema and
      // answered 400 on the way past, so the skip and the reject looked alike.
      // The first parameter with a minimum of 0 tells them apart, and the
      // value it lets through is the strictest one the caller could have
      // meant: on deleteProject a fence of zero refuses every removal of a
      // jobsite that has anything to sweep.
      if (value === "") {
        res.status(400).json({ error: "Invalid query parameters" });
        return;
      }
      // NaN, not Infinity, is the right escape hatch. Number("none") is NaN, so
      // the union's enum branch still gets its literal through. Number(
      // "Infinity") is a number, just not a finite one, and the first version
      // of this guard used Number.isFinite and so skipped it entirely:
      // ?project_id=Infinity reached zod (which only rejects NaN), then
      // Postgres, which cannot put "Infinity" in an int4, turning a malformed
      // request into a 500. Same for +Infinity and 1e400.
      if (!Number.isNaN(Number(value)) && !/^\d+$/.test(value)) {
        res.status(400).json({ error: "Invalid query parameters" });
        return;
      }
    }

    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
      // Fixed message, no zod detail. Same reasoning as the rest of this API's
      // errors: the client only needs to know the request was malformed, and
      // echoing validation internals is how field names and constraints leak.
      res.status(400).json({ error: "Invalid query parameters" });
      return;
    }

    req.validatedQuery = parsed.data;
    next();
  };
}

/**
 * Read what validateQuery stored, typed by the same schema that produced it.
 *
 * Declaration merging puts `validatedQuery` on every Request, so it is optional
 * at the type level even on routes where the middleware guarantees it, and this
 * narrows it once instead of in every handler.
 *
 * It throws when the middleware did not run, and that check is the whole point:
 * every parameter on this endpoint is optional, so re-parsing `{}` as a
 * fallback would succeed and hand the handler an empty filter set. A route
 * wired without its middleware would then serve unfiltered results and look
 * completely healthy. Throwing turns that into a 500 through the error handler,
 * which is the correct outcome for a server misconfiguration, and the tests
 * cover it.
 */
export function readValidatedQuery<T>(req: Request, schema: ZodType<T>): T {
  if (req.validatedQuery === undefined) {
    throw new Error(
      "readValidatedQuery called on a route with no validateQuery middleware",
    );
  }
  return schema.parse(req.validatedQuery);
}
