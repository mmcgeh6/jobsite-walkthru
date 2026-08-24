import sharp from "sharp";
import heicConvert from "heic-convert";

/**
 * Turn a photo a PM picked on their phone into something pdfkit will actually
 * embed, right way up, at a size that does not ruin the download.
 *
 * This module exists because of one specific silent failure. pdfkit reads the
 * leading bytes of an image and accepts EXACTLY two formats, JPEG and PNG,
 * throwing `Unknown image format.` for anything else (pdfkit/js/pdfkit.js, the
 * `else` at the end of its image opener). pdf-generator.ts wraps `doc.image()`
 * in a try/catch that logs a warning and carries on rendering, which is the
 * right behaviour for a screenshot whose frame went missing and exactly the
 * wrong one here: an iPhone shoots HEIC by default, so without this the upload
 * would answer 201, the finding would be stored, and the PDF handed to the
 * general contractor would simply not contain the photo. One log line, no error,
 * nobody looking.
 *
 * Two more problems ride along, and both produce a document that is wrong rather
 * than one that fails:
 *
 * - EXIF orientation. A phone held upright records landscape pixels plus a
 *   "rotate me" flag. Browsers honour it, and so does pdfkit 0.18.0: it swaps
 *   the axes before it fits whenever the flag is above 4, measured rather than
 *   read. So the picture no longer lies on its side in the PDF, and this bullet
 *   is not a "document that is wrong" case any more.
 *
 *   It is still worth doing here, for a different reason than the original one.
 *   The renderer now picks a portrait or landscape box from the picture's
 *   EFFECTIVE shape, so the flag is an input to a layout decision as well as to
 *   the draw. Baking the rotation into the pixels means that decision depends
 *   on one thing rather than on two implementations agreeing, which is the
 *   failure `measureFindingPhoto` is shaped to avoid.
 * - Size. A 12MP photo is around 4MB and pdfkit embeds it whole, so a handful of
 *   manual findings turns a report into a 30MB download over jobsite cellular.
 *
 * Doing all three on the SERVER rather than in the browser is the decision this
 * module encodes. The client-side alternative (canvas re-encode) is cheaper and
 * fixes the same three things, but it can only re-encode what the browser can
 * decode, and Chrome and Firefox cannot decode HEIC. The answer must not depend
 * on which browser the PM happens to be holding.
 */

/**
 * The longest edge of a stored photo, in pixels.
 *
 * The PDF draws a screenshot into a box 295pt wide and 180 or 240pt tall,
 * the taller one when the picture is portrait
 * (pdf-generator.ts), so at 150dpi it can never use more than ~670px. 1600 is
 * comfortably above that, which leaves room for the app's own full-size view and
 * for the box to grow, while cutting a 12MP phone photo to roughly a tenth of
 * its bytes.
 */
export const MAX_EDGE_PX = 1600;

/**
 * JPEG quality for the stored photo, 1 to 100.
 *
 * 85 is the usual point where artefacts stop being visible on photographic
 * content. These are pictures of unfinished construction, where the thing being
 * looked at is a gap, a missing bracket or a wet patch, so this is not a place
 * to be clever about bytes.
 */
export const JPEG_QUALITY = 85;

/**
 * Largest upload accepted, in bytes.
 *
 * A 12MP iPhone JPEG is roughly 4MB and the HEIC roughly half that, so 25MB
 * accepts anything a phone camera produces with a wide margin, while refusing a
 * RAW file or a mis-selected video outright rather than spending seconds
 * decoding it. Enforced by multer, before the bytes are all read.
 */
export const MAX_PHOTO_BYTES = 25 * 1024 * 1024;

/** Formats this server can turn into something pdfkit will embed. */
export type PhotoFormat = "jpeg" | "png" | "heic";

/**
 * ISO base media file format brands that mean "this is HEIC or HEIF".
 *
 * `mif1` and `msf1` are the generic HEIF brands; the `heic`/`heix`/`hevc`/`hevx`
 * family are the HEVC-coded ones an iPhone actually writes. Listed rather than
 * prefix-matched on "he" because `ftyp` brands are a flat namespace shared with
 * every other ISO-BMFF format, MP4 among them, and a prefix match is how a video
 * gets fed to an image decoder.
 */
const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
]);

/**
 * Identify a photo by its CONTENT, never by its declared type.
 *
 * `file.mimetype` comes from the client, and the existing video upload trusts it
 * (`reports.ts`, `fileFilter`). That is defensible there because the video's
 * only consumer is Gemini, which fails loudly and asynchronously. It is not
 * defensible here: the consumer is `doc.image()`, and a lie about the type
 * surfaces as a PDF quietly missing a picture. Reading the bytes means the
 * validator and pdfkit are looking at the same thing.
 *
 * Returns null for anything not convertible, including a file too short to
 * identify. The caller turns that into a 400 that names what arrived.
 */
export function sniffPhotoFormat(bytes: Buffer): PhotoFormat | null {
  // JPEG: SOI marker followed by any marker byte. The third byte is checked
  // because FF D8 alone appears at the start of other things.
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "jpeg";
  }

  // PNG: the full 8-byte signature, not just the first four. The trailing
  // CRLF/EOF bytes are there to catch a file mangled by a text-mode transfer,
  // and a mangled PNG is one pdfkit would reject after we had accepted it.
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }

  // HEIC/HEIF: an ISO base media file, so bytes 4 to 8 are the literal "ftyp"
  // and 8 to 12 are the major brand. The size field in the first four bytes is
  // deliberately not validated; it varies and getting it wrong would reject real
  // photos to guard against nothing.
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 4, 8) === "ftyp" &&
    HEIF_BRANDS.has(bytes.toString("ascii", 8, 12))
  ) {
    return "heic";
  }

  return null;
}

/**
 * Convert an accepted photo to a JPEG pdfkit can embed, upright and bounded.
 *
 * Rejects by returning null rather than throwing, so the caller can answer 400
 * and delete the upload on the same path it handles every other rejection.
 * Throwing is reserved for a decoder that fails on a file this module already
 * claimed it could read, which is a real fault rather than a bad request.
 *
 * `.rotate()` with NO argument is the load-bearing call. With an argument it
 * rotates by that many degrees; with none it applies whatever the EXIF
 * orientation says and clears the tag, which is precisely the mismatch pdfkit
 * cannot resolve on its own. Passing a number here would silently disable the
 * fix while looking more explicit.
 */
export async function normalizePhoto(input: Buffer): Promise<Buffer | null> {
  const format = sniffPhotoFormat(input);
  if (format === null) return null;

  // sharp's prebuilt binaries cannot read HEIC. libvips supports it, but only
  // when compiled against libheif, and the prebuilt libvips that ships with
  // sharp deliberately is not, because of the licensing on the HEIF library.
  // Installing sharp and expecting HEIC to work is the trap; this branch is the
  // whole reason heic-convert is a dependency.
  //
  // Decode only. heic-convert emits JPEG here and sharp does the rest, so
  // nothing in this codebase ever ENCODES HEIC, which is what would have
  // dragged in x265 and its licence.
  const decoded =
    format === "heic"
      ? await heicConvert({ buffer: input, format: "JPEG", quality: 1 })
      : input;

  return sharp(decoded)
    .rotate()
    .resize({
      width: MAX_EDGE_PX,
      height: MAX_EDGE_PX,
      fit: "inside",
      // Without this a small photo is UPSCALED to the box, which adds bytes and
      // invents detail that was never in the picture. A close-up of a label
      // shot at 800px should stay 800px.
      withoutEnlargement: true,
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
}

/**
 * The MIME types a client can send that name a format this server accepts.
 *
 * Only ever compared against the CLAIMED type, and only to decide what to say
 * in a rejection. Nothing is admitted on the strength of it: what a file is
 * comes from `sniffPhotoFormat` reading the bytes, and that does not change.
 */
const CLAIMS_AN_ACCEPTED_FORMAT = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/heic",
  "image/heif",
]);

/**
 * What to tell a project manager when their photo will not open. Card 86bb9ap6n.
 *
 * THE OLD SENTENCE CONTRADICTED ITSELF IN ITS MOST COMMON CASE. It read `That
 * file is not a photo this server can read (received "image/heic"). JPEG, PNG
 * and HEIC are accepted.` An iPhone shoots HEIC by default, so the flagship
 * rejection told a PM in one breath that their HEIC was unreadable and that
 * HEIC is accepted. Both halves were true and the sentence was still nonsense,
 * because the real cause is neither: the file was LABELLED a format we take and
 * its contents did not decode.
 *
 * So the accepted-formats list is now printed only when it is the actual
 * explanation, which is when the claimed type is not one we take. When the
 * claim IS one we take, naming the list is the contradiction, and what the PM
 * needs instead is to know the file itself is the problem.
 *
 * The claimed type is still quoted in both branches, and still as a claim
 * rather than as fact, because "invalid file" is not something a PM standing in
 * a half-built warehouse can act on.
 *
 * THE CLAIM IS UNTRUSTED INPUT AND IS BOUNDED AND CLEANED HERE, not by a
 * caller. An earlier version of this docstring said truncation was the caller's
 * job; the only caller did no truncating, and the one bound that existed lived
 * in the WEB CLIENT, which is not where a guarantee about a server response
 * belongs. `mimetype` comes from a multipart part header, which busboy caps at
 * 16KB, so without this an authenticated client could make a 400 body echo 16KB
 * of text it chose to anything that is not this app's browser: curl, a future
 * mobile client, an error aggregator, a proxy access log.
 *
 * Cleaned as well as bounded. React escapes HTML, so this is not an XSS hole,
 * but the value passes through terminals and logs where an ESC sequence is
 * interpreted, and a bidi override (U+202E) reorders the prose AROUND it, so
 * the sentence a PM reads can be made to say something else. Dropping the
 * Cc/Cf categories removes both classes at once and leaves every legitimate
 * MIME type untouched, since those are ASCII by specification. Raised by the
 * security specialist.
 */
const MAX_CLAIM_CHARS = 64;

export function photoRejectionMessage(claimedType: string | undefined): string {
  // Control characters and format/bidi characters out first, THEN trim: a value
  // made only of them would otherwise survive as an empty quoted string rather
  // than falling through to "unknown".
  const cleaned = (claimedType ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  const bounded =
    cleaned.length > MAX_CLAIM_CHARS
      ? `${cleaned.slice(0, MAX_CLAIM_CHARS - 1)}…`
      : cleaned;
  const claim = bounded === "" ? "unknown" : bounded;
  if (CLAIMS_AN_ACCEPTED_FORMAT.has(claim.toLowerCase())) {
    return `That photo could not be opened. It arrived as "${claim}", which is a format we accept, but the file itself did not decode, so it may be damaged or only partly uploaded.`;
  }
  return `That file could not be opened as a photo. It arrived as "${claim}". JPEG, PNG and HEIC are accepted.`;
}
