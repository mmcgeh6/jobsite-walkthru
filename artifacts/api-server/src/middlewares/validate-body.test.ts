import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { PatchReportBody, PatchFindingBody } from "@workspace/api-zod";
import { readValidatedBody, validateBody } from "./validate-body";
import type { Request } from "express";

// The route-level behaviour (which status a real PATCH returns, what reaches the
// database) is covered in routes/reports-patch.test.ts. What lives here is the
// part that has no route: the reader's contract, and the two guarantees
// openapi.yaml declares that orval silently drops on its way to zod.

const fakeRequest = (validatedBody?: unknown) =>
  ({ validatedBody }) as unknown as Request;

const runMiddleware = (schema: z.ZodType, body: unknown) => {
  let status = 200;
  const next = vi.fn();
  const req = { body } as unknown as Request;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Parameters<ReturnType<typeof validateBody>>[1];

  validateBody(schema)(req, res, next);
  return { status, calledNext: next.mock.calls.length > 0, req };
};

describe("readValidatedBody", () => {
  it("throws rather than re-parsing {} when the middleware never ran", () => {
    // Same failure shape as readValidatedQuery's, and just as quiet. Every
    // property on both patch schemas is optional, so re-parsing an empty object
    // as a fallback SUCCEEDS: the route would answer 200, write nothing, and
    // tell the PM their correction was saved.
    expect(() => readValidatedBody(fakeRequest(), PatchReportBody)).toThrow(
      /no validateBody middleware/,
    );
  });

  it("returns what the middleware stored", () => {
    const parsed = readValidatedBody(
      fakeRequest({ summary: "corrected" }),
      PatchReportBody,
    );

    expect(parsed.summary).toBe("corrected");
  });
});

describe("the empty-patch guard", () => {
  // openapi.yaml declares `minProperties: 1` on both input schemas. orval drops
  // it, so this middleware is the only place it is real. These tests are what
  // stop someone deleting the check on the strength of the spec declaring it.

  it("rejects a body with no fields at all", () => {
    expect(runMiddleware(PatchReportBody, {}).status).toBe(400);
  });

  it("rejects a body whose only keys are not in the schema", () => {
    // The one that matters, and the reason the check runs on the PARSED result
    // rather than on the raw body.
    //
    // The generated zod object is not strict, so `additionalProperties: false`
    // buys nothing at runtime: it STRIPS unknown keys instead of rejecting
    // them. A typo therefore parses successfully into {}. Checking the raw body
    // would see one key here, conclude the request was not empty, and let a
    // silent no-op through with a 200 and an unchanged report.
    const { status, calledNext } = runMiddleware(PatchReportBody, {
      sumary: "typo in the field name",
    });

    expect(status).toBe(400);
    expect(calledNext).toBe(false);
  });

  it("rejects a body that MIXES a real field with an unknown one", () => {
    // The likelier half of the same bug, and the one the emptiness check alone
    // does not catch. Before validateBody made the schema strict,
    // {"summary": "new", "walkthough_date": "..."} parsed to {summary: "new"},
    // passed the emptiness guard, answered 200 and silently discarded the
    // typo'd field: the caller was told their whole edit landed. Found by
    // cross-model review.
    const { status, calledNext } = runMiddleware(PatchReportBody, {
      summary: "corrected",
      walkthough_date: "January 15, 2026",
    });

    expect(status).toBe(400);
    expect(calledNext).toBe(false);
  });

  it("rejects a mixed body on the finding schema too", () => {
    expect(
      runMiddleware(PatchFindingBody, { title: "New", titel: "typo" }).status,
    ).toBe(400);
  });

  it("accepts a body with exactly one real field", () => {
    const { status, calledNext, req } = runMiddleware(PatchReportBody, {
      summary: "corrected",
    });

    expect(status).toBe(200);
    expect(calledNext).toBe(true);
    expect(req.validatedBody).toEqual({ summary: "corrected" });
  });

  it("counts an explicit null as a field, because clearing one is an edit", () => {
    // walkthrough_date is nullable, so { walkthrough_date: null } means "the PM
    // never said a date, remove the one the model invented". A guard that
    // treated null as absent would reject the only way to do that.
    const { status, req } = runMiddleware(PatchReportBody, {
      walkthrough_date: null,
    });

    expect(status).toBe(200);
    expect(req.validatedBody).toEqual({ walkthrough_date: null });
  });

  it("rejects a body that is not an object", () => {
    for (const body of [null, "a string", 42, []]) {
      expect(runMiddleware(PatchReportBody, body).status).toBe(400);
    }
  });
});

describe("the generated schema still enforces what the spec promises", () => {
  // Not testing zod. Testing that the CONSTRAINTS survived the trip from
  // openapi.yaml through orval, because nothing else checks that and the
  // columns behind them are unbounded Postgres `text`.

  it("bounds the long fields", () => {
    expect(
      runMiddleware(PatchReportBody, { summary: "x".repeat(5001) }).status,
    ).toBe(400);
    expect(
      runMiddleware(PatchReportBody, { summary: "x".repeat(5000) }).status,
    ).toBe(200);
    expect(
      runMiddleware(PatchFindingBody, { title: "x".repeat(201) }).status,
    ).toBe(400);
  });

  it("rejects an empty string where the spec says minLength 1", () => {
    // A blank title in a document a general contractor reads is a mistake every
    // time, and the column would happily store it.
    expect(runMiddleware(PatchFindingBody, { title: "" }).status).toBe(400);
    expect(runMiddleware(PatchReportBody, { summary: "" }).status).toBe(400);
  });

  it("caps the action item list and each item in it", () => {
    expect(
      runMiddleware(PatchReportBody, {
        action_items_for_gc: Array.from({ length: 51 }, () => "item"),
      }).status,
    ).toBe(400);
    expect(
      runMiddleware(PatchReportBody, {
        action_items_for_gc: ["x".repeat(1001)],
      }).status,
    ).toBe(400);
  });

  it("accepts an empty action item list, which is how you clear it", () => {
    // Distinct from the case above: an empty ARRAY is a real instruction, and
    // it is still one property, so the empty-patch guard must not eat it.
    const { status, req } = runMiddleware(PatchReportBody, {
      action_items_for_gc: [],
    });

    expect(status).toBe(200);
    expect(req.validatedBody).toEqual({ action_items_for_gc: [] });
  });

  it("holds both patch schemas to the agreed status vocabulary", () => {
    for (const schema of [PatchReportBody, PatchFindingBody]) {
      const key = schema === PatchReportBody ? "overall_status" : "status";
      // The retired names. A report graded against a vocabulary the rest of the
      // app no longer uses renders grey in the PDF and unstyled in the UI.
      expect(runMiddleware(schema, { [key]: "NEEDS ATTENTION" }).status).toBe(
        400,
      );
      expect(runMiddleware(schema, { [key]: "READY" }).status).toBe(400);
      expect(runMiddleware(schema, { [key]: "COMPLETE" }).status).toBe(200);
    }
  });
});
