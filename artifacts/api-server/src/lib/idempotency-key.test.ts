import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  isValidIdempotencyKey,
  MAX_IDEMPOTENCY_KEY_LENGTH,
} from "./idempotency-key";

describe("isValidIdempotencyKey", () => {
  it("accepts what the client actually mints", () => {
    // The shape of crypto.randomUUID, which is the only producer in the app.
    expect(isValidIdempotencyKey("3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toBe(
      true,
    );
    // And the fallback shape, for a jsdom or plain-http environment.
    expect(isValidIdempotencyKey("km4x9q2abc123def4")).toBe(true);
  });

  it("is a positive control as well as a rule", () => {
    // Nearly every assertion in this file expects `false`. A predicate that
    // returned `false` unconditionally, which is one bad edit away, would
    // satisfy all of them and refuse every upload in the product.
    expect(isValidIdempotencyKey("k")).toBe(true);
    expect(isValidIdempotencyKey("A-Z_a-z0-9")).toBe(true);
  });

  it("refuses an empty key rather than storing one", () => {
    // A field sent with no value arrives as "". Accepting it would put an empty
    // string in the column, where it is a perfectly good key that every other
    // empty submission from the same person also matches: one PM's second
    // walkthrough would answer with their first.
    expect(isValidIdempotencyKey("")).toBe(false);
  });

  it("refuses surrounding whitespace instead of trimming it", () => {
    // This is the canonicalisation decision, asserted rather than described. If
    // " k " were trimmed to "k" then two spellings would both be valid, and
    // whether they collided would depend on which one reached the INSERT.
    expect(isValidIdempotencyKey(" k ")).toBe(false);
    expect(isValidIdempotencyKey("k k")).toBe(false);
    expect(isValidIdempotencyKey("\tk")).toBe(false);
    expect(isValidIdempotencyKey("k\n")).toBe(false);
  });

  it("refuses the control characters Postgres will not store", () => {
    // A NUL reaching the INSERT raises AFTER the whole upload has been received
    // and written to the disk, so the PM pays the entire transfer to learn
    // nothing useful. Escapes rather than literal bytes, so the test still says
    // what it tests when someone reads it.
    expect(isValidIdempotencyKey("k\u0000k")).toBe(false);
    expect(isValidIdempotencyKey("\u0001")).toBe(false);
    expect(isValidIdempotencyKey("k\u007f")).toBe(false);
  });

  it("refuses characters that are merely outside the class", () => {
    expect(isValidIdempotencyKey("k.k")).toBe(false);
    expect(isValidIdempotencyKey("k/k")).toBe(false);
    expect(isValidIdempotencyKey("ké")).toBe(false);
  });

  it("bounds the length, and the boundary is inclusive", () => {
    // BOTH SIDES of the boundary, because an off-by-one here is invisible: a
    // `<` where a `<=` belongs still passes every test that only checks a short
    // key and a wildly long one.
    expect(isValidIdempotencyKey("a".repeat(MAX_IDEMPOTENCY_KEY_LENGTH))).toBe(
      true,
    );
    expect(
      isValidIdempotencyKey("a".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1)),
    ).toBe(false);
  });

  it("agrees with the contract it re-states", () => {
    // THE BOUND AND THE CLASS ARE WRITTEN TWICE, here and in `openapi.yaml`,
    // because this is multipart and the generated zod validates JSON bodies
    // only, so nothing in the pipeline applies the contract's own rule to a
    // multer-parsed form. Two copies of a rule drift, and this drift is silent
    // in the expensive direction: the contract would promise a key length the
    // server refuses, or the server would accept one the contract forbids, and
    // every test on both sides would stay green.
    const spec = readFileSync(
      path.resolve(__dirname, "../../../../lib/api-spec/openapi.yaml"),
      "utf8",
    );
    // BOUNDED TO THE PROPERTY, and this is the whole test. Slicing to the end
    // of the document made it match a `maxLength` belonging to some other
    // schema entirely: `openapi.yaml` carries maxLength 200, 120, 100 and 40 on
    // various properties, so changing this constant to any of those still
    // "agreed with the contract", and deleting the contract's own maxLength
    // agreed too.
    const start = spec.indexOf("        idempotency_key:");
    expect(start).toBeGreaterThan(-1);
    // Ends at the next line indented NO DEEPER than this property, which is
    // either a sibling property at eight spaces or a dedent like `required:` at
    // six. Matching only siblings was not enough: `idempotency_key` is the last
    // property in its schema, so the block ran straight past `required:` and
    // into the next schema's properties. The control below caught that.
    const rest = spec.slice(start + 1);
    const ends = rest.search(/\n {0,8}[a-z_]+:/);
    const block = ends === -1 ? rest : rest.slice(0, ends);
    // A positive control on the slice itself: it must actually contain the
    // property it claims to have found, and nothing from the next one.
    expect(block).toContain("A key the client mints once per walkthrough");
    expect(block).not.toContain("required:");
    expect(block).toContain(`maxLength: ${MAX_IDEMPOTENCY_KEY_LENGTH}`);
    // Quote-agnostic: prettier rewrites the YAML's single quotes to double, so
    // matching the quoting would fail on a reformat rather than on a drift.
    expect(block).toMatch(/pattern: ["']\^\[A-Za-z0-9_-\]\+\$["']/);
  });

  it("stays well under the multipart field ceiling", () => {
    // busboy TRUNCATES a field value past `fieldSize` rather than raising, and
    // multer does not surface `valueTruncated`. If this bound ever passed that
    // ceiling, two different long keys would arrive as one identical truncated
    // value and silently become the same key: one PM's walkthrough answering
    // with another of their own. `reports.ts` sets fieldSize to 4096 on the
    // generate route.
    expect(MAX_IDEMPOTENCY_KEY_LENGTH).toBeLessThan(4096);
  });
});
