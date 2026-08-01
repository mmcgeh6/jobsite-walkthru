import type { Request, Response, NextFunction } from "express";
import type { ZodType } from "zod";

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
export function validateBody(schema: ZodType) {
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

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      // Fixed message, no zod detail, matching the rest of this API. Echoing
      // validation internals is how field names and constraints leak.
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    if (
      typeof parsed.data !== "object" ||
      parsed.data === null ||
      Object.keys(parsed.data).length === 0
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
