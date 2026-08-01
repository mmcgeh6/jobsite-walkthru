import type { Request, Response, NextFunction } from "express";
import { z, type ZodType } from "zod";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /**
       * The JSON body after it has been parsed by the schema generated from
       * openapi.yaml. Present only on routes that run validateBody, so handlers
       * narrow it exactly like they narrow req.user and req.validatedQuery.
       */
      validatedBody?: unknown;
    }
  }
}

/**
 * Validate req.body against a schema generated from openapi.yaml.
 *
 * The sibling of validate-query.ts, and deliberately the same shape, but the
 * two guard different things and neither is a copy of the other.
 *
 * validateQuery attaches to req.validatedQuery because Express 5 installs
 * `query` as a getter with no setter, so writing back throws. `req.body` has no
 * such restriction and could be overwritten in place. It is not, for one
 * reason: a reader who finds `req.validatedQuery` in one handler and a mutated
 * `req.body` in the next has to work out whether that difference means
 * anything. It does not, and one pattern is worth more than one saved property.
 *
 * What this DOES have to guard, which the query middleware does not:
 *
 * The generated zod object is not strict, so it STRIPS keys the schema does not
 * declare rather than rejecting them. `additionalProperties: false` in the spec
 * is dropped by orval and buys nothing at runtime. That turns a typo into
 * silence: PATCH {"sumary": "..."} parses successfully into `{}`, the handler
 * writes nothing, and the caller is told 200 while their edit vanished.
 *
 * The emptiness check below is what catches that, and it runs against the
 * PARSED result rather than the raw body precisely so that it does. Checking
 * the raw body would see one key, conclude the request was not empty, and let
 * the silent no-op through. openapi.yaml declares `minProperties: 1` on both
 * input schemas, which orval also drops; this is the only place it is real.
 */
export interface ValidateBodyOptions {
  /**
   * Properties that are part of the protocol rather than part of the edit.
   *
   * `expected_revision` is the only one today. It is REQUIRED on both patch
   * schemas, so without this every body would satisfy the emptiness check below
   * by carrying it alone: `{"expected_revision": 3}` asks for nothing to
   * change, and would have answered 200 after burning a revision and rebuilding
   * the PDF for an edit nobody made.
   *
   * Listed by name rather than inferred, for the same reason validate-query's
   * integerParams is: nothing in the type system ties a schema to which of its
   * fields mean "do something". The tests assert the list against the live
   * generated schema so a third control field cannot be added and forgotten.
   */
  controlKeys?: readonly string[];
}

export function validateBody(
  schema: ZodType,
  { controlKeys = [] }: ValidateBodyOptions = {},
) {
  // Made strict here rather than relied upon from the spec.
  //
  // openapi.yaml declares `additionalProperties: false` on both input schemas
  // and orval drops it, leaving a non-strict object that STRIPS unknown keys
  // instead of rejecting them. The emptiness check below catches a body whose
  // keys are ALL unknown, but not a mixed one: PATCH {"summary": "new",
  // "walkthough_date": "..."} parsed happily, saved the summary, silently
  // discarded the typo'd field and answered 200. The caller is told their whole
  // edit landed. Found by cross-model review.
  //
  // Guarded rather than cast: validateBody's parameter is ZodType, and a
  // non-object schema has no .strict().
  const strictSchema = schema instanceof z.ZodObject ? schema.strict() : schema;

  return function validateBodyMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    // express.json() leaves req.body as {} when there was no body at all, and
    // both PATCH schemas are entirely optional properties, so {} parses
    // successfully. Without this the emptiness check below would still catch
    // it, but this states the intent: a PATCH with no body is a malformed
    // request, not an edit of nothing.
    if (typeof req.body !== "object" || req.body === null) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    const parsed = strictSchema.safeParse(req.body);
    if (!parsed.success) {
      // Fixed message, no zod detail, matching the rest of this API. Echoing
      // validation internals is how field names and constraints leak.
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    // Still needed alongside the strict schema above, which rejects a body with
    // an unknown key but accepts one that asks for nothing: every field except
    // the control keys is optional, so `{"expected_revision": 3}` parses
    // successfully and describes no change at all.
    if (
      typeof parsed.data !== "object" ||
      parsed.data === null ||
      Object.keys(parsed.data).filter((key) => !controlKeys.includes(key))
        .length === 0
    ) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    req.validatedBody = parsed.data;
    next();
  };
}

/**
 * Read what validateBody stored, typed by the same schema that produced it.
 *
 * Throws when the middleware did not run. Every property on both input schemas
 * is optional, so re-parsing a missing body as a fallback would succeed and hand
 * the handler an empty patch: the route would answer 200, write nothing, and
 * still look completely healthy. Throwing turns a route wired without its
 * middleware into a 500 through the error handler, which is the right outcome
 * for a server misconfiguration, and the tests cover it.
 */
export function readValidatedBody<T>(req: Request, schema: ZodType<T>): T {
  if (req.validatedBody === undefined) {
    throw new Error(
      "readValidatedBody called on a route with no validateBody middleware",
    );
  }
  return schema.parse(req.validatedBody);
}
