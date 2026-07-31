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
export function validateQuery(schema: ZodType) {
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
