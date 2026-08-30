import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FileHandle } from "fs/promises";

// A SEPARATE FILE PURELY FOR THIS MOCK. `dropbox-client.test.ts` drives the real
// filesystem on purpose, and `vi.mock` is module-wide, so putting this there
// would quietly turn every symlink, empty-file and not-a-regular-file test in
// that file into an assertion about a fake.
vi.mock("./open-regular-file", () => ({ openRegularFile: vi.fn() }));

import { openRegularFile } from "./open-regular-file";
import { createDropboxUploader } from "./dropbox-client";
import { DropboxSyncError } from "./dropbox-sync-runner";

const CREDS = {
  appKey: "key",
  appSecret: "secret",
  refreshToken: "refresh",
};

/**
 * WHY THIS FILE EXISTS, in one sentence: "it never issued the upload request"
 * does NOT prove the bytes were never read.
 *
 * The card's claim is about ORDER, that the ceiling is tested before anything is
 * allocated. An implementation that read the whole file and then threw would
 * satisfy every assertion in `dropbox-client.test.ts`, including the one that
 * counts zero network calls, while allocating exactly the memory the guard
 * exists to prevent. The only instrument that can see the order is the read
 * itself, so this file supplies a handle whose `read` is a spy.
 *
 * AND IT CARRIES ITS POSITIVE CONTROL. A test whose entire conclusion is "the
 * spy was not called" passes just as happily when the spy could never have been
 * called at all, which is how a vacuous instrument gets mistaken for a proof.
 * The second test below requires the SAME spy to fire on the success path, so a
 * zero in the first one means something.
 */
const fakeHandle = (bytes: Buffer, chunk = Infinity) => {
  const read = vi.fn(
    async (
      buf: Buffer,
      offset: number,
      length: number,
      position: number,
    ): Promise<{ bytesRead: number; buffer: Buffer }> => {
      if (position >= bytes.length) return { bytesRead: 0, buffer: buf };
      // `chunk` caps how much one call will hand back, so a test can force the
      // loop to iterate. Without it every fixture is satisfied in a single read
      // and the loop's offset and position arithmetic is never exercised.
      const end = Math.min(position + Math.min(length, chunk), bytes.length);
      const bytesRead = bytes.copy(buf, offset, position, end);
      return { bytesRead, buffer: buf };
    },
  );
  const close = vi.fn(async () => {});
  return { read, close, handle: { read, close } as unknown as FileHandle };
};

const okResponse = (body: string) =>
  new Response(body, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });

/** token, then account, then the parent folder probe, then the upload. */
const fetchImpl = vi.fn(async (url: string | URL | Request) => {
  const href = String(url);
  if (href.includes("oauth2/token")) {
    return okResponse(
      JSON.stringify({ access_token: "tok", expires_in: 14400 }),
    );
  }
  if (href.includes("get_current_account")) {
    return okResponse(
      JSON.stringify({ root_info: { root_namespace_id: "1" } }),
    );
  }
  if (href.includes("get_metadata")) {
    return okResponse(JSON.stringify({ ".tag": "folder", name: "x" }));
  }
  return okResponse("{}");
}) as unknown as typeof fetch;

describe("the ceiling is tested before the bytes are read", () => {
  // SPIED, because `read` alone cannot see the claim this file makes. The card
  // is about not ALLOCATING the file's size, and moving the allocation above the
  // ceiling check reintroduces exactly that while still throwing the right error
  // and still never calling `read`. Watching the allocation is the only
  // instrument that fails on that mutation.
  //
  // `allocUnsafeSlow` because that is what the client calls; the unpooled form is
  // deliberate there. This spy is why swapping the two was noticed rather than
  // assumed, which is the whole argument for the positive control below.
  let allocSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(openRegularFile).mockReset();
    vi.mocked(fetchImpl).mockClear();
    allocSpy = vi.spyOn(Buffer, "allocUnsafeSlow");
  });

  afterEach(() => {
    allocSpy.mockRestore();
  });

  it("never reads or allocates for a file above the ceiling", async () => {
    const { read, handle } = fakeHandle(Buffer.alloc(0));
    // A size far above the ceiling, with a handle that holds nothing. The size
    // is what the guard reads, so the two need not agree; that they do not is
    // the point, because a `readFile` implementation would return zero bytes and
    // the old length check would have called it a changed file rather than an
    // oversized one.
    vi.mocked(openRegularFile).mockResolvedValue({
      ok: true,
      handle,
      size: 500 * 1024 * 1024,
    });

    const uploader = createDropboxUploader(CREDS, { fetchImpl });
    const err = await uploader
      .uploadPdf(
        "/root/x.pdf",
        "/data/pdfs/9/report.pdf",
        new AbortController().signal,
      )
      .catch((e: DropboxSyncError) => e);

    expect((err as DropboxSyncError).kind).toBe("permanent");
    expect((err as DropboxSyncError).message).toContain("delivery ceiling");
    // THE ASSERTIONS THIS FILE IS FOR. `read` alone is not enough: the claim is
    // that the file's size was never ALLOCATED, and a buffer taken before the
    // ceiling check would still throw the right error without reading a byte.
    expect(read).not.toHaveBeenCalled();
    expect(allocSpy).not.toHaveBeenCalledWith(500 * 1024 * 1024);
    expect(allocSpy).not.toHaveBeenCalledWith(500 * 1024 * 1024 + 1);
    // And the descriptor was still handed back, because the refusal happens
    // inside the try whose finally closes it.
    expect(vi.mocked(handle.close)).toHaveBeenCalled();
  });

  it("reads a file under the ceiling, with the same instrument", async () => {
    // THE POSITIVE CONTROL. Without this, a `read` spy that could never fire
    // would satisfy the test above perfectly.
    const bytes = Buffer.from("%PDF-1.7 small enough");
    const { read, handle } = fakeHandle(bytes);
    vi.mocked(openRegularFile).mockResolvedValue({
      ok: true,
      handle,
      size: bytes.length,
    });

    const uploader = createDropboxUploader(CREDS, { fetchImpl });
    await uploader.uploadPdf(
      "/root/x.pdf",
      "/data/pdfs/9/report.pdf",
      new AbortController().signal,
    );

    expect(read).toHaveBeenCalled();
    // POSITIVE CONTROL FOR THE ALLOCATION SPY TOO. Without this, an
    // `allocUnsafe` spy that could never match anything would satisfy the two
    // not-called assertions above exactly as well as a working one does.
    expect(allocSpy).toHaveBeenCalledWith(bytes.length + 1);
    // The bytes that actually went to Dropbox came off that handle, so the read
    // is on the delivery path rather than incidental.
    const upload = vi
      .mocked(fetchImpl)
      .mock.calls.find(([u]) => String(u).includes("files/upload"));
    expect(upload).toBeDefined();
    expect(Buffer.from(upload![1]!.body as Uint8Array)).toEqual(bytes);
  });

  it("reassembles a file that arrives in several short reads", async () => {
    // THE LOOP'S ARITHMETIC, which nothing else here exercises. Every other
    // fixture is filled by a single read from offset 0 at position 0, so a wrong
    // offset or a wrong position is invisible: the body still comes back the
    // right LENGTH, so the change check below the loop stays quiet, and a
    // scrambled PDF is written over the delivered one with `mode: overwrite`.
    // This is the only path in the feature that can corrupt a deliverable rather
    // than fail to produce one, and replacing `readFile` is what created it.
    const bytes = Buffer.from(
      "%PDF-1.7 abcdefghijklmnopqrstuvwxyz0123456789 tail",
    );
    const { read, handle } = fakeHandle(bytes, 4);
    vi.mocked(openRegularFile).mockResolvedValue({
      ok: true,
      handle,
      size: bytes.length,
    });

    const uploader = createDropboxUploader(CREDS, { fetchImpl });
    await uploader.uploadPdf(
      "/root/x.pdf",
      "/data/pdfs/9/report.pdf",
      new AbortController().signal,
    );

    // The loop really looped, so the assertion below is about reassembly rather
    // than about a single copy that happened to be correct.
    expect(read.mock.calls.length).toBeGreaterThan(2);
    const upload = vi
      .mocked(fetchImpl)
      .mock.calls.find(([u]) => String(u).includes("files/upload"));
    // BY VALUE, never by length. Every offset and position mutation produces a
    // body of exactly the right length and the wrong bytes.
    expect(Buffer.from(upload![1]!.body as Uint8Array)).toEqual(bytes);
  });

  it("refuses a file that grew after the ceiling was checked", async () => {
    // A read capped at exactly `size` could not notice growth: it would stop at
    // the ceiling it was sized to and upload a truncated PDF over the one the
    // contractor already has, with `mode: overwrite`. The buffer is one byte
    // larger than the checked size for this case alone, so a grown file comes
    // back with `filled` above `size` and the single comparison refuses it.
    const bytes = Buffer.from("%PDF-1.7 this file got longer than advertised");
    const { handle } = fakeHandle(bytes);
    vi.mocked(openRegularFile).mockResolvedValue({
      ok: true,
      handle,
      size: 10,
    });

    const uploader = createDropboxUploader(CREDS, { fetchImpl });
    const err = await uploader
      .uploadPdf(
        "/root/x.pdf",
        "/data/pdfs/9/report.pdf",
        new AbortController().signal,
      )
      .catch((e: DropboxSyncError) => e);

    // TRANSIENT, unlike the ceiling: this observes change rather than size, and
    // the next sweep reads whatever the file settled into.
    expect((err as DropboxSyncError).kind).toBe("transient");
    expect((err as DropboxSyncError).message).toContain("in motion");
    expect(
      vi
        .mocked(fetchImpl)
        .mock.calls.some(([u]) => String(u).includes("files/upload")),
    ).toBe(false);
  });

  it("abandons a read whose deadline expired mid-loop", async () => {
    // THE ONE PHASE THE DEADLINE COULD NOT END. `handle.read` does not observe
    // the signal, so before this guard a disk that stopped answering parked the
    // tick inside this loop with the timer long since fired, nothing rejecting,
    // and the poller's guard still held. Added when the single `readFile` await
    // became N awaits; the test exists because the previous guard added without
    // one showed up as a surviving mutant.
    const bytes = Buffer.from("%PDF-1.7 arrives in small pieces, slowly");
    const { read, handle } = fakeHandle(bytes, 4);
    vi.mocked(openRegularFile).mockResolvedValue({
      ok: true,
      handle,
      size: bytes.length,
    });

    const controller = new AbortController();
    // ABORTED BY THE FIRST READ, so a chunk has provably landed before the
    // signal fires. Calling `controller.abort()` beside the `uploadPdf` call
    // instead does NOT test this: `uploadPdf` awaits the open before it reads, so
    // the abort lands first and the signal is already set when the loop starts,
    // which an implementation checking once ABOVE the loop would satisfy too.
    read.mockImplementationOnce(async (buf, offset, length, position) => {
      const end = Math.min(position + Math.min(length, 4), bytes.length);
      const bytesRead = bytes.copy(buf, offset, position, end);
      controller.abort();
      return { bytesRead, buffer: buf };
    });

    const uploader = createDropboxUploader(CREDS, { fetchImpl });
    const err = await uploader
      .uploadPdf("/root/x.pdf", "/data/pdfs/9/report.pdf", controller.signal)
      .catch((e: DropboxSyncError) => e);

    expect(read).toHaveBeenCalled();

    expect((err as DropboxSyncError).kind).toBe("transient");
    expect((err as DropboxSyncError).message).toContain("deadline expired");
    expect(
      vi
        .mocked(fetchImpl)
        .mock.calls.some(([u]) => String(u).includes("files/upload")),
    ).toBe(false);
  });

  it("refuses a file that shrank after the ceiling was checked", async () => {
    // The other direction, and the one that destroys something: a short read
    // that was accepted would overwrite a delivered PDF with a truncated one.
    const bytes = Buffer.from("short");
    const { handle } = fakeHandle(bytes);
    vi.mocked(openRegularFile).mockResolvedValue({
      ok: true,
      handle,
      size: 4096,
    });

    const uploader = createDropboxUploader(CREDS, { fetchImpl });
    const err = await uploader
      .uploadPdf(
        "/root/x.pdf",
        "/data/pdfs/9/report.pdf",
        new AbortController().signal,
      )
      .catch((e: DropboxSyncError) => e);

    expect((err as DropboxSyncError).kind).toBe("transient");
    expect((err as DropboxSyncError).message).toContain("in motion");
    // AND NOTHING WAS SENT. Asserting only the error would pass against an
    // implementation that uploaded the under-filled buffer first and complained
    // afterwards, which is the destructive outcome this test is named for: the
    // upload is `mode: overwrite`, so a short body replaces the PDF the general
    // contractor already has, and the unwritten tail is uninitialised memory.
    expect(
      vi
        .mocked(fetchImpl)
        .mock.calls.some(([u]) => String(u).includes("files/upload")),
    ).toBe(false);
  });
});
