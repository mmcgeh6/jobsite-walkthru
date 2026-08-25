import fs from "fs";

/**
 * Does this file begin like a JPEG and carry a terminal marker.
 *
 * THIS IS A HEURISTIC AND ITS NAME SAYS SO. It is deliberately not called
 * "readable" or "drawable", because it cannot answer either: pdfkit forwards a
 * JPEG as `DCTDecode` without decoding it, so whether a picture is INTACT is not
 * knowable from four bytes. What it answers is narrower and is the one thing
 * that separates a half-written file from a whole one.
 *
 * WHY IT EXISTS. pdfkit reads SOF for the dimensions and never looks at the
 * entropy-coded data or the end of the file, so a screenshot whose write was
 * interrupted opens, reports its declared size, and draws. Probed against the
 * installed pdfkit with a real frame cut at five points: 2 and 5 per cent throw
 * the string `Invalid JPEG.`, and 20, 50 and 90 per cent all open as 400x300 and
 * embed. A general contractor then receives a picture that decodes part of the
 * way down, and nothing is logged.
 *
 * THE HEAD CHECK IS NOT REDUNDANT WITH PDFKIT'S OWN DISPATCH, which is what an
 * earlier version of this change assumed. pdfkit chooses its decoder by magic
 * bytes, and a PNG whose IDAT payload is corrupt while its chunk framing is
 * intact opens cleanly, draws, and then kills the process: png-js rethrows the
 * zlib failure from a callback, where neither the draw's catch nor the
 * measurement's can see it. Nothing writes a PNG screenshot today, so requiring
 * a JPEG head is what keeps that true rather than assuming it.
 *
 * A WINDOW, NOT THE LAST TWO BYTES. `FF` is byte-stuffed as `FF 00` inside
 * entropy-coded data, so `FF D9` cannot occur inside a scan: searching a bounded
 * tail refuses a truncation exactly as reliably as demanding the marker sit at
 * the very end, and additionally tolerates a producer that appends padding.
 * Requiring it at the end bought nothing and carried that whole class. The
 * window is small because the measured population has no padding at all: 87 of
 * 87 screenshots served by production, across six reports and three weeks, end
 * in `FF D9` exactly.
 *
 * TOTAL BY CONSTRUCTION. Every failure answers false; nothing here throws. The
 * caller runs before the try that has always wrapped the draw, so a throw would
 * turn one bad screenshot into a failed report, which is worse than the defect
 * being fixed and invisible to every fixture, all of which use whole images.
 *
 * SYNCHRONOUS, and not by preference. The renderer's draw is a plain
 * synchronous function called inside a Promise executor, so `fs.promises` cannot
 * be awaited from there. That is also why `openRegularFile` next door cannot
 * simply be reused despite already answering symlink, directory and missing
 * correctly; the symlink and directory rules here are copied from it on purpose.
 *
 * A FALSE REFUSAL IS SAFE, and that is what lets this be a heuristic at all.
 * `ensure-fresh-pdf.ts` decides on what the render actually omitted, so a
 * picture wrongly refused here leaves the report serving its stored document
 * rather than replacing it with one that has lost an image.
 */

/**
 * How far back to look for the terminal marker.
 *
 * Sixteen rather than two, for the byte-stuffing reason above, and sixteen
 * rather than more because the measured population carries no trailing bytes,
 * so every byte of window past the first two is tolerance for a producer this
 * repository does not have yet.
 */
const TAIL_WINDOW_BYTES = 16;

/**
 * The same three bytes `sniffPhotoFormat` uses in `photo-normalizer.ts`, spelled
 * the same way on purpose. Two spellings of "this is a JPEG" in one server is
 * the kind of drift that ends in the two disagreeing about one file. That module
 * is deliberately not imported: `pdf-generator.ts` reaches this file, and every
 * module it reaches is hashed into `PDF_LAYOUT_VERSION`, so importing the
 * normaliser would make editing an upload error message rebuild every stored
 * PDF.
 */
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_END_OF_IMAGE = Buffer.from([0xff, 0xd9]);

/** The shortest possible JPEG, `FF D8 FF D9`, is four bytes. */
const SHORTEST_POSSIBLE_JPEG = 4;

export function hasJpegFrameMarkers(filePath: string): boolean {
  let fd: number;
  try {
    // `O_NOFOLLOW` refuses a symlinked final component, matching the rule
    // `open-regular-file.ts` records: reading through a link returned the
    // outside file's bytes there, and refusing is the safe direction here too.
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return false;
  }

  try {
    // On the descriptor, not the path, so the size and the bytes below come
    // from one open file rather than two lookups of a name. It also answers a
    // directory here, which `O_NOFOLLOW` opens happily and a read would only
    // report as `EISDIR`.
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return false;
    if (stat.size < SHORTEST_POSSIBLE_JPEG) return false;

    const head = Buffer.alloc(JPEG_HEAD.length);
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length) return false;
    if (!head.equals(JPEG_HEAD)) return false;

    const windowLength = Math.min(TAIL_WINDOW_BYTES, stat.size);
    const tail = Buffer.alloc(windowLength);
    const read = fs.readSync(
      fd,
      tail,
      0,
      windowLength,
      stat.size - windowLength,
    );

    // A short read is not a whole file. Comparing what did arrive would let a
    // file shrinking under us answer about bytes that are no longer its end.
    if (read !== windowLength) return false;

    return tail.indexOf(JPEG_END_OF_IMAGE) !== -1;
  } catch {
    return false;
  } finally {
    // This file has already paid for an unclosed descriptor once: one was
    // leaked per failed render and cost an fd until restart. It matters more
    // here, because a report that declines to rebuild runs this on every
    // download, for ever.
    try {
      fs.closeSync(fd);
    } catch {
      /* already gone, or the process is past caring */
    }
  }
}
