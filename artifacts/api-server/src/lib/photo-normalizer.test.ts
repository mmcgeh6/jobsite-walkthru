import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import {
  sniffPhotoFormat,
  normalizePhoto,
  photoRejectionMessage,
  MAX_EDGE_PX,
} from "./photo-normalizer";

/**
 * Every fixture here is GENERATED, not committed.
 *
 * The one exception is the optional HEIC below. Real HEIC files cannot be
 * produced by anything in this repo (sharp's prebuilt libvips cannot encode
 * HEIC, and ffmpeg is not a dev dependency), and the readily available sample
 * files on GitHub carry no licence, which is not something to commit into a
 * client's repository over a test fixture.
 */

/** A JPEG of the given size, optionally tagged with an EXIF orientation. */
async function makeJpeg(
  width: number,
  height: number,
  orientation?: number,
): Promise<Buffer> {
  const base = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 30, b: 30 },
    },
  }).jpeg();
  return orientation === undefined
    ? base.toBuffer()
    : base.withMetadata({ orientation }).toBuffer();
}

async function makePng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 20, g: 90, b: 200 },
    },
  })
    .png()
    .toBuffer();
}

/** Build an ISO base media file header with the given brand. */
function ftypHeader(brand: string): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(32, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write(brand, 8, "ascii");
  return buf;
}

describe("sniffPhotoFormat", () => {
  it("identifies a real JPEG produced by an encoder, not just the SOI marker", async () => {
    expect(sniffPhotoFormat(await makeJpeg(10, 10))).toBe("jpeg");
  });

  it("identifies a real PNG", async () => {
    expect(sniffPhotoFormat(await makePng(10, 10))).toBe("png");
  });

  it.each([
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
  ])("identifies the HEIF brand %s", (brand) => {
    expect(sniffPhotoFormat(ftypHeader(brand))).toBe("heic");
  });

  // The reason HEIF_BRANDS is an explicit set rather than a prefix match on
  // "he". `ftyp` brands are a flat namespace shared with every other ISO base
  // media format, MP4 included, so a loose match here is how a video gets handed
  // to an image decoder. These four are all real brands of things that are NOT
  // photos.
  it.each(["isom", "mp42", "avc1", "qt  "])(
    "refuses the non-HEIF ISO-BMFF brand %s, which shares the ftyp header",
    (brand) => {
      expect(sniffPhotoFormat(ftypHeader(brand))).toBeNull();
    },
  );

  it("refuses a PNG signature whose trailing CRLF/EOF bytes were mangled", async () => {
    // A PNG damaged by a text-mode transfer still starts with the first four
    // signature bytes. Accepting it here would mean pdfkit rejects it later,
    // which is the failure this module exists to move earlier.
    const png = await makePng(10, 10);
    const mangled = Buffer.from(png);
    mangled[4] = 0x0a;
    expect(sniffPhotoFormat(mangled)).toBeNull();
  });

  it("refuses a file too short to identify rather than reading past its end", () => {
    expect(sniffPhotoFormat(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(sniffPhotoFormat(Buffer.alloc(0))).toBeNull();
    expect(sniffPhotoFormat(Buffer.from("ftyp"))).toBeNull();
  });

  it("refuses arbitrary bytes", () => {
    expect(
      sniffPhotoFormat(Buffer.from("this is a text file, not a photo")),
    ).toBeNull();
  });
});

describe("normalizePhoto", () => {
  it("returns null for something that is not a photo, rather than throwing", async () => {
    expect(await normalizePhoto(Buffer.from("not an image at all"))).toBeNull();
  });

  it("turns a PNG into a JPEG, because that is what the PDF path needs", async () => {
    const out = await normalizePhoto(await makePng(50, 50));
    expect(out).not.toBeNull();
    // Asserted on the OUTPUT BYTES, not on which sharp method was called: this
    // is the property pdfkit actually checks when it decides whether to embed
    // the image or throw.
    expect(await sharp(out!).metadata()).toMatchObject({ format: "jpeg" });
  });

  it("applies EXIF orientation instead of leaving it for a renderer that ignores it", async () => {
    // A phone held upright records landscape pixels plus "rotate me". Browsers
    // honour that tag; pdfkit does not. Without .rotate() the same photo looks
    // correct in the app and lies on its side in the PDF handed to the general
    // contractor.
    const tagged = await makeJpeg(100, 40, 6);
    expect(await sharp(tagged).metadata()).toMatchObject({
      width: 100,
      height: 40,
      orientation: 6,
    });

    const out = await normalizePhoto(tagged);
    const meta = await sharp(out!).metadata();

    // The dimensions have to SWAP. Asserting that the orientation tag is gone
    // is not enough on its own: stripping metadata without rotating the pixels
    // also clears the tag, and would leave the picture permanently sideways
    // with no flag left to say so.
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(100);
    expect(meta.orientation).toBeUndefined();
  });

  it("caps the long edge so one report does not become a 30MB download", async () => {
    const out = await normalizePhoto(await makeJpeg(MAX_EDGE_PX * 2, 900));
    const meta = await sharp(out!).metadata();
    expect(meta.width).toBe(MAX_EDGE_PX);
    // Aspect ratio preserved rather than squashed to a box.
    expect(meta.height).toBe(450);
  });

  it("does NOT enlarge a photo that is already smaller than the cap", async () => {
    // Upscaling adds bytes and invents detail that was never in the picture. A
    // close-up of a label shot at 800px should stay 800px.
    const out = await normalizePhoto(await makeJpeg(800, 600));
    const meta = await sharp(out!).metadata();
    expect(meta.width).toBe(800);
    expect(meta.height).toBe(600);
  });
});

/**
 * The HEIC decode path, which is the entire reason this module converts on the
 * server rather than in the browser, and the one thing here that needs a real
 * file.
 *
 * Proven manually on 2026-08-02 against a genuine 41,465-byte iPhone-style HEIC
 * (`ftyp` brand `heic`): heic-convert produced a valid 118,704-byte JPEG in
 * 110ms, and sharp read it as 700x476. That measurement is why the decode
 * happens before the database transaction rather than inside it.
 *
 * To run this test, drop any `.heic` file at the path below:
 *   artifacts/api-server/src/lib/__fixtures__/sample.heic
 * It is gitignored. Skipping loudly rather than silently is the same choice
 * scripts/mobile-gate.mjs makes about playwright.
 */
const heicFixture = path.join(__dirname, "__fixtures__", "sample.heic");
const hasHeicFixture = fs.existsSync(heicFixture);

describe.skipIf(!hasHeicFixture)("normalizePhoto, HEIC", () => {
  it("decodes a HEIC into a JPEG, which is the whole reason this runs on the server", async () => {
    const raw = fs.readFileSync(heicFixture);
    expect(sniffPhotoFormat(raw)).toBe("heic");

    const out = await normalizePhoto(raw);
    expect(out).not.toBeNull();
    // pdfkit reads exactly these two bytes to decide whether to embed an image
    // or throw "Unknown image format.". Before this module existed, a HEIC
    // reached that throw, the PDF generator logged a warning and carried on,
    // and the report went to the general contractor with the photo missing.
    expect(out![0]).toBe(0xff);
    expect(out![1]).toBe(0xd8);
    expect(await sharp(out!).metadata()).toMatchObject({ format: "jpeg" });
  });
});

if (!hasHeicFixture) {
  // eslint-disable-next-line no-console
  console.warn(
    `[photo-normalizer.test] HEIC decode test SKIPPED: no fixture at ${heicFixture}. ` +
      `The HEIC path is the reason this module exists; see the comment above this warning.`,
  );
}

describe("photoRejectionMessage", () => {
  // Card 86bb9ap6n. The defect was a sentence that contradicted itself, so
  // every test here reads the whole sentence rather than checking a fragment is
  // present. A `toContain("HEIC")` passes on both the fixed wording and the
  // broken one.
  const ACCEPTED_CLAIMS = [
    "image/heic",
    "image/heif",
    "image/jpeg",
    "image/jpg",
    "image/png",
  ];

  it.each(ACCEPTED_CLAIMS)(
    "does not recite the accepted formats back at a file claiming %s",
    (claim) => {
      const message = photoRejectionMessage(claim);
      expect(message).toContain(claim);
      // The contradiction, stated as the thing that must not happen: the
      // sentence must not both refuse this file and list its claimed format as
      // acceptable.
      expect(message).not.toMatch(/JPEG, PNG and HEIC are accepted/);
      // and it must say what IS wrong, or it is a refusal with no reason.
      expect(message).toMatch(/did not decode/);
    },
  );

  it("is case insensitive about the claimed type, which is client supplied", () => {
    // A client is free to send "IMAGE/HEIC"; the contradiction would come back
    // if the comparison were exact.
    expect(photoRejectionMessage("IMAGE/HEIC")).not.toMatch(
      /JPEG, PNG and HEIC are accepted/,
    );
  });

  it("DOES name the accepted formats when the claim is not one of them", () => {
    // The other half. Removing the list entirely would fix the contradiction
    // and take the only actionable information with it.
    const message = photoRejectionMessage("application/zip");
    expect(message).toContain("application/zip");
    expect(message).toContain("JPEG, PNG and HEIC are accepted");
  });

  it("bounds the claim, which is a client-supplied multipart header", () => {
    // busboy caps a part header at 16KB, so without a bound here the 400 body
    // echoes whatever the client chose to anything that is not this app's
    // browser. The web client truncates at 300 for its own display, which is
    // not a guarantee about the response.
    const message = photoRejectionMessage("x".repeat(5000));
    expect(message.length).toBeLessThan(300);
    expect(message).toContain("…");
    // and it is still a usable sentence, not just a stump.
    expect(message).toContain("JPEG, PNG and HEIC are accepted");
  });

  it("drops control and bidi characters from the claim", () => {
    // Not XSS, because React escapes. The hazards are a terminal or log that
    // interprets an ESC sequence, and a bidi override that reorders the prose
    // AROUND it so the sentence reads as something else.
    const message = photoRejectionMessage("image/\u202Egepj\u001b[31m");
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(message).toContain("image/");
  });

  it("falls back to unknown when the claim is ONLY control characters", () => {
    // Cleaning before trimming is what makes this "unknown" rather than an
    // empty pair of quotes.
    const message = photoRejectionMessage("\u200b\u001b\u202e");
    expect(message).toContain('"unknown"');
  });

  it("says something usable when the client sent no type at all", () => {
    for (const missing of [undefined, "", "   "]) {
      const message = photoRejectionMessage(missing);
      expect(message).toContain('"unknown"');
      // An absent type is not a claim to an accepted format, so the list is the
      // right thing to show.
      expect(message).toContain("JPEG, PNG and HEIC are accepted");
    }
  });
});
