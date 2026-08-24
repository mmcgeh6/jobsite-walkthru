/**
 * The filename shapes this server ever writes for a finding's image.
 *
 * `frame_<n>.jpg` comes from the generation pipeline, one per finding, numbered
 * from the array index. `photo_<32 hex>.jpg` is a photo a PM uploaded, named
 * from 16 random bytes. Either may carry a `_r<angle>` suffix, which is a copy
 * of that picture turned the right way up.
 *
 * An exact alternation of known shapes, and NOT a general pattern like
 * `[\w.-]+\.jpg`. This is defence in depth rather than the real gate: the actual
 * authorization is `resolveOwnedScreenshotPath` matching the requested basename
 * against paths this server itself wrote for THIS report, and the served path is
 * the stored one rather than anything rebuilt from client input. But a
 * path-serving route is not the place to widen a validator by more than the
 * feature needs.
 *
 * IT LIVES IN ITS OWN MODULE SO NOTHING HAS TO COPY IT. It used to be private to
 * `routes/reports.ts`, and the convention was for a test to restate the pattern
 * next to whatever it had just written. That convention is what let rotation
 * ship a name this rejected: the suffix was pinned by a test that asserted the
 * name it produced and never asked whether that name was servable, so the
 * picture 400ed in the app while the PDF, which reads the path off disk, was
 * perfectly correct. A writer and a validator that agree by being the same
 * object cannot drift.
 *
 * The angles are enumerated rather than `\d+`. Zero never appears, because
 * turning a picture back to zero points the finding at the original file rather
 * than producing a derived one.
 */
export const SERVABLE_SCREENSHOT_FILENAME =
  /^(?:frame_\d+|photo_[0-9a-f]{32})(?:_r(?:90|180|270))?\.jpg$/;
