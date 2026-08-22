import fs from "fs/promises";
import fsSync from "fs";

/**
 * Open a stored path for READING, refusing a symlink and refusing anything that
 * is not a regular file.
 *
 * WHY THIS IS NOT `containedIn`, which is the guard the first draft of this
 * feature reached for. That helper realpaths the candidate's PARENT and
 * deliberately never inspects the final component, because its caller is about
 * to unlink something that may already be gone. Probed against the shipped
 * helper with a link at `<screenshots>/report_1/strip_001.jpg` pointing at a
 * file outside the tree, it answered `{ kind: "inside" }`, and reading through
 * that verdict returned the outside file's bytes. The sweep is safe anyway, but
 * only because `fs.rm` does not follow links: that is a property of `fs.rm`, not
 * a guarantee of the guard. `fs.createReadStream` does follow.
 *
 * `O_NOFOLLOW` refuses a symlinked final component with `ELOOP` (measured), and
 * the `fstat` on the descriptor rejects a directory or a device, which
 * `O_NOFOLLOW` alone happily opens.
 *
 * IT RETURNS THE OPEN DESCRIPTOR, and that is the second reason this exists.
 * Checking a path and then opening it by name is two syscalls with a gap, and
 * the reclamation sweep runs in this same process on its own hour. Streaming
 * from a descriptor already held means a file removed mid-response finishes
 * being sent instead of erroring, and a file removed before the open is a clean
 * refusal rather than a 500 on an entirely routine race.
 *
 * Containment is still worth checking by the caller, as defence in depth. It is
 * not the authorization: that is the report scope in the row lookup.
 */
export type OpenedFile =
  | { ok: true; handle: fs.FileHandle; size: number }
  | { ok: false; reason: "missing" | "not-a-regular-file" };

export async function openRegularFile(filePath: string): Promise<OpenedFile> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      filePath,
      fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // ELOOP is the symlink refusal and ENOENT is an ordinary missing file. Both
    // answer the caller the same way on purpose: a caller learns nothing from
    // the difference, and a stored path that turned out to be a link is not a
    // thing to describe over the wire.
    if (code === "ELOOP" || code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "missing" };
    }
    throw err;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      return { ok: false, reason: "not-a-regular-file" };
    }
    return { ok: true, handle, size: stat.size };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}
