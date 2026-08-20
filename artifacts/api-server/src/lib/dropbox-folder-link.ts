import { DropboxSyncError, joinDropboxPath } from "./dropbox-sync-runner";
import type { DropboxFolderLinkClient } from "./dropbox-sync-runner";

/**
 * Turn a report's stored relative PDF path into a shareable link to the folder
 * it was delivered into.
 *
 * Two jobs, and they are exported separately on purpose. Working out the folder
 * is a string operation with a security consequence; asking Dropbox for a link
 * is a network call that has to be bounded, shared and cached. Keeping them
 * apart is also what makes the guard below assertable: see `deriveFolderPath`.
 */

/**
 * The only shape `dropboxRelativePdfPath` can produce.
 *
 * WRITTEN AS A REQUIREMENT ON THE WHOLE VALUE, not as a list of things to
 * reject, and that is this repo's own recorded lesson: a guard written as a
 * search for something good is satisfied by any input that merely contains it,
 * so only comparing the whole value closes it. A blacklist here also carries two
 * one-character traps that break every report rather than letting a bad one
 * through: `segment.includes(".")` rejects every real `.pdf` filename, and
 * "contains a non-slash character" is not a per-segment check.
 *
 * Derived from the generator rather than guessed. `dropboxRelativePdfPath`
 * returns `<slug>-<projectId>/<slug>-report-<reportId>.pdf`, or
 * `project-<id>/report-<id>.pdf` when the name sanitises to nothing, and
 * `slugifyProjectName` strips everything outside `[A-Za-z0-9-_ ]` before
 * lowercasing, so no dot, separator or backslash can reach either segment.
 * `MAX_SLUG_SEGMENT` bounds them at 100 characters, so no length rule is needed.
 *
 * `dropbox-folder-link.test.ts` pins BOTH directions: that this rejects the
 * dangerous shapes, and that every path the real generator produces still
 * passes. The second half is the one that matters if this pattern and the
 * generator ever drift, because that failure refuses real reports rather than
 * admitting bad ones.
 */
const RELATIVE_PDF_PATH = /^[a-z0-9_-]+\/[a-z0-9_-]+\.pdf$/;

/**
 * Refuse a stored path that is not the shape the sweeper writes.
 *
 * The reason this exists at all is that `joinDropboxPath` validates only the
 * ROOT. The relative half has never been checked, because until now the only
 * consumer was the sweeper, which had just computed it. A separator-less value
 * such as `report.pdf` makes the folder derived below the CONFIGURED ROOT
 * itself, and creating a shared link on that would share every jobsite folder
 * in the account at once.
 */
export function assertRelativePdfPath(relative: string): void {
  if (!RELATIVE_PDF_PATH.test(relative)) {
    throw new DropboxSyncError(
      `the stored Dropbox path ${JSON.stringify(relative)} is not the shape ` +
        `this sweeper writes, so the folder it names cannot be worked out ` +
        `safely; refusing rather than guessing`,
      "permanent",
    );
  }
}

/**
 * The absolute folder a report's PDF was delivered into.
 *
 * DELIBERATELY DOES NOT VALIDATE, and that is what makes the check above
 * testable. An earlier version asserted "the derived folder is below the root"
 * inside the single public function, where the validation upstream had already
 * excluded every input that could violate it: the assertion was unreachable, so
 * its test measured the validator and deleting the assertion left the whole
 * battery green.
 *
 * `proofKey` in `dropbox-client.ts` is the precedent, exported with a comment
 * saying it exists so a defensive property can be asserted directly rather than
 * through a scenario that does not reach it. Same here: the test calls this with
 * `"report.pdf"`, which `assertRelativePdfPath` rejects, and shows it returning
 * the bare root. That is the failure the validation prevents, demonstrated
 * rather than described.
 *
 * `lastIndexOf`, not `indexOf`: with a nested path `indexOf` would cut at the
 * FIRST separator and return a folder above the one the report is in.
 */
export function deriveFolderPath(rootFolder: string, relative: string): string {
  const cut = relative.lastIndexOf("/");
  const folder = cut < 0 ? "" : relative.slice(0, cut);
  try {
    // DELEGATED, not re-implemented. `joinDropboxPath` already owns how a
    // configured root becomes an absolute Dropbox path, including the empty-root
    // refusal that exists so nothing writes to the top level of the client's
    // account. An earlier version of this function copied that normalisation,
    // which gave "how a root folder becomes a path" two sources of truth in two
    // modules; the failure mode of them drifting is a shared link on the wrong
    // folder.
    //
    // A trailing empty segment is passed as the empty string, so the join yields
    // `/root/` and the slice below trims it back to `/root`. That case is only
    // reachable through this function directly, because the validator rejects a
    // separator-less path, and the test that calls it directly is what proves
    // the guard is needed.
    const joined = joinDropboxPath(rootFolder, folder);
    return joined.endsWith("/") ? joined.slice(0, -1) : joined;
  } catch (err) {
    // Re-wrapped rather than propagated raw: this module's callers branch on
    // `DropboxSyncError.kind`, and `joinDropboxPath` throws a plain Error.
    throw new DropboxSyncError(
      err instanceof Error
        ? err.message
        : "the Dropbox root folder cannot be used",
      "permanent",
    );
  }
}

interface CacheEntry {
  url: string;
  expiresAt: number;
}

/**
 * A remembered FAILURE, and this is the guard that stops a cosmetic feature
 * fault becoming a delivery outage.
 *
 * Only successes were cached, so every failure mode of this route was an
 * unthrottled call against the one Dropbox rate-limit bucket that report
 * DELIVERY spends. A folder stuck in a permanently-refused state, an editor
 * link, a renamed folder, a revoked scope, was re-asked on every panel mount and
 * every press of a Retry button wired straight to `refetch()`. Several PMs on
 * several jobsites during a slow patch drives the account to 429; the sweeper's
 * next upload reads that 429 as a transient failure and doubles its backoff
 * toward the thirty minute ceiling, and the client's documents stop arriving.
 * `last_error` would then record Dropbox's rate-limit prose as the reason a
 * report was not delivered.
 *
 * A 429's own `Retry-After` is honoured as the window when Dropbox sends one,
 * because this file already quotes their guidance that a rate-limited request
 * still counts against the limit. Asking again inside that window is the one
 * thing guaranteed not to help.
 */
interface FailureEntry {
  error: unknown;
  expiresAt: number;
}

interface InFlight {
  promise: Promise<string>;
  /** When this fill's own controller will abort it. */
  deadlineAt: number;
}

/**
 * How much of a fill's remaining life a NEW caller needs before joining it.
 *
 * Without this an arriving caller can inherit somebody else's nearly-expired
 * fill: A starts a 20 second lookup and walks away at 12 seconds, the fill
 * carries on, and B arrives at 19.9 seconds only to be failed 100ms later by a
 * deadline that was never theirs. B has a full request budget of its own and is
 * given none of it, which is the same class of bug as sharing a caller's
 * AbortSignal, reached from the other end.
 *
 * A late arrival starts its own fill instead. That costs one extra Dropbox call
 * in a narrow window, bounded by the same in-flight map, which is a better
 * trade than a request that fails instantly for a reason the caller cannot see.
 */
const MIN_JOINABLE_FILL_MS = 3_000;

export interface FolderLinkResolverOptions {
  /** Injected so a test can assert the TTL without waiting, as the client does. */
  now?: () => number;
  ttlMs?: number;
  /** The shared fill's own deadline. See the comment on `fillTimeoutMs`. */
  fillTimeoutMs?: number;
  maxEntries?: number;
  failureTtlMs?: number;
}

/**
 * How long a link stays cached.
 *
 * A round trip saver, not a source of truth. One jobsite has many reports and a
 * PM opens several in a row, so without this every panel is a Dropbox call
 * against an account whose rate limit the sweeper also spends. It holds only
 * what Dropbox already said, so a wrong entry expires rather than persisting the
 * way a stored column would, and a link revoked in Dropbox stops working within
 * this window without anything here knowing.
 */
export const DEFAULT_TTL_MS = 10 * 60_000;

/**
 * The shared fill's deadline, and it is not optional.
 *
 * `DropboxRestUploader.token()` pairs its own controller with a timer and says
 * why: an internal controller with no timer turns a hung endpoint into a hang
 * with no deadline at all, which is worse than the bug being fixed. Here it is
 * worse still. The in-flight map is keyed by folder and cleared on settle, so one
 * hung create pins THAT FOLDER for the life of the process, and every later
 * caller joins a promise that never settles.
 */
export const DEFAULT_FILL_TIMEOUT_MS = 20_000;

/** Bounded so a long-lived process cannot grow without limit. */
const DEFAULT_MAX_ENTRIES = 200;

/**
 * How long a remembered failure suppresses another attempt.
 *
 * Far shorter than the success TTL, deliberately. A success is a fact that
 * changes rarely; a failure is often something a person is fixing in the Dropbox
 * UI right now, so the window has to be long enough to stop a Retry-button loop
 * and short enough that a fix is visible in under a minute.
 */
const DEFAULT_FAILURE_TTL_MS = 30_000;

/**
 * A folder-link lookup with a cache, per Dropbox client instance.
 *
 * KEYED PER CLIENT, not by a global map of absolute paths, and that closes a
 * real hole rather than being tidy. An identical path string names DIFFERENT
 * folders in the two halves of a team account, so a cache shared across clients
 * could hand a PM a link into the wrong namespace, which is the misfiling
 * failure this whole Dropbox client was rebuilt around. `proofKey` solves the
 * same problem for the folder-exists memo by putting the path root in the key;
 * binding the cache to the client instance makes the namespace implicit, which
 * is the same fix with nothing to keep in sync.
 */
export function createFolderLinkResolver(
  opts: FolderLinkResolverOptions = {},
): {
  folderLinkFor(
    linker: { client: DropboxFolderLinkClient; rootFolder: string },
    relative: string,
    signal: AbortSignal,
  ): Promise<string>;
} {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const fillTimeoutMs = opts.fillTimeoutMs ?? DEFAULT_FILL_TIMEOUT_MS;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const failureTtlMs = opts.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;

  // Two maps, not one. A single map of promises cannot express "this value is
  // good until T" and "this lookup is in progress" at the same time, and
  // conflating them is how a failure ends up cached.
  const cached = new WeakMap<
    DropboxFolderLinkClient,
    Map<string, CacheEntry>
  >();
  const inFlight = new WeakMap<
    DropboxFolderLinkClient,
    Map<string, InFlight>
  >();
  const failures = new WeakMap<
    DropboxFolderLinkClient,
    Map<string, FailureEntry>
  >();

  const mapFor = <V>(
    store: WeakMap<DropboxFolderLinkClient, Map<string, V>>,
    client: DropboxFolderLinkClient,
  ): Map<string, V> => {
    let m = store.get(client);
    if (!m) {
      m = new Map<string, V>();
      store.set(client, m);
    }
    return m;
  };

  return {
    async folderLinkFor(linker, relative, signal) {
      assertRelativePdfPath(relative);
      const folder = deriveFolderPath(linker.rootFolder, relative);

      const cache = mapFor(cached, linker.client);
      const hit = cache.get(folder);
      if (hit && now() < hit.expiresAt) return hit.url;
      // Expired rather than absent: drop it so the size cap counts live entries.
      if (hit) cache.delete(folder);

      const pending = mapFor(inFlight, linker.client);
      const existing = pending.get(folder);
      // Joined only while enough of its life is left to be worth waiting on.
      // See MIN_JOINABLE_FILL_MS.
      let shared =
        existing && existing.deadlineAt - now() >= MIN_JOINABLE_FILL_MS
          ? existing.promise
          : undefined;

      // A REMEMBERED FAILURE COSTS NOTHING TO SERVE, which is the whole point:
      // the alternative is one Dropbox call per panel mount and per press of a
      // Retry button, against the bucket report delivery spends.
      //
      // CHECKED AFTER THE IN-FLIGHT MAP, and the order was the other way round
      // first. A live attempt is newer information than a past failure: with the
      // failure consulted first, an older fill that was abandoned and then failed
      // would suppress a fill that was still running and about to succeed, so a
      // caller was handed a stale error while the answer was seconds away. Only
      // when nothing is in flight does the remembered failure decide.
      const failed = mapFor(failures, linker.client);
      if (!shared) {
        const priorFailure = failed.get(folder);
        if (priorFailure && now() < priorFailure.expiresAt) {
          throw priorFailure.error;
        }
        if (priorFailure) failed.delete(folder);
      }

      if (!shared) {
        // The fill runs under its OWN controller and its OWN timer, never a
        // caller's signal. Sharing the initiator's signal is the trap: caller B
        // joins A's promise, A navigates away, and B is failed by a deadline
        // that belongs to A. Same shape as the client's token refresh, and the
        // timer half is as load-bearing as the controller half.
        const own = new AbortController();
        const timer = setTimeout(() => own.abort(), fillTimeoutMs);
        shared = linker.client
          .folderLink(folder, own.signal)
          .then((url) => {
            const entry = { url, expiresAt: now() + ttlMs };
            cache.set(folder, entry);
            // A success is newer information than the failure before it, so the
            // remembered failure goes rather than sitting there for its window.
            failed.delete(folder);
            // FIFO, enforced after every insertion rather than on a schedule.
            // `Map` iterates in insertion order, so the first key is the oldest.
            while (cache.size > maxEntries) {
              const oldest = cache.keys().next();
              if (oldest.done) break;
              cache.delete(oldest.value);
            }
            return url;
          })
          .catch((err: unknown) => {
            // Remembered, with Dropbox's own Retry-After as the window when it
            // sent one. `classifyDropboxFailure` computes `retryAfterMs` for a
            // 429 and this used to discard it, then re-ask immediately.
            const retryAfter = (err as { retryAfterMs?: unknown })
              ?.retryAfterMs;
            const window =
              typeof retryAfter === "number" && retryAfter > 0
                ? Math.max(retryAfter, failureTtlMs)
                : failureTtlMs;
            failed.set(folder, { error: err, expiresAt: now() + window });
            while (failed.size > maxEntries) {
              const oldest = failed.keys().next();
              if (oldest.done) break;
              failed.delete(oldest.value);
            }
            throw err;
          })
          .finally(() => {
            clearTimeout(timer);
            // In `finally`, not on the success path. Clearing only on success
            // leaves a rejected promise in the map, so every later caller for
            // that folder joins a promise that already failed and the folder
            // never recovers.
            //
            // Compare before deleting: a late arrival that refused to join this
            // fill has already replaced the entry, and an unconditional delete
            // here would remove ITS entry when this older fill settles, leaving
            // a live fill nobody can join.
            if (pending.get(folder)?.promise === shared) {
              pending.delete(folder);
            }
          });
        pending.set(folder, {
          promise: shared,
          deadlineAt: now() + fillTimeoutMs,
        });
      }

      // NO `shared.catch(() => {})` HERE, and its absence is deliberate.
      //
      // `dropbox-client.ts` carries one on its token refresh, and copying it
      // looked like completing the pattern. It is unreachable in this shape:
      // `Promise.race` below subscribes to `shared`, and every promise this
      // function stores is raced by the caller that created it on the same
      // path, with nothing in between that can throw. So the rejection is
      // always delivered to a handler and node never sees an unhandled one.
      //
      // Measured rather than reasoned: with the guard in place, DELETING it left
      // all 36 tests green, including the one written to prove it was needed.
      // A guard whose removal changes nothing is not protection, it is a line
      // that makes the next reader think a hazard was handled here.
      //
      // The test for it stays, because it protects the STRUCTURE rather than
      // this line: if someone later stores a promise that no caller races, it
      // goes red.
      return Promise.race([
        shared,
        new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason ?? new Error("aborted"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(signal.reason ?? new Error("aborted")),
            { once: true },
          );
        }),
      ]);
    },
  };
}

/** The process-wide resolver the route uses. */
export const folderLinkResolver = createFolderLinkResolver();
