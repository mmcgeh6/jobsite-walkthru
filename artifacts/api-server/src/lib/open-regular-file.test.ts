import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { openRegularFile } from "./open-regular-file";
import { copyFrameExclusive, discardFrame } from "./frame-candidates";

/**
 * THE GUARD THAT REPLACED `containedIn` ON THE READ PATH.
 *
 * This file exists because the first draft of the frame picker used
 * `containedIn` before streaming, on the strength of a comment saying it handles
 * symlinks. It handles one INSIDE the path. The final component it never looks
 * at, deliberately, because its caller is about to unlink something that may
 * already be gone. Probed against the shipped helper: a link at
 * `report_1/strip_001.jpg` pointing outside the tree answered
 * `{ kind: "inside" }`, and reading through that verdict returned the outside
 * file's bytes.
 *
 * Every case below carries its control. A refusal test alone passes on a
 * function that refuses everything, which is the shape this repository has
 * shipped twice: a gate that measures nothing and reports clean.
 */
describe("opening a stored path for reading", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "open-regular-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("opens a real file and reports its size", async () => {
    const p = path.join(dir, "frame.jpg");
    await fs.writeFile(p, "0123456789");

    const opened = await openRegularFile(p);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.size).toBe(10);
    await opened.handle.close();
  });

  // THE CASE THE WHOLE MODULE EXISTS FOR. The link is the LAST component, which
  // is exactly where `containedIn` stops looking.
  it("refuses a symlinked final component", async () => {
    const outside = path.join(dir, "secret.txt");
    await fs.writeFile(outside, "not a frame");
    const link = path.join(dir, "frame.jpg");
    await fs.symlink(outside, link);

    const opened = await openRegularFile(link);
    expect(opened).toEqual({ ok: false, reason: "missing" });
  });

  // The control for the case above, and it is not decoration: without it, a
  // function that always refused would pass the symlink test. The two run
  // against files in the same directory with the same name shape, so the only
  // difference between them is the link itself.
  it("still opens a regular file sitting beside a refused link", async () => {
    const outside = path.join(dir, "secret.txt");
    await fs.writeFile(outside, "not a frame");
    await fs.symlink(outside, path.join(dir, "linked.jpg"));
    const real = path.join(dir, "real.jpg");
    await fs.writeFile(real, "frame bytes");

    expect(await openRegularFile(path.join(dir, "linked.jpg"))).toEqual({
      ok: false,
      reason: "missing",
    });
    const opened = await openRegularFile(real);
    expect(opened.ok).toBe(true);
    if (opened.ok) await opened.handle.close();
  });

  // `O_NOFOLLOW` opens a directory happily. The `fstat` is what refuses it, and
  // deleting that check leaves this the only red test.
  it("refuses a directory, which O_NOFOLLOW alone would open", async () => {
    const sub = path.join(dir, "strip_1");
    await fs.mkdir(sub);

    expect(await openRegularFile(sub)).toEqual({
      ok: false,
      reason: "not-a-regular-file",
    });
  });

  // A routine race rather than an error: the reclamation sweep runs in this
  // same process on its own hour, so a PM can be looking at a strip when it
  // goes. The caller answers 404 for this, never 500.
  it("reports a missing file rather than throwing", async () => {
    expect(await openRegularFile(path.join(dir, "gone.jpg"))).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  it("reports a path whose parent is a file rather than throwing", async () => {
    const f = path.join(dir, "notadir");
    await fs.writeFile(f, "x");
    expect(await openRegularFile(path.join(f, "frame.jpg"))).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  // The descriptor is the point. Streaming from a path means the check and the
  // open are two syscalls with a gap the sweep can land in; streaming from a
  // handle already held cannot be interrupted that way, and a file unlinked
  // mid-response finishes being sent.
  it("keeps reading after the file is unlinked", async () => {
    const p = path.join(dir, "frame.jpg");
    await fs.writeFile(p, "frame bytes");

    const opened = await openRegularFile(p);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    await fs.rm(p);
    const contents = await opened.handle.readFile("utf8");
    expect(contents).toBe("frame bytes");
    await opened.handle.close();
  });
});

/**
 * The write side of the picker, which the store's recording fake cannot reach.
 *
 * Two properties, and neither is theoretical. The first is the reason the write
 * is exclusive at all; the second is what stops that exclusivity from turning a
 * single crashed attempt into a permanent refusal.
 */
describe("adopting a frame onto disk", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "adopt-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("writes the chosen bytes under the new name", async () => {
    const from = path.join(dir, "strip_003.jpg");
    const to = path.join(dir, "frame_1042.jpg");
    await fs.writeFile(from, "CHOSEN");

    // TRUE: this call created it, so undoing it is this call's responsibility.
    await expect(copyFrameExclusive(from, to)).resolves.toBe(true);

    expect(await fs.readFile(to, "utf8")).toBe("CHOSEN");
  });

  // A CRASHED ATTEMPT MUST NOT POISON THE RETRY. The destination is derived
  // from the row id, so it is byte-for-byte the same target every time. An
  // exclusive create that refused its own leftover would leave the database
  // saying no choice happened while the disk made that choice impossible for
  // ever.
  it("tolerates its own leftover from a rolled-back attempt", async () => {
    const from = path.join(dir, "strip_003.jpg");
    const to = path.join(dir, "frame_1042.jpg");
    await fs.writeFile(from, "CHOSEN");
    await fs.writeFile(to, "CHOSEN");

    // FALSE: it did not create this file. The caller uses that to decide
    // whether an undo is its to perform, so a leftover from a crashed earlier
    // attempt is not removed by a failure that has nothing to do with it.
    await expect(copyFrameExclusive(from, to)).resolves.toBe(false);
    expect(await fs.readFile(to, "utf8")).toBe("CHOSEN");
  });

  // The control, and it is what keeps the tolerance above from being a plain
  // overwrite: a name already holding SOMETHING ELSE is the collision the
  // exclusive create exists for, and it still refuses.
  //
  // IT ALSO LEAVES THAT FILE ALONE. The cleanup for a short write lives inside
  // this function precisely so it can tell "the bytes I just wrote" from "a
  // file that was already here", and an earlier version discarded at the caller
  // on ANY throw, which deleted the very file the refusal was protecting.
  it("refuses a name already holding different bytes, and does not delete it", async () => {
    const from = path.join(dir, "strip_003.jpg");
    const to = path.join(dir, "frame_1042.jpg");
    await fs.writeFile(from, "CHOSEN");
    await fs.writeFile(to, "SOMEBODY ELSE'S SCREENSHOT");

    await expect(copyFrameExclusive(from, to)).rejects.toThrow();
    expect(await fs.readFile(to, "utf8")).toBe("SOMEBODY ELSE'S SCREENSHOT");
  });

  // Same property from the other direction: a source that cannot be read throws
  // before anything is written, and nothing at the destination is touched.
  it("leaves an existing destination alone when the source is unreadable", async () => {
    const to = path.join(dir, "frame_1042.jpg");
    await fs.writeFile(to, "SOMEBODY ELSE'S SCREENSHOT");

    await expect(
      copyFrameExclusive(path.join(dir, "gone.jpg"), to),
    ).rejects.toThrow(/not a regular file/);
    expect(await fs.readFile(to, "utf8")).toBe("SOMEBODY ELSE'S SCREENSHOT");
  });

  // The source goes through the same refusal the serving route uses, or a
  // symlink refused on the read side gets adopted through the back door and
  // then served as a screenshot for ever.
  it("refuses to adopt a symlinked source", async () => {
    const outside = path.join(dir, "secret.txt");
    await fs.writeFile(outside, "not a frame");
    const from = path.join(dir, "strip_003.jpg");
    await fs.symlink(outside, from);

    await expect(
      copyFrameExclusive(from, path.join(dir, "frame_1042.jpg")),
    ).rejects.toThrow(/not a regular file/);
  });

  it("discards a frame without complaining about one already gone", async () => {
    const at = path.join(dir, "frame_1042.jpg");
    await fs.writeFile(at, "x");
    await discardFrame(at);
    expect(await fs.readFile(at, "utf8").catch(() => null)).toBeNull();
    await expect(discardFrame(at)).resolves.toBeUndefined();
  });
});
