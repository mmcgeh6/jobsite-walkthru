import { describe, it, expect } from "vitest";
import fs from "fs";
import { createRequire } from "module";
import path from "path";
import sharp from "sharp";
import {
  sniffPhotoFormat,
  normalizePhoto,
  photoRejectionMessage,
  MAX_EDGE_PX,
} from "./photo-normalizer";

/**
 * Every fixture here is GENERATED at test time, except the HEIC below.
 *
 * Nothing in this repo can encode a HEIC (sharp's prebuilt libvips cannot, and
 * ffmpeg is not a dev dependency), so that one is generated once, outside the
 * repo, and committed; its docblock carries the command.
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
 * The fixture is committed and GENERATED, so there is no licence question: a
 * 64x48 gradient encoded by pillow-heif 1.8.0 (libheif 1.23.4), with
 *   uv run --with pillow-heif==1.8.0 python -c "from PIL import Image; import pillow_heif; pillow_heif.register_heif_opener(); Image.linear_gradient('L').resize((64, 48)).convert('RGB').save('sample.heic', quality=60)"
 * sha256 44b4cd586ca1263ffafe3381be213c840dbd35ec7488f30fcd6ca6ce16166eab
 *
 * No skip: a missing fixture fails, because a skipped decode test reads as a
 * passing one and this is the path a dependency bump breaks.
 */
const heicFixture = path.join(__dirname, "__fixtures__", "sample.heic");

describe("normalizePhoto, HEIC", () => {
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
    expect(await sharp(out!).metadata()).toMatchObject({
      format: "jpeg",
      width: 64,
      height: 48,
    });
  });

  // GHSA-rgj7-g3m4-5g8c is filed against the libheif inside sharp. The copy
  // that decodes HEIC here is compiled into libheif-js (heic-convert ->
  // heic-decode -> libheif-js), which carries no advisory of its own, so
  // `pnpm audit` reports nothing for it and this is the only check that a
  // lockfile change has not moved it back.
  it("decodes through libheif-js 1.23.2 or later", () => {
    const fromConvert = createRequire(require.resolve("heic-convert"));
    const fromDecode = createRequire(fromConvert.resolve("heic-decode"));
    const { version } = JSON.parse(
      fs.readFileSync(fromDecode.resolve("libheif-js/package.json"), "utf8"),
    ) as { version: string };
    const [major, minor, patch] = version.split(".").map(Number);
    expect(
      major * 1e6 + minor * 1e3 + patch,
      `libheif-js ${version}`,
    ).toBeGreaterThanOrEqual(1 * 1e6 + 23 * 1e3 + 2);
  });
});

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
