/**
 * What counts as an idempotency key on a walkthrough upload.
 *
 * A FUNCTION RATHER THAN A REGEX AT THE CALL SITE, for the reason this
 * repository has already paid for once: a rule that only exists inside a route
 * handler cannot be driven directly, and a `Math.round` survived a mutation run
 * here because of exactly that.
 *
 * NOTHING IS TRIMMED, AND THAT IS THE WHOLE CANONICALISATION STORY. The
 * character class excludes whitespace, so " k " is refused rather than quietly
 * becoming "k". Trimming instead would mean " k " and "k" pass validation as
 * two spellings of one key, and whether they collide would then depend on
 * whether the trimmed or the raw value reached the INSERT. There is one
 * spelling of every accepted key, so the question cannot be asked.
 *
 * It also excludes the NUL and control characters Postgres rejects outright,
 * which would otherwise raise from the INSERT, after the whole 500MB upload had
 * already been received and written to the disk.
 *
 * The bound and the class are the contract's (`ReportGenerateInput`), stated
 * there as `maxLength` and `pattern`. They are re-stated here rather than
 * imported from the generated zod because this is multipart: the generated
 * schemas validate JSON bodies, and nothing in the pipeline applies them to a
 * multer-parsed form.
 */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isValidIdempotencyKey(value: string): boolean {
  return (
    value.length <= MAX_IDEMPOTENCY_KEY_LENGTH &&
    IDEMPOTENCY_KEY_PATTERN.test(value)
  );
}
