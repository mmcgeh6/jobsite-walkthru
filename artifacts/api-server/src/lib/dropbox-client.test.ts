import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  classifyDropboxFailure,
  createDropboxClient,
  createDropboxUploader,
  dropboxCredentialsFromEnv,
  proofKey,
  toApiArgHeader,
} from "./dropbox-client";
import {
  DropboxFolderMissingError,
  DropboxSyncError,
  MAX_SYNC_PDF_BYTES,
} from "./dropbox-sync-runner";
import { DropboxRowError } from "./dropbox-client";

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
      // A COPY, not the reference. The chunked uploader reuses ONE buffer for
      // every chunk, so storing the view handed to us would make every recorded
      // append alias the same memory and read back as the LAST chunk's bytes. A
      // byte-for-byte assertion against the source file would then pass for an
      // implementation that sent the same chunk sixty-three times.
      body: Buffer.isBuffer(init?.body)
        ? Buffer.from(init.body as Buffer)
        : init?.body,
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

// Distinct tokens per call, and that is not cosmetic: with every response
// carrying the same string, "the retry used the refreshed token" passes against
// a client that reuses the stale one, because the two are indistinguishable.
let tokenSerial = 0;
const tokenOk = (expiresIn = 14400) => ({
  status: 200,
  body: JSON.stringify({
    access_token: `sl.u.token-${++tokenSerial}`,
    expires_in: expiresIn,
  }),
});

/**
 * `users/get_current_account`, which the client asks BEFORE anything with a path
 * so it knows which half of a team account to resolve in.
 *
 * The two ids differ by default because that is what the real account looks
 * like: TME is on a team plan, so the team space and the member's own files are
 * separate roots. Pass equal ids for the personal-account case.
 */
const accountOk = ({ root = "3232789171", home = "1061526220" } = {}) => ({
  status: 200,
  body: JSON.stringify({
    email: "someone@example.com",
    root_info: {
      ".tag": "user",
      root_namespace_id: root,
      home_namespace_id: home,
    },
  }),
});

/** `files/get_metadata` answering that the parent folder is there. */
const folderFound = () => ({
  status: 200,
  body: JSON.stringify({ ".tag": "folder", name: "_Site Visits" }),
});

/**
 * The header the client must put on every request that carries a path, for the
 * default `accountOk()` account.
 *
 * Built from the same id the fake account reports rather than written out, so a
 * test cannot pass against a client that sends a plausible but wrong value.
 */
const EXPECTED_PATH_ROOT = JSON.stringify({
  ".tag": "root",
  root: "3232789171",
});

/**
 * Everything the client asks for before it will create a folder: a token, the
 * account, and proof the parent exists. Spelled out at each call site rather
 * than hidden, because the ORDER is part of what is under test.
 */
const beforeCreate = () => [tokenOk(), accountOk(), folderFound()];

/**
 * Everything the client asks for before it will upload: the same three as a
 * create. uploadPdf runs the parent refusal itself rather than trusting a caller
 * to have run ensureFolder first.
 */
const beforeUpload = () => [tokenOk(), accountOk(), folderFound()];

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

describe("proofKey", () => {
  it("gives the same folder different keys in different halves of an account", () => {
    // The property a scenario test could not reach, asserted where it lives.
    // Without this, dropping the path root from the key is a change no test
    // notices.
    const team = JSON.stringify({ ".tag": "root", root: "3232789171" });
    expect(proofKey(team, "/_Site Visits")).not.toBe(
      proofKey(null, "/_Site Visits"),
    );
  });

  it("cannot be made to collide by concatenation", () => {
    // The separator has to be a character a Dropbox path cannot contain, or two
    // different pairs run together into one key and a proof leaks across them.
    //
    // The inputs carry a SPACE on purpose. An earlier version of this test used
    // "a"/"b/c" against "a b"/"/c", which stays distinct under a space
    // separator, so swapping the newline for a space left it green. Dropbox
    // paths contain spaces routinely; the client's real folder is
    // "TME - Houston Sales Folder".
    expect(proofKey("a", "b /c")).not.toBe(proofKey("a b", "/c"));
    // And "no path root" must not be spellable as a path root, which is why it
    // is a leading flag rather than a stand-in string.
    expect(proofKey(null, "x")).not.toBe(proofKey("(no path root)", "x"));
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
    "calls %s TRANSIENT, because the rejected path includes the configured root",
    (tag) => {
      // The reversal that matters most in this file, and the one an earlier
      // version got backwards. These look like the textbook permanent case, but
      // the path Dropbox rejected is DROPBOX_ROOT_FOLDER joined to the report's
      // path and the error does not say which half is at fault. One bad
      // character typed into the Render dashboard would therefore dead-letter
      // every report in the queue as the sweeper walked past it.
      const err = classifyDropboxFailure(409, { error_summary: tag }, "", null);
      expect(err.kind).toBe("transient");
      // And the message has to point at the config, or the log sends whoever
      // reads it looking at a report whose path is sanitised by construction.
      expect(err.message).toContain("DROPBOX_ROOT_FOLDER");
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

  it("still calls a missing path transient, which is what delivery needs", () => {
    // THE DELIVERY GUARD. `folderLink` now reads `path/not_found` as a jobsite
    // folder that is gone, which is right for a READ on one report. This
    // function is the SWEEPER's judge, where the same tag means the upload
    // could not land, and a permanent verdict there dead-letters a client
    // deliverable that only SQL brings back. The two paths must keep
    // disagreeing, so the disagreement is pinned from this side too.
    expect(
      classifyDropboxFailure(
        409,
        { error_summary: "path/not_found/" },
        "",
        null,
      ).kind,
    ).toBe("transient");
  });
});

describe("the token exchange", () => {
  it("posts the refresh-token grant with the app credentials in Basic auth", async () => {
    const { impl, calls } = fakeFetch([...beforeCreate(), { status: 200 }]);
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
      ...beforeCreate(),
      { status: 200 },
      folderFound(),
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await uploader.ensureFolder("/root/x", signal);
    await uploader.ensureFolder("/root/y", signal);

    expect(calls.filter((c) => c.url.includes("oauth2/token"))).toHaveLength(1);
    // The account is asked ONCE too, and for the same reason: it is a fact
    // about the connected account, not about the report being pushed.
    expect(
      calls.filter((c) => c.url.includes("users/get_current_account")),
    ).toHaveLength(1);
  });

  it("refreshes early, before the token has actually expired", async () => {
    // The skew is 60s. Asserting the boundary in both directions, because a
    // test that only checks "expired means refresh" passes against a client
    // with no skew at all, and the skew is the point: a token still valid when
    // the request is built can be rejected by the time it lands.
    let clock = 1_000_000;
    const { impl, calls } = fakeFetch([
      tokenOk(3600),
      accountOk(),
      folderFound(),
      { status: 200 },
      // The clock jumps most of an hour between calls, which is far past the
      // parent proof's ten minute life, so the parent is re-checked each time.
      // That is the guard working, not noise: this test drives the only clock
      // in the client and both things read it.
      folderFound(),
      { status: 200 },
      tokenOk(3600),
      folderFound(),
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
      accountOk(),
      accountOk(),
      folderFound(),
      folderFound(),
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

  it("keeps the token response body out of the error it persists", async () => {
    // This is the one request carrying both the app secret (Basic header) and
    // the refresh token (form body), and the resulting message is not a
    // rotating log line: the sweeper writes it to
    // `report_dropbox_syncs.last_error`, where it stays. Dropbox's documented
    // token errors do not echo credentials, so this is hardening, but the
    // blast radius is a durable column.
    const { impl } = fakeFetch([
      {
        status: 400,
        body: JSON.stringify({
          error: "invalid_grant",
          leaked: "refresh-ghi-SHOULD-NOT-APPEAR",
        }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const err = await uploader
      .ensureFolder("/root/x", new AbortController().signal)
      .catch((e: DropboxSyncError) => e);
    const message = (err as DropboxSyncError).message;
    expect(message).not.toContain("SHOULD-NOT-APPEAR");
    // Still useful: the status and the short error code survive.
    expect(message).toContain("400");
    expect(message).toContain("invalid_grant");
  });

  it("does not discard a token another caller just minted, on a 401", async () => {
    // Compare-and-swap rather than a blind clear. Two uploads hold the same
    // token, both get a 401, the first refreshes. Without the CAS the second
    // one clears the token the first just obtained and forces a third mint.
    // Token requests count against the same rate limit as everything else, and
    // 429 is this sweeper's whole failure mode, so a needless mint is not free.
    // Driven through ensureFolder rather than uploadPdf: both go through the
    // same `authed()` helper, which is where the clear happens, and this way
    // the test needs no file on disk.
    //
    // The interleaving is FORCED, not hoped for, and getting it wrong is how an
    // earlier version of this test passed against the bug. Both callers must
    // hold the SAME token, then A must finish refreshing BEFORE B handles its
    // own 401. Only then is B holding a token that has already been replaced,
    // which is the single state where a blind clear differs from a
    // compare-and-swap.
    let tokens = 0;
    let apiCalls = 0;
    let releaseB: (() => void) | undefined;
    const aHasRefreshed = new Promise<void>((r) => (releaseB = r));

    const impl = (async (url: string) => {
      if (String(url).includes("oauth2/token")) {
        tokens += 1;
        if (tokens === 2) releaseB!();
        return new Response(
          JSON.stringify({
            access_token: `minted-${tokens}`,
            expires_in: 14400,
          }),
          { status: 200 },
        );
      }
      const n = ++apiCalls;
      // A's first attempt: dead token.
      if (n === 1) {
        return new Response('{"error_summary":"expired_access_token/..."}', {
          status: 401,
        });
      }
      // B's first attempt: also dead, but held back until A has replaced the
      // cached token, so B's `used` is provably stale when it clears.
      if (n === 2) {
        await aHasRefreshed;
        return new Response('{"error_summary":"expired_access_token/..."}', {
          status: 401,
        });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await Promise.all([
      uploader.ensureFolder("/root/a", signal).catch(() => {}),
      uploader.ensureFolder("/root/b", signal).catch(() => {}),
    ]);

    // Two mints: the original, and one refresh after the first 401. The second
    // upload's 401 carried the already-replaced token, so it must reuse the
    // fresh one rather than clearing it.
    expect(tokens).toBe(2);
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
    const token = tokenOk();
    const { impl, calls } = fakeFetch([
      token,
      accountOk(),
      folderFound(),
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder(
      "/root/willow-bend-4",
      new AbortController().signal,
    );

    const create = calls[3];
    expect(create.url).toBe(
      "https://api.dropboxapi.com/2/files/create_folder_v2",
    );
    // Read off the token response rather than hardcoded, so the assertion
    // cannot drift from what the fake actually handed out.
    expect(create.headers.authorization).toBe(
      `Bearer ${JSON.parse(token.body).access_token}`,
    );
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
      ...beforeCreate(),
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

  it("does not read 'already exists' out of a body that merely mentions it", async () => {
    // Anchored on the parsed tag, not a substring of the whole body, and the
    // direction of the difference is what matters: an unanchored match fails
    // OPEN on the one call whose success means "carry on and upload". Dropbox
    // echoes the rejected path back inside its error bodies, so a path that
    // contains the conflict tag as text is enough to trigger it.
    const { impl } = fakeFetch([
      ...beforeCreate(),
      {
        status: 409,
        body: JSON.stringify({
          error_summary:
            "path/malformed_path/...rejected /root/path/conflict/folder/x",
        }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/root/x", new AbortController().signal),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  it("refuses to create anything when the parent folder is not there", async () => {
    // The most important test in this file, and it is about what does NOT
    // happen. Measured against the real account: create_folder_v2 CREATES a
    // missing parent and answers 200. So a wrong root does not fail, it
    // succeeds into the wrong place, and every later check agrees with it
    // because Dropbox reports paths relative to whichever root resolved. The
    // only way to catch it is to refuse BEFORE writing.
    const { impl, calls } = fakeFetch([
      tokenOk(),
      accountOk(),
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
    // Transient: a wrong root fails every report equally, so dead-lettering on
    // it would take the whole population down one tick at a time.
    expect((err as DropboxSyncError).kind).toBe("transient");
    // Both settings that produce this are named, because the log is the only
    // thing standing between an operator and a folder that stays empty.
    expect((err as DropboxSyncError).message).toContain("DROPBOX_ROOT_FOLDER");
    expect((err as DropboxSyncError).message).toContain("half of the account");
    // NOTHING was created. This is the assertion the feature rests on.
    expect(calls.filter((c) => c.url.includes("create_folder"))).toHaveLength(
      0,
    );
  });

  it("checks the parent once per root, not once per report", async () => {
    // A guard that costs a round trip on every report would be a guard someone
    // deletes. Proven by a second call with no metadata response queued: a
    // client that re-checked would run the fake out of responses.
    const { impl, calls } = fakeFetch([
      ...beforeCreate(),
      { status: 200 },
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await uploader.ensureFolder("/root/a", signal);
    await uploader.ensureFolder("/root/b", signal);
    expect(calls.filter((c) => c.url.includes("get_metadata"))).toHaveLength(1);
  });

  it("re-checks when the root itself changes", async () => {
    // The memo is keyed on the parent, not on "have I ever checked". Somebody
    // correcting DROPBOX_ROOT_FOLDER after the first live run is the expected
    // event, and the new root is unproven.
    const { impl, calls } = fakeFetch([
      ...beforeCreate(),
      { status: 200 },
      folderFound(),
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await uploader.ensureFolder("/root-one/a", signal);
    await uploader.ensureFolder("/root-two/a", signal);
    expect(calls.filter((c) => c.url.includes("get_metadata"))).toHaveLength(2);
  });

  it("refuses when the configured root is a file rather than a folder", async () => {
    // Otherwise the create below fails with a conflict, which reads as "the
    // folder is already there" and is the one error this client treats as
    // success.
    const { impl } = fakeFetch([
      tokenOk(),
      accountOk(),
      { status: 200, body: JSON.stringify({ ".tag": "file", name: "x" }) },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/root/x", new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
  });

  it("puts the path root on the parent check and the create alike", async () => {
    // Per call site, not once. A check that resolved in the right half of the
    // account and then created in the wrong one would pass every other
    // assertion here.
    const { impl, calls } = fakeFetch([...beforeCreate(), { status: 200 }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder("/root/x", new AbortController().signal);

    const withPaths = calls.filter(
      (c) => c.url.includes("get_metadata") || c.url.includes("create_folder"),
    );
    expect(withPaths).toHaveLength(2);
    for (const call of withPaths) {
      expect(call.headers["dropbox-api-path-root"]).toBe(EXPECTED_PATH_ROOT);
    }
  });

  it("sends no path root when the account has only one root", async () => {
    // A personal account. Sending the header there is not merely unnecessary,
    // it asserts a team space that does not exist.
    const { impl, calls } = fakeFetch([
      tokenOk(),
      accountOk({ root: "555", home: "555" }),
      folderFound(),
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder("/root/x", new AbortController().signal);
    for (const call of calls.slice(2)) {
      expect(call.headers["dropbox-api-path-root"]).toBeUndefined();
    }
  });

  it("refuses to write at all when the account reports no root namespace", async () => {
    // Guessing "no team space" from a missing field would send no header, and
    // that guess is exactly the silent misfiling. Refusing is the safe default.
    const { impl, calls } = fakeFetch([
      tokenOk(),
      { status: 200, body: JSON.stringify({ email: "a@b.c", root_info: {} }) },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/root/x", new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
    expect(calls.filter((c) => c.url.includes("create_folder"))).toHaveLength(
      0,
    );
  });

  it("does not cache a failed account lookup", async () => {
    // A blip must not pin the client to a wrong answer for the life of the
    // process. The sweeper runs for weeks.
    const { impl, calls } = fakeFetch([
      tokenOk(),
      { status: 503, body: "upstream" },
      ...beforeCreate().slice(1),
      { status: 200 },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await expect(uploader.ensureFolder("/root/x", signal)).rejects.toThrow();
    await expect(
      uploader.ensureFolder("/root/x", signal),
    ).resolves.toBeUndefined();
    expect(
      calls.filter((c) => c.url.includes("users/get_current_account")),
    ).toHaveLength(2);
  });

  it("stops trusting a proven parent once the proof has aged out", async () => {
    // The guard has to keep working, not just work once. This process runs for
    // weeks, and a folder renamed at the client's end after the first check
    // would otherwise let the sweeper recreate the old path and file every
    // later report into it, silently, for as long as the process lives.
    let clock = 1_000_000;
    const { impl, calls } = fakeFetch([
      ...beforeCreate(),
      { status: 200 }, // create, first call
      { status: 200 }, // create, second call: parent still proven
      folderFound(), // the proof has aged out, so the parent is re-checked
      { status: 200 }, // create, third call
    ]);
    const uploader = createDropboxUploader(CREDS, {
      fetchImpl: impl,
      now: () => clock,
    });
    const signal = new AbortController().signal;

    await uploader.ensureFolder("/root/a", signal);
    const checks = () =>
      calls.filter((c) => c.url.includes("get_metadata")).length;
    expect(checks()).toBe(1);

    // Just inside the window: still trusted.
    clock += 10 * 60_000 - 1;
    await uploader.ensureFolder("/root/a", signal);
    expect(checks()).toBe(1);

    // Past it: checked again. Asserted in both directions, because a test that
    // only proves "it expires eventually" passes against a client with no memo
    // at all, and the memo is what keeps this affordable.
    clock += 1;
    await uploader.ensureFolder("/root/b", signal);
    expect(checks()).toBe(2);
  });

  it("checks the parent on a one-root account too, rather than assuming", async () => {
    // A personal account is not a reason to skip the refusal. It only changes
    // whether a header is sent.
    //
    // An earlier version of this test claimed to prove that a proof from one
    // half of the account cannot satisfy the other. It did not: it used two
    // separate clients, so each had its own memo and the key was never the thing
    // under test. Dropping the path root from the key left it green. That
    // property is asserted directly on proofKey instead.
    const teamRun = fakeFetch([...beforeCreate(), { status: 200 }]);
    await createDropboxUploader(CREDS, {
      fetchImpl: teamRun.impl,
    }).ensureFolder("/root/x", new AbortController().signal);

    const personalRun = fakeFetch([
      tokenOk(),
      accountOk({ root: "555", home: "555" }),
      folderFound(),
      { status: 200 },
    ]);
    await createDropboxUploader(CREDS, {
      fetchImpl: personalRun.impl,
    }).ensureFolder("/root/x", new AbortController().signal);

    // Each ran its own check. If the key were the path alone, a shared memo
    // would be a real hazard the day this client is reused across accounts.
    for (const run of [teamRun, personalRun]) {
      expect(
        run.calls.filter((c) => c.url.includes("get_metadata")),
      ).toHaveLength(1);
    }
  });

  it("refuses a path with no separator at all, rather than inventing a parent", async () => {
    // lastIndexOf answers -1 here, and slicing on that drops the last character
    // instead of yielding nothing: "abc" would be checked against the parent
    // "ab". The refusal has to hold for any input, since its whole reason for
    // existing is callers that do not exist yet.
    const { impl, calls } = fakeFetch([tokenOk()]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("abc", new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
    expect(calls).toHaveLength(0);
  });

  it("refuses to create a folder at the top level of the account", async () => {
    // joinDropboxPath already refuses to build such a path, so this is
    // unreachable from the sweeper today. It is here because "unreachable" is a
    // property of today's callers, and the cost of being wrong is a folder at
    // the root of the client's whole organisation.
    const { impl, calls } = fakeFetch([tokenOk()]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.ensureFolder("/x", new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
    expect(calls).toHaveLength(0);
  });

  it("puts the caller's signal on the API call and an internal one on the token", async () => {
    // Not politeness on the API call: the runner holds a database lease across
    // these, and node's fetch does not time out a connection that keeps
    // trickling bytes, so a dropped signal means one hung upload stops the
    // sweeper delivering for the whole population with nothing thrown anywhere.
    //
    // The token request is deliberately the exception. Its fetch runs under an
    // internal signal so that one caller's deadline cannot abort a refresh that
    // other callers are waiting on, and it carries its own timeout instead. The
    // caller's deadline is still enforced, by racing it against the shared
    // refresh, which the next test covers.
    const controller = new AbortController();
    const { impl, calls } = fakeFetch([...beforeCreate(), { status: 200 }]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.ensureFolder("/root/x", controller.signal);

    expect(calls).toHaveLength(4);
    expect(calls[0].url).toContain("oauth2/token");
    expect(calls[0].signal).not.toBe(controller.signal);
    // Still bounded, rather than swapped for nothing.
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
    // EVERY api call, not just the last one. The account lookup and the parent
    // check are network calls the runner's deadline has to cover too; one of
    // them hanging stalls the sweeper exactly as an upload would.
    for (const call of calls.slice(1)) {
      expect(call.signal).toBe(controller.signal);
    }
  });

  it("does not let one caller's deadline fail another's refresh", async () => {
    // Both reviewers found this independently. Caller A initiates the refresh
    // and its deadline fires; caller B, with a perfectly live deadline, joined
    // the same in-flight promise. If the refresh runs on A's signal, B is
    // failed by A's timeout, and in the sweeper that is report B's
    // transient_failures incremented and its backoff doubled because report A
    // ran out of time.
    const a = new AbortController();
    const b = new AbortController();

    let releaseToken: (() => void) | undefined;
    const gate = new Promise<void>((r) => (releaseToken = r));
    const token = tokenOk();

    const impl = (async (url: string) => {
      if (String(url).includes("oauth2/token")) {
        await gate;
        return new Response(token.body, { status: 200 });
      }
      if (String(url).includes("users/get_current_account")) {
        return new Response(accountOk().body, { status: 200 });
      }
      if (String(url).includes("get_metadata")) {
        return new Response(folderFound().body, { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const aPromise = uploader.ensureFolder("/root/a", a.signal);
    const bPromise = uploader.ensureFolder("/root/b", b.signal);
    // Let both reach the shared refresh before anything aborts.
    await Promise.resolve();

    a.abort();
    await expect(aPromise).rejects.toThrow();

    releaseToken!();
    // B's own deadline never fired, so B must still succeed.
    await expect(bPromise).resolves.toBeUndefined();
    expect(b.signal.aborted).toBe(false);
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
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf(
      "/root/willow-bend-4/willow-bend-report-9.pdf",
      pdf,
      new AbortController().signal,
    );

    const upload = calls[3];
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
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf(
      "/TME – Houston/report.pdf",
      pdf,
      new AbortController().signal,
    );
    const header = calls[3].headers["dropbox-api-arg"];
    expect(header).toMatch(/^[\x00-\x7e]*$/);
    expect(JSON.parse(header).path).toBe("/TME – Houston/report.pdf");
  });

  it("refuses a file above the delivery ceiling before reading it", async () => {
    // THE CARD'S WHOLE POINT. Before this guard the only thing bounding the read
    // on this side was Dropbox's 150MB single-shot limit, half again above the
    // ceiling the runner enforces, and the runner's check is a stat BY NAME
    // several awaits and a network round trip earlier.
    //
    // Sparse, via truncate: `stat.size` is what the guard reads, so allocating
    // 101MB of real bytes would cost the RSS and the write for nothing.
    const big = path.join(dir, "over-ceiling.pdf");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, 101 * 1024 * 1024);
    try {
      const { impl, calls } = fakeFetch([...beforeUpload()]);
      const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
      const err = await uploader
        .uploadPdf("/root/x.pdf", big, new AbortController().signal)
        .catch((e: DropboxSyncError) => e);
      // PERMANENT, and asserted explicitly because this is the call a future
      // reader is most likely to "correct". Transient would leave the report
      // behind for ever, make it the oldest undelivered one, and latch the
      // delivery-stopped alarm on so the real outage could never be reported.
      expect((err as DropboxSyncError).kind).toBe("permanent");
      expect((err as DropboxSyncError).message).toContain("delivery ceiling");
      // The BASENAME, never the absolute container path: this string is stored
      // in `last_error` and shown to a person.
      expect((err as DropboxSyncError).message).toContain("over-ceiling.pdf");
      expect((err as DropboxSyncError).message).not.toContain(dir);
      // Never reached the network, so no folder was created and no token was
      // spent on a report that was never going to be sent. NOT order coverage:
      // `readBoundedPdf` runs to completion before `postPdf` either way, so this
      // holds for the empty-file refusal and the single-shot backstop too. The
      // order claim in this test's name is proven next door, in
      // `dropbox-client-read-order.test.ts`, by spying on the read itself.
      expect(calls).toHaveLength(0);
    } finally {
      fs.rmSync(big, { force: true });
    }
  });

  it("refuses a file above Dropbox's single-request limit", async () => {
    // THE BACKSTOP, and it is only reachable through a ceiling configured above
    // Dropbox's own limit, which is why this test has to set one. With the
    // default ceiling the check above fires first and this branch is dead code;
    // that is stated on the branch itself rather than left to be discovered.
    //
    // Keeping this test is what stops the backstop losing its only coverage when
    // the new ceiling check was put in front of it.
    const big = path.join(dir, "big.pdf");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, 151 * 1024 * 1024);
    try {
      const { impl } = fakeFetch([...beforeUpload()]);
      const uploader = createDropboxUploader(CREDS, {
        fetchImpl: impl,
        maxPdfBytes: 200 * 1024 * 1024,
      });
      const err = await uploader
        .uploadPdf("/root/x.pdf", big, new AbortController().signal)
        .catch((e: DropboxSyncError) => e);
      expect((err as DropboxSyncError).kind).toBe("permanent");
      expect((err as DropboxSyncError).message).toContain("single-request");
    } finally {
      fs.rmSync(big, { force: true });
    }
  });

  it("puts the ceiling check ahead of the single-shot backstop", async () => {
    // ORDER, not membership. The two tests above each pass on their own branch,
    // and neither of them pins which check runs first: an implementation that
    // tested the single-shot limit before the ceiling would satisfy both and
    // then report the wrong reason for the common case. The same 151MB file
    // decides it, because it is above BOTH limits, so only the order chooses
    // which message comes back.
    const big = path.join(dir, "both.pdf");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, 151 * 1024 * 1024);
    try {
      const { impl } = fakeFetch([...beforeUpload()]);
      const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
      const err = await uploader
        .uploadPdf("/root/x.pdf", big, new AbortController().signal)
        .catch((e: DropboxSyncError) => e);
      expect((err as DropboxSyncError).message).toContain("delivery ceiling");
      expect((err as DropboxSyncError).message).not.toContain("single-request");
    } finally {
      fs.rmSync(big, { force: true });
    }
  });

  it("delivers a file exactly ON the ceiling", async () => {
    // The boundary, in the direction that costs a client deliverable. The guard
    // is `>`, so a report of exactly the ceiling must go out; `>=` would refuse
    // it, permanently, and no other test in this file would notice.
    const exact = path.join(dir, "exact.pdf");
    fs.writeFileSync(exact, Buffer.alloc(64, 0x41));
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, {
      fetchImpl: impl,
      maxPdfBytes: 64,
    });
    await uploader.uploadPdf(
      "/root/x.pdf",
      exact,
      new AbortController().signal,
    );
    expect(Buffer.from(calls[3].body as Uint8Array)).toHaveLength(64);
  });

  it("falls back to the DEFAULT ceiling for a maxPdfBytes it cannot use", async () => {
    // HALF OF THIS WAS VACUOUS AND THE HALF THAT MATTERED WAS THE MISSING ONE.
    // Asserting only that the message says "delivery ceiling" cannot fail for a
    // ceiling of 0 or -1, because 101MB is above those too, so dropping the
    // `> 0` term from the constructor guard left every test in the repo green
    // while turning the ceiling into "refuse every report" -- the permanent
    // dead-letter direction, which nothing in the sweeper walks back.
    //
    // So the number is pinned, and the POSITIVE direction is asserted too: an
    // ordinary report must still go out. That is the assertion 0 and -1 break.
    const small = path.join(dir, "small.pdf");
    fs.writeFileSync(small, Buffer.alloc(64, 0x41));
    const big = path.join(dir, "nan-ceiling.pdf");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, 101 * 1024 * 1024);
    try {
      for (const bad of [NaN, Infinity, 0, -1]) {
        const a = fakeFetch([...beforeUpload()]);
        const err = await createDropboxUploader(CREDS, {
          fetchImpl: a.impl,
          maxPdfBytes: bad,
        })
          .uploadPdf("/root/x.pdf", big, new AbortController().signal)
          .catch((e: DropboxSyncError) => e);
        expect(
          (err as DropboxSyncError).message,
          `maxPdfBytes ${bad} must fall back to the default ceiling`,
        ).toContain(`${MAX_SYNC_PDF_BYTES} byte delivery ceiling`);

        const b = fakeFetch([...beforeUpload(), { status: 200, body: "{}" }]);
        await expect(
          createDropboxUploader(CREDS, {
            fetchImpl: b.impl,
            maxPdfBytes: bad,
          }).uploadPdf("/root/x.pdf", small, new AbortController().signal),
          `maxPdfBytes ${bad} must not refuse an ordinary report`,
        ).resolves.toBeUndefined();
      }
    } finally {
      fs.rmSync(big, { force: true });
    }
  });

  it("refreshes and retries exactly once after a 401", async () => {
    const first = tokenOk();
    const second = tokenOk();
    const { impl, calls } = fakeFetch([
      first,
      accountOk(),
      folderFound(),
      { status: 401, body: '{"error_summary":"expired_access_token/..."}' },
      second,
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf("/root/x.pdf", pdf, new AbortController().signal);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.dropboxapi.com/oauth2/token",
      "https://api.dropboxapi.com/2/users/get_current_account",
      "https://api.dropboxapi.com/2/files/get_metadata",
      "https://content.dropboxapi.com/2/files/upload",
      "https://api.dropboxapi.com/oauth2/token",
      "https://content.dropboxapi.com/2/files/upload",
    ]);
    // The retry carries the NEW token, which is the only thing that makes the
    // retry worth making. Compared against the two token bodies rather than a
    // fixed string, so a client that re-sent the stale token fails here.
    const tokenOf = (r: { body: string }) =>
      `Bearer ${JSON.parse(r.body).access_token}`;
    expect(calls[3].headers.authorization).toBe(tokenOf(first));
    expect(calls[5].headers.authorization).toBe(tokenOf(second));
    expect(tokenOf(first)).not.toBe(tokenOf(second));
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
      accountOk(),
      folderFound(),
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
      ...beforeUpload(),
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

  it("rejects when Dropbox renamed the file on the way in", async () => {
    // NARROWER THAN IT WAS WRITTEN TO BE. This check was added believing it
    // would catch a path resolving in the wrong root. Measured on 2026-08-11:
    // Dropbox reports path_lower RELATIVE to whichever root resolved, so a file
    // misfiled into a completely different root comes back reporting the exact
    // path that was asked for and this comparison is equal. assertParentExists
    // covers that case; what is left here is a rename WITHIN the same root,
    // which is real, otherwise invisible, and nearly free to catch.
    const { impl } = fakeFetch([
      ...beforeUpload(),
      {
        status: 200,
        body: JSON.stringify({
          path_lower: "/_site visits/willow-bend-4/r (1).pdf",
          path_display: "/_Site Visits/willow-bend-4/r (1).pdf",
        }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const err = await uploader
      .uploadPdf(
        "/_Site Visits/willow-bend-4/r.pdf",
        pdf,
        new AbortController().signal,
      )
      .catch((e: DropboxSyncError) => e);

    expect(err).toBeInstanceOf(DropboxSyncError);
    // Transient rather than permanent: nothing about this report caused it.
    expect((err as DropboxSyncError).kind).toBe("transient");
    // The message carries where it actually went, or the operator is debugging
    // a missing report with no lead.
    expect((err as DropboxSyncError).message).toContain("r (1).pdf");
  });

  it("refuses to upload when the folder above the file is not there", async () => {
    // uploadPdf runs the same refusal as ensureFolder rather than trusting a
    // caller to have run it. files/upload creates missing parents exactly as
    // create_folder_v2 does, so a caller that skipped the folder step would
    // build a whole tree in the wrong place and be told 200.
    const { impl, calls } = fakeFetch([
      tokenOk(),
      accountOk(),
      {
        status: 409,
        body: JSON.stringify({ error_summary: "path/not_found/..." }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.uploadPdf("/root/x/r.pdf", pdf, new AbortController().signal),
    ).rejects.toMatchObject({ kind: "transient" });
    expect(calls.filter((c) => c.url.includes("files/upload"))).toHaveLength(0);
  });

  it("does not re-check a folder ensureFolder just created", async () => {
    // The guard has to be cheap in the normal path or it is a guard somebody
    // deletes. ensureFolder records the folder Dropbox confirmed, so the upload
    // that follows costs no extra request. Proven by queueing none.
    const { impl, calls } = fakeFetch([
      ...beforeCreate(),
      { status: 200 },
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const signal = new AbortController().signal;
    await uploader.ensureFolder("/root/willow-bend-4", signal);
    await uploader.uploadPdf("/root/willow-bend-4/r.pdf", pdf, signal);
    expect(calls.filter((c) => c.url.includes("get_metadata"))).toHaveLength(1);
  });

  it("puts the path root on the upload", async () => {
    // Resolved inside uploadPdf rather than carried over from ensureFolder. The
    // port allows either method to be called alone, and an upload that omitted
    // the header because nobody happened to create a folder first is the exact
    // failure this file guards against.
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      { status: 200, body: "{}" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await uploader.uploadPdf("/root/x.pdf", pdf, new AbortController().signal);

    const upload = calls[3];
    expect(upload.url).toContain("files/upload");
    expect(upload.headers["dropbox-api-path-root"]).toBe(EXPECTED_PATH_ROOT);
    // ASCII, so unlike Dropbox-API-Arg it needs no escaping. Node rejects a
    // non-ASCII header value outright, so this is a throw rather than a
    // corruption if it ever stops being true.
    expect(upload.headers["dropbox-api-path-root"]).toMatch(/^[\x00-\x7e]*$/);
  });

  it("accepts the path Dropbox echoes back when it matches, case-insensitively", async () => {
    // Dropbox lowercases `path_lower` by definition, so comparing raw would
    // reject every correct upload whose path has a capital in it. "TME" does.
    const { impl } = fakeFetch([
      ...beforeUpload(),
      {
        status: 200,
        body: JSON.stringify({ path_lower: "/tme/_site visits/r.pdf" }),
      },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.uploadPdf(
        "/TME/_Site Visits/r.pdf",
        pdf,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });

  it("does not invent a failure when the success body carries no path", async () => {
    // An unparseable or path-less 200 is not evidence of a wrong destination,
    // and treating it as one would stall delivery on a response-shape change.
    const { impl } = fakeFetch([
      ...beforeUpload(),
      { status: 200, body: "not json" },
    ]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    await expect(
      uploader.uploadPdf("/root/x.pdf", pdf, new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("refuses to overwrite a delivered PDF with an empty file", async () => {
    // The only path in this feature that DESTROYS a deliverable rather than
    // failing to produce one: `mode: overwrite` plus a zero-byte body replaces
    // the PDF the contractor already has, and the runner then records success
    // and never retries.
    const empty = path.join(dir, "empty.pdf");
    fs.writeFileSync(empty, "");
    const { impl, calls } = fakeFetch([...beforeUpload()]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    const err = await uploader
      .uploadPdf("/root/x.pdf", empty, new AbortController().signal)
      .catch((e: DropboxSyncError) => e);
    expect((err as DropboxSyncError).kind).toBe("transient");
    expect((err as DropboxSyncError).message).toContain("empty");
    // And it never reached the network AT ALL, which is what the comment above
    // claims. Asserting only "no upload call" would still pass if the account
    // lookup or the parent check were moved ahead of the zero-byte guard.
    expect(calls).toHaveLength(0);
  });

  it("refuses to upload a local path that is a symbolic link", async () => {
    // The client's own half of the containment guard. `ensure-fresh-pdf`
    // refuses a linked stored path, but that answer is several awaits and a
    // network round trip old by the time this runs, and nothing enforced it
    // here: a `stat` by name and a `readFile` by name are two follows and two
    // lookups, so the size that was checked and the bytes that were sent could
    // come from different files. Opening once with O_NOFOLLOW makes this side
    // enforce it rather than trust it.
    //
    // What it prevents is specific: this method pushes into the CLIENT'S OWN
    // Dropbox with `mode: overwrite`, so following a link puts a file from
    // outside the PDF directory in front of a general contractor, under a
    // report's name.
    const outside = path.join(dir, "outside-the-tree.txt");
    fs.writeFileSync(outside, "NOT A REPORT");
    const linked = path.join(dir, "linked.pdf");
    fs.rmSync(linked, { force: true });
    fs.symlinkSync(outside, linked);
    const { impl, calls } = fakeFetch([...beforeUpload()]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });

    const err = await uploader
      .uploadPdf("/root/x.pdf", linked, new AbortController().signal)
      .catch((e: DropboxSyncError) => e);

    expect((err as DropboxSyncError).kind).toBe("transient");
    // Never reached the network, like the empty-file refusal above. Asserting
    // only "no upload call" would still pass if the open were moved after the
    // account lookup.
    expect(calls).toHaveLength(0);
  });

  it("refuses a local path that has gone, as transient rather than as a crash", async () => {
    // The ordinary race rather than an attack: the reclamation sweep runs in
    // this same process and can remove a PDF between the render and the upload.
    // Transient is the right kind, because the sweeper's own retry is the fix.
    const { impl, calls } = fakeFetch([...beforeUpload()]);
    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });

    const err = await uploader
      .uploadPdf(
        "/root/x.pdf",
        path.join(dir, "never-existed.pdf"),
        new AbortController().signal,
      )
      .catch((e: DropboxSyncError) => e);

    expect((err as DropboxSyncError).kind).toBe("transient");
    expect(calls).toHaveLength(0);
  });

  it("propagates an abort that fires on the upload itself", async () => {
    // Aborting on the FIRST call would only prove the token request honours the
    // signal, which is the easy half. The deadline the runner sets exists for a
    // hung upload, so the abort has to land after the token succeeds, on the
    // content request, with the file already read.
    const controller = new AbortController();
    const token = tokenOk();
    const seen: string[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
      seen.push(String(url));
      if (String(url).includes("files/upload")) {
        controller.abort();
        init?.signal?.throwIfAborted();
      }
      if (String(url).includes("users/get_current_account")) {
        return new Response(accountOk().body, { status: 200 });
      }
      if (String(url).includes("get_metadata")) {
        return new Response(folderFound().body, { status: 200 });
      }
      return new Response(token.body, { status: 200 });
    }) as unknown as typeof fetch;

    const uploader = createDropboxUploader(CREDS, { fetchImpl: impl });
    // The NAME, not just "it threw". `rejects.toThrow()` passes on a TypeError
    // from a refactor, which is this repo's own recorded recurring defect.
    await expect(
      uploader.uploadPdf("/root/x.pdf", pdf, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    // The upload was genuinely reached, so the rejection is the abort and not
    // the token step failing early.
    expect(seen).toEqual([
      "https://api.dropboxapi.com/oauth2/token",
      "https://api.dropboxapi.com/2/users/get_current_account",
      "https://api.dropboxapi.com/2/files/get_metadata",
      "https://content.dropboxapi.com/2/files/upload",
    ]);
  });
});

/**
 * `folderLink`: the shareable URL for a folder the sweeper has delivered into.
 *
 * Every fixture below is shaped from a real response captured against TME's
 * account on 2026-08-19, and the one that matters most is the conflict body.
 * Dropbox's own type declares the existing link's metadata OPTIONAL, so reading
 * the documentation produces code that dereferences it; the real account sends
 * the conflict with no metadata at all. Since only the first call for a folder
 * can succeed, the no-metadata fallback is the branch that runs for every
 * subsequent request, and it is tested as the normal path rather than the edge.
 */
describe("folderLink", () => {
  const FOLDER = "/TME - Houston Sales Folder/_Site Visits/willow-bend-4";

  /** A token and the account. No `files/get_metadata`: nothing is created. */
  const beforeLink = () => [tokenOk(), accountOk()];

  /**
   * `link_permissions`, defaulting to the shape the REAL account returns.
   *
   * Measured 2026-08-19 on both the create response and `list_shared_links`:
   * `effective_audience: team`, `resolved_visibility: team_only`,
   * `link_access_level: viewer`, all three present on both paths.
   *
   * Defaults matter here rather than being convenience. Every field is now
   * REQUIRED by the judge, so a fixture that omits one silently tests the
   * absence case instead of the case it names. Pass `null` to omit a field on
   * purpose; that is how the fail-closed tests are written.
   */
  const linkPermissions = ({
    audience = "team" as string | null,
    visibility = "team_only" as string | null,
    access = "viewer" as string | null,
  } = {}) => {
    const perms: Record<string, unknown> = {};
    if (audience !== null) perms.effective_audience = { ".tag": audience };
    if (visibility !== null) perms.resolved_visibility = { ".tag": visibility };
    if (access !== null) perms.link_access_level = { ".tag": access };
    return Object.keys(perms).length ? { link_permissions: perms } : {};
  };

  /**
   * A successful create, carrying the permissions the REAL account returns.
   *
   * Measured 2026-08-19: the create response's `link_permissions` holds
   * `effective_audience: team`, `resolved_visibility: team_only` and
   * `link_access_level: viewer`, the same three the list path carries.
   *
   * The fixture went through two wrong shapes before this one. First a `tag`
   * argument that nothing read, which implied a check on the 200 path that did
   * not exist. Then no permissions at all, which was accurate about the code and
   * wrong about the product: the created link was the ONE link this feature
   * never judged, so the two paths disagreed and a folder could answer 200 today
   * and 502 for ever from the next process.
   */
  const createOk = (url: string, perms = {}) => ({
    status: 200,
    body: JSON.stringify({ ".tag": "folder", url, ...linkPermissions(perms) }),
  });

  /**
   * The conflict EXACTLY as the real account sends it: an error tag, a summary,
   * and nothing else. Written out rather than built from a helper so that a
   * future edit adding metadata to this fixture is visible in review.
   */
  const conflictBare = () => ({
    status: 409,
    body: JSON.stringify({
      error: { ".tag": "shared_link_already_exists" },
      error_summary: "shared_link_already_exists/",
    }),
  });

  const conflictWithMetadata = (url: string, perms = {}) => ({
    status: 409,
    body: JSON.stringify({
      error: {
        ".tag": "shared_link_already_exists",
        shared_link_already_exists: {
          metadata: { url, ...linkPermissions(perms) },
        },
      },
      error_summary: "shared_link_already_exists/..",
    }),
  });

  const listOk = (
    links: Array<{
      url: string;
      audience?: string | null;
      visibility?: string | null;
      access?: string | null;
    }>,
    hasMore = false,
  ) => ({
    status: 200,
    body: JSON.stringify({
      links: links.map(({ url, ...perms }) => ({
        url,
        ...linkPermissions(perms),
      })),
      has_more: hasMore,
    }),
  });

  const client = (responses: Parameters<typeof fakeFetch>[0]) => {
    const { impl, calls } = fakeFetch(responses);
    return { client: createDropboxClient(CREDS, { fetchImpl: impl }), calls };
  };

  it("asks for a team audience, and carries the path root header", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      createOk("https://www.dropbox.com/scl/fo/aaa"),
    ]);

    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).resolves.toBe("https://www.dropbox.com/scl/fo/aaa");

    const create = calls.at(-1)!;
    expect(create.url).toBe(
      "https://api.dropboxapi.com/2/sharing/create_shared_link_with_settings",
    );
    // The BODY, not just the call. A client asking for `public` would otherwise
    // pass this test while granting the whole world a URL into a client folder.
    expect(JSON.parse(String(create.body))).toEqual({
      path: FOLDER,
      settings: { audience: "team", access: "viewer" },
    });
    // Built from the id the fake account reported, so a plausible-but-wrong
    // value cannot satisfy it.
    expect(create.headers["dropbox-api-path-root"]).toBe(EXPECTED_PATH_ROOT);
  });

  it("refuses a 200 whose body carries no url", async () => {
    const { client: c } = client([
      ...beforeLink(),
      { status: 200, body: JSON.stringify({ ".tag": "folder" }) },
    ]);
    // The alternative is `undefined` reaching the route and becoming an anchor
    // with no href: not a link, not focusable, and read as success everywhere
    // above.
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  it("refuses a 200 whose url is not https", async () => {
    const { client: c } = client([
      ...beforeLink(),
      { status: 200, body: JSON.stringify({ url: "javascript:alert(1)" }) },
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  it("uses the conflict metadata when it is there, without a second request", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      conflictWithMetadata("https://www.dropbox.com/scl/fo/bbb"),
    ]);

    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).resolves.toBe("https://www.dropbox.com/scl/fo/bbb");
    // Three: token, account, create. No list.
    expect(calls).toHaveLength(3);
  });

  it("falls back to list_shared_links when the conflict carries no metadata", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([{ url: "https://www.dropbox.com/scl/fo/ccc" }]),
    ]);

    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).resolves.toBe("https://www.dropbox.com/scl/fo/ccc");

    const list = calls.at(-1)!;
    expect(list.url).toBe(
      "https://api.dropboxapi.com/2/sharing/list_shared_links",
    );
    // `direct_only`, or a link on a CHILD of this folder could be returned as
    // though it belonged to this one.
    expect(JSON.parse(String(list.body))).toEqual({
      path: FOLDER,
      direct_only: true,
    });
    // THE SAME path root as the create. Without it the list resolves in the
    // token owner's personal files and describes a different folder that happens
    // to share a path string.
    expect(list.headers["dropbox-api-path-root"]).toBe(EXPECTED_PATH_ROOT);
  });

  it("raises rather than returning undefined when the list comes back empty", async () => {
    const { client: c } = client([...beforeLink(), conflictBare(), listOk([])]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/listed none/);
  });

  it("refuses an existing link that is public", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        { url: "https://www.dropbox.com/scl/fo/ddd", audience: "public" },
      ]),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/team-only,\s+view-only/);
  });

  it("refuses an existing link whose audience is ABSENT", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        {
          url: "https://www.dropbox.com/scl/fo/eee",
          audience: null,
          visibility: null,
        },
      ]),
    ]);
    // The hole a "refuse anything wider than team" test would leave. The field
    // is optional and nested, so a wider-than comparison passes when it is
    // missing: the check fails open on the one input it cannot understand.
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  /**
   * `team_only`, NOT `team`, and the two are different unions.
   *
   * Dropbox spells team access `team` on the modern `effective_audience` and
   * `team_only` on the older `resolved_visibility`. An earlier version of this
   * test used `team` on the legacy field, a value it never carries, so it was
   * asserting against a fiction: one allowlist over both fields looked correct
   * and would have refused every genuine legacy team link, taking the feature
   * away on folders that were already shared correctly.
   */
  it("accepts the older resolved_visibility spelling", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        {
          url: "https://www.dropbox.com/scl/fo/fff",
          audience: null,
          visibility: "team_only",
        },
      ]),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).resolves.toBe("https://www.dropbox.com/scl/fo/fff");
  });

  it("refuses `team` on the legacy field, which is not a value it carries", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        {
          url: "https://www.dropbox.com/scl/fo/ggg",
          audience: null,
          visibility: "team",
        },
      ]),
    ]);
    // The other half of the per-field split: an unrecognised tag on either field
    // is a refusal, so a single shared allowlist fails this in one direction or
    // the other whichever way it is written.
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  it("refuses an https url that is not a Dropbox address", async () => {
    const { client: c } = client([
      ...beforeLink(),
      // A 200, with a link this product will not hand to a PM. The value goes
      // straight into an href somebody taps, so the contract's promise of a
      // Dropbox address is enforced rather than assumed from who answered.
      {
        status: 200,
        body: JSON.stringify({
          url: "https://dropbox.evil.example/scl/fo/hhh",
          link_permissions: {
            effective_audience: { ".tag": "team" },
            resolved_visibility: { ".tag": "team_only" },
            link_access_level: { ".tag": "viewer" },
          },
        }),
      },
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  it("refuses a bare https:// with no host", async () => {
    const { client: c } = client([
      ...beforeLink(),
      { status: 200, body: JSON.stringify({ url: "https://" }) },
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  it("takes the team link when a public one is listed first", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        { url: "https://www.dropbox.com/scl/fo/public", audience: "public" },
        { url: "https://www.dropbox.com/scl/fo/team" },
      ]),
    ]);
    // Taking the FIRST entry would refuse a folder that has a usable link,
    // which is a worse answer than returning it.
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).resolves.toBe("https://www.dropbox.com/scl/fo/team");
  });

  it("fails closed, once, when nothing on a paginated first page is usable", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      conflictBare(),
      listOk(
        [{ url: "https://www.dropbox.com/scl/fo/ggg", audience: "public" }],
        true,
      ),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/more shared links/);
    // Did not page. A loop here holds a request open against a third party for
    // as long as Dropbox keeps answering.
    expect(calls).toHaveLength(4);
  });

  /**
   * A FAILED LIST STILL EXPLAINS ITSELF.
   *
   * The fallback reads the response body before checking `res.ok`, and a body can
   * only be consumed once. Handing the already-read response to the shared
   * `fail` helper made it re-read `res.text()`, get the empty string, and build
   * "Dropbox 429: (no body)" for a failure that did say what was wrong. Invisible
   * in behaviour, and it is exactly the operator diagnosis this whole path exists
   * to preserve, so it needs its own assertion rather than none.
   */
  it("keeps Dropbox's own summary when the fallback list fails", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      {
        status: 429,
        body: JSON.stringify({ error_summary: "too_many_requests/.." }),
        headers: { "retry-after": "7" },
      },
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({
      // The summary, not "(no body)". Asserted on the MESSAGE because that is
      // what reaches the log and `last_error`.
      message: expect.stringContaining("too_many_requests"),
      kind: "transient",
      // And the Retry-After, which the same re-read would have thrown away.
      retryAfterMs: 7000,
    });
  });

  it("names a missing sharing scope, on 403 and on 401 alike", async () => {
    for (const status of [403, 401]) {
      const { client: c } = client([
        ...beforeLink(),
        {
          status,
          body: JSON.stringify({ error_summary: "missing_scope/..." }),
        },
        // A 401 makes `authed` discard the token and send once more, so the
        // queue needs the retry's token and its repeat of the call.
        tokenOk(),
        {
          status,
          body: JSON.stringify({ error_summary: "missing_scope/..." }),
        },
      ]);
      // Matched on the SUMMARY, not the status. Dropbox answers 403 for a
      // missing scope and 401 for a stale token; keying this on 401 would spend
      // two refreshes per request on a permission the app does not have.
      await expect(
        c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
      ).rejects.toThrow(/re-issued through consent/);
    }
  });

  it("refuses an existing team link that grants EDITOR access", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        { url: "https://www.dropbox.com/scl/fo/editor", access: "editor" },
      ]),
    ]);
    // Team-only and still wrong. The create pins `access: viewer`, but an
    // existing link was not necessarily created here, and this branch is the one
    // that runs for every folder after the first call. A team+editor link would
    // hand any TME member holding the URL write and delete rights on a folder
    // the general contractor reads, from a control labelled "Open the jobsite
    // folder".
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/view-only/);
  });

  it("refuses an existing link whose access level is unrecognised", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([{ url: "https://www.dropbox.com/scl/fo/max", access: "max" }]),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  /**
   * AN ABSENT ACCESS LEVEL IS NOW REFUSED, and this test used to assert the
   * opposite.
   *
   * The permissive arm was justified only by a hypothetical account "whose API
   * answers in the older shape", on the one dimension that grants write and
   * delete on a folder the general contractor reads, directly below an audience
   * check whose own comment says failing open on an input you cannot understand
   * is the bug. Measured on the real account instead, 2026-08-19: BOTH the create
   * response and `list_shared_links` carry `link_access_level`, so the exemption
   * was protecting no observed case and the strict rule costs nothing.
   */
  it("refuses a team link that does not say what access it grants", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([{ url: "https://www.dropbox.com/scl/fo/older", access: null }]),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/team-only,\s+view-only/);
  });

  it("refuses a link whose two audience fields disagree", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      // Acceptable on the modern field, unacceptable on the older one. An
      // earlier version preferred `effective_audience` and short-circuited, so
      // this was admitted on one field while the other went unread.
      listOk([
        {
          url: "https://www.dropbox.com/scl/fo/split",
          audience: "team",
          visibility: "public",
        },
      ]),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/team-only,\s+view-only/);
  });

  /**
   * THE LINK WE CREATE IS JUDGED TOO, which it was not before.
   *
   * `settings` is a request, not a guarantee. And the two paths disagreeing was
   * reachable with no change on Dropbox's side: a link this product created
   * answered 200 for the cache window and the life of the process, then 502 for
   * ever after, because every later call goes through the conflict path and is
   * judged strictly. A PM would get a working link today and a failure tomorrow
   * on the same report.
   */
  it("refuses a CREATED link that came back wider than it asked for", async () => {
    const { client: c } = client([
      ...beforeLink(),
      createOk("https://www.dropbox.com/scl/fo/wider", {
        audience: "public",
        visibility: "public",
      }),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/team-only,\s+view-only/);
  });

  it("refuses a CREATED link that grants editor access", async () => {
    const { client: c } = client([
      ...beforeLink(),
      createOk("https://www.dropbox.com/scl/fo/wide-access", {
        access: "editor",
      }),
    ]);
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/team-only,\s+view-only/);
  });

  it("refuses a `no_one` link, which nobody could open", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([
        {
          url: "https://www.dropbox.com/scl/fo/none",
          audience: "no_one",
          visibility: "no_one",
        },
      ]),
    ]);
    // Narrower than team and still not an answer: the control would render as
    // working and go nowhere, and the contract promises a signed-in PM can
    // follow it.
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxSyncError);
  });

  /**
   * THE CALLER'S SIGNAL REACHES BOTH HTTP CALLS.
   *
   * This is the stated reason the client is hand-rolled REST rather than the
   * official SDK, whose generated methods take no per-call request options, and
   * the resolver's whole liveness argument rests on its fill timer being able to
   * abort a hung request. Twenty tests covered the wire format and none covered
   * this: deleting `signal,` from both request inits left all of them green,
   * and with that mutant a hung Dropbox pins one folder's in-flight entry for
   * the life of the process. The sibling operations already have this assertion.
   */
  it("puts the caller's signal on the create AND on the fallback list", async () => {
    const controller = new AbortController();
    const { client: c, calls } = client([
      ...beforeLink(),
      conflictBare(),
      listOk([{ url: "https://www.dropbox.com/scl/fo/sig" }]),
    ]);
    await c.folderLink(FOLDER, controller.signal);

    const create = calls.find((k) =>
      k.url.endsWith("/create_shared_link_with_settings"),
    )!;
    const list = calls.find((k) => k.url.endsWith("/list_shared_links"))!;
    expect(create.signal).toBe(controller.signal);
    expect(list.signal).toBe(controller.signal);
    // And NOT on the token refresh, which runs under its own controller so one
    // caller's deadline cannot fail another's refresh.
    const token = calls.find((k) => k.url.endsWith("/oauth2/token"))!;
    expect(token.signal).not.toBe(controller.signal);
  });

  it("rejects rather than calling Dropbox when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { client: c } = client([...beforeLink(), createOk("https://dbx/x")]);
    await expect(c.folderLink(FOLDER, controller.signal)).rejects.toBeTruthy();
  });

  it("raises a DropboxSyncError carrying a kind for any other failure", async () => {
    const { client: c } = client([
      ...beforeLink(),
      { status: 500, body: "upstream exploded" },
    ]);
    // The client's contract is the ERROR KIND, not the absence of Dropbox prose.
    // `classifyDropboxFailure` deliberately builds the status and summary into
    // the message so the sweeper can store it in `last_error`. The guarantee
    // that no third-party prose reaches a browser belongs to the route's
    // response body, and is asserted there.
    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({ kind: "transient" });
  });

  it("does not ask whether the parent folder exists", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      createOk("https://www.dropbox.com/scl/fo/hhh"),
    ]);
    await c.folderLink(FOLDER, AbortSignal.timeout(5_000));
    // `ensureFolder` and `uploadPdf` both run that guard because they CREATE
    // something. This reads an existing delivered folder, so on the path where
    // Dropbox answers there is nothing to probe: the guard runs only once
    // `path/not_found` has come back, to say which segment of the path is the
    // one that is missing.
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.dropboxapi.com/oauth2/token",
      "https://api.dropboxapi.com/2/users/get_current_account",
      "https://api.dropboxapi.com/2/sharing/create_shared_link_with_settings",
    ]);
  });

  /**
   * A JOBSITE FOLDER THAT IS NO LONGER THERE, told apart from a root that is no
   * longer there.
   *
   * Both arrive as the same tag. Measured against the real account on
   * 2026-09-11 with a path that has never existed: the create answers
   * `409 path/not_found/`, and so does `list_shared_links`, which is the call
   * every folder after its first link takes. Dropbox does not say WHICH segment
   * of the path is missing, and the two answers want opposite handling: one
   * jobsite folder gone is a property of this report, while the configured root
   * gone is one bad character in a dashboard setting failing every report at
   * once. `assertParentExists` is what separates them, and it already memos a
   * proven parent for ten minutes, so the extra probe is paid at most once per
   * root per window and only on a path that has already failed.
   */
  const pathNotFound = () => ({
    status: 409,
    body: JSON.stringify({
      error: { ".tag": "path", path: { ".tag": "not_found" } },
      error_summary: "path/not_found/",
    }),
  });

  it("names the jobsite folder as gone when the create cannot find it and the root is there", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      pathNotFound(),
      folderFound(),
    ]);

    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxFolderMissingError);

    // The probe asks about the PARENT, never about the folder that just failed:
    // asking Dropbox the same question twice would answer the same way and
    // prove nothing.
    const probe = calls.at(-1)!;
    expect(probe.url).toBe("https://api.dropboxapi.com/2/files/get_metadata");
    expect(JSON.parse(String(probe.body))).toEqual({
      path: "/TME - Houston Sales Folder/_Site Visits",
    });
  });

  it("keeps a missing ROOT transient when the create cannot find the folder", async () => {
    const { client: c } = client([
      ...beforeLink(),
      pathNotFound(),
      pathNotFound(),
    ]);

    // NOT the new type, and this is the half that protects the population. A
    // root named wrongly in the dashboard fails every report equally, so a
    // permanent verdict here would tell every PM on every jobsite that their
    // folder had been deleted.
    const err = await c.folderLink(FOLDER, AbortSignal.timeout(5_000)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(DropboxFolderMissingError);
    expect(err).toMatchObject({ kind: "transient" });
  });

  it("names the jobsite folder as gone when the LIST cannot find it and the root is there", async () => {
    // The path every folder that has ever had a link takes: the create answers
    // the conflict, and the lookup that follows is the one that meets the
    // missing folder. A fix on the create alone would never fire for them.
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      pathNotFound(),
      folderFound(),
    ]);

    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxFolderMissingError);
  });

  it("keeps a missing ROOT transient when the LIST cannot find the folder", async () => {
    const { client: c } = client([
      ...beforeLink(),
      conflictBare(),
      pathNotFound(),
      pathNotFound(),
    ]);

    const err = await c.folderLink(FOLDER, AbortSignal.timeout(5_000)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(DropboxFolderMissingError);
    expect(err).toMatchObject({ kind: "transient" });
  });

  /**
   * THE VERDICT CAN REST ON A PROOF UP TO TEN MINUTES OLD, and this pins that
   * rather than leaving it to be discovered.
   *
   * `registerLinker` casts the sweeper's own uploader into the linker map, so
   * in production the object answering this lookup is the object that has been
   * creating folders all morning, and every `ensureFolder` proves the shared
   * root for `PARENT_PROOF_TTL_MS`. The probe then costs nothing and asks
   * nothing, which is the point of the memo and is also the whole of the ten
   * minute window argued at `assertFolderIsTheMissingHalf`.
   *
   * A guard, so it could not be red before the code existed. Mutation-checked
   * instead: deleting the memo hit in `assertParentExists` makes the probe fire
   * and the fixture run out, and this test goes red.
   */
  it("trusts a root proven minutes ago rather than probing again", async () => {
    const { client: c, calls } = client([
      ...beforeLink(),
      folderFound(),
      { status: 200 },
      pathNotFound(),
      // NOTHING QUEUED FOR A PROBE, deliberately: `fakeFetch` throws when it
      // runs out, so a client that asked again fails here rather than passing.
    ]);
    await c.ensureFolder(FOLDER, AbortSignal.timeout(5_000));

    await expect(
      c.folderLink(FOLDER, AbortSignal.timeout(5_000)),
    ).rejects.toBeInstanceOf(DropboxFolderMissingError);

    // THE ROUND TRIP THAT DID NOT HAPPEN, asserted by count rather than left
    // to the absence of a crash: the one `get_metadata` on the wire is
    // `ensureFolder`'s own, and the verdict above was reached on its memo.
    expect(calls.filter((k) => k.url.endsWith("/get_metadata"))).toHaveLength(
      1,
    );
  });
});

/**
 * THE CHUNKED SESSION, which carries a walkthrough rather than a report.
 *
 * A walkthrough is up to 500MB against `uploadPdf`'s 100 MiB ceiling and
 * Dropbox's own 150MB single-shot limit, so this is a different endpoint
 * triplet with a different correctness argument. `uploadPdf` gets its guarantee
 * from allocating `size + 1` and comparing once; a session never holds the whole
 * file and declares no total to Dropbox, so `finish` commits whatever was
 * appended. The running total is what replaces that, and most of what follows
 * exists to prove it is not decorative.
 */
describe("uploadLargeFile", () => {
  let dir: string;

  const CHUNK = 8 * 1024 * 1024;
  const sessionStarted = () => ({
    status: 200,
    body: JSON.stringify({ session_id: "sess-1" }),
  });
  /**
   * `upload_session/finish`, carrying the fence the archive records.
   *
   * `id` and `rev` are not decoration in a fixture. The retention purge deletes
   * by id and refuses a row without one, so an upload that returned no id would
   * file a file nothing can ever remove. The client refuses that response, and
   * a fixture omitting them is how that refusal gets tested.
   */
  const finished = (pathLower = "/videos/site-1/a.mp4") => ({
    status: 200,
    body: JSON.stringify({
      path_lower: pathLower,
      id: "id:aBcDeF123",
      rev: "0123456789abcdef",
    }),
  });

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropbox-large-test-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (name: string, size: number): string => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(size, 0x41));
    return p;
  };

  it("sends one chunk as start then finish for a file under the chunk size", async () => {
    const file = write("small.mp4", 1024);
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    const uploaded = await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      50 * 1024 * 1024,
      AbortSignal.timeout(5_000),
    );

    expect(uploaded.sizeBytes).toBe(1024);
    // THE FENCE COMES BACK, and the path root with it. A file id means nothing
    // outside the namespace it was created in, so the two are one fact.
    expect(uploaded.id).toBe("id:aBcDeF123");
    expect(uploaded.rev).toBe("0123456789abcdef");
    expect(uploaded.pathRoot).toBe(EXPECTED_PATH_ROOT);
    // THE ENDPOINTS IN ORDER, as one list. A bag of "did it call append"
    // assertions passes for a client that finishes before it appends.
    expect(calls.map((c) => c.url.replace(/^https:\/\/[^/]+/, ""))).toEqual([
      "/oauth2/token",
      "/2/users/get_current_account",
      "/2/files/get_metadata",
      "/2/files/upload_session/start",
      "/2/files/upload_session/finish",
    ]);
  });

  it("appends every chunk beyond the first, at the right offsets, in order", async () => {
    // DISTINCT BYTES PER CHUNK. With every byte the same, an implementation
    // that re-sent the first chunk, or sent zeroes, produces exactly the right
    // offsets and exactly the right total, and a length-only assertion cannot
    // tell it from a correct one.
    const file = path.join(dir, "big.mp4");
    const source = Buffer.concat([
      Buffer.alloc(CHUNK, 0x41),
      Buffer.alloc(CHUNK, 0x42),
      Buffer.alloc(100, 0x43),
    ]);
    fs.writeFileSync(file, source);

    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: "{}" },
      { status: 200, body: "{}" },
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    const uploaded = await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      50 * 1024 * 1024,
      AbortSignal.timeout(30_000),
    );

    expect(uploaded.sizeBytes).toBe(source.length);
    const appends = calls.filter((c) => c.url.includes("append_v2"));
    expect(appends).toHaveLength(2);
    expect(
      appends.map(
        (c) =>
          (
            JSON.parse(c.headers["dropbox-api-arg"]) as {
              cursor: { offset: number };
            }
          ).cursor.offset,
      ),
    ).toEqual([CHUNK, CHUNK * 2]);

    // THE FILE ITSELF, reassembled from what was actually sent.
    const sent = Buffer.concat(
      calls
        .filter(
          (c) =>
            c.url.includes("upload_session/start") ||
            c.url.includes("append_v2"),
        )
        .map((c) => c.body as Buffer),
    );
    expect(sent.equals(source)).toBe(true);
  });

  it("holds one chunk in memory, not the whole file", async () => {
    const file = write("bounded.mp4", CHUNK * 2 + 100);
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: "{}" },
      { status: 200, body: "{}" },
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      50 * 1024 * 1024,
      AbortSignal.timeout(30_000),
    );

    // Dropping the `Math.min` that sizes the buffer would allocate the whole
    // walkthrough, up to 500MB, inside a queue held at concurrency 1. Nothing
    // else in these tests can see that: the offsets and the totals are
    // identical either way.
    for (const call of calls.filter((c) => c.url.includes("upload_session"))) {
      if (Buffer.isBuffer(call.body)) {
        expect(call.body.length).toBeLessThanOrEqual(CHUNK);
      }
    }
  });

  it("commits with add rather than overwrite, so footage is never replaced", async () => {
    const file = write("commit.mp4", 16);
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      1024,
      AbortSignal.timeout(5_000),
    );

    const finish = calls.find((c) => c.url.includes("finish"));
    const arg = JSON.parse(finish!.headers["dropbox-api-arg"]) as {
      cursor: { session_id: string; offset: number };
      commit: {
        path: string;
        mode: string;
        autorename: boolean;
        mute: boolean;
      };
    };
    expect(arg.cursor).toEqual({ session_id: "sess-1", offset: 16 });
    // `add`, not `overwrite`. A walkthrough is filmed once: overwriting would
    // let a later row replace real footage, and `autorename` off means a second
    // upload to the same path is refused rather than quietly duplicated.
    expect(arg.commit.mode).toBe("add");
    expect(arg.commit.autorename).toBe(false);
    expect(arg.commit.mute).toBe(true);
  });

  it("proves the parent folder before it starts a session", async () => {
    const file = write("parent.mp4", 16);
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      1024,
      AbortSignal.timeout(5_000),
    );

    // WITHOUT THIS, a wrong path root files the footage into the token owner's
    // personal account and Dropbox answers 200 reporting the path we asked for.
    const metadata = calls.findIndex((c) => c.url.includes("get_metadata"));
    const start = calls.findIndex((c) => c.url.includes("session/start"));
    expect(metadata).toBeGreaterThanOrEqual(0);
    expect(metadata).toBeLessThan(start);
    // And the path root travels on every content call.
    for (const call of calls.filter((c) => c.url.includes("upload_session"))) {
      expect(call.headers["dropbox-api-path-root"]).toBeDefined();
    }
  });

  it("refuses an empty file rather than archiving nothing", async () => {
    const file = write("empty.mp4", 0);
    const { impl, calls } = fakeFetch([]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        1024,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow(/empty/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a file above the ceiling, permanently, before any request", async () => {
    const file = write("huge.mp4", 4096);
    const { impl, calls } = fakeFetch([]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    // PERMANENT, not transient. Nothing about retrying changes a file size,
    // and a transient classification here would retry it for ever.
    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        1024,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ kind: "permanent" });
    expect(calls).toHaveLength(0);
  });

  // The upload route accepts a walkthrough of exactly its ceiling, and this is
  // called with that same ceiling, so the archive has to take one too.
  it("archives a file of exactly the ceiling", async () => {
    const file = write("exact.mp4", 16);
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      16,
      AbortSignal.timeout(5_000),
    );
    expect(calls.some((c) => c.url.includes("finish"))).toBe(true);
  });

  it("refuses a missing file permanently, because it will not come back", async () => {
    const { impl } = fakeFetch([]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        path.join(dir, "not-here.mp4"),
        1024,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ kind: "permanent" });
  });

  it("names an out-of-sequence append instead of burying it in a generic failure", async () => {
    const file = write("offset.mp4", CHUNK + 10);
    const { impl } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      {
        status: 409,
        body: JSON.stringify({
          error_summary: "incorrect_offset/...",
          error: { ".tag": "incorrect_offset", correct_offset: 0 },
        }),
      },
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    // Folded into the generic transient, every retry re-appends the same bytes
    // at the same wrong offset and is refused identically for ever.
    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        50 * 1024 * 1024,
        AbortSignal.timeout(30_000),
      ),
    ).rejects.toThrow(/out of\s+sequence/);
  });

  it("refuses a success body that reports a different landing path", async () => {
    const file = write("renamed.mp4", 16);
    const { impl } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      finished("/videos/site-1/a (1).mp4"),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        1024,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow(/stored it at/);
  });

  /**
   * THE GUARANTEE A SESSION DOES NOT GET FOR FREE, and the reason this endpoint
   * needed its own argument rather than a loop around `postPdf`.
   *
   * `fstat` and the reads are separate calls on one inode. `uploadPdf` closes
   * that with a `size + 1` allocation, so one comparison catches a file that
   * grew and one that shrank. A session declares no total: `finish` commits
   * whatever was appended, so a walkthrough truncated underneath would land as
   * a SHORTER, PERFECTLY VALID file and be recorded as the archived footage.
   *
   * Both directions are driven by mutating the file from inside the fake fetch,
   * which is the only place the two syscalls can be separated.
   */
  it("abandons the upload when the file shrinks underneath it", async () => {
    const file = write("shrinks.mp4", CHUNK * 2);
    let mutated = false;
    const { impl } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: "{}" },
      finished(),
    ]);
    const spying = (async (url: string | URL, init?: RequestInit) => {
      if (!mutated && String(url).includes("session/start")) {
        mutated = true;
        // Truncate to one chunk: the loop reads EOF where a second chunk was
        // measured, so the running total lands below `size`.
        fs.truncateSync(file, CHUNK);
      }
      return impl(url as string, init);
    }) as unknown as typeof fetch;
    const client = createDropboxClient(CREDS, { fetchImpl: spying });

    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        50 * 1024 * 1024,
        AbortSignal.timeout(30_000),
      ),
    ).rejects.toThrow(/when it was measured/);
  });

  it("abandons the upload when the file grows underneath it", async () => {
    const file = write("grows.mp4", CHUNK);
    let mutated = false;
    const { impl } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: "{}" },
      { status: 200, body: "{}" },
      finished(),
    ]);
    const spying = (async (url: string | URL, init?: RequestInit) => {
      if (!mutated && String(url).includes("session/start")) {
        mutated = true;
        fs.appendFileSync(file, Buffer.alloc(CHUNK, 0x42));
      }
      return impl(url as string, init);
    }) as unknown as typeof fetch;
    const client = createDropboxClient(CREDS, { fetchImpl: spying });

    // REFUSED BEFORE `finish`, which is the part that matters: after finish the
    // bytes are already in the client's account.
    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        50 * 1024 * 1024,
        AbortSignal.timeout(30_000),
      ),
    ).rejects.toThrow(/grew while it was being archived/);
  });

  /**
   * THE DEADLINE, forwarded. This file already records the same defect being
   * found on `folderLink`: deleting `signal,` from the request inits left every
   * test green while the timeout stopped bounding anything. That fix was not
   * copied here when the method was written, so it is copied now.
   */
  it("carries the caller's signal on every session request", async () => {
    const file = write("signal.mp4", CHUNK + 10);
    const controller = new AbortController();
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: "{}" },
      finished(),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    await client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      50 * 1024 * 1024,
      controller.signal,
    );

    const session = calls.filter((c) => c.url.includes("upload_session"));
    expect(session).toHaveLength(3);
    for (const call of session) {
      expect(call.signal).toBe(controller.signal);
    }
    // And NOT on the token mint, which must survive the caller giving up so a
    // refreshed token is still cached for the next attempt.
    expect(calls.find((c) => c.url.includes("oauth2/token"))!.signal).not.toBe(
      controller.signal,
    );
  });

  it("stops between chunks when the deadline has already passed", async () => {
    const file = write("aborted.mp4", CHUNK * 3);
    const controller = new AbortController();
    const { impl, calls } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: "{}" },
      { status: 200, body: "{}" },
      finished(),
    ]);
    const spying = (async (url: string | URL, init?: RequestInit) => {
      const res = await impl(url as string, init);
      // Give up the moment the first chunk is away. `handle.read` takes no
      // signal, so without the per-iteration check the loop would keep reading
      // and only notice at the next fetch.
      if (String(url).includes("session/start")) controller.abort();
      return res;
    }) as unknown as typeof fetch;
    const client = createDropboxClient(CREDS, { fetchImpl: spying });

    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        50 * 1024 * 1024,
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(calls.some((c) => c.url.includes("finish"))).toBe(false);
  });

  it("compares the landing path without being fooled by case", async () => {
    const file = write("case.mp4", 16);
    const { impl } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      finished("/videos/site-1/a.mp4"),
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    // Dropbox answers `path_lower`, so the comparison has to lower the path it
    // asked for. Without that, every mixed-case jobsite name reports as stored
    // somewhere else and no walkthrough with a capital letter is ever archived.
    await expect(
      client.uploadLargeFile(
        "/Videos/Site-1/A.mp4",
        file,
        1024,
        AbortSignal.timeout(5_000),
      ),
    ).resolves.toMatchObject({ sizeBytes: 16 });
  });

  it("refuses when the session start returns no id", async () => {
    const file = write("nosession.mp4", 16);
    const { impl } = fakeFetch([
      ...beforeUpload(),
      { status: 200, body: "{}" },
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });

    await expect(
      client.uploadLargeFile(
        "/videos/site-1/a.mp4",
        file,
        1024,
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow(/no session id/);
  });
});

/**
 * `upload_session/finish` must return the fence, and the client must refuse a
 * response without one.
 *
 * A row recorded with no Dropbox id can never be purged: the retention pass
 * deletes by `id:` precisely because a path is not an identity, so it excludes
 * an unfenced row rather than falling back to the path. Accepting the upload
 * anyway would file up to 500MB in the client's account that nothing is able to
 * remove, for ever, and it would do it silently. Failing instead means the
 * archive logs a failure and discards the video as it always did, which is an
 * outcome the archive is already built to survive.
 */
describe("uploadLargeFile's fence", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dropbox-fence-test-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sessionStarted = () => ({
    status: 200,
    body: JSON.stringify({ session_id: "sess-1" }),
  });

  const upload = (finishBody: string) => {
    const file = path.join(dir, `f-${Math.random()}.mp4`);
    fs.writeFileSync(file, Buffer.alloc(64, 0x41));
    const { impl } = fakeFetch([
      ...beforeUpload(),
      sessionStarted(),
      { status: 200, body: finishBody },
    ]);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    return client.uploadLargeFile(
      "/videos/site-1/a.mp4",
      file,
      1024,
      AbortSignal.timeout(5_000),
    );
  };

  it.each([
    ["no id at all", { path_lower: "/videos/site-1/a.mp4", rev: "r1" }],
    ["no rev", { path_lower: "/videos/site-1/a.mp4", id: "id:x" }],
    ["an empty id", { path_lower: "/videos/site-1/a.mp4", id: "", rev: "r1" }],
    ["neither", { path_lower: "/videos/site-1/a.mp4" }],
  ])("refuses a finish response with %s", async (_why, body) => {
    await expect(upload(JSON.stringify(body))).rejects.toThrow(
      /carried no file id/,
    );
  });

  // A POSITIVE CONTROL. Without it, a client that threw on every finish would
  // pass all four cases above.
  it("accepts a finish response that carries both", async () => {
    await expect(
      upload(
        JSON.stringify({
          path_lower: "/videos/site-1/a.mp4",
          id: "id:x",
          rev: "r1",
        }),
      ),
    ).resolves.toMatchObject({ id: "id:x", rev: "r1" });
  });
});

describe("deleteFile", () => {
  const deleted = () => ({
    status: 200,
    body: JSON.stringify({ metadata: { ".tag": "file", name: "a.mov" } }),
  });
  const refusal = (status: number, tag: string, extra: object = {}) => ({
    status,
    body: JSON.stringify({ error_summary: tag, error: extra }),
  });

  // The rev is a positional object field rather than a defaulted parameter,
  // because a default fires on an explicitly passed `undefined` and the
  // "omits the revision" case needs to pass exactly that.
  const call = (
    responses: Parameters<typeof fakeFetch>[0],
    { rev }: { rev: string } = { rev: "rev-1" },
  ) => {
    const { impl, calls } = fakeFetch(responses);
    const client = createDropboxClient(CREDS, { fetchImpl: impl });
    return {
      calls,
      promise: client.deleteFile("id:file7", rev, AbortSignal.timeout(5_000)),
    };
  };

  /**
   * BY IDENTITY, NEVER BY PATH. The recorded path is up to a year old and the
   * client owns these folders, so a path-addressed delete can remove a file
   * somebody else put at the same generated name. `delete_v2` is also recursive
   * on a folder, which the same collision would reach.
   */
  it("addresses the file by its Dropbox id, with the revision", async () => {
    const { calls, promise } = call([tokenOk(), accountOk(), deleted()]);
    await expect(promise).resolves.toBe("deleted");

    const del = calls.find((c) => c.url.includes("files/delete_v2"))!;
    expect(JSON.parse(String(del.body))).toEqual({
      path: "id:file7",
      parent_rev: "rev-1",
    });
  });

  /**
   * THE REVISION IS REQUIRED. Without `parent_rev` the delete removes whatever
   * is at that id now, and `delete_v2` is recursive on a folder, which a
   * Dropbox id can name. An earlier version made it optional, which left both
   * open for any archive row whose revision was null.
   */
  /**
   * A FALSY REVISION IS REFUSED, and this is the assertion the test below could
   * not make. Supplying a truthy rev proves the field is forwarded; it says
   * nothing about a version that omits the field when the rev is falsy, which
   * is what a mutation battery walked straight past.
   *
   * It matters because every guard between the archive row and this call tests
   * for NULL: the window's `dropbox_rev is not null`, the store's own narrowing
   * assertion, and the required type. An empty string satisfies all three, and
   * an empty `parent_rev` is the same request as none: a delete of whatever is
   * at that id now, recursively if it names a folder.
   */
  it.each([
    ["an empty string", ""],
    ["whitespace", "   "],
  ])(
    "refuses to delete with %s as the revision, without calling Dropbox",
    async (_why, rev) => {
      const { impl, calls } = fakeFetch([]);
      const client = createDropboxClient(CREDS, { fetchImpl: impl });
      await expect(
        client.deleteFile("id:file7", rev, AbortSignal.timeout(5_000)),
      ).rejects.toThrow(DropboxRowError);
      expect(calls).toEqual([]);
    },
  );

  it("always sends parent_rev", async () => {
    const { calls, promise } = call([tokenOk(), accountOk(), deleted()], {
      rev: "rev-9",
    });
    await promise;
    const del = calls.find((c) => c.url.includes("files/delete_v2"))!;
    expect(JSON.parse(String(del.body))).toEqual({
      path: "id:file7",
      parent_rev: "rev-9",
    });
  });

  /**
   * THE TEAM ROOT. TME is on a team plan, so a request that says nothing
   * resolves against the member's own files. A delete without this header does
   * not fail loudly: it answers `not_found`, which the purge treats as "already
   * gone" and marks the row purged while the file sits untouched.
   */
  it("carries the path root, resolved before the delete", async () => {
    const { calls, promise } = call([tokenOk(), accountOk(), deleted()]);
    await promise;
    expect(calls.map((c) => c.url.replace(/^https:\/\/[^/]+/, ""))).toEqual([
      "/oauth2/token",
      "/2/users/get_current_account",
      "/2/files/delete_v2",
    ]);
    const del = calls.find((c) => c.url.includes("files/delete_v2"))!;
    expect(del.headers["dropbox-api-path-root"]).toBe(EXPECTED_PATH_ROOT);
  });

  it("sends no path root on a personal account", async () => {
    const { calls, promise } = call([
      tokenOk(),
      accountOk({ root: "111", home: "111" }),
      deleted(),
    ]);
    await promise;
    const del = calls.find((c) => c.url.includes("files/delete_v2"))!;
    expect(del.headers["dropbox-api-path-root"]).toBeUndefined();
  });

  /**
   * `DeleteArg.path` accepts a PATH just as happily as an id, so a
   * `dropbox_id` column holding anything but an id would silently turn this
   * into the path-addressed delete the whole feature exists to prevent. It
   * refuses BEFORE any network call, so a bad value cannot reach Dropbox.
   */
  it.each([
    ["a Dropbox path", "/Site Visit Videos/willow-4/a.mov"],
    ["a bare id with no prefix", "aBcDeF123"],
    ["an empty string", ""],
    ["a path that starts with the prefix", "id:/videos/a.mov"],
    ["a rev rather than an id", "rev:0123456789ab"],
  ])(
    "refuses to delete with %s, without calling Dropbox",
    async (_why, bad) => {
      const { impl, calls } = fakeFetch([]);
      const client = createDropboxClient(CREDS, { fetchImpl: impl });
      await expect(
        client.deleteFile(bad, "rev-1", AbortSignal.timeout(5_000)),
      ).rejects.toThrow(DropboxRowError);
      expect(calls).toEqual([]);
    },
  );

  it("reports an absent file as already gone", async () => {
    const { promise } = call([
      tokenOk(),
      accountOk(),
      refusal(409, "path_lookup/not_found/..."),
    ]);
    await expect(promise).resolves.toBe("already-gone");
  });

  /**
   * ANCHORED ON THE PARSED TAG, never a substring of the body. Dropbox echoes
   * the rejected path back inside its error bodies, so an unanchored
   * `raw.includes("not_found")` would read this 429 as "already gone" and mark
   * the row purged while the file is still in the client's account. That is
   * failing open on the one call whose success means "stop tracking this file".
   */
  it("does not read a body that merely MENTIONS not_found as already gone", async () => {
    const { promise } = call([
      tokenOk(),
      accountOk(),
      {
        status: 429,
        body: JSON.stringify({
          error_summary: "too_many_requests/...",
          error: { reason: "the last lookup of path_lookup/not_found failed" },
        }),
      },
    ]);
    await expect(promise).rejects.toThrow(DropboxSyncError);
    await expect(promise).rejects.not.toThrow(DropboxRowError);
  });

  /**
   * CLASSIFIED BY THE SHAPE OF THE TAG, not by a list of known ones. A list
   * goes stale silently as Dropbox adds members to the error union; the shape
   * does not. Anything under `path_lookup/` or `path_write/` is a property of
   * the object named, so the pass may skip that row and continue. Everything
   * else is a property of the account, so the pass stops.
   */
  it.each([
    ["path_lookup/not_folder/...", 409],
    ["path_lookup/restricted_content/...", 409],
    ["path_lookup/malformed_path/...", 409],
    ["path_write/conflict/file/...", 409],
    ["path_lookup/some_tag_dropbox_adds_later/...", 409],
  ])("treats %s as a failure of that row alone", async (tag, status) => {
    const { promise } = call([tokenOk(), accountOk(), refusal(status, tag)]);
    await expect(promise).rejects.toThrow(DropboxRowError);
  });

  /**
   * THE ONE CARVE-OUT IN THE SHAPE RULE, and it needs its own case because the
   * nested spelling is the one Dropbox actually sends. `too_many_write_operations`
   * lives under `path_write/` in Dropbox's own union but is documented as an
   * account-level retry condition, so classifying it by shape alone would let
   * the purge carry on and spend the rest of its window against an account that
   * has just asked it to slow down.
   */
  it("treats a nested too_many_write_operations as an account failure", async () => {
    const { promise } = call([
      tokenOk(),
      accountOk(),
      refusal(409, "path_write/too_many_write_operations/..."),
    ]);
    const err = await promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DropboxSyncError);
    expect(err).not.toBeInstanceOf(DropboxRowError);
  });

  it.each([
    ["too_many_requests/...", 429],
    ["too_many_write_operations/...", 409],
    ["internal_error/...", 500],
    ["", 503],
  ])("treats %s as a failure of the account", async (tag, status) => {
    const { promise } = call([tokenOk(), accountOk(), refusal(status, tag)]);
    const err = await promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DropboxSyncError);
    expect(err).not.toBeInstanceOf(DropboxRowError);
  });
});
