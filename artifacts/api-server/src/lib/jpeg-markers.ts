import fs from "fs";

/**
 * How far back to look for the terminal marker.
 *
 * Sixteen rather than two, for the byte-stuffing reason in the docblock below,
 * and sixteen rather than more because the measured population carries no
 * trailing bytes at all, so every byte of window past the first two is
 * tolerance for a producer this repository does not have yet.
 */
const TAIL_WINDOW_BYTES = 16;

/**
 * The same three bytes `sniffPhotoFormat` uses in `photo-normalizer.ts`,
 * spelled the same way on purpose. Two spellings of "this is a JPEG" in one
 * server is the kind of drift that ends in the two disagreeing about one file,
 * and `jpeg-markers.test.ts` feeds these bytes to that function so the drift
 * goes red rather than staying a hope.
 *
 * That module is deliberately not IMPORTED here: `pdf-generator.ts` reaches
 * this file, and every module it reaches is hashed into `PDF_LAYOUT_VERSION`,
 * so importing the normaliser would pull it plus sharp and heic-convert into
 * the digest and make editing an upload error message rebuild every stored PDF.
 * A test-only import costs nothing, because the test is not in that closure.
 */
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_END_OF_IMAGE = Buffer.from([0xff, 0xd9]);

/**
 * The fewest bytes that could carry the head and the terminal marker.
 *
 * NOT "the shortest possible JPEG", which is what an earlier version of this
 * comment called it. `FF D8 FF D9` is not a JPEG at all: it has no
 * start-of-frame marker and no scan, and pdfkit refuses it. This predicate
 * accepts it anyway, deliberately, and `jpeg-markers.test.ts` pins that as the
 * limit it is.
 *
 * The check below is an ACKNOWLEDGED EQUIVALENT MUTANT: no input can change its
 * answer, because a file of 0 to 2 bytes fails the head read and a file of 3
 * cannot hold `FF D9` in the window that is left. It stays as a statement of
 * intent, and it is recorded here so it is not counted as covered.
 */
const SHORTEST_HEAD_AND_TAIL = 4;

/**
 * Does this file begin like a JPEG and carry a terminal marker.
 *
 * THIS IS A HEURISTIC AND ITS NAME SAYS SO. It is deliberately not called
 * "readable" or "drawable", because it cannot answer either: pdfkit forwards a
 * JPEG as `DCTDecode` without decoding it, so whether a picture is INTACT is
 * not knowable from the two ends. It reads the start-of-image and end-of-image
 * markers and nothing between them. It does NOT read the start-of-FRAME marker,
 * which is why the name avoids the word frame, a word this repository already
 * uses for video frames.
 *
 * WHY IT EXISTS. pdfkit reads the start-of-frame marker for the dimensions and
 * never looks at the entropy-coded data or the end of the file, so a screenshot
 * whose write was interrupted opens, reports its declared size, and draws.
 * Probed against the installed pdfkit with a real frame cut at five points: 2
 * and 5 per cent throw the string `Invalid JPEG.`, and 20, 50 and 90 per cent
 * all open as 400x300 and embed. A general contractor then receives a picture
 * that decodes part of the way down, and nothing is logged.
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
 * entropy-coded data, so `FF D9` cannot occur inside a scan: searching a
 * bounded tail refuses a truncation exactly as reliably as demanding the marker
 * sit at the very end, and additionally tolerates a producer that appends
 * padding. Requiring it at the end bought nothing and carried that whole class.
 * Measured against production: 87 of 87 screenshots, across six reports and
 * three weeks, begin `FF D8` and end `FF D9` exactly.
 *
 * TOTAL BY CONSTRUCTION. Every failure answers false; nothing here throws. The
 * caller runs before the try that has always wrapped the draw, so a throw would
 * turn one bad screenshot into a failed report, which is worse than the defect
 * being fixed and invisible to every fixture, all of which use whole images.
 *
 * SYNCHRONOUS, and not by preference. The renderer's draw is a plain
 * synchronous function called inside a Promise executor, so `fs.promises`
 * cannot be awaited from there. That is also why `openRegularFile` next door
 * cannot simply be reused despite already answering symlink, directory and
 * missing correctly; the symlink and directory rules here are copied from it.
 *
 * WHEN A FALSE REFUSAL IS SAFE, AND WHEN IT IS NOT. An earlier version of this
 * paragraph said a wrong answer here always costs nothing, and that is true on
 * exactly one of three paths. `ensure-fresh-pdf.ts` only keeps the stored
 * document when the content is UNCHANGED and a stored file exists, which is the
 * renderer-only rebuild. On a content edit, on a jobsite rename, and on a
 * report's first render there is no better file to fall back to, so a picture
 * wrongly refused here is simply absent from what the contractor receives until
 * someone edits that report again. Tolerance in this predicate is therefore
 * cheap in one case and not free in the others.
 *
 * A TRANSIENT FAILURE IS NOT DISTINGUISHED FROM A FORMAT VERDICT, and the
 * paragraph above is why that matters: under descriptor exhaustion this answers
 * false for a perfectly good file. It is not a regression, because pdfkit's own
 * `openImage` reads the file too and fails the same way on the same errno, and
 * the picture was dropped before this function existed. It is written down
 * because this is now the FIRST place to see that errno, so it is the cheapest
 * place to tell the two apart if that is ever worth doing.
 */
export function beginsAndEndsLikeJpeg(filePath: string): boolean {
  let fd: number;
  try {
    // `O_NOFOLLOW` refuses a symlinked final component, matching the rule
    // `open-regular-file.ts` records: reading through a link returned the
    // outside file's bytes there, and refusing is the safe direction here too.
    //
    // `O_NONBLOCK` is load-bearing and was missing. `open` on a FIFO with no
    // writer BLOCKS INSIDE THE OPEN, so the `isFile` refusal below never runs
    // and this synchronous call hangs the event loop that also answers the
    // health check. Measured: a named pipe hung a five second probe, while
    // `/dev/zero` opened immediately and was correctly refused a line later.
    // With the flag the open returns at once and that refusal does its job.
    // It has no effect on the regular files this function is actually for.
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch {
    return false;
  }

  try {
    // On the descriptor, not the path, so the size and the bytes below come
    // from one open file rather than two lookups of a name. It also answers a
    // directory here, which `O_NOFOLLOW` opens happily and a read would only
    // report as `EISDIR`, and it is what rejects the FIFO and the device node
    // that `O_NONBLOCK` now lets us reach.
    const stat = fs.fstatSync(fd);
    // ACKNOWLEDGED EQUIVALENT MUTANT, measured: deleting this line changes the
    // answer for no input the tests can construct. A directory fails the read
    // with EISDIR, a pipe with a writer fails it with EAGAIN because of the
    // flag above, and a character device reads zeros that fail the head check.
    // It stays because it is the only thing that would refuse a device whose
    // first and last bytes happened to look like a picture, and because reading
    // the type is what the refusal is actually ABOUT. Recorded so it is not
    // counted as covered.
    if (!stat.isFile()) return false;
    if (stat.size < SHORTEST_HEAD_AND_TAIL) return false;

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
    //
    // EQUIVALENT MUTANT, measured: a regular file always returns the bytes
    // asked for at an offset the fstat above proved is there, so only a file
    // truncated between the two would differ and no test can arrange that. It
    // stays because that race is the exact fault this whole check is about.
    if (read !== windowLength) return false;

    return tail.indexOf(JPEG_END_OF_IMAGE) !== -1;
  } catch {
    // DEFENSIVE, and unreachable as the code stands: the type check above
    // rejects everything whose read is known to fail, so nothing a test can
    // build reaches here. Totality rests on the catch around the OPEN, which is
    // covered. This one is for a read that fails on a real disk.
    return false;
  } finally {
    // This file has already paid for an unclosed descriptor once: one was
    // leaked per failed render and cost an fd until restart. It matters more
    // here, because this runs once per finding on every render.
    try {
      fs.closeSync(fd);
    } catch {
      /* already gone, or the process is past caring */
    }
  }
}
