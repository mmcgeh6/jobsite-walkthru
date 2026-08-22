import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { openRegularFile } from "./open-regular-file";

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
