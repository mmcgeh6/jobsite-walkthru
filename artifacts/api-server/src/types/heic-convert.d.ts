/**
 * heic-convert 2.1.0 ships no types and has none on DefinitelyTyped.
 *
 * Hand-written against the actual implementation (`lib.js` in the installed
 * package), not against the README, and deliberately narrower than what the
 * library accepts: only the JPEG path and only the single-image entry point are
 * declared, because those are the only two this codebase uses and a declaration
 * broader than the call site is a promise nobody checked.
 *
 * The package is CommonJS with `module.exports = one`, so the default import is
 * the function itself.
 */
declare module "heic-convert" {
  interface HeicConvertOptions {
    buffer: Buffer;
    format: "JPEG" | "PNG";
    /** 0 to 1. The library defaults to 0.92 when omitted. */
    quality?: number;
  }
  function convert(options: HeicConvertOptions): Promise<Buffer>;
  export default convert;
}
