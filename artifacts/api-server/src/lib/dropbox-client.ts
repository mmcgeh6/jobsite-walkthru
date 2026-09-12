import path from "path";
import type { FileHandle } from "fs/promises";
import { openRegularFile } from "./open-regular-file";
// The PORT is declared beside its consumer in `walkthrough-archive.ts`, the same
// way `DropboxFolderLinkClient` is declared beside the poller. Naming it in this
// factory's return type is what stops the archiver discovering the capability
// with a runtime probe; see the comment on `createDropboxClient` in
// `dropbox-sync-boot.ts` for what that cost the folder link.
import type { WalkthroughUploader } from "./walkthrough-archive";
import type { WalkthroughPurger } from "./walkthrough-purge";
import {
  DropboxFolderMissingError,
  DropboxSyncError,
  MAX_SYNC_PDF_BYTES,
  type DropboxUploader,
  type DropboxFolderLinkClient,
} from "./dropbox-sync-runner";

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
 * How long a "the destination folder is really there" proof stays good.
 *
 * A bound on damage rather than a performance knob, and both directions cost
 * something real. Checking on every report is one extra round trip per sync
 * forever; never rechecking means a folder renamed at the client's end goes
 * unnoticed for the life of the process, which here is weeks. Ten minutes puts
 * the worst case at ten minutes of reports written into a recreated folder,
 * against one extra request per ten minutes per folder.
 */
const PARENT_PROOF_TTL_MS = 10 * 60_000;

/**
 * Above this, `/files/upload` is the wrong endpoint and Dropbox says so: their
 * performance guide puts the single-shot limit at 150MB and directs anything
 * larger to an upload session.
 *
 * THIS IS NOT THE DELIVERY CEILING. That is `MAX_SYNC_PDF_BYTES`, 100 MiB,
 * enforced twice: by the sweeper before it opens anything, and by this client on
 * its own descriptor immediately before the allocation. Both are below this
 * number, so in production the check that names this constant never runs.
 *
 * It is reachable only by raising the ceiling above Dropbox's own limit, either
 * through `DropboxClientOptions.maxPdfBytes` here or by moving the constant
 * itself, and neither has an upper bound of its own. That is what this backstop
 * is for: the failure it catches is otherwise a confusing 400 from Dropbox
 * rather than a sentence naming the real problem.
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
  /**
   * The largest PDF this client will read into memory, in bytes. Defaults to
   * `MAX_SYNC_PDF_BYTES`, which is the same number the runner refuses above, so
   * the two agree unless a caller deliberately separates them.
   *
   * SUPPLIED BY `dropbox-sync-boot.ts` IN PRODUCTION, from the same binding it
   * puts in the runner's config, because that is the only place both halves are
   * in scope. The runner's check is the cheap pre-filter: it refuses by name
   * without a folder round trip and dead-letters with no network call. THIS one
   * is authoritative, because it is the only check standing between a size and
   * an allocation of that size. Neither is redundant and deleting either one
   * leaves a real gap, which is worth saying because they read like duplicates.
   *
   * There is deliberately NO environment variable behind this. A ceiling an
   * operator can lower is a ceiling a typo can lower, and the runner's refusal
   * is a terminal dead-letter: `DROPBOX_MAX_PDF_MB=1` would permanently strand
   * every report above a megabyte, one per tick, and correcting the value would
   * not bring any of them back.
   */
  maxPdfBytes?: number;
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

/**
 * Memo key for "this folder exists".
 *
 * The path root is half the key because an identical path string names different
 * folders in the two halves of a team account, so a proof earned under one must
 * never satisfy the other.
 *
 * Two details keep distinct inputs distinct. The separator is a newline, which a
 * Dropbox path cannot contain, so no pair can collide by running together. And
 * "no path root" is encoded as a LEADING FLAG rather than as a stand-in string:
 * any sentinel spelled as text is a value some path root could in principle
 * carry, and a flag no path root can imitate.
 *
 * DEFENSIVE, and worth being honest about which kind. Within one client the path
 * root is resolved once and cached, so today it cannot differ between two lookups
 * on the same instance, and no test drives that. It is written this way so the
 * day something re-resolves it, or an instance is reused across accounts, a stale
 * proof cannot quietly satisfy a new namespace. Exported so the property can be
 * asserted directly rather than through a scenario that does not reach it.
 */
/** Dropbox's own identity for an object it just created. */
export type WalkthroughFence = { id: string; rev: string };

/**
 * What one archived walkthrough is, once it is in the client's account.
 *
 * The size is what the caller records as the file's weight; the rest is what
 * lets the retention purge address that exact object a year later. See
 * `walkthrough_archives`' own columns for why a path cannot do that job.
 */
export type WalkthroughUploadResult = WalkthroughFence & {
  sizeBytes: number;
  pathRoot: string | null;
};

/**
 * A delete that was refused for a reason belonging to THIS object.
 *
 * SEPARATE FROM `DropboxSyncError` ON PURPOSE, because that type cannot express
 * this. `classifyDropboxFailure` returns `transient` on every branch it has, a
 * choice argued at length where it is defined and correct for delivery: there,
 * a wrong answer dead-letters a report. Here the population is a queue ordered
 * by age, so a failure that is really about one row, treated as account-wide,
 * stops the pass at that row on every tick for ever and nothing behind it is
 * ever reached.
 *
 * So the delete classifies by the SHAPE of Dropbox's tag rather than by a list
 * of known ones: anything under `path_lookup/` or `path_write/` is a property
 * of the object named, and everything else (429, 5xx, token, network) is a
 * property of the account. A list would go stale silently as Dropbox adds
 * members to the union; the shape does not.
 */
export class DropboxRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DropboxRowError";
  }
}

export function proofKey(pathRoot: string | null, folderPath: string): string {
  return `${pathRoot === null ? "-" : `+${pathRoot}`}\n${folderPath}`;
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

  /**
   * The `Dropbox-API-Path-Root` value for this account, or `null` when the
   * account has no separate team space. `undefined` means "not looked up yet".
   *
   * Cached, not shared through an in-flight promise the way the token is, and
   * the difference is deliberate. The token needs that machinery because a
   * caller's deadline can fail a caller that joined the same refresh; this
   * lookup is cheap, happens once, and a concurrent second caller simply makes a
   * second harmless request. A failure is NOT cached, so a blip does not pin the
   * client to a wrong answer for the life of the process.
   */
  private pathRoot: string | null | undefined;

  /**
   * Parent folders already proven to exist, and WHEN that proof expires.
   *
   * A map rather than a set, because a permanent proof is a guard that runs
   * once. This process lives for weeks, and if somebody at the client renames or
   * moves the destination folder after the first check, an unexpiring proof lets
   * the sweeper recreate the old path and quietly file every later report into
   * it. Same silent-misfiling shape the check exists to prevent, reached by
   * waiting instead of by misconfiguring.
   *
   * KEYED BY PATH ROOT AS WELL AS PATH. The two are only meaningful together: an
   * identical path string names different folders in the two halves of a team
   * account, so a proof earned in one must not satisfy the other.
   */
  private readonly provenParents = new Map<string, number>();

  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly maxPdfBytes: number;

  constructor(
    private readonly creds: DropboxCredentials,
    opts: DropboxClientOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    // NOT `?? MAX_SYNC_PDF_BYTES`: that is nullish-only, so `NaN` walks through
    // it and `size > NaN` is false for every size, which removes the ceiling
    // silently. `maxPdfBytesOf` in the runner refuses the same set for the same
    // reason; this half falls back rather than throwing, because a constructor
    // that threw would take the whole sweeper down for a value production never
    // supplies.
    //
    // READ ONCE INTO A LOCAL, then validate THAT, so an accessor cannot answer
    // the checks and the assignment differently.
    const requestedMax = opts.maxPdfBytes;
    this.maxPdfBytes =
      typeof requestedMax === "number" &&
      Number.isFinite(requestedMax) &&
      requestedMax > 0
        ? requestedMax
        : MAX_SYNC_PDF_BYTES;
  }

  /**
   * Which half of the account a bare path resolves in, asked of the account
   * itself rather than configured.
   *
   * TME is on a Dropbox team plan, and such an account has TWO roots: the
   * member's own files, and the team space that holds shared folders. A request
   * that says nothing resolves against the member's own files. The destination,
   * `TME - Houston Sales Folder / _Site Visits`, is in the team space, so every
   * request that carries a path has to name it.
   *
   * MEASURED against the real account on 2026-08-11, not inferred. Resolving the
   * destination with the header returned the folder; the identical request
   * without it returned `path/not_found`.
   *
   * DERIVED RATHER THAN CONFIGURED, and that was a decision. An environment
   * variable holding the namespace id was written and then rejected: the value
   * is not a preference, it is a fact about the connected account that Dropbox
   * will state on request, and a hand-typed copy of a fact is only ever a chance
   * to typo it. The failure it would buy is the exact one this whole feature
   * exists to prevent, described on `assertParentExists` below.
   *
   * Returns null when the two roots are the same, which is what a personal
   * account looks like. Sending a header there is not merely unnecessary, it
   * asserts a team space that does not exist.
   */
  private async resolvePathRoot(signal: AbortSignal): Promise<string | null> {
    if (this.pathRoot !== undefined) return this.pathRoot;

    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/users/get_current_account`, {
          method: "POST",
          signal,
          // No Content-Type and no body. This endpoint takes no argument, and
          // declaring `application/json` while sending nothing makes Dropbox
          // answer 400 before it looks at the call.
          headers: { Authorization: `Bearer ${token}` },
        }),
      signal,
    );

    if (!res.ok) await this.fail(res);

    const raw = await res.text();
    let info: { root_namespace_id?: string; home_namespace_id?: string } = {};
    try {
      info =
        (JSON.parse(raw) as { root_info?: typeof info }).root_info ??
        ({} as typeof info);
    } catch {
      throw new DropboxSyncError(
        "Dropbox returned an unreadable account response, so which half of the " +
          "account paths resolve in is unknown; refusing to write.",
        "transient",
      );
    }

    const root = info.root_namespace_id;
    const home = info.home_namespace_id;

    // Refusing beats guessing. Treating an absent root as "no team space" would
    // send no header, and the failure that produces is the silent one.
    if (!root) {
      throw new DropboxSyncError(
        "Dropbox did not report a root namespace for this account, so which " +
          "half of the account paths resolve in is unknown; refusing to write.",
        "transient",
      );
    }

    this.pathRoot =
      root === home ? null : JSON.stringify({ ".tag": "root", root });
    return this.pathRoot;
  }

  /**
   * Refuse to write unless the folder ABOVE the jobsite folder already exists.
   *
   * This is the guard that makes a wrong namespace loud, and it exists because
   * every other defence in this client was measured and found blind to it.
   *
   * Three behaviours were probed against the real account on 2026-08-11, and all
   * three point the same way. `files/create_folder_v2` CREATES missing parents.
   * `files/upload` CREATES missing parents. And Dropbox reports `path_lower`
   * RELATIVE to whichever root the request resolved in, so the landed-path check
   * in `uploadPdf` compares equal either way.
   *
   * Put together: with the wrong root, the sweeper would build
   * `/TME - Houston Sales Folder/_Site Visits/<jobsite>/` inside the token
   * owner's PERSONAL files, upload would answer 200, the landed path would match
   * what was asked for, and the runner would record the report as delivered. The
   * shared folder a general contractor reads would stay empty for ever, and
   * nothing in the system would disagree. That is the same failure the App
   * folder question was chased for three weeks to rule out, reached by a
   * different road.
   *
   * Only the last segment is this client's to create. Everything above it is the
   * client's own folder structure and must already be there, so checking it is
   * both the namespace check and the `DROPBOX_ROOT_FOLDER` check at once.
   *
   * Transient, not permanent: a wrong root fails every report equally, so
   * dead-lettering on it would take the whole population down one tick at a time.
   */
  private async assertParentExists(
    folderPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Guarded rather than sliced directly, because `lastIndexOf` answers -1 for
    // a path with no separator and `slice(0, -1)` then drops the LAST CHARACTER
    // instead of yielding nothing. "abc" would become the parent "ab", the
    // refusal below would not fire, and the check would run against a path
    // Dropbox never had. Only a one-character input collapses to "" by luck.
    const lastSlash = folderPath.lastIndexOf("/");
    const parent = lastSlash < 0 ? "" : folderPath.slice(0, lastSlash);

    // No parent means the caller asked to create a folder at the very top of the
    // account. `joinDropboxPath` already refuses to build such a path, so this
    // is unreachable from the sweeper; it is here because "unreachable" is a
    // property of today's callers, and the cost of being wrong is a folder
    // created at the root of the client's organisation.
    if (parent === "") {
      throw new DropboxSyncError(
        `refusing to create ${folderPath} at the top level of the account`,
        "transient",
      );
    }

    // Resolved BEFORE the memo is consulted, because the memo key contains it.
    const pathRoot = await this.resolvePathRoot(signal);
    const key = proofKey(pathRoot, parent);

    const provenUntil = this.provenParents.get(key);
    if (provenUntil !== undefined && this.now() < provenUntil) return;

    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/files/get_metadata`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
          },
          body: JSON.stringify({ path: parent }),
        }),
      signal,
    );

    const raw = await res.text().catch(() => "");

    if (res.ok) {
      // A FILE at that path is a misconfiguration too, and a confusing one: the
      // create below would fail with a conflict that reads like the folder
      // already existing.
      let tag: string | undefined;
      try {
        tag = (JSON.parse(raw) as { [".tag"]?: string })[".tag"];
      } catch {
        /* an unparseable 200 is handled by the check below */
      }
      if (tag !== "folder") {
        throw new DropboxSyncError(
          `${parent} exists in Dropbox but is not a folder (${tag ?? "unrecognised"}); ` +
            `check DROPBOX_ROOT_FOLDER.`,
          "transient",
        );
      }
      this.provenParents.set(key, this.now() + PARENT_PROOF_TTL_MS);
      return;
    }

    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      /* text/plain body; raw is still the useful part */
    }

    if ((parsed?.error_summary ?? "").startsWith("path/not_found")) {
      throw new DropboxSyncError(
        `Dropbox has no folder at ${parent}, so nothing has been written. ` +
          `Everything above the jobsite folder belongs to the client and must ` +
          `already exist. Two settings produce this: DROPBOX_ROOT_FOLDER ` +
          `naming a folder that is not there, and paths resolving in the wrong ` +
          `half of the account (currently ${pathRoot ? "the team space" : "the token owner's personal files"}).`,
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
    // Before anything is created. This is what turns a wrong root from a silent
    // misfiling into a named error; see assertParentExists.
    await this.assertParentExists(folderPath, signal);

    const pathRoot = await this.resolvePathRoot(signal);
    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/files/create_folder_v2`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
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
      // Dropbox has just told us this folder exists, so `uploadPdf`'s own check
      // does not have to ask again. Recorded on both success paths rather than
      // one: an existing folder is exactly as proven as a created one.
      this.provenParents.set(
        proofKey(pathRoot, folderPath),
        this.now() + PARENT_PROOF_TTL_MS,
      );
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
    if (res.status === 409 && tag.startsWith("path/conflict/folder")) {
      this.provenParents.set(
        proofKey(pathRoot, folderPath),
        this.now() + PARENT_PROOF_TTL_MS,
      );
      return;
    }

    // A BACKSTOP, and no longer the missing-parent check it was written as.
    //
    // That earlier reading was wrong, and measurably so. Dropbox's own error
    // union for a write path has no `not_found` member, and a probe against the
    // real account confirmed the behaviour: `create_folder_v2` CREATES a missing
    // parent and answers 200. So this branch cannot be what notices a bad root,
    // which is why `assertParentExists` runs before the call rather than reading
    // its failure. Kept because an endpoint answering a tag its schema does not
    // list should still say something specific.
    if (tag.startsWith("path/not_found")) {
      throw new DropboxSyncError(
        `Dropbox rejected ${folderPath} as not found, which its own error ` +
          `schema does not allow for a write path. Check DROPBOX_ROOT_FOLDER ` +
          `and the account.`,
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

  /**
   * Which namespace this session's bare paths and file ids resolve in.
   *
   * Public because the retention purge has to compare the root it would delete
   * under against the root each archive row was WRITTEN under, and it cannot ask
   * that question through any other method here. The resolution itself is
   * cached per session, so asking is close to free.
   */
  async currentPathRoot(signal: AbortSignal): Promise<string | null> {
    return this.resolvePathRoot(signal);
  }

  /**
   * Remove one archived walkthrough from the client's account, BY IDENTITY.
   *
   * `id:<file_id>` rather than a path, and the difference is the whole safety
   * argument. See `walkthrough_archives.dropbox_id`: the recorded path is a year
   * old, the client owns these folders and reorganises them, the archive's file
   * names are deterministic in the report and project ids, and `delete_v2` is
   * recursive. Every one of those is fine against an id and unsafe against a
   * path.
   *
   * `parent_rev` is REQUIRED, not optional, and that is a second guard rather
   * than a nicety. It makes Dropbox refuse if the object changed since it was
   * archived, so a delete never removes whatever happens to be there now. It
   * also means this can never remove a FOLDER: `delete_v2` is recursive on one,
   * a Dropbox id can name one, and `parent_rev` is not valid for folder
   * deletion, so a row carrying a folder id is refused rather than obeyed. An
   * earlier version let the revision be undefined, which left both of those
   * open for any row whose `dropbox_rev` was null.
   *
   * THE CALLER MUST HAVE PROVEN THE NAMESPACE. A `not_found` here is reported as
   * `already-gone`, and asking the wrong root produces exactly that answer, as
   * `resolvePathRoot`'s own docblock records from a measurement against the real
   * account. This method cannot tell the two apart and does not try; the purge
   * compares the recorded root against `pathRoot()` before it believes anything.
   */
  async deleteFile(
    fileId: string,
    parentRev: string,
    signal: AbortSignal,
  ): Promise<"deleted" | "already-gone"> {
    // THE ONE SHAPE THIS WILL SEND. Dropbox's own file ids already carry the
    // `id:` prefix, so the recorded value is passed through rather than
    // decorated. The check is not politeness about format: `DeleteArg.path`
    // accepts a PATH just as happily as an id, so a `dropbox_id` column holding
    // anything else would make this delete by path, which is the exact defect
    // the whole feature exists to prevent. Refusing here means that can only
    // ever be a loud failure.
    if (!/^id:[A-Za-z0-9_-]+$/.test(fileId)) {
      throw new DropboxRowError(
        `refusing to delete with ${JSON.stringify(fileId)}: it is not a ` +
          `Dropbox file id, and delete_v2 would read it as a path.`,
      );
    }

    // AND THE REVISION, EMPTY AFTER TRIMMING rather than merely falsy.
    //
    // Every guard between the archive row and this call tests for NULL: the
    // window's `dropbox_rev is not null`, the store's own narrowing assertion,
    // and the required type. An empty string satisfies all three, and an empty
    // `parent_rev` is the same request as none: a delete of whatever is at that
    // id now, recursively if it names a folder.
    //
    // A mutation battery is what found this. The test named "always sends
    // parent_rev" supplies a truthy revision, so a version that omitted the
    // field when it was falsy passed unchanged; the docblock was doing the work
    // the assertion was not.
    //
    // Emptiness rather than a format, because this should not assert a shape
    // Dropbox is free to change.
    if (parentRev.trim() === "") {
      throw new DropboxRowError(
        `refusing to delete ${fileId} with no revision: without parent_rev, ` +
          `delete_v2 removes whatever is at that id now.`,
      );
    }

    const pathRoot = await this.resolvePathRoot(signal);
    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/files/delete_v2`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
          },
          body: JSON.stringify({ path: fileId, parent_rev: parentRev }),
        }),
      signal,
    );

    if (res.ok) {
      await res.text().catch(() => "");
      return "deleted";
    }

    const raw = await res.text().catch(() => "");
    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      /* text/plain body, notably on a rate limit; raw is still the useful part */
    }

    // ANCHORED ON THE PARSED TAG, never a substring of the whole body, and here
    // that is load-bearing rather than tidy. Dropbox echoes the rejected path
    // back inside its error bodies, so `raw.includes("not_found")` would read a
    // 429 whose body happens to mention a not-found path as "already gone" and
    // mark the row purged while the file is still there. `ensureFolder` makes
    // the same argument at its own branch.
    const tag = parsed?.error_summary ?? "";

    if (tag.startsWith("path_lookup/not_found")) return "already-gone";

    // ONE CARVE-OUT, AND IT IS NOT A CRACK IN THE SHAPE RULE. Dropbox's
    // `WriteError` union puts `too_many_write_operations` under a write path,
    // but it is documented as an account-level retry condition rather than
    // anything about the object named. Classified by shape alone it would be a
    // row failure, so the pass would carry on and spend the rest of the window
    // against an account that has just asked it to slow down. Named here rather
    // than left to the shape because the shape is genuinely wrong about this
    // one, which is a different thing from the shape being an unreliable rule.
    if (tag.includes("too_many_write_operations")) {
      throw classifyDropboxFailure(
        res.status,
        parsed,
        raw,
        res.headers.get("retry-after"),
      );
    }

    // By SHAPE, not by a list of tags. See `DropboxRowError`.
    if (tag.startsWith("path_lookup/") || tag.startsWith("path_write/")) {
      throw new DropboxRowError(
        `Dropbox refused to remove the archived walkthrough ${fileId}: ` +
          `${tag}. This is a property of that object, so the rest of the pass ` +
          `continues.`,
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
    // ONE DESCRIPTOR FOR THE SIZE AND THE BYTES, opened without following a
    // link. This used to be a `stat` by name followed by a `readFile` by name,
    // which is two follows and two lookups: a final component that changed in
    // between meant the size that was checked and the bytes that were sent
    // could come from different files, and either could be a link to somewhere
    // outside the PDF directory. `ensure-fresh-pdf` refuses a linked path, but
    // that refusal happens several awaits and a network round trip earlier and
    // nothing enforces it here, which is weaker than what the download route
    // gets. O_NOFOLLOW plus `fstat` on the descriptor makes this side enforce
    // it too.
    //
    // A missing or non-regular file is TRANSIENT, matching the empty-file
    // refusal below rather than the size ceiling: the sweeper's own retry is
    // the right answer to a file the reclamation sweep removed between the
    // render and the upload.
    const opened = await openRegularFile(localPath);
    if (!opened.ok) {
      throw new DropboxSyncError(
        `${path.basename(localPath)} is not a readable regular file ` +
          `(${opened.reason}); ` +
          `refusing to upload it.`,
        "transient",
      );
    }

    let body: Buffer;
    try {
      body = await this.readBoundedPdf(localPath, opened, signal);
    } finally {
      // Closed the moment the bytes are in memory. Nothing after this point
      // needs the descriptor, and holding it across the parent check, the
      // account lookup and the upload itself would keep it open for a network
      // round trip bounded only by the caller's deadline.
      await opened.handle.close().catch(() => {});
    }

    await this.postPdf(dropboxPath, body, signal);
  }

  /**
   * The bytes, with both bounds applied twice.
   *
   * ONE DESCRIPTOR IS NOT A SNAPSHOT, which an earlier version of this comment
   * claimed. `fstat` and `read` are two calls on the same inode, and a writer
   * truncating or extending it in between defeats a bound checked only before
   * the read. The floor is the one that destroys something: `mode: overwrite`
   * plus a zero-byte body replaces the PDF the general contractor already has,
   * and the runner then records success and never retries.
   *
   * So the size is checked BEFORE the read, because reading first would pull an
   * oversized file into memory in order to discover it is too big to send, and
   * the length of what was actually read is checked AFTER. A file that changed
   * under us is `transient`: the next sweep reads whatever it settled into.
   */
  private async readBoundedPdf(
    localPath: string,
    opened: { handle: FileHandle; size: number },
    signal: AbortSignal,
  ): Promise<Buffer> {
    // The size the open already measured, from the `fstat` it did on this same
    // descriptor. A second `fstat` here would be one more chance for the two
    // numbers to disagree, for no information.
    const { handle, size } = opened;

    // A FLOOR as well as a ceiling, and the floor is the one that can destroy
    // something. `mode: overwrite` means a zero-byte upload REPLACES a PDF the
    // general contractor already has, and the runner then calls `recordSuccess`,
    // clears the behind state and never retries. It is the only path in this
    // feature that turns a delivered deliverable into a broken one rather than
    // just failing to deliver. The runner's own guard is upper-bound only, and
    // `ensure-fresh-pdf` can hand over a stale file that merely EXISTS, which
    // an empty one does. It refuses a linked or non-regular path now; it has
    // never had an opinion about length.
    if (size === 0) {
      throw new DropboxSyncError(
        `${path.basename(localPath)} is empty; refusing to overwrite the ` +
          `delivered PDF with ` +
          `nothing.`,
        "transient",
      );
    }

    // THE CEILING, ON THE DESCRIPTOR THE BYTES WILL COME FROM, and before the
    // allocation rather than after it. The runner refuses above this same number
    // a few awaits earlier, but it stats BY NAME and this reads its own `fstat`,
    // with a folder call, an account lookup and possibly a token refresh in
    // between. Until this check existed the only thing bounding the read on this
    // side was the single-shot limit below, which is Dropbox's number and half
    // again larger.
    //
    // PERMANENT, matching the branch below and the runner's dead-letter above,
    // and the reason is blast radius rather than odds. `permanent` in this
    // taxonomy means a property of THIS report: an oversized file fails exactly
    // one report, where a revoked token or a missing root folder fails the whole
    // population and is transient however hopeless a retry looks.
    //
    // Classifying it transient was proposed and rejected, and the honest reason
    // is narrower than the first draft of this comment claimed. Transient costs
    // unbounded retries: nothing caps transient failures, so the report would be
    // re-read and re-refused for ever on a curve topping out at half an hour, and
    // the transient path raises nothing to Sentry. Permanent bounds it in one
    // write and puts the report in the population `dropbox_undeliverable`
    // reports, on a count-based latch that re-arms on every rise.
    //
    // WHAT PERMANENT DOES NOT BUY, said plainly because the first version of this
    // comment asserted the opposite as its main argument: it does not escape the
    // delivery-stopped latch. `readQueueHealth`'s `oldest` lateral is scoped by
    // `inScope` alone, deliberately, so dead letters stay in that population and
    // a dead-lettered report is pinned as the oldest with an unchanging
    // `synced_at` exactly as a perpetually-retried one would be. Both
    // classifications reach that latch; only the retry cost separates them.
    //
    // The genuinely-changed file is not this case and is already handled: the
    // `filled !== size` check below observes CHANGE and is transient. This one
    // observes SIZE. Different predicates, different kinds.
    //
    // The BASENAME, not `localPath`. This message is sanitised into
    // `report_dropbox_syncs.last_error`, which is persisted and reaches the logs
    // and Sentry. It does NOT reach the API: `deriveDropboxSyncStatus` lets
    // nothing from that column out, which is worth knowing before treating this
    // as a client-facing leak. The reason to trim it anyway is that the absolute
    // path names a container filesystem nobody reading the column can act on.
    //
    // NOT A REDACTION, and worth not overselling: the stored filename is
    // `report-<id>-<jobsite slug>-site-readiness.pdf`, so the basename still
    // carries the client's project name into that column, the logs and Sentry.
    // The full path carried it too; this only trims the prefix around it. The catch-all a frame up in the runner still stores a raw
    // `messageOf(err)`, so a Node `ENOENT` from `pdfSizeBytes` or a rethrow out
    // of `openRegularFile` still carries a full path into that column. Closing
    // that properly belongs in `sanitiseStoredError`, where every writer would
    // get it by construction rather than by each call site remembering.
    if (size > this.maxPdfBytes) {
      throw new DropboxSyncError(
        `${path.basename(localPath)} is ${size} bytes, above the ` +
          `${this.maxPdfBytes} byte delivery ceiling; refusing to read it into ` +
          `memory.`,
        "permanent",
      );
    }

    if (size > SINGLE_SHOT_UPLOAD_LIMIT) {
      // Unreachable in production, said plainly rather than dressed up as live
      // code: the check above uses a smaller number. See the docblock on
      // `SINGLE_SHOT_UPLOAD_LIMIT` for what does reach it. Permanent for the
      // same reason the ceiling is.
      throw new DropboxSyncError(
        `${path.basename(localPath)} is ${size} bytes, above Dropbox's ` +
          `${SINGLE_SHOT_UPLOAD_LIMIT} single-request limit; this needs an ` +
          `upload session. A configured maxPdfBytes above that limit is the ` +
          `only way to reach this.`,
        "permanent",
      );
    }

    // Read rather than stream. A streamed body means chunked transfer encoding,
    // which this endpoint is not documented to accept. Real reports are a few MB.
    //
    // A CAPPED READ INTO A BUFFER WE SIZED, not `handle.readFile()`, and that is
    // the difference between checking a bound and having one. `fstat` and `read`
    // are separate calls on the same inode: `readFile` asks the runtime for
    // "however much is there now", so a writer that extended the file after the
    // check above is allocated IN FULL and the mismatch check below then reports
    // it, having already spent the memory. Allocating exactly `size` bytes, a
    // number that has just been tested against the ceiling, means the allocation
    // cannot exceed the ceiling no matter what happens to the file underneath.
    //
    // Off the DESCRIPTOR throughout, so no second lookup can land on a different
    // file.
    // ONE BYTE OF SLACK, and that byte is what makes a single comparison decide
    // both directions. A buffer of exactly `size` cannot tell a file that grew
    // from one that did not, because it stops reading at the ceiling it was
    // sized to, and uploading that truncated read over the PDF the general
    // contractor already has is the destructive outcome. Reading into `size + 1`
    // instead lets the same loop overshoot, so `filled` comes back BELOW `size`
    // for a file that shrank and ABOVE it for one that grew.
    const buffer = Buffer.allocUnsafeSlow(size + 1);
    let filled = 0;
    while (filled < size + 1) {
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        size + 1 - filled,
        filled,
      );
      // EOF. Break rather than spin: `read` answering 0 for ever is the shape of
      // an infinite loop, and the length check below turns a short read into the
      // transient it is.
      if (bytesRead === 0) break;
      filled += bytesRead;

      // THE DEADLINE REACHES INSIDE THE LOOP, which is the one phase of the
      // upload it could not previously end. The runner's whole liveness argument
      // rests on this signal, and `handle.read` does not observe it: a disk that
      // stops answering parks the tick here with the timer long since fired,
      // nothing rejecting and the poller's guard still held. `readFile` had the
      // same blind spot in a single await; turning it into N awaits is the moment
      // to close it rather than inherit it.
      //
      // Checked AFTER a successful read rather than before, so a signal that is
      // already aborted cannot stop a file that is about to be read in one go.
      if (signal.aborted) {
        throw new DropboxSyncError(
          `${path.basename(localPath)} was still being read when the upload ` +
            `deadline expired; abandoning it so the tick can settle.`,
          "transient",
        );
      }
    }

    // THE BOUND AGAIN, against what was actually read. The check above is about
    // the file the size described; this one is about the bytes on their way to
    // the client's storage, and a writer that truncated or extended this inode
    // between the calls is the only thing that can separate them. Both
    // directions are refused by this ONE comparison, which is what the spare
    // byte in the buffer buys: `filled` below `size` is a file that shrank,
    // `filled` above it is one that grew.
    //
    // TRANSIENT, unlike the ceiling above, and the pair is the point. That check
    // observes SIZE, which is a property of the report and does not change on a
    // retry. This one observes CHANGE, which is a property of the moment and is
    // exactly what a retry is for. The next sweep reads whatever the file
    // settled into.
    //
    // TESTED IN BOTH DIRECTIONS, in `dropbox-client-read-order.test.ts`, which
    // gets the seam by faking `openRegularFile` and handing over a descriptor
    // whose size disagrees with its contents. This comment used to say the
    // branch was untested and that no such seam existed; both stopped being true
    // in the commit that added the capped read, and a comment declaring a branch
    // untested is an invitation to stop maintaining the tests that cover it.
    //
    // Still unreachable in production, which is the part worth keeping: nothing
    // here truncates a rendered PDF in place, because `regenerate` renames a new
    // file over the path and that is a new inode this held descriptor cannot
    // see. It is depth against a future writer, in the one place where being
    // wrong overwrites a delivered document.
    if (filled !== size) {
      throw new DropboxSyncError(
        `${path.basename(localPath)} changed while it was being read (${size} ` +
          `bytes when checked, ${filled > size ? "more" : filled} when read); ` +
          `refusing to upload a file in motion.`,
        "transient",
      );
    }

    // SLICED BACK to the size that was checked against the ceiling. `subarray`
    // shares the memory rather than copying it, and every byte it exposes was
    // written by the loop, because reaching here means `filled === size`. The
    // spare byte is never in view.
    //
    // `allocUnsafeSlow`, not `allocUnsafe`, and the difference is the BACKING
    // STORE rather than the view. Below 4KB `allocUnsafe` serves from a shared
    // 8KB slab, so the returned view would be a window onto memory holding other
    // allocations, and this buffer is handed to an injectable `fetchImpl` and
    // retained across the parent check, the path-root lookup and a possible 401
    // retry. Real undici copies by `byteOffset`/`byteLength` and never sees the
    // rest, so nothing is wrong today; an unpooled allocation means nothing has
    // to stay right about that.
    return buffer.subarray(0, size);
  }

  private async postPdf(
    dropboxPath: string,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<void> {
    // The same refusal `ensureFolder` runs, and running it here too is not
    // belt and braces. The port allows either method to be called on its own,
    // `files/upload` creates missing parents exactly as `create_folder_v2` does,
    // and a future caller that skipped the folder step would otherwise build a
    // whole tree in the wrong place and be told 200. Documenting an ordering
    // requirement instead was the alternative, and a comment is not a guard.
    //
    // Nearly free in the normal path: `ensureFolder` has just created this
    // folder and proven it, so the memo answers without a request.
    await this.assertParentExists(dropboxPath, signal);

    const pathRoot = await this.resolvePathRoot(signal);

    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${CONTENT_URL}/files/upload`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            // Pure ASCII by construction (a tag and a decimal id), so unlike
            // `Dropbox-API-Arg` it needs no escaping.
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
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
    // WEAKER THAN IT WAS WRITTEN TO BE, and the correction matters more than the
    // check. This was added believing it would catch an app sandboxed to an App
    // folder, or a path resolving in the wrong half of a team account, because
    // the file would come back stored somewhere else. It does not. Measured on
    // 2026-08-11: Dropbox reports `path_lower` RELATIVE to whichever root the
    // request resolved in, so a file misfiled into an entirely different root
    // comes back reporting exactly the path that was asked for, and this
    // comparison is equal. `assertParentExists` is what covers that case now.
    //
    // What it does still catch is Dropbox storing the file somewhere other than
    // asked WITHIN the same root: `autorename` behaviour, a normalised or
    // truncated name, a redirect to a different casing. Those are real, they are
    // otherwise invisible, and the check is nearly free, so it stays.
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
          `${dropboxPath}. The name was changed on the way in, so the report ` +
          `the general contractor reads is not at the path recorded for it.`,
        "transient",
      );
    }
  }

  /**
   * How many bytes go in one `upload_session/append_v2` call.
   *
   * Dropbox's performance guide asks for a multiple of 4 MiB and puts the
   * practical range at 8 to 150 MiB. 8 MiB is the low end on purpose: this
   * number IS the memory ceiling of a walkthrough upload, and it is spent while
   * the report queue is held, so the smallest supported chunk is the right one.
   * A 500 MB walkthrough is 63 appends, which costs round trips rather than
   * memory, and round trips are the resource this service has spare.
   *
   * One buffer is allocated per upload and reused for every chunk, so this is
   * the total rather than the per-call cost.
   */
  private static readonly UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

  /**
   * Upload a large local file, in chunks, through a Dropbox upload session.
   *
   * SEPARATE FROM `uploadPdf` RATHER THAN A GENERALISATION OF IT, and the
   * duplication is deliberate. `uploadPdf` reads its file into ONE buffer it
   * sized itself, and every guarantee in its docblock rests on that: the
   * `size + 1` allocation is what lets a single comparison catch both a file
   * that grew and one that shrank. A chunked session cannot have that property,
   * because it never holds the whole file, so it has to buy the same guarantee
   * a different way (see the running total below). Folding the two together
   * would mean one of them silently losing its own argument.
   *
   * WHAT IS SHARED IS THE PART THAT MUST NOT DIVERGE: `assertParentExists` and
   * `resolvePathRoot` on every session, exactly as `postPdf` runs them, for the
   * reason its comment gives. `files/upload_session/finish` creates missing
   * parents just as `files/upload` does, so a caller that skipped the folder
   * step would build a tree in the wrong place and be told 200, and a wrong
   * path root files the bytes into the token owner's personal account while
   * reporting the path that was asked for.
   *
   * CONTAINMENT IS THE CALLER'S, and it has to be: `O_NOFOLLOW` refuses only a
   * symlinked final component, and this method is handed a path out of a
   * `text` column with no constraint on it. `open-regular-file.ts` says the same
   * thing about its own guarantee. The caller here is `walkthrough-archive.ts`
   * and it asks `containedIn` first.
   */
  async uploadLargeFile(
    dropboxPath: string,
    localPath: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<WalkthroughUploadResult> {
    const opened = await openRegularFile(localPath);
    if (!opened.ok) {
      throw new DropboxSyncError(
        `${path.basename(localPath)} is not a readable regular file ` +
          `(${opened.reason}); refusing to upload it.`,
        // PERMANENT for the same reason as the two size refusals below: a
        // walkthrough that is not there, or is not a regular file, does not
        // become one on a second attempt.
        "permanent",
      );
    }

    try {
      const { handle, size } = opened;

      // A FLOOR AS WELL AS A CEILING, for the same reason `readBoundedPdf` has
      // one: a zero-byte upload is a file the client can open and find empty,
      // recorded by the caller as archived and never attempted again. Unlike
      // the PDF path this cannot overwrite an existing good file, because a
      // walkthrough is written once, but the record it produces is a lie either
      // way.
      if (size === 0) {
        // PERMANENT, matching the ceiling below rather than `uploadPdf`'s
        // transient. The argument that makes the ceiling permanent, that
        // nothing about retrying changes the size of a file, is exactly as
        // true of zero. `uploadPdf` differs on purpose: there an empty file is
        // the reclamation sweep racing a render that will be redone, so a retry
        // is the right answer. Here the walkthrough is about to be discarded
        // either way, and a transient would retry for ever the moment anything
        // upstream grows a retry.
        throw new DropboxSyncError(
          `${path.basename(localPath)} is empty; refusing to archive it as a walkthrough.`,
          "permanent",
        );
      }
      if (size > maxBytes) {
        // PERMANENT. Nothing about retrying changes the size of a file, and the
        // upload ceiling upstream means this is unreachable for anything this
        // product wrote. It is reachable by a row naming a file something else
        // put there, which is exactly the case a retry must not chase.
        throw new DropboxSyncError(
          `${path.basename(localPath)} is ${size} bytes, above the ${maxBytes} ` +
            `byte ceiling for an archived walkthrough.`,
          "permanent",
        );
      }

      await this.assertParentExists(dropboxPath, signal);
      const pathRoot = await this.resolvePathRoot(signal);

      const chunk = Buffer.allocUnsafeSlow(
        Math.min(DropboxRestUploader.UPLOAD_CHUNK_BYTES, size),
      );
      let sessionId: string | null = null;
      let offset = 0;

      // READ UNTIL THE DESCRIPTOR IS DONE, not until `size` bytes have been
      // sent, and the difference is the guarantee this loop exists to keep.
      //
      // `fstat` and the reads are separate calls on one inode, so a writer can
      // extend or truncate the file underneath. A session declares no total to
      // Dropbox: `finish` commits whatever was appended, so a file that shrank
      // mid-upload would otherwise land as a SHORTER, PERFECTLY VALID file and
      // be recorded as the archived footage. Reading to EOF and comparing the
      // running total against the size that was checked catches both
      // directions, which is what `readBoundedPdf` buys with its `size + 1`
      // allocation and what a chunked upload does not get for free.
      for (;;) {
        // THE DEADLINE IS CHECKED BETWEEN CHUNKS, not left entirely to `fetch`.
        // `handle.read` takes no signal, so a stalled volume is otherwise
        // unbounded, and an expired deadline would be noticed only whenever the
        // next request happened to reach the network. Sixty-three iterations is
        // sixty-three chances to stop rather than one.
        signal.throwIfAborted();

        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (bytesRead === 0) break;

        // Overshooting the ceiling is refused HERE rather than after the loop,
        // because after the loop the bytes are already in the client's account.
        if (offset + bytesRead > size) {
          throw new DropboxSyncError(
            `${path.basename(localPath)} grew while it was being archived; ` +
              `abandoning the upload rather than recording a file that is not ` +
              `the one that was measured.`,
            "transient",
          );
        }

        const body = chunk.subarray(0, bytesRead);
        if (sessionId === null) {
          sessionId = await this.startUploadSession(body, pathRoot, signal);
        } else {
          await this.appendToUploadSession(
            sessionId,
            offset,
            body,
            pathRoot,
            signal,
          );
        }
        offset += bytesRead;
      }

      if (offset !== size) {
        throw new DropboxSyncError(
          `${path.basename(localPath)} was ${size} bytes when it was measured ` +
            `and ${offset} when it was read; abandoning the upload.`,
          "transient",
        );
      }
      if (sessionId === null) {
        // Unreachable given the zero-byte refusal above, and stated rather than
        // left to a non-null assertion: a `finish` with no session is a request
        // Dropbox would reject with something far less informative.
        throw new DropboxSyncError(
          `${path.basename(localPath)} produced no bytes to upload.`,
          "transient",
        );
      }

      const fence = await this.finishUploadSession(
        sessionId,
        offset,
        dropboxPath,
        pathRoot,
        signal,
      );
      // The path root is returned beside the fence rather than read again by
      // the caller. A file id is meaningful only inside the namespace it was
      // created in, so the two are one fact and separating them would let a
      // caller record an id against whichever root happened to resolve later.
      return { sizeBytes: size, id: fence.id, rev: fence.rev, pathRoot };
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  private async startUploadSession(
    body: Buffer,
    pathRoot: string | null,
    signal: AbortSignal,
  ): Promise<string> {
    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${CONTENT_URL}/files/upload_session/start`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
            "Dropbox-API-Arg": toApiArgHeader({ close: false }),
          },
          body,
        }),
      signal,
    );
    if (!res.ok) await this.fail(res);

    const raw = await res.text().catch(() => "");
    let sessionId: string | undefined;
    try {
      sessionId = (JSON.parse(raw) as { session_id?: string }).session_id;
    } catch {
      /* handled below */
    }
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new DropboxSyncError(
        `Dropbox accepted the first chunk but returned no session id, so the ` +
          `rest of the walkthrough has nowhere to go.`,
        "transient",
      );
    }
    return sessionId;
  }

  /**
   * One append, with `incorrect_offset` told apart from every other failure.
   *
   * Dropbox answers a mis-sequenced append with `incorrect_offset` and the
   * offset it actually expects. Folding that into the generic transient would
   * dead-end the upload: every retry from the top re-appends the same bytes at
   * the same wrong offset and is refused identically for ever. Naming it means
   * the message says what went wrong, and a retry starts a fresh session, which
   * is the only recovery that terminates.
   */
  private async appendToUploadSession(
    sessionId: string,
    offset: number,
    body: Buffer,
    pathRoot: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${CONTENT_URL}/files/upload_session/append_v2`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
            "Dropbox-API-Arg": toApiArgHeader({
              cursor: { session_id: sessionId, offset },
              close: false,
            }),
          },
          body,
        }),
      signal,
    );
    if (res.ok) {
      // DRAINED ON THE SUCCESS PATH, and this is the one call in the class that
      // runs sixty-three times for a single file. `authed` drains its 401 for
      // the same reason and says so: an unread body holds its socket out of the
      // pool until the garbage collector reaches it, so a 500MB walkthrough
      // would strand one per chunk.
      await res.text().catch(() => "");
      return;
    }

    const raw = await res.text().catch(() => "");
    if (raw.includes("incorrect_offset")) {
      throw new DropboxSyncError(
        `Dropbox refused a walkthrough chunk at offset ${offset} as out of ` +
          `sequence. The session is abandoned; a later attempt starts a new one.`,
        "transient",
      );
    }
    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      /* text/plain, notably on a rate limit */
    }
    throw classifyDropboxFailure(
      res.status,
      parsed,
      raw,
      res.headers.get("retry-after"),
    );
  }

  private async finishUploadSession(
    sessionId: string,
    offset: number,
    dropboxPath: string,
    pathRoot: string | null,
    signal: AbortSignal,
  ): Promise<WalkthroughFence> {
    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${CONTENT_URL}/files/upload_session/finish`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
            "Dropbox-API-Arg": toApiArgHeader({
              cursor: { session_id: sessionId, offset },
              commit: {
                path: dropboxPath,
                // `add`, NOT the `overwrite` the PDF uses, and the difference is
                // the point. A PDF is a rendering of a report that changes, so
                // it is replaced. A walkthrough is the footage: there is exactly
                // one of it, it is never re-filmed, and overwriting would let a
                // second run replace the real footage with whatever a later row
                // happened to name. With `autorename` off, a second upload to
                // the same path is REFUSED, which is the answer we want.
                mode: "add",
                autorename: false,
                mute: true,
              },
            }),
          },
        }),
      signal,
    );
    if (!res.ok) await this.fail(res);

    const raw = await res.text().catch(() => "");
    let landedAt: string | undefined;
    let fence: { id?: string; rev?: string } = {};
    try {
      const body = JSON.parse(raw) as {
        path_lower?: string;
        id?: string;
        rev?: string;
      };
      landedAt = body.path_lower;
      fence = { id: body.id, rev: body.rev };
    } catch {
      /* an unparseable success body is not proof of anything */
    }
    // The same check, and the same known weakness, as `postPdf`: `path_lower`
    // comes back relative to whichever root resolved, so this cannot see a file
    // misfiled into another root. `assertParentExists` covers that. What it does
    // catch is a rename within this root, which for `mode: add` would mean the
    // footage is not where it is about to be recorded.
    if (landedAt !== undefined && landedAt !== dropboxPath.toLowerCase()) {
      throw new DropboxSyncError(
        `Dropbox accepted the walkthrough but stored it at ${landedAt}, not ` +
          `${dropboxPath}, so the path recorded for it names nothing.`,
        "transient",
      );
    }

    // THE FENCE IS REQUIRED, not best-effort, and that is the difference between
    // this and `landedAt` above. A row recorded without an id can never be
    // purged: the retention pass deletes by `id:` precisely because a path is
    // not an identity, so it excludes a null fence rather than falling back to
    // the path. Accepting the upload and recording an unfenced row would file
    // 500MB in the client's account that nothing is able to remove, for ever,
    // and it would do it silently. Failing here instead means the archive logs
    // a failure and the video is discarded as it always was, which is the
    // outcome the archive is already built to survive.
    if (!fence.id || !fence.rev) {
      throw new DropboxSyncError(
        `Dropbox accepted the walkthrough at ${dropboxPath} but its response ` +
          `carried no file id, so nothing could ever remove it again.`,
        "transient",
      );
    }
    return { id: fence.id, rev: fence.rev };
  }

  /**
   * A team-only, view-only shared link for `folderPath`.
   *
   * The CONTRACT is on `DropboxFolderLinkClient` in `dropbox-sync-runner.ts`,
   * where the port is declared; this is the implementation, and what follows is
   * how it gets there. Three behaviours are measured against the real account
   * rather than taken from the documentation, and each is noted at its branch:
   * the conflict body carries no url, a missing scope answers on `error_summary`
   * rather than on a status anyone would guess, and both response shapes carry
   * the permissions this judges.
   */
  async folderLink(folderPath: string, signal: AbortSignal): Promise<string> {
    const pathRoot = await this.resolvePathRoot(signal);

    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/sharing/create_shared_link_with_settings`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
          },
          body: JSON.stringify({
            path: folderPath,
            // `team`, not `public`. The reader of this link is a PM who already
            // has access to the folder, so a public-unlisted URL into a client's
            // storage would grant more than the feature needs. Measured against
            // the real account on 2026-08-19: this account permits `public`,
            // `team` and `no_one`, and asking for `team` comes back with
            // `effective_audience: team`.
            settings: { audience: "team", access: "viewer" },
          }),
        }),
      signal,
    );

    const raw = await res.text().catch(() => "");

    if (res.ok) return this.urlFromCreate(raw, folderPath);

    let parsed: DropboxErrorBody | undefined;
    try {
      parsed = JSON.parse(raw) as DropboxErrorBody;
    } catch {
      /* text/plain; classifyDropboxFailure still has the raw body */
    }

    const summary = parsed?.error_summary ?? "";

    // A SCOPE failure, named rather than left generic, and matched on the
    // summary rather than on the status.
    //
    // The status is the trap. Dropbox answers 403 for a missing scope and 401
    // for an invalid access token, and `authed` treats 401 as "the cached token
    // is stale, discard it and send once more". Keying this on 401 would spend
    // two token refreshes on every request for a permission the app does not
    // have; keying it on 403 alone would miss it if Dropbox ever answers the
    // other one.
    //
    // Worth naming because of what it cannot be diagnosed from otherwise. A
    // refresh token carries the scopes granted when it was ISSUED, so a token
    // minted before `sharing.write` was enabled fails every call here for ever
    // and no code change fixes it: somebody re-runs consent and pastes a new
    // value in by hand. That is a one-line diagnosis or an afternoon, depending
    // only on whether this branch exists.
    //
    // `transient` DESPITE being unfixable by a retry, which reads backwards and
    // is the same rule `classifyDropboxFailure` states above: a missing scope
    // fails every report equally, so marking it permanent would dead-letter the
    // whole population on one misconfiguration. The kind describes the blast
    // radius, not the odds of the next attempt working. On this route it means a
    // PM is told the link could not be fetched just now, which is a softer
    // sentence than the truth; the log line above is where the truth lives.
    if (summary.startsWith("missing_scope")) {
      throw new DropboxSyncError(
        `Dropbox refused to create a shared link because this app's ` +
          `credentials do not carry the sharing permission. A refresh token ` +
          `holds the scopes it was granted when it was issued, so enabling the ` +
          `scope is not enough on its own: the stored DROPBOX_REFRESH_TOKEN has ` +
          `to be re-issued through consent and replaced.`,
        "transient",
      );
    }

    if (summary.startsWith("path/not_found")) {
      await this.assertFolderIsTheMissingHalf(folderPath, signal);
    }

    if (summary.startsWith("shared_link_already_exists")) {
      return this.existingFolderLink(raw, folderPath, pathRoot, signal);
    }

    throw classifyDropboxFailure(
      res.status,
      parsed,
      raw,
      res.headers.get("retry-after"),
    );
  }

  /**
   * Dropbox said something on this path is not there. Say WHICH half.
   *
   * `path/not_found` names no segment, and the two segments want opposite
   * answers: the jobsite folder gone is a property of this one report, while
   * the configured root gone fails every report at once. `assertParentExists`
   * already answers exactly that question, throws transient when the parent is
   * missing, and memos a proven parent for ten minutes, so the probe costs at
   * most one round trip per root per window and only on a lookup that has
   * already failed.
   *
   * THE PROOF MAY BE UP TO `PARENT_PROOF_TTL_MS` OLD, and that is accepted
   * rather than overlooked. The sweeper's uploader IS this object, so its own
   * `ensureFolder` warms the root's proof for every jobsite at once; inside
   * that window a root deleted in Dropbox is reported to a PM as their jobsite
   * folder being gone. Three things bound it and together they make the
   * cheaper answer the right one. It is self-healing, because the memo expires
   * and nothing can rewrite it while the root is gone. It is only reachable
   * for a root that was proven PRESENT minutes earlier, so the failure this
   * discrimination exists for, a misconfigured `DROPBOX_ROOT_FOLDER`, is never
   * proven and never takes this path. And the wrong sentence still sends the
   * reader to Dropbox, which is where the problem is. Bypassing the memo here
   * would buy a ten minute window at the cost of a round trip on a shared rate
   * limit that report delivery spends.
   *
   * Returns nothing on purpose: it always ends by throwing, either the
   * transient the parent check raises or the missing-folder error below. The
   * callers still read as `await this...; throw ...` so that a future edit
   * deleting the throw leaves dead code rather than a silent fall-through.
   */
  private async assertFolderIsTheMissingHalf(
    folderPath: string,
    signal: AbortSignal,
  ): Promise<never> {
    await this.assertParentExists(folderPath, signal);
    throw new DropboxFolderMissingError(
      `Dropbox has no folder at ${folderPath}, and the folder above it is ` +
        `there, so the jobsite folder itself has been moved, renamed or ` +
        `deleted in Dropbox. No retry brings it back.`,
    );
  }

  /**
   * The url out of a successful create, checked rather than trusted.
   *
   * A body that parses but carries no url would otherwise return `undefined` as
   * a string to the route, which renders an anchor with no `href`: not a link,
   * not focusable, and indistinguishable from success to everything upstream.
   */
  private urlFromCreate(raw: string, folderPath: string): string {
    let created: unknown;
    try {
      created = JSON.parse(raw);
    } catch {
      throw new DropboxSyncError(
        `Dropbox accepted the shared link request for ${folderPath} with a ` +
          `body that is not readable, so there is no link to hand back.`,
        "transient",
      );
    }
    // JUDGED BY THE SAME RULES AS A LINK WE FIND, and this used to read `.url`
    // and nothing else. Two things were wrong with that, and the second is
    // reachable today with no change on Dropbox's side.
    //
    // `settings` is a REQUEST, not a guarantee. If a team policy or a namespace
    // default ever makes Dropbox honour it partially, the wider link would be
    // handed out AND cached on the one path that writes the sharing object into
    // the client's storage.
    //
    // And the two paths disagreed about what is acceptable. A link this product
    // created answered 200 for the cache window and the life of the process,
    // then 502 for ever afterwards, because every later call goes through the
    // conflict path and is judged strictly. A PM would get a working link today
    // and "Could not get a link to the folder just now" tomorrow on the same
    // report, with nothing connecting the two. Reusing one judge makes the paths
    // agree by construction rather than by care.
    //
    // Measured on the real account 2026-08-19: the create response carries the
    // full `link_permissions`, with `effective_audience: team`,
    // `resolved_visibility: team_only` and `link_access_level: viewer`, so
    // there is no case where the created body cannot be judged.
    return acceptableLinkUrl([created], folderPath);
  }

  /**
   * The link that already exists for a folder.
   *
   * THE FALLBACK IS THE PATH THAT ACTUALLY RUNS, and this is measured rather
   * than assumed. Dropbox's own type declares the conflict's metadata optional,
   * so reading the documentation leads to code that dereferences it; against the
   * real account on 2026-08-19 the 409 body was exactly
   * `{"error":{".tag":"shared_link_already_exists"},"error_summary":"shared_link_already_exists/"}`
   * with no metadata and no url. Since the first call for any folder is the only
   * one that can succeed, every later call for that folder takes this route.
   */
  private async existingFolderLink(
    conflictBody: string,
    folderPath: string,
    pathRoot: string | null,
    signal: AbortSignal,
  ): Promise<string> {
    // Use the metadata when it IS there. Cheaper by a round trip, and the
    // branch has to exist anyway because the field is documented as possible.
    try {
      const meta = (
        JSON.parse(conflictBody) as {
          error?: { shared_link_already_exists?: { metadata?: unknown } };
        }
      ).error?.shared_link_already_exists?.metadata;
      if (meta) return acceptableLinkUrl([meta], folderPath);
    } catch {
      /* fall through to the list, which is the normal case anyway */
    }

    const res = await this.authed(
      (token) =>
        this.fetchImpl(`${RPC_URL}/sharing/list_shared_links`, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            // The SAME header as the create. Without it this call resolves in
            // the token owner's personal files while the create resolved in the
            // team space, so it would list links for a different folder that
            // happens to share a path string, which is the misfiling failure
            // this whole client was rebuilt around.
            ...(pathRoot ? { "Dropbox-API-Path-Root": pathRoot } : {}),
          },
          // `direct_only`, so a link on a CHILD of this folder cannot be
          // returned as though it were this folder's.
          body: JSON.stringify({ path: folderPath, direct_only: true }),
        }),
      signal,
    );

    const raw = await res.text().catch(() => "");

    if (!res.ok) {
      // Classified from the body ALREADY READ, not by handing the response to
      // `this.fail`. That helper reads `res.text()` itself, and a body can only
      // be consumed once: called here it would get the empty string, so
      // `error_summary` would be dropped and the log and `last_error` would
      // carry "Dropbox 429: (no body)" for a failure that did explain itself.
      let failure: DropboxErrorBody | undefined;
      try {
        failure = JSON.parse(raw) as DropboxErrorBody;
      } catch {
        /* text/plain, as rate limits are; raw is still the useful part */
      }
      // THE SAME QUESTION AS THE CREATE, AND THIS IS THE COPY THAT RUNS. Only
      // the first call for a folder can reach the create's own not_found;
      // every folder that has ever had a link comes through the conflict and
      // meets the missing folder here instead. Classifying on the create alone
      // would leave the common ordering answering 502 with a Retry.
      if ((failure?.error_summary ?? "").startsWith("path/not_found")) {
        await this.assertFolderIsTheMissingHalf(folderPath, signal);
      }
      throw classifyDropboxFailure(
        res.status,
        failure,
        raw,
        res.headers.get("retry-after"),
      );
    }

    let links: unknown[];
    let hasMore = false;
    try {
      const body = JSON.parse(raw) as { links?: unknown[]; has_more?: boolean };
      links = body.links ?? [];
      hasMore = body.has_more === true;
    } catch {
      throw new DropboxSyncError(
        `Dropbox listed the shared links for ${folderPath} with a body that is ` +
          `not readable.`,
        "transient",
      );
    }

    if (links.length === 0) {
      // Not `undefined`, and not a second create. Dropbox said a link exists
      // and then listed none, so the two answers disagree and inventing a third
      // is worse than saying so.
      throw new DropboxSyncError(
        `Dropbox reported an existing shared link for ${folderPath} and then ` +
          `listed none, so there is no link to hand back.`,
        "transient",
      );
    }

    try {
      return acceptableLinkUrl(links, folderPath);
    } catch (err) {
      // FAILS CLOSED after one page, rather than paging for ever. A folder with
      // enough links to paginate is not a shape this product creates, and a loop
      // here would hold a request open against a third party for as long as
      // Dropbox kept answering.
      if (hasMore) {
        throw new DropboxSyncError(
          `Dropbox has more shared links for ${folderPath} than one page, and ` +
            `none on the first page can be handed to a project manager.`,
          "transient",
        );
      }
      throw err;
    }
  }
}

/**
 * A Dropbox https url, or a refusal.
 *
 * Checked because `undefined` reaching the route becomes an anchor with no
 * `href`, which is not a link and not focusable, and every layer above would
 * read it as the feature working.
 */
function assertDropboxUrl(url: unknown, folderPath: string): string {
  // PARSED AND HOST-CHECKED, not `startsWith("https://")`.
  //
  // The loose test accepts the bare string "https://" and, more to the point,
  // any https origin at all. This value goes straight into an `href` a project
  // manager taps, so the API contract's promise of a Dropbox address has to be
  // enforced here rather than assumed from who answered. Dropbox is a third
  // party; trusting the shape of its response is reasonable, trusting it to
  // never carry an unexpected origin is a different claim.
  if (typeof url === "string") {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === "https:" &&
        (host === "dropbox.com" || host.endsWith(".dropbox.com"))
      ) {
        return url;
      }
    } catch {
      /* not a URL at all; falls through to the refusal below */
    }
  }
  throw new DropboxSyncError(
    `Dropbox answered about the shared link for ${folderPath} without a usable ` +
      `Dropbox address, so there is nothing to open.`,
    "transient",
  );
}

/**
 * The first link in `links` this product is willing to hand to a PM.
 *
 * THE AUDIENCE CHECK IS AN ALLOWLIST, and "refuse anything wider than team"
 * would have been the wrong shape. The audience field is optional and nested, so
 * a wider-than test passes when it is ABSENT: the check fails open on exactly
 * the input it cannot understand. Accept `team` and `no_one`, refuse everything
 * else including missing and unrecognised.
 *
 * Reading the audience matters because an existing link was not necessarily
 * created here. Asking for team settings on a create that FAILED proves nothing
 * about the link that already exists, and a person may have made a public one in
 * the Dropbox UI. Handing that to a PM and calling it this feature working is
 * the outcome worth refusing.
 *
 * SCANS rather than taking the first, because a folder carrying both a public
 * and a team link has a usable link, and refusing it would be a worse answer
 * than returning the usable one.
 */
function acceptableLinkUrl(links: unknown[], folderPath: string): string {
  // THREE THINGS ARE CHECKED, each an allowlist that fails closed on an input it
  // does not recognise.
  //
  // Audience, which spells team access differently on its two fields. Dropbox's
  // `EffectiveAudience` union says `team`; the older `ResolvedVisibility` union
  // says `team_only`. One allowlist over both refuses a genuine team-only legacy
  // link, so a PM loses the feature on a folder already shared correctly.
  //
  // `no_one` is NOT accepted, although it is narrower than team. A link nobody
  // can open is not a usable answer to "show me the folder": it renders as a
  // working control that goes nowhere, and the schema promises a PM signed in to
  // their Dropbox can follow it. Falling through to the refusal is honest.
  //
  // ACCESS LEVEL, which the create pins to `viewer` and which this path did not
  // read at all. This is the branch that runs for every folder after the first
  // call, so the gap was on the common route: a folder somebody had shared as
  // team-and-EDITOR in the Dropbox UI came back through this feature, handing
  // any TME member holding the URL write and delete rights on a folder the
  // general contractor reads, from a control labelled "Open the jobsite folder".
  // Same argument as the audience check, on the other dimension of the
  // permission: an existing link was not necessarily created by this
  // application.
  const ACCEPTABLE_AUDIENCE = new Set(["team"]);
  const ACCEPTABLE_VISIBILITY = new Set(["team_only"]);
  const ACCEPTABLE_ACCESS = new Set(["viewer"]);
  let sawUnacceptable = false;

  for (const link of links) {
    const l = link as {
      url?: unknown;
      link_permissions?: {
        effective_audience?: { ".tag"?: unknown };
        resolved_visibility?: { ".tag"?: unknown };
        link_access_level?: { ".tag"?: unknown };
      };
    };
    const perms = l.link_permissions ?? {};
    const audience = perms.effective_audience?.[".tag"];
    const visibility = perms.resolved_visibility?.[".tag"];
    const access = perms.link_access_level?.[".tag"];

    // EVERY audience field that is PRESENT has to satisfy its own set, and at
    // least one has to be present. An earlier version preferred
    // `effective_audience` and short-circuited, so a link carrying an acceptable
    // `effective_audience` alongside a `resolved_visibility` this product does
    // not accept was admitted on one field while the other went unread. Nothing
    // establishes that the two cannot disagree, and the whole reason for reading
    // permissions here is that an existing link was not necessarily created by
    // this application. Measured on the real account: both are present and they
    // agree, `team` and `team_only`.
    const audiencePresent =
      typeof audience === "string" || typeof visibility === "string";
    const audienceOk =
      audiencePresent &&
      (typeof audience !== "string" || ACCEPTABLE_AUDIENCE.has(audience)) &&
      (typeof visibility !== "string" || ACCEPTABLE_VISIBILITY.has(visibility));

    // ACCESS LEVEL IS REQUIRED, not "honoured when present".
    //
    // An earlier version accepted a missing `link_access_level` on the argument
    // that it is a newer field and an older-shaped response would otherwise lose
    // the feature. That argument was hypothetical, and it failed open on the one
    // dimension that grants write and delete on a folder the general contractor
    // reads, directly below an audience check whose own comment says failing open
    // on an input you cannot understand is the bug.
    //
    // Measured instead, on the real account, 2026-08-19: BOTH the create response
    // and `list_shared_links` carry `link_access_level`, so requiring it costs
    // nothing here and the exemption was protecting no observed case.
    const accessOk =
      typeof access === "string" && ACCEPTABLE_ACCESS.has(access);

    if (!audienceOk || !accessOk) {
      sawUnacceptable = true;
      continue;
    }
    try {
      return assertDropboxUrl(l.url, folderPath);
    } catch {
      sawUnacceptable = true;
    }
  }

  throw new DropboxSyncError(
    sawUnacceptable
      ? `The shared link Dropbox reports for ${folderPath} is not a team-only, ` +
          `view-only link, so it will not be handed out by this product. This ` +
          `judges a link we just created by the same rules as one we find, ` +
          `because settings are a request rather than a guarantee.`
      : `Dropbox listed no usable shared link for ${folderPath}.`,
    "transient",
  );
}

/** Build the uploader the sweeper's `DropboxSyncDeps` expects. */
export function createDropboxUploader(
  creds: DropboxCredentials,
  opts: DropboxClientOptions = {},
): DropboxUploader {
  return new DropboxRestUploader(creds, opts);
}

/**
 * The same client, typed so the request path can also ask for a folder link.
 *
 * A second factory rather than widening the return type of the one above, so
 * that every existing caller and every fake of `DropboxUploader` is untouched.
 *
 * `dropbox-sync-boot.ts` calls THIS one and hands the result in as the sweeper's
 * uploader, so there is ONE access-token cache and ONE path-root cache shared
 * between delivery and the request path. Two clients would race the sweeper for
 * the same account rate limit and lose the single-flight refresh.
 *
 * That sentence was false for one commit, and it is worth saying why it mattered.
 * Boot still called `createDropboxUploader`, whose declared return type has no
 * `folderLink`, and the poller registered the capability from a runtime
 * truthiness probe. It worked only because both factories return the same
 * instance. Anything that made `createDropboxUploader` honour its own type would
 * have disabled the folder link permanently with no type error and no failing
 * test.
 */
export function createDropboxClient(
  creds: DropboxCredentials,
  opts: DropboxClientOptions = {},
): DropboxUploader &
  DropboxFolderLinkClient &
  WalkthroughUploader &
  WalkthroughPurger {
  return new DropboxRestUploader(creds, opts);
}
