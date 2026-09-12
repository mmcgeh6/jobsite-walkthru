import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  ListReportsQueryParams,
  DeleteProjectQueryParams,
} from "@workspace/api-zod";
import { readValidatedQuery, validateQuery } from "./validate-query";
import type { Request } from "express";

// The middleware's route-level behaviour (the 400s, the coercion reaching the
// handler) is covered against a real Express app in routes/reports-filters.test.ts.
// What is left here is the part that has no route: the reader's contract, and
// the invariant that keeps its options honest.

const fakeRequest = (validatedQuery?: unknown) =>
  ({ validatedQuery }) as unknown as Request;

describe("readValidatedQuery", () => {
  it("throws rather than re-parsing {} when the middleware never ran", () => {
    // The failure this prevents is silent. Every parameter on this endpoint is
    // optional, so re-parsing an empty object as a fallback SUCCEEDS and hands
    // the handler an empty filter set: a route wired without its middleware
    // would serve unfiltered rows and look completely healthy.
    expect(() =>
      readValidatedQuery(fakeRequest(), ListReportsQueryParams),
    ).toThrow(/no validateQuery middleware/);
  });

  it("returns what the middleware stored", () => {
    const parsed = readValidatedQuery(
      fakeRequest({ project_id: 3, sort: "oldest" }),
      ListReportsQueryParams,
    );

    expect(parsed.project_id).toBe(3);
    expect(parsed.sort).toBe("oldest");
  });
});

describe("the canonical-integer guard itself", () => {
  // Tested against a bare schema rather than through the reports route, and
  // that is the point. On /reports the `maximum: 2147483647` in openapi.yaml
  // also rejects Infinity, so a route-level test passes even with the guard
  // regressed to Number.isFinite (mutation-checked: it survived). A future
  // integer parameter without a ceiling would have no such backstop, so the
  // guard needs its own test rather than borrowing the schema's.
  const schema = z.object({
    n: z.coerce.number().min(1).optional(),
  });

  const runGuard = (
    query: Record<string, string>,
    against: z.ZodType = schema,
  ) => {
    let status = 200;
    const req = { query } as unknown as Request;
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json() {
        return this;
      },
    } as unknown as Parameters<ReturnType<typeof validateQuery>>[1];

    validateQuery(against, { integerParams: ["n"] })(req, res, () => {});
    return status;
  };

  it("rejects the non-finite spellings Number() still accepts", () => {
    // Number.isFinite("Infinity") is false, so a guard written with isFinite
    // short-circuits and lets these through to a schema that only rejects NaN.
    for (const value of ["Infinity", "+Infinity", "-Infinity", "1e400"]) {
      expect(runGuard({ n: value })).toBe(400);
    }
  });

  it("rejects the finite ones too", () => {
    for (const value of ["0x10", "1e2", "3.5", " 4 "]) {
      expect(runGuard({ n: value })).toBe(400);
    }
  });

  it("lets a plain decimal through", () => {
    expect(runGuard({ n: "42" })).toBe(200);
  });

  it("rejects an EMPTY value instead of letting it coerce to zero", () => {
    // `?n=` is not the same request as `?n` absent, and the difference is a
    // number nobody sent: z.coerce.number() reads "" as 0. Skipping the empty
    // string was safe only while every guarded parameter declared
    // `minimum: 1`, where the coerced 0 failed the schema and answered 400 on
    // the way past. The first parameter with a minimum of 0 turns that skip
    // from a reject into an accept, and the value it accepts is the strictest
    // one the caller could have sent.
    const acceptsZero = z.object({ n: z.coerce.number().min(0).optional() });

    expect(runGuard({ n: "" }, acceptsZero)).toBe(400);
    // And the parameter is still genuinely optional: absent is not empty.
    expect(runGuard({}, acceptsZero)).toBe(200);
  });

  it("leaves a non-numeric string to the schema", () => {
    // owner accepts the literal "none", so the guard must not claim every
    // guarded key is a number. Number("none") is NaN, which is the escape.
    expect(runGuard({ n: "none" })).toBe(400); // the bare schema rejects it
    expect(
      runGuard({ n: "none" }) === 400 && runGuard({ n: "7" }) === 200,
    ).toBe(true);
  });
});

describe("the integerParams list stays in step with the schema", () => {
  // integerParams is hand-maintained and nothing in the type system ties it to
  // the schema it guards. Add a fifth numeric parameter to openapi.yaml, forget
  // this list, and ?new_id=0x10 silently becomes 16 again with no error
  // anywhere. This asserts the inverse against the LIVE generated schema, so
  // the drift fails here instead of shipping.
  // EVERY query schema the server validates is listed, not just the first one.
  // The guard is passed per route, so a schema nobody lists here is a schema
  // nobody checks: deleteProject was the second one, and adding it is what
  // makes this assertion about the middleware rather than about /reports.
  const SCHEMAS = [
    {
      name: "ListReportsQueryParams",
      schema: ListReportsQueryParams,
      guarded: ["project_id", "owner"],
    },
    {
      name: "DeleteProjectQueryParams",
      schema: DeleteProjectQueryParams,
      guarded: ["failed_uploads_seen"],
    },
  ];

  for (const { name, schema, guarded } of SCHEMAS) {
    it(`guards every parameter ${name} would coerce from 0x10`, () => {
      const shape = (schema as unknown as z.ZodObject<z.ZodRawShape>).shape;

      const coercible = Object.keys(shape).filter((key) => {
        const result = shape[key].safeParse("0x10");
        // A key is dangerous when the schema accepts "0x10" as something other
        // than the string itself, i.e. it coerced a hex literal into a number.
        return result.success && result.data !== "0x10";
      });

      expect(coercible.sort()).toEqual([...guarded].sort());
    });
  }
});
