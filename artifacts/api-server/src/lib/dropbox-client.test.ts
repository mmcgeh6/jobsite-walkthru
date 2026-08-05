import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  classifyDropboxFailure,
  createDropboxUploader,
  dropboxCredentialsFromEnv,
  toApiArgHeader,
} from "./dropbox-client";
import { DropboxSyncError } from "./dropbox-sync-runner";

// ASSERT THE ARGUMENTS, NOT JUST THE CALL.
//
// Same lesson this repo keeps relearning, and it bites harder here than usual:
// every one of these assertions stands in for a real HTTP request that nothing
// in CI can make. A test that proves "upload was called" would pass just as
// happily against a client that posts to the wrong host, omits `mute`, sends the
// path unescaped, or uploads an empty body. So the fake fetch below records the
// whole request and the tests read it: URL, method, headers, body bytes.
//
// What these tests genuinely cannot prove is that Dropbox accepts any of it.
// The wire format is taken from Dropbox's own docs; T6, the live run against the
// real account, is the only thing that settles it. Two facts came from the docs
// and are load-bearing here: a 429 always carries `Retry-After` in seconds, and
// `/files/upload` is single-shot only below 150MB.

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

// Typed off RequestInit rather than as `HeadersInit`: this package compiles
// without the DOM lib, so that global does not exist here.
const headersToObject = (h: RequestInit["headers"]): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!h) return out;
  for (const [k, v] of Object.entries(h as Record<string, string>)) {
    out[k.toLowerCase()] = v;
  }
  return out;
};

/**
 * A fetch that returns queued responses and records every request.
 *
 * Queued rather than keyed by URL: the order the client makes its calls in is
 * part of what is under test (token before upload, refresh before retry), and a
 * URL-keyed stub would let a client that skipped the token call still pass.
 */
const fakeFetch = (
  responses: Array<{
    status?: number;
    body?: string;
    headers?: Record<string, string>;
  }>,
) => {
  const calls: RecordedCall[] = [];
  const queue = [...responses];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: headersToObject(init?.headers),
      body: init?.body,
      signal: init?.signal,
    });
    const next = queue.shift();
    if (!next) throw new Error(`fakeFetch ran out of responses at ${url}`);
    return new Response(next.body ?? "", {
      status: next.status ?? 200,
      headers: next.headers,
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
};

const tokenOk = (expiresIn = 14400) => ({
  status: 200,
  body: JSON.stringify({ access_token: "sl.u.fake", expires_in: expiresIn }),
});

const CREDS = {
  appKey: "key-abc",
  appSecret: "secret-def",
  refreshToken: "refresh-ghi",
};

describe("dropboxCredentialsFromEnv", () => {
  it("reads all three settings", () => {
    expect(
      dropboxCredentialsFromEnv({
        DROPBOX_APP_KEY: "k",
        DROPBOX_APP_SECRET: "s",
        DROPBOX_REFRESH_TOKEN: "r",
      } as NodeJS.ProcessEnv),
    ).toEqual({ appKey: "k", appSecret: "s", refreshToken: "r" });
  });

  it.each([
    ["DROPBOX_APP_KEY"],
    ["DROPBOX_APP_SECRET"],
    ["DROPBOX_REFRESH_TOKEN"],
  ])("returns null when %s alone is missing", (missing) => {
    const env: Record<string, string> = {
      DROPBOX_APP_KEY: "k",
      DROPBOX_APP_SECRET: "s",
      DROPBOX_REFRESH_TOKEN: "r",
    };
    delete env[missing];
    // All or nothing. A half-configured client fails at the first upload with
    // an auth error, which reads as a Dropbox outage rather than a variable
    // somebody forgot to paste into the Render dashboard.
    expect(dropboxCredentialsFromEnv(env as NodeJS.ProcessEnv)).toBeNull();
  });

  it("treats a whitespace-only value as absent", () => {
    // Copy-pasting into the Render dashboard is exactly how a variable ends up
    // holding a single space.
    expect(
      dropboxCredentialsFromEnv({
        DROPBOX_APP_KEY: "k",
        DROPBOX_APP_SECRET: "   ",
        DROPBOX_REFRESH_TOKEN: "r",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
  });
});

describe("toApiArgHeader", () => {
  it("leaves plain ASCII alone", () => {
    expect(toApiArgHeader({ path: "/a/b-c_d.pdf" })).toBe(
      '{"path":"/a/b-c_d.pdf"}',
    );
  });

  it("escapes a non-ASCII character rather than emitting it raw", () => {
    // An en dash is the realistic case: "TME - Houston Sales Folder" is one
    // rename away from carrying one, and DROPBOX_ROOT_FOLDER is free text.
    const header = toApiArgHeader({ path: "/TME – Houston/x.pdf" });
    expect(header).toContain("\\u2013");
    expect(header).not.toContain("–");
  });

  it("escapes BOTH halves of a surrogate pair", () => {
    // The bug this catches is specific: iterating per code point instead of per
    // UTF-16 unit emits only the high surrogate and silently corrupts the path.
    const header = toApiArgHeader({ path: "/\u{1F4C1}/x.pdf" });
    expect(header).toContain("\\ud83d");
    expect(header).toContain("\\udcc1");
  });

  it("produces a value Node will accept as a header, for every input", () => {
    // The reason the escaping exists at all: Node throws on a non-ASCII header
    // value, so an accented folder name would fail before the request is sent.
    // Asserting the property directly, not just one escaped character.
    const header = toApiArgHeader({
      path: "/Perry’s – Cypress Wöod/\u{1F4C1}.pdf",
    });
    expect(header).toMatch(/^[\x00-\x7e]*$/);
    // And it still round-trips to the original path.
    expect(JSON.parse(header)).toEqual({
      path: "/Perry’s – Cypress Wöod/\u{1F4C1}.pdf",
    });
    expect(() => new Headers({ "Dropbox-API-Arg": header })).not.toThrow();
  });
});

describe("classifyDropboxFailure", () => {
  it("reads Retry-After off a 429 and converts seconds to ms", () => {
    const err = classifyDropboxFailure(
      429,
      undefined,
      "too_many_requests",
      "7",
    );
    expect(err.kind).toBe("transient");
    expect(err.retryAfterMs).toBe(7000);
  });

  it("leaves retryAfterMs undefined when a 429 carries no usable header", () => {
    // Undefined rather than zero: the runner falls back to its own backoff
    // curve when this is absent, and a zero would mean retry immediately.
    expect(
      classifyDropboxFailure(429, undefined, "", null).retryAfterMs,
    ).toBeUndefined();
    expect(
      classifyDropboxFailure(429, undefined, "", "soon").retryAfterMs,
    ).toBeUndefined();
  });

  it.each([["path/malformed_path/..."], ["path/disallowed_name/..."]])(
    "calls %s permanent, because it is about this report's own path",
    (tag) => {
      expect(
        classifyDropboxFailure(409, { error_summary: tag }, "", null).kind,
      ).toBe("permanent");
    },
  );

  it.each([
    [401, "expired_access_token/..."],
    [409, "path/insufficient_space/..."],
    [409, "path/no_write_permission/..."],
    [500, "internal_error"],
    [503, ""],
  ])(
    "calls %i %s transient, because it fails every report and not this one",
    (status, tag) => {
      // The asymmetry that decides these: a wrong `transient` costs a retry, a
      // wrong `permanent` dead-letters a client deliverable with no way back.
      // A full account and a revoked token are hopeless for a single retry and
      // still must not be permanent, or the queue dead-letters on the way past.
      expect(
        classifyDropboxFailure(status, { error_summary: tag }, "", null).kind,
      ).toBe("transient");
    },
  );

  it("keeps the summary in the message so a log names the real cause", () => {
    const err = classifyDropboxFailure(
      409,
      { error_summary: "path/conflict/file/..." },
      "",
      null,
    );
    expect(err.message).toContain("409");
    expect(err.message).toContain("path/conflict/file");
  });
});

describe("the token exchange", () => {
  it("posts the refresh-token grant with the app credentials in Basic auth", async () => {
    const { impl, calls } = fakeFetch([tokenOk(), { status: 200 }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder("/root/x", new AbortController().signal);

    const token = calls[0];
    expect(token.url).toBe("https://api.dropboxapi.com/oauth2/token");
    expect(token.method).toBe("POST");
    // The secret rides in the Authorization header rather than the form body,
    // so anything that logs a request body does not capture it.
    expect(token.headers.authorization).toBe(
      "Basic " + Buffer.from("key-abc:secret-def").toString("base64"),
    );
    const body = String(token.body);
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain("refresh_token=refresh-ghi");
  });

  it("reuses a cached token instead of minting one per call", async () => {
    const { impl, calls } = fakeFetch([
      tokenOk(),
      { status: 200 },
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await uploader.ensureFolder("/root/x", signal);
    await uploader.ensureFolder("/root/y", signal);

    expect(calls.filter((c) => c.url.includes("oauth2/token"))).toHaveLength(1);
  });

  it("refreshes early, before the token has actually expired", async () => {
    // The skew is 60s. Asserting the boundary in both directions, because a
    // test that only checks "expired means refresh" passes against a client
    // with no skew at all, and the skew is the point: a token still valid when
    // the request is built can be rejected by the time it lands.
    let clock = 1_000_000;
    const { impl, calls } = fakeFetch([
      tokenOk(3600),
      { status: 200 },
      { status: 200 },
      tokenOk(3600),
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, {
      fetchImpl: impl,
      now: () => clock,
    });
    const signal = new AbortController().signal;

    await uploader.ensureFolder("/root/a", signal);
    const tokenCalls = () =>
      calls.filter((c) => c.url.includes("oauth2/token")).length;
    expect(tokenCalls()).toBe(1);

    // 1ms inside the skew window: still cached.
    clock += (3600 - 60) * 1000 - 1;
    await uploader.ensureFolder("/root/b", signal);
    expect(tokenCalls()).toBe(1);

    // Cross the skew boundary, with the real expiry still a minute away.
    clock += 1;
    await uploader.ensureFolder("/root/c", signal);
    expect(tokenCalls()).toBe(2);
  });

  it("shares one refresh between concurrent callers", async () => {
    // Two calls that both find the token stale must not mint two tokens:
    // Dropbox counts token requests against the same rate limit as everything
    // else, and the sweeper's whole failure mode here is 429.
    const { impl, calls } = fakeFetch([
      tokenOk(),
      { status: 200 },
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await Promise.all([
      uploader.ensureFolder("/root/a", signal),
      uploader.ensureFolder("/root/b", signal),
    ]);
    expect(calls.filter((c) => c.url.includes("oauth2/token"))).toHaveLength(1);
  });

  it("classifies a refused refresh as transient, so it cannot dead-letter", async () => {
    // A revoked refresh token is hopeless for a retry and STILL must not be
    // permanent: it fails every report equally, so marking it permanent would
    // dead-letter the entire queue on the way past.
    const { impl } = fakeFetch([
      { status: 400, body: '{"error":"invalid_grant"}' },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/root/x", new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
  });

  it("refuses a token response with no access_token rather than caching junk", async () => {
    const { impl } = fakeFetch([{ status: 200, body: "{}" }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/root/x", new AbortController().signal),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });
});

describe("ensureFolder", () => {
  it("creates the folder with autorename off", async () => {
    const { impl, calls } = fakeFetch([tokenOk(), { status: 200 }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder(
      "/root/willow-bend-4",
      new AbortController().signal,
    );

    const create = calls[1];
    expect(create.url).toBe(
      "https://api.dropboxapi.com/2/files/create_folder_v2",
    );
    expect(create.headers.authorization).toBe("Bearer sl.u.fake");
    // autorename false is the whole point: with it on, a collision makes
    // Dropbox invent "willow-bend-4 (1)" and report success, so one jobsite's
    // reports split across two folders and the GC reads whichever they open.
    expect(JSON.parse(String(create.body))).toEqual({
      path: "/root/willow-bend-4",
      autorename: false,
    });
  });

  it("treats an already-existing folder as success", async () => {
    // The steady state, not an edge case: this runs before every upload and
    // actually creates the folder once in the life of a jobsite.
    const { impl } = fakeFetch([
      tokenOk(),
      {
        status: 409,
        body: JSON.stringify({
          error_summary: "path/conflict/folder/...",
          error: { ".tag": "path" },
        }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/root/x", new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("names DROPBOX_ROOT_FOLDER when the parent does not exist", async () => {
    // Only the last segment is ours to create, so not_found means the
    // configured root points at nothing. Transient, because it fails every
    // report, but the message has to say so or the log sends whoever reads it
    // looking at the report instead of the dashboard.
    const { impl } = fakeFetch([
      tokenOk(),
      {
        status: 409,
        body: JSON.stringify({ error_summary: "path/not_found/..." }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const err = await uploader
      .ensureFolder("/root/x", new AbortController().signal)
      .catch((e: DropboxSyncError) => e);
    expect(err).toBeInstanceOf(DropboxSyncError);
    expect((err as DropboxSyncError).kind).toBe("transient");
    expect((err as DropboxSyncError).message).toContain("DROPBOX_ROOT_FOLDER");
  });

  it("passes the caller's signal to every request it makes", async () => {
    // Not politeness. The runner holds a database lease across these calls, and
    // Node's fetch does not time out a connection that keeps trickling bytes,
    // so a dropped signal means one hung upload stops the sweeper delivering
    // for the whole population with nothing thrown anywhere.
    const controller = new AbortController();
    const { impl, calls } = fakeFetch([tokenOk(), { status: 200 }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder("/root/x", controller.signal);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.signal).toBe(controller.signal);
  });
});

describe("uploadPdf", () => {
  let dir: string;
  let pdf: string;
  const bytes = Buffer.from("%PDF-1.7 not really a pdf");

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropbox-client-test-"));
    pdf = path.join(dir, "report-9.pdf");
    fs.writeFileSync(pdf, bytes);
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("posts the file to the content host with overwrite and mute", async () => {
    const { impl, calls } = fakeFetch([tokenOk(), { status: 200, body: "{}" }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf(
      "/root/willow-bend-4/willow-bend-report-9.pdf",
      pdf,
      new AbortController().signal,
    );

    const upload = calls[1];
    // The content host, not the RPC host. Posting the body to api.dropboxapi.com
    // fails, and a test that only counted calls would not notice.
    expect(upload.url).toBe("https://content.dropboxapi.com/2/files/upload");
    expect(upload.headers["content-type"]).toBe("application/octet-stream");
    expect(JSON.parse(upload.headers["dropbox-api-arg"])).toEqual({
      path: "/root/willow-bend-4/willow-bend-report-9.pdf",
      // overwrite: the PDF is a rendering of the current report, so the folder
      // holds one file per report. `add` would autorename and leave the
      // contractor a pile of near-identical PDFs to choose between.
      mode: "overwrite",
      autorename: false,
      // mute: a PM correcting fields rewrites the same report several times,
      // and each one would otherwise notify everyone on the shared folder.
      mute: true,
    });
    // The bytes, not just that something was sent.
    expect(Buffer.from(upload.body as Uint8Array)).toEqual(bytes);
  });

  it("escapes a non-ASCII path in the header instead of throwing", async () => {
    const { impl, calls } = fakeFetch([tokenOk(), { status: 200, body: "{}" }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf(
      "/TME – Houston/report.pdf",
      pdf,
      new AbortController().signal,
    );
    const header = calls[1].headers["dropbox-api-arg"];
    expect(header).toMatch(/^[\x00-\x7e]*$/);
    expect(JSON.parse(header).path).toBe("/TME – Houston/report.pdf");
  });

  it("refuses a file above Dropbox's single-request limit", async () => {
    // Permanent here, unlike almost everything else, because it IS a property
    // of this report: the same file will be too big on every retry. It should
    // never fire, since the runner's MAX_SYNC_PDF_BYTES is 100MB against
    // Dropbox's 150MB, and the message says so, because if it ever does fire
    // the real defect is those two numbers drifting apart.
    const big = path.join(dir, "big.pdf");
    fs.writeFileSync(big, Buffer.alloc(151 * 1024 * 1024));
    try {
      const { impl } = fakeFetch([tokenOk()]);
      const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
      const err = await uploader
        .uploadPdf("/root/x.pdf", big, new AbortController().signal)
        .catch((e: DropboxSyncError) => e);
      expect((err as DropboxSyncError).kind).toBe("permanent");
      expect((err as DropboxSyncError).message).toContain("MAX_SYNC_PDF_BYTES");
    } finally {
      fs.rmSync(big, { force: true });
    }
  });

  it("refreshes and retries exactly once after a 401", async () => {
    const { impl, calls } = fakeFetch([
      tokenOk(),
      { status: 401, body: '{"error_summary":"expired_access_token/..."}' },
      tokenOk(),
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf("/root/x.pdf", pdf, new AbortController().signal);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.dropboxapi.com/oauth2/token",
      "https://content.dropboxapi.com/2/files/upload",
      "https://api.dropboxapi.com/oauth2/token",
      "https://content.dropboxapi.com/2/files/upload",
    ]);
    // The retry carries the NEW token, which is the only thing that makes the
    // retry worth making.
    expect(calls[3].headers.authorization).toBe("Bearer sl.u.fake");
  });

  it("gives up after a second 401 rather than looping", async () => {
    // Retrying more belongs to the runner, which counts failures and spaces
    // them out. A second loop here would multiply both curves and hide the
    // count from the column that drives the backoff.
    const unauthorized = {
      status: 401,
      body: '{"error_summary":"expired_access_token/..."}',
    };
    const { impl, calls } = fakeFetch([
      tokenOk(),
      unauthorized,
      tokenOk(),
      unauthorized,
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.uploadPdf("/root/x.pdf", pdf, new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
    expect(calls.filter((c) => c.url.includes("files/upload"))).toHaveLength(2);
  });

  it("surfaces a 429's Retry-After to the runner", async () => {
    const { impl } = fakeFetch([
      tokenOk(),
      {
        status: 429,
        body: "too_many_requests",
        headers: { "retry-after": "12" },
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const err = await uploader
      .uploadPdf("/root/x.pdf", pdf, new AbortController().signal)
      .catch((e: DropboxSyncError) => e);
    // Dropbox sends this as text/plain, so a client that assumed JSON would
    // lose the header while parsing the body.
    expect((err as DropboxSyncError).kind).toBe("transient");
    expect((err as DropboxSyncError).retryAfterMs).toBe(12000);
  });

  it("propagates an abort instead of swallowing it", async () => {
    const controller = new AbortController();
    const impl = (async (_url: string, init?: RequestInit) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      return new Response("");
    }) as unknown as typeof fetch;
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.uploadPdf("/root/x.pdf", pdf, controller.signal),
    ).rejects.toThrow();
  });
});
