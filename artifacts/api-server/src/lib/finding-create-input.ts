import { z } from "zod";
import { CreateFindingBody } from "@workspace/api-zod";

/**
 * The generated `CreateFindingBody`, adapted to what actually arrives on a
 * multipart request.
 *
 * Derived from the generated schema rather than restated, so that changing
 * openapi.yaml changes this too. Every constraint here (the length caps, the
 * status vocabulary, the minimum revision) comes from the spec; the only things
 * added are the two adjustments multipart forces.
 *
 * **One: `photo` is removed.** orval renders `format: binary` as
 * `zod.instanceof(File)`, which is a browser type. multer never puts the file on
 * `req.body` at all, it puts it on `req.file`, so leaving the key in the schema
 * would fail every request. The photo is validated by its CONTENT instead, in
 * photo-normalizer.ts, which is the only check that means anything for a file
 * about to be handed to pdfkit.
 *
 * **Two: `expected_revision` arrives as a string.** Every non-file multipart
 * field does. The generated schema types it `number`, and the obvious fix,
 * `z.coerce.number()`, is the trap this repo already documents for query
 * parameters (validate-query.ts): `Number()` cheerfully accepts `"0x10"` as 16,
 * `"1e2"` as 100, `"3.5"`, `" 7"` and `"Infinity"`. A revision is a plain
 * decimal counter, so it is matched as one and only then handed to the
 * generated constraint. Piping into `CreateFindingBody.shape.expected_revision`
 * rather than re-declaring `.min(1)` means the spec keeps owning the bound.
 *
 * Not made `.strict()` here: validate-body.ts does that to every schema it is
 * given, for reasons written up there, and this schema is used through the same
 * parse path. Unknown fields are rejected rather than silently stripped, which
 * matters more on multipart than on JSON, because a mistyped field name in a
 * hand-built FormData has no compiler to catch it.
 */
export const CreateFindingMultipartBody = CreateFindingBody.omit({
  photo: true,
}).extend({
  expected_revision: z
    .string()
    .regex(/^\d+$/, "expected_revision must be a plain decimal integer")
    .transform(Number)
    .pipe(CreateFindingBody.shape.expected_revision),
});

export type CreateFindingMultipartBody = z.infer<
  typeof CreateFindingMultipartBody
>;
