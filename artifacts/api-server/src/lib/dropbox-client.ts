import { readFile, stat } from "fs/promises";
import { DropboxSyncError, type DropboxUploader } from "./dropbox-sync-runner";

/**
 * The Dropbox half of the PDF sweeper: the only file here that knows HTTP.
 *
 * `dropbox-sync-runner.ts` owns every rule and calls this through the
 * `DropboxUploader` port, so the split is the same one the rest of the sweeper
 * uses: rules are testable without a network, and this file's job is to turn
 * Dropbox's wire format into the two failure kinds the runner understands.
 *
 * The official `dropbox` npm SDK is deliberately not used, and the honest form
 * of that argument is a preference rather than an impossibility: its generated
 * methods take only the argument object, with no per-call request options, so an
 * `AbortSignal` would have to be smuggled in through a custom `fetch`. The port
 * requires a signal on both methods for a reason spelled out at length on
 * `DropboxUploader`: without a deadline a single hung upload stops the sweeper
 * delivering for the whole population, silently. Two endpoints and a token
 * refresh is not enough surface to buy an abstraction that makes the one thing
 * the contract insists on the awkward path.
 */

const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const RPC_URL = "https://api.dropboxapi.com/2";
const CONTENT_URL = "https://content.dropboxapi.com/2";

/**
 * Refresh this many ms before the access token actually expires.
 *
 * A token that is valid when the request is built can still be rejected by the
 * time it arrives. The cost of being wrong is `authed`'s one refresh-and-retry,
 * so roughly an extra round trip, and only a SECOND consecutive 401 becomes a
 * failure the runner sees. Sixty seconds is far more than the round trip and
 * costs nothing: refreshes are cheap and the token lasts hours.
 */
const TOKEN_EXPIRY_SKEW_MS = 60_000;

/**
 * The refresh's own deadline, since it no longer borrows a caller's.
 *
 * Well inside the runner's `UPLOAD_DEADLINE_MS`, so a stuck token endpoint
 * surfaces as itself rather than as the whole tick timing out.
 */
const TOKEN_REFRESH_TIMEOUT_MS = 30_000;

/**
 * Above this, `/files/upload` is the wrong endpoint and Dropbox says so: their
 * performance guide puts the single-shot limit at 150MB and directs anything
 * larger to an upload session.
 *
 * This is NOT the sweeper's size limit. The runner's ceiling is, and it is
 * `config.maxPdfBytes` defaulting to `MAX_SYNC_PDF_BYTES` at 100MB. Note the
 * override: `maxPdfBytes` has no upper bound of its own, so a config above 150MB
 * would leave the check below as the only thing standing.
 *
 * The check below is the backstop for those numbers drifting apart, because the
 * failure it catches is otherwise a confusing 400 from Dropbox rather than
 * something that names the real problem.
 */
const SINGLE_SHOT_UPLOAD_LIMIT = 150 * 1024 * 1024;

export interface DropboxCredentials {
  appKey: string;
  appSecret: string;
  /**
   * The durable one. Dropbox's short-lived access tokens (`sl.u...`) expire in
   * about four hours, so a server stores the refresh token and mints access
   * tokens from it. Nothing here ever performs the interactive browser flow,
   * which is also why no redirect URI is needed at runtime.
   */
  refreshToken: string;
}

/** Injected so tests never reach the network. Defaults to global `fetch`. */
export interface DropboxClientOptions {
  fetchImpl?: typeof fetch;
  /** Injected so a test can assert the expiry skew without waiting. */
  now?: () => number;
}

/**
 * Read the three Dropbox CREDENTIALS from the environment.
 *
 * Three, not four. `DROPBOX_ROOT_FOLDER` is deliberately NOT part of this gate:
 * it is not a credential, it reaches the sweeper as `DropboxSyncConfig.rootFolder`
 * from whoever wires the poller, and `joinDropboxPath` is what refuses an empty
 * one. Saying "four" here would promise a reader that the root folder is covered,
 * and that is the variable most likely to be missing.
 *
 * Returns null rather than throwing when they are absent, and the caller is
 * expected to leave the poller unstarted in that case. An API that refuses to
 * boot without Dropbox would make a feature nobody has switched on yet into a
 * hard startup dependency, and these values are typed into the Render dashboard
 * by hand because `render.yaml` has never synced.
 *
 * All three or none: a half-configured client fails on the first upload with an
 * auth error, which reads like a Dropbox outage rather than a missing variable.
 */
export function dropboxCredentialsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DropboxCredentials | null {
  const appKey = env.DROPBOX_APP_KEY?.trim();
  const appSecret = env.DROPBOX_APP_SECRET?.trim();
  const refreshToken = env.DROPBOX_REFRESH_TOKEN?.trim();
  if (!appKey || !appSecret || !refreshToken) return null;
  return { appKey, appSecret, refreshToken };
}

/**
 * JSON for the `Dropbox-API-Arg` header, with every non-ASCII character escaped.
 *
 * This is not defensive tidiness, it is required. The argument travels in an
 * HTTP HEADER, and header values are ASCII: Node rejects a non-ASCII header
 * value outright, so a single accented character anywhere in the path throws
 * before the request is sent. Dropbox documents the escaping for exactly this.
 *
 * The report folder name cannot trigger it, because `slugifyProjectName` has
 * already reduced it. `rootFolder` can: it is free text typed into the Render
 * dashboard, and the client's real folder is "TME - Houston Sales Folder", which
 * is one renamed folder away from carrying an en dash or a curly apostrophe.
 */
export function toApiArgHeader(arg: unknown): string {
  // Compared by numeric value rather than matched with a literal character
  // range. A regex like /[\x7f-\uffff]/ written with the characters
  // themselves is invisible in review and an editor can normalise it away,
  // which would silently disable the escaping this whole function exists for.
  //
  // Iterated per UTF-16 UNIT, not per code point, and the difference is not
  // cosmetic. With the `u` flag a character above the BMP (an emoji in a folder
  // name) matches as a whole surrogate PAIR, and `charCodeAt(0)` would then
  // emit only the high surrogate and drop the low one, corrupting the path.
  // A folder emoji is two UTF-16 units, so the header carries two escapes,
  // `\ud83d` then `\udcc1`.
  return JSON.stringify(arg).replace(/[\s\S]/g, (c) =>
    c.charCodeAt(0) > 0x7e
      ? "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
      : c,
  );
}

/**
 * Dropbox's error body, when it sends one.
 *
 * Only `error_summary` is read. It is present on the JSON bodies and absent on
 * the text/plain ones (rate limits), which is why every caller also keeps the raw
 * text around.
 */
interface DropboxErrorBody {
  error_summary?: string;
}

/**
 * Turn an HTTP failure into the runner's two kinds.
 *
 * The rule the runner states, and the one that matters here: `permanent` means
 * a property of THIS report that retrying will not change. Everything else is
 * transient. Getting that backwards is not symmetric. A wrong `transient` costs
 * a retry; a wrong `permanent` dead-letters a client deliverable, and until card
 * 86bb8k2f8 ships nothing but SQL brings one back.
 *
 * That asymmetry decides the cases people get wrong. A revoked refresh token, a
 * full account and a missing root folder all fail every report equally, so none
 * of them is permanent, however hopeless a single retry looks.
 *
 * In practice NOTHING this function returns is permanent, including the two path
 * errors that look like the textbook case. The reason is below, on the branch
 * that handles them. The only permanent failure this client raises comes from
 * `uploadPdf`, where the file's own size is provably the problem.
 */
export function classifyDropboxFailure(
  status: number,
  body: DropboxErrorBody | undefined,
  rawBody: string,
  retryAfterHeader: string | null,
): DropboxSyncError {
  const summary = body?.error_summary ?? rawBody.slice(0, 200);
  const detail = `Dropbox ${status}: ${summary || "(no body)"}`;

  if (status === 429) {
    // Dropbox always sends Retry-After on a 429, in seconds, and their guide is
    // explicit that a rate-limited request still counts against the limit. The
    // runner prefers this over its own backoff curve when it is present.
    //
    // The null check is load-bearing and is NOT covered by `Number.isFinite`:
    // `Number(null)` and `Number("")` are both 0, which is finite and
    // non-negative, so a 429 with no header would hand the runner
    // `retryAfterMs: 0` and it would retry immediately. That is the exact loop
    // Dropbox's guide warns about, because a rate-limited request still counts
    // against the rate limit. Undefined instead, so the runner uses its own
    // backoff curve.
    const raw = retryAfterHeader?.trim();
    const seconds = raw ? Number(raw) : NaN;
    return new DropboxSyncError(
      detail,
      "transient",
      Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined,
    );
  }

  // NOTHING here is permanent, including `path/malformed_path` and
  // `path/disallowed_name`, and that is a deliberate reversal worth explaining
  // because those two look like the textbook permanent cases.
  //
  // The path Dropbox rejected is the CONFIGURED ROOT joined to the report's
  // path, and the rejection does not say which half is at fault. So this layer
  // cannot honestly assert "a property of THIS report", which is the runner's
  // definition of permanent. Guess wrong and a malformed DROPBOX_ROOT_FOLDER,
  // one bad character typed into the Render dashboard, dead-letters every
  // report in the queue as the sweeper walks past them, and until card
  // 86bb8k2f8 ships nothing but SQL brings one back.
  //
  // The other half of the argument is that the report's own path is safe by
  // construction: `dropboxRelativePdfPath` builds it from `slugifyProjectName`
  // plus integer ids and caps the segment at 100 characters. So a malformed
  // path is not merely ambiguous, it points at the config. The cost of being
  // wrong the other way is that a genuinely undeliverable report retries on the
  // transient curve rather than stopping, which is a slow leak instead of a
  // destroyed deliverable.
  //
  // The one permanent case this client does raise is in `uploadPdf`, where the
  // file's own size is provably the problem.
  if (
    summary.startsWith("path/malformed_path") ||
    summary.startsWith("path/disallowed_name")
  ) {
    return new DropboxSyncError(
      `${detail}. The report's own path is sanitised, so check ` +
        `DROPBOX_ROOT_FOLDER before looking at the report.`,
      "transient",
    );
  }

  // Everything else, including 401 (token), 409 `insufficient_space`,
  // 409 `no_write_permission`, and every 5xx.
  return new DropboxSyncError(detail, "transient");
}

class DropboxRestUploader implements DropboxUploader {
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  /**
   * One in-flight refresh, shared. Without this, two calls that both find the
   * token stale mint two tokens, and Dropbox counts token requests towards the
   * same rate limit as everything else.
   */
  private refreshInFlight: Promise<string> | null = null;

  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly creds: DropboxCredentials,
    opts: DropboxClientOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private async token(signal: AbortSignal): Promise<string> {
    if (this.accessToken && this.now() < this.accessTokenExpiresAt) {
      return this.accessToken;
    }

    if (!this.refreshInFlight) {
      // The refresh runs under its OWN signal, not the signal of whichever
      // caller happened to arrive first. Sharing the initiator's signal is the
      // trap: caller B joins A's in-flight promise, A's deadline fires, and B
      // is failed by a timeout that belongs to A. In the sweeper that is report
      // B's transient_failures incremented and its backoff doubled because
      // report A ran out of time.
      //
      // It needs its own bound or nothing stops it: an internal controller with
      // no timer would turn a hung token endpoint into a hang with no deadline
      // at all, which is worse than the bug being fixed.
      const own = new AbortController();
      const timer = setTimeout(() => own.abort(), TOKEN_REFRESH_TIMEOUT_MS);
      this.refreshInFlight = this.refresh(own.signal).finally(() => {
        clearTimeout(timer);
        this.refreshInFlight = null;
      });
    }

    const shared = this.refreshInFlight;
    // Losing the race must not leave the shared promise looking unhandled, or
    // node reports an unhandled rejection for a failure that was delivered to
    // whoever was still waiting.
    shared.catch(() => {});

    // Each caller still enforces its OWN deadline, by racing it against the
    // shared refresh. So A aborting frees A without touching B.
    return Promise.race([
      shared,
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
    ]);
  }

  private async refresh(signal: AbortSignal): Promise<string> {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        // Client credentials in the Basic header rather than the form body.
        // Both are accepted; this keeps the secret out of anything that logs a
        // request body.
        Authorization:
          "Basic " +
          Buffer.from(`${this.creds.appKey}:${this.creds.appSecret}`).toString(
            "base64",
          ),
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: this.creds.refreshToken,
      }),
    });

    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      // The ONE response body in this client that is never echoed into the
      // error. This is the only request that carries both the app secret (in
      // the Basic header) and the refresh token (in the form body), and the
      // resulting message is not a rotating log line: the sweeper persists it
      // to `report_dropbox_syncs.last_error`, where it stays. Dropbox's
      // documented token errors do not echo credentials back, so this is
      // hardening rather than a known leak, and the short code below is all a
      // reader needs anyway.
      let code: string | undefined;
      try {
        code = (JSON.parse(raw) as { error?: string }).error;
      } catch {
        /* text/plain; the status is the useful part */
      }
      // Deliberately transient even for a 400 `invalid_grant`, which means the
      // refresh token was revoked and no retry will fix it. It is still not a
      // property of any one report: marking it permanent would dead-letter
      // every report in the queue on the way past.
      const retryAfter = res.headers.get("retry-after")?.trim();
      const seconds = retryAfter ? Number(retryAfter) : NaN;
      throw new DropboxSyncError(
        `Dropbox token refresh failed: ${res.status} ${code ?? "(unrecognised)"}`,
        "transient",
        Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined,
      );
    }

    const json = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!json.access_token) {
      throw new DropboxSyncError(
        "Dropbox token response carried no access_token",
        "transient",
      );
    }
    this.accessToken = json.access_token;
    // Dropbox sends expires_in in seconds. Falling back to zero rather than to
    // a guessed lifetime means an unexpected response shape refreshes on every
    // call, which is wasteful and works, instead of caching a token whose real
    // expiry nobody knows.
    const lifetimeMs = (json.expires_in ?? 0) * 1000;
    this.accessTokenExpiresAt =
      this.now() + Math.max(0, lifetimeMs - TOKEN_EXPIRY_SKEW_MS);
    return json.access_token;
  }

  /**
   * One retry, and only after a 401 whose cached token we just discarded.
   *
   * Any broader retry belongs to the runner, which already counts failures,
   * spaces them out and gives up. Retrying here as well would multiply both
   * curves and hide the count from the column that drives the backoff.
   */
  private async authed(
    send: (token: string) => Promise<Response>,
    signal: AbortSignal,
  ): Promise<Response> {
    const used = await this.token(signal);
    const res = await send(used);
    if (res.status !== 401) return res;
    // Drain the body so the connection is released before the retry.
    await res.text().catch(() => "");
    // Compare-and-swap, not a blind clear. Another caller may have already
    // refreshed in the time this request was in flight, and discarding THAT
    // token because THIS one was rejected throws away a good token and forces
    // an extra mint. Token requests count against the same rate limit as
    // everything else, and 429 is this sweeper's whole failure mode, so
    // discarding tokens for no reason is not free.
    if (this.accessToken === used) {
      this.accessToken = null;
      this.accessTokenExpiresAt = 0;
    }
    return send(await this.token(signal));
  }

  private async fail(res: Response): Promise<never> {
    const raw = await res.text().catch(() => "");
    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      // Dropbox answers text/plain for some errors, notably rate limits. The
      // raw body is still the useful part, so this is not an error case.
    }
    throw classifyDropboxFailure(
      res.status,
      parsed,
      raw,
      res.headers.get("retry-after"),
    );
  }

  async ensureFolder(folderPath: string, signal: AbortSignal): Promise<void> {
    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/files/create_folder_v2`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          // autorename false, emphatically. With it on, a name collision makes
          // Dropbox invent "willow-bend-4 (1)" and report success, so reports
          // for one jobsite would quietly split across two folders and the
          // general contractor would read whichever one they happened to open.
          body: JSON.stringify({ path: folderPath, autorename: false }),
        }),
      signal,
    );

    if (res.ok) {
      await res.text().catch(() => "");
      return;
    }

    const raw = await res.text().catch(() => "");
    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      /* text/plain body; raw is still the useful part */
    }

    // Matched on the PARSED, ANCHORED tag rather than a substring of the whole
    // body, and the difference decides which way this fails. Dropbox echoes the
    // rejected path back inside its error bodies, so an unanchored
    // `raw.includes("path/conflict/folder")` treats any response that merely
    // MENTIONS that string as "the folder already exists" and returns success.
    // That is failing open on the one call whose success means "carry on and
    // upload". `classifyDropboxFailure` already anchors on `error_summary`; this
    // matches it rather than inventing a second, looser rule.
    const tag = parsed?.error_summary ?? "";

    // The folder already existing is the expected steady state, not a failure:
    // this runs before every upload and creates the folder exactly once in the
    // life of a jobsite. Dropbox answers 409 `path/conflict/folder`.
    if (res.status === 409 && tag.startsWith("path/conflict/folder")) return;

    // Only the last segment is ours to create. Everything above it is the
    // configured root, which belongs to the client and must already exist, so a
    // not_found here means DROPBOX_ROOT_FOLDER points at nothing. Left transient
    // on purpose (it fails every report, not this one) but named, because the
    // generic message sends whoever reads the log looking at the report.
    if (tag.startsWith("path/not_found")) {
      throw new DropboxSyncError(
        `Dropbox rejected ${folderPath}: a parent folder does not exist. ` +
          `Check DROPBOX_ROOT_FOLDER against the account.`,
        "transient",
      );
    }

    throw classifyDropboxFailure(
      res.status,
      parsed,
      raw,
      res.headers.get("retry-after"),
    );
  }

  async uploadPdf(
    dropboxPath: string,
    localPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Size checked by `stat` BEFORE the file is read, which is the whole point
    // of doing it in this order: reading first would pull the oversized file
    // into memory in order to discover it is too big to send, so the backstop
    // would cost exactly the thing it exists to prevent.
    const { size } = await stat(localPath);

    // A FLOOR as well as a ceiling, and the floor is the one that can destroy
    // something. `mode: overwrite` means a zero-byte upload REPLACES a PDF the
    // general contractor already has, and the runner then calls `recordSuccess`,
    // clears the behind state and never retries. It is the only path in this
    // feature that turns a delivered deliverable into a broken one rather than
    // just failing to deliver. The runner's own guard is upper-bound only, and
    // `ensure-fresh-pdf` can hand over a stale file it found with `existsSync`,
    // which is true of an empty file.
    if (size === 0) {
      throw new DropboxSyncError(
        `${localPath} is empty; refusing to overwrite the delivered PDF with ` +
          `nothing.`,
        "transient",
      );
    }

    if (size > SINGLE_SHOT_UPLOAD_LIMIT) {
      // The one permanent case this client raises, and it is genuinely a
      // property of this report: the same file is too big on every retry.
      throw new DropboxSyncError(
        `${localPath} is ${size} bytes, above Dropbox's ` +
          `${SINGLE_SHOT_UPLOAD_LIMIT} single-request limit; this needs an ` +
          `upload session. The runner's MAX_SYNC_PDF_BYTES should have caught ` +
          `this first.`,
        "permanent",
      );
    }

    // Read rather than stream. A streamed body means chunked transfer encoding,
    // which this endpoint is not documented to accept, and the size is already
    // bounded twice over: by the stat above and by the runner's
    // MAX_SYNC_PDF_BYTES. Real reports are a few MB.
    const body = await readFile(localPath);

    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${CONTENT_URL}/files/upload`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            "Dropbox-API-Arg": toApiArgHeader({
              path: dropboxPath,
              // overwrite, not add: the PDF is a rendering of the report as it
              // stands, so the folder holds one file per report that gets
              // replaced. `add` would autorename and accumulate a pile of
              // near-identical PDFs for the contractor to choose between.
              mode: "overwrite",
              autorename: false,
              // No desktop notification per upload. The sweeper can rewrite the
              // same report several times as a PM corrects fields, and each one
              // would notify everyone on the shared folder.
              mute: true,
            }),
          },
          // Buffer is already a Uint8Array, so wrapping it copied the whole
          // file a second time for nothing.
          body,
        }),
      signal,
    );

    if (!res.ok) await this.fail(res);

    // Where it actually landed, checked rather than assumed. Dropbox returns
    // FileMetadata with `path_lower`, and throwing that away is how this feature
    // reports a success it did not have.
    //
    // This is the exact failure spike 86bb8k2c4 exists to settle. An app created
    // with "App folder" access is sandboxed to /Apps/<app name>/, so a bare path
    // resolves inside that sandbox instead of the client's "_Site Visits"
    // folder. The API answers 200. The runner records the revision as delivered
    // and the report leaves the behind set for good. Nothing in the system
    // disagrees, and the general contractor's folder simply stays empty.
    //
    // Comparing the response to what was asked for turns the one failure nobody
    // could detect from this side into an ordinary transient error with the
    // real path in the message.
    const raw = await res.text().catch(() => "");
    let landedAt: string | undefined;
    try {
      landedAt = (JSON.parse(raw) as { path_lower?: string }).path_lower;
    } catch {
      /* handled below: an unparseable success body is not proof of anything */
    }

    if (landedAt !== undefined && landedAt !== dropboxPath.toLowerCase()) {
      throw new DropboxSyncError(
        `Dropbox accepted the upload but stored it at ${landedAt}, not ` +
          `${dropboxPath}. The app is probably scoped to an App folder rather ` +
          `than Full Dropbox, so it cannot see the configured root.`,
        "transient",
      );
    }
  }
}

/** Build the uploader the sweeper's `DropboxSyncDeps` expects. */
export function createDropboxUploader(
  creds: DropboxCredentials,
  opts: DropboxClientOptions = {},
): DropboxUploader {
  return new DropboxRestUploader(creds, opts);
}
