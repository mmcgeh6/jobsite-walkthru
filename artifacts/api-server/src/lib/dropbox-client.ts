import { readFile } from "fs/promises";
import { DropboxSyncError, type DropboxUploader } from "./dropbox-sync-runner";

/**
 * The Dropbox half of the PDF sweeper: the only file here that knows HTTP.
 *
 * `dropbox-sync-runner.ts` owns every rule and calls this through the
 * `DropboxUploader` port, so the split is the same one the rest of the sweeper
 * uses: rules are testable without a network, and this file's job is to turn
 * Dropbox's wire format into the two failure kinds the runner understands.
 *
 * The official `dropbox` npm SDK is deliberately not used. It bundles its own
 * fetch handling and, more to the point, does not surface an `AbortSignal` on
 * every call. The port requires one on both methods for a reason spelled out at
 * length on `DropboxUploader`: without a deadline a single hung upload stops the
 * sweeper delivering for the whole population, silently. Two endpoints and a
 * token refresh is not enough surface to trade that away.
 */

const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const RPC_URL = "https://api.dropboxapi.com/2";
const CONTENT_URL = "https://content.dropboxapi.com/2";

/**
 * Refresh this many ms before the access token actually expires.
 *
 * A token that is valid when the request is built can still be rejected by the
 * time it arrives, and the cost of being wrong is a 401 that the runner counts
 * as a transient failure and backs off on. Sixty seconds is far more than the
 * round trip and costs nothing: refreshes are cheap and the token lasts hours.
 */
const TOKEN_EXPIRY_SKEW_MS = 60_000;

/**
 * Above this, `/files/upload` is the wrong endpoint and Dropbox says so: their
 * performance guide puts the single-shot limit at 150MB and directs anything
 * larger to an upload session.
 *
 * This is NOT the sweeper's size limit. `MAX_SYNC_PDF_BYTES` in the runner is,
 * it is 100MB, and it is what keeps every file that reaches this module inside
 * the single-shot range. The check below is the backstop for the two of them
 * drifting apart, because the failure it catches is otherwise a confusing 400
 * from Dropbox rather than something that names the real problem.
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
 * Read the four Dropbox settings from the environment.
 *
 * Returns null rather than throwing when they are absent, and the caller is
 * expected to leave the poller unstarted in that case. An API that refuses to
 * boot without Dropbox would make a feature nobody has switched on yet into a
 * hard startup dependency, and these values are typed into the Render dashboard
 * by hand because `render.yaml` has never synced.
 *
 * All four or none: a half-configured client fails on the first upload with an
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
  // Compared by codepoint rather than matched with a literal character
  // range. A regex like /[\x7f-\uffff]/ written with the characters
  // themselves is invisible in review and an editor can normalise it away,
  // which would silently disable the escaping this whole function exists for.
  //
  // Iterated per UTF-16 UNIT, not per code point, and the difference is not
  // cosmetic. With the `u` flag a character above the BMP (an emoji in a folder
  // name) matches as a whole surrogate PAIR, and `charCodeAt(0)` would then
  // emit only the high surrogate and drop the low one, corrupting the path.
  // `📁` is what the header has to carry, which is one escape per
  // unit.
  return JSON.stringify(arg).replace(/[\s\S]/g, (c) =>
    c.charCodeAt(0) > 0x7e
      ? "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
      : c,
  );
}

/** Dropbox's error body, when it sends one. Both shapes occur in practice. */
interface DropboxErrorBody {
  error_summary?: string;
  error?: { ".tag"?: string };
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
 * of them is permanent, however hopeless a single retry looks. Only the path
 * errors below are about the report in hand.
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

  // `path/malformed_path/...` and `path/disallowed_name/...` are the two that
  // are genuinely about this report's own path, so retrying the same report
  // produces the same rejection for ever. Matched on the tag rather than the
  // status because Dropbox answers 409 for the whole `path` union, most of
  // which is not permanent.
  if (
    summary.startsWith("path/malformed_path") ||
    summary.startsWith("path/disallowed_name")
  ) {
    return new DropboxSyncError(detail, "permanent");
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
    this.refreshInFlight ??= this.refresh(signal).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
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
      // Deliberately transient even for a 400 `invalid_grant`, which means the
      // refresh token was revoked and no retry will fix it. It is still not a
      // property of any one report: marking it permanent would dead-letter
      // every report in the queue on the way past.
      throw classifyDropboxFailure(
        res.status,
        undefined,
        raw,
        res.headers.get("retry-after"),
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
    const res = await send(await this.token(signal));
    if (res.status !== 401) return res;
    // Drain the body so the connection is released before the retry.
    await res.text().catch(() => "");
    this.accessToken = null;
    this.accessTokenExpiresAt = 0;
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
    // The folder already existing is the expected steady state, not a failure:
    // this runs before every upload and creates the folder exactly once in the
    // life of a jobsite. Dropbox answers 409 `path/conflict/folder`.
    if (raw.includes("path/conflict/folder")) return;

    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      /* text/plain body; raw is still the useful part */
    }

    // Only the last segment is ours to create. Everything above it is the
    // configured root, which belongs to the client and must already exist, so a
    // not_found here means DROPBOX_ROOT_FOLDER points at nothing. Left transient
    // on purpose (it fails every report, not this one) but named, because the
    // generic message sends whoever reads the log looking at the report.
    if (raw.includes("path/not_found")) {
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
    // Read rather than stream. A streamed body means chunked transfer encoding,
    // which this endpoint is not documented to accept, and the size is already
    // bounded: the runner refuses anything over MAX_SYNC_PDF_BYTES before
    // calling here, so the buffer cannot exceed that. Real reports are a few MB.
    const body = await readFile(localPath);

    if (body.byteLength > SINGLE_SHOT_UPLOAD_LIMIT) {
      throw new DropboxSyncError(
        `${localPath} is ${body.byteLength} bytes, above Dropbox's ` +
          `${SINGLE_SHOT_UPLOAD_LIMIT} single-request limit; this needs an ` +
          `upload session. The runner's MAX_SYNC_PDF_BYTES should have caught ` +
          `this first.`,
        "permanent",
      );
    }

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
          body: new Uint8Array(body),
        }),
      signal,
    );

    if (!res.ok) await this.fail(res);
    await res.text().catch(() => "");
  }
}

/** Build the uploader the sweeper's `DropboxSyncDeps` expects. */
export function createDropboxUploader(
  creds: DropboxCredentials,
  opts: DropboxClientOptions = {},
): DropboxUploader {
  return new DropboxRestUploader(creds, opts);
}
